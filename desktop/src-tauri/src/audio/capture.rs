//! Microphone capture.
//!
//! * `audio-capture` thread: owns the cpal input stream, (re)opens it on device changes/errors and
//!   polls the default device every few seconds.
//! * realtime callback: only converts samples to f32 into a lock-free SPSC ring and unparks the
//!   worker — no allocation, I/O or locks.
//! * `audio-capture-worker` thread: downmix → 16 kHz → s16le 20 ms frames → /audio/in socket task.

use std::{
    sync::{
        atomic::{AtomicBool, Ordering},
        mpsc::{self, RecvTimeoutError},
        Arc, Mutex,
    },
    thread::{self, Thread},
    time::{Duration, Instant},
};

use cpal::{
    traits::{DeviceTrait, StreamTrait},
    FromSample, SampleFormat, SizedSample,
};
use ringbuf::{traits::*, HeapCons, HeapRb};
use tokio::sync::mpsc as tmpsc;

use super::{default_device, device_name, is_benign_stream_error, named_device, resample::Resampler, rms_to_level, AudioShared};
use crate::config::InputFallback;

pub const TARGET_RATE: u32 = 16_000;
pub const FRAME_SAMPLES: usize = 320; // 20 ms at 16 kHz
const POLL_INTERVAL: Duration = Duration::from_secs(3);

enum CaptureCmd {
    SetDevice(Option<String>),
    FallbackChanged,
    StreamError(String),
    Shutdown,
}

struct Source {
    cons: HeapCons<f32>,
    channels: usize,
    rate: u32,
}

pub struct CaptureHandle {
    tx: mpsc::Sender<CaptureCmd>,
    stop: Arc<AtomicBool>,
    worker: Option<Thread>,
    /// Name of the currently open input device.
    pub device_name: Arc<Mutex<Option<String>>>,
}

impl CaptureHandle {
    pub fn set_device(&self, name: Option<String>) {
        let _ = self.tx.send(CaptureCmd::SetDevice(name));
    }

    pub fn fallback_changed(&self) {
        let _ = self.tx.send(CaptureCmd::FallbackChanged);
    }

    pub fn shutdown(&self) {
        let _ = self.tx.send(CaptureCmd::Shutdown);
        self.stop.store(true, Ordering::Relaxed);
        if let Some(w) = &self.worker {
            w.unpark();
        }
    }
}

pub fn start(
    shared: Arc<AudioShared>,
    wanted: Option<String>,
    frame_tx: tmpsc::Sender<Vec<u8>>,
    in_ctrl: tmpsc::UnboundedSender<String>,
) -> CaptureHandle {
    let (tx, rx) = mpsc::channel::<CaptureCmd>();
    let (src_tx, src_rx) = mpsc::channel::<Source>();
    let stop = Arc::new(AtomicBool::new(false));
    let device_name = Arc::new(Mutex::new(None));

    let worker = {
        let shared = shared.clone();
        let stop = stop.clone();
        thread::Builder::new()
            .name("audio-capture-worker".into())
            .spawn(move || worker_loop(shared, src_rx, frame_tx, stop))
            .map(|h| h.thread().clone())
    };
    let worker = match worker {
        Ok(t) => Some(t),
        Err(e) => {
            log::error!("failed to start capture worker: {e}");
            None
        }
    };

    if let Some(worker_thread) = worker.clone() {
        let shared = shared.clone();
        let self_tx = tx.clone();
        let name = device_name.clone();
        let res = thread::Builder::new().name("audio-capture".into()).spawn(move || {
            capture_loop(shared, rx, self_tx, wanted, src_tx, worker_thread, in_ctrl, name)
        });
        if let Err(e) = res {
            log::error!("failed to start capture thread: {e}");
        }
    }

    CaptureHandle {
        tx,
        stop,
        worker,
        device_name,
    }
}

struct OpenInput {
    // Held only to keep the stream alive.
    _stream: cpal::Stream,
    name: String,
}

#[allow(clippy::too_many_arguments)]
fn capture_loop(
    shared: Arc<AudioShared>,
    rx: mpsc::Receiver<CaptureCmd>,
    self_tx: mpsc::Sender<CaptureCmd>,
    mut wanted: Option<String>,
    src_tx: mpsc::Sender<Source>,
    worker: Thread,
    in_ctrl: tmpsc::UnboundedSender<String>,
    current_name: Arc<Mutex<Option<String>>>,
) {
    let mut failures: u32 = 0;
    loop {
        let fallback = shared.status().input_fallback;
        let opened = match input_device(wanted.as_deref(), &fallback) {
            Some(dev) => open_input(dev, &src_tx, &worker, &self_tx).map(Some),
            None if wanted.is_some() && fallback != InputFallback::Auto => Ok(None),
            None => Err("No microphone found".to_string()),
        };
        let current = match opened {
            Ok(Some(open)) => {
                failures = 0;
                log::info!("mic opened: {} (requested {:?})", open.name, wanted);
                if let Ok(mut n) = current_name.lock() {
                    *n = Some(open.name.clone());
                }
                let name = open.name.clone();
                shared.update_status(|s| {
                    s.input_device = Some(name);
                    s.error = None;
                });
                let _ = in_ctrl.send(serde_json::json!({ "t": "mic", "device": open.name }).to_string());
                Some(open)
            }
            unavailable => {
                // Waiting for the named device(s) is a normal idle state. Retry quietly on each poll.
                let error = unavailable.err();
                if let Some(e) = &error {
                    failures += 1;
                    if failures <= 3 || failures % 20 == 0 {
                        log::warn!("mic open failed: {e}");
                    }
                }
                if let Ok(mut n) = current_name.lock() {
                    *n = None;
                }
                shared.mic_level.store(0.0);
                shared.update_status(|s| {
                    s.input_device = None;
                    s.error = error;
                });
                None
            }
        };

        // Wait for commands; periodically check whether a different device should be used.
        loop {
            match rx.recv_timeout(POLL_INTERVAL) {
                Ok(CaptureCmd::SetDevice(d)) => {
                    wanted = d;
                    break;
                }
                Ok(CaptureCmd::FallbackChanged) => {
                    // Changing a backup needn't interrupt the preferred microphone.
                    if current.as_ref().is_none_or(|open| Some(open.name.as_str()) != wanted.as_deref()) {
                        break;
                    }
                }
                Ok(CaptureCmd::StreamError(e)) => {
                    log::warn!("mic stream error: {e}");
                    shared.update_status(|s| s.error = Some(format!("Microphone error: {e}")));
                    thread::sleep(Duration::from_millis(500));
                    break;
                }
                Ok(CaptureCmd::Shutdown) | Err(RecvTimeoutError::Disconnected) => return,
                Err(RecvTimeoutError::Timeout) => {
                    let Some(open) = &current else { break }; // retry opening
                    // Re-evaluate the actual route while on a fallback, even when the preferred mic
                    // is still absent. A newly plugged-in microphone can replace a silent call cable.
                    let next = input_device(wanted.as_deref(), &fallback).and_then(|d| device_name(&d));
                    if next.as_deref() != Some(open.name.as_str()) {
                        log::info!("mic device changed; reopening");
                        break;
                    }
                }
            }
        }
        drop(current);
    }
}

fn input_device(wanted: Option<&str>, fallback: &InputFallback) -> Option<cpal::Device> {
    choose_input(wanted, fallback, |name| match name {
        Some(name) => named_device(true, name),
        None => default_device(true),
    })
}

fn choose_input<T>(
    wanted: Option<&str>,
    fallback: &InputFallback,
    mut find: impl FnMut(Option<&str>) -> Option<T>,
) -> Option<T> {
    let Some(name) = wanted else { return find(None) };
    find(Some(name)).or_else(|| match fallback {
        InputFallback::Auto => find(None),
        InputFallback::Device(backup) => find(Some(backup)),
        InputFallback::Wait => None,
    })
}

#[cfg(test)]
mod input_tests {
    use super::*;

    fn choose(devices: &[&str], wanted: Option<&str>, fallback: InputFallback) -> Option<String> {
        choose_input(wanted, &fallback, |name| {
            let choice = name.or_else(|| devices.first().copied())?;
            devices.contains(&choice).then(|| choice.to_string())
        })
    }

    #[test]
    fn fallback_tracks_a_new_default_and_returns_to_the_saved_mic() {
        let pick = |devices: &[&str]| choose(devices, Some("USB"), InputFallback::Auto);
        assert_eq!(pick(&["CABLE Output"]).as_deref(), Some("CABLE Output"));
        assert_eq!(pick(&["Array", "CABLE Output"]).as_deref(), Some("Array"));
        assert_eq!(pick(&["Array", "USB"]).as_deref(), Some("USB"));
        assert_eq!(choose(&["Array", "CABLE Output"], Some("CABLE Output"), InputFallback::Auto).as_deref(), Some("CABLE Output"));
    }

    #[test]
    fn wait_and_named_backup_never_open_an_unselected_mic() {
        assert_eq!(choose(&["Array"], Some("USB"), InputFallback::Wait), None);
        let backup = InputFallback::Device("Headset".into());
        assert_eq!(choose(&["Array"], Some("USB"), backup.clone()), None);
        assert_eq!(choose(&["Array", "Headset"], Some("USB"), backup).as_deref(), Some("Headset"));
        assert_eq!(choose(&["Array", "USB"], Some("USB"), InputFallback::Wait).as_deref(), Some("USB"));
        assert_eq!(choose(&["Array"], None, InputFallback::Wait).as_deref(), Some("Array"));
    }
}

fn open_input(
    dev: cpal::Device,
    src_tx: &mpsc::Sender<Source>,
    worker: &Thread,
    err_tx: &mpsc::Sender<CaptureCmd>,
) -> Result<OpenInput, String> {
    let name = device_name(&dev).unwrap_or_else(|| "Microphone".to_string());
    let supported = dev
        .default_input_config()
        .map_err(|e| format!("{name}: {e}"))?;
    let channels = usize::from(supported.channels().max(1));
    let rate = supported.sample_rate();
    let config = supported.config();
    // ~0.5 s of interleaved audio.
    let cap = (rate as usize * channels / 2).max(4096);
    let (prod, cons) = HeapRb::<f32>::new(cap).split();

    macro_rules! build {
        ($t:ty) => {
            build_stream::<$t>(&dev, config, prod, worker.clone(), err_tx.clone(), channels)
        };
    }
    let stream = match supported.sample_format() {
        SampleFormat::F32 => build!(f32),
        SampleFormat::I16 => build!(i16),
        SampleFormat::U16 => build!(u16),
        SampleFormat::I32 => build!(i32),
        SampleFormat::U32 => build!(u32),
        SampleFormat::I8 => build!(i8),
        SampleFormat::U8 => build!(u8),
        SampleFormat::F64 => build!(f64),
        other => Err(format!("unsupported mic sample format {other:?}")),
    }
    .map_err(|e| format!("{name}: {e}"))?;
    stream.play().map_err(|e| format!("{name}: {e}"))?;
    src_tx
        .send(Source { cons, channels, rate })
        .map_err(|_| "capture worker stopped".to_string())?;
    worker.unpark();
    Ok(OpenInput {
        _stream: stream,
        name,
    })
}

fn build_stream<T>(
    dev: &cpal::Device,
    config: cpal::StreamConfig,
    mut prod: ringbuf::HeapProd<f32>,
    worker: Thread,
    err_tx: mpsc::Sender<CaptureCmd>,
    channels: usize,
) -> Result<cpal::Stream, String>
where
    T: SizedSample + Send + 'static,
    f32: FromSample<T>,
{
    dev.build_input_stream::<T, _, _>(
        config,
        move |data: &[T], _: &cpal::InputCallbackInfo| {
            // Realtime: only whole frames, no allocation, no locks.
            let vacant = prod.vacant_len();
            let n = data.len().min(vacant - vacant % channels);
            prod.push_iter(data[..n].iter().map(|s| s.to_sample::<f32>()));
            worker.unpark();
        },
        move |e: cpal::Error| {
            if !is_benign_stream_error(e.kind()) {
                let _ = err_tx.send(CaptureCmd::StreamError(e.to_string()));
            }
        },
        None,
    )
    .map_err(|e| e.to_string())
}

fn worker_loop(
    shared: Arc<AudioShared>,
    src_rx: mpsc::Receiver<Source>,
    frame_tx: tmpsc::Sender<Vec<u8>>,
    stop: Arc<AtomicBool>,
) {
    let mut src: Option<(Source, Resampler)> = None;
    let mut scratch = vec![0f32; 8192];
    let mut mono: Vec<f32> = Vec::with_capacity(4096);
    let mut resampled: Vec<f32> = Vec::with_capacity(4096);
    let mut pending: Vec<f32> = Vec::with_capacity(4096);
    let mut last_data = Instant::now();
    let mut dropped_logged: u64 = 0;

    loop {
        thread::park_timeout(Duration::from_millis(250));
        if stop.load(Ordering::Relaxed) {
            return;
        }
        while let Ok(s) = src_rx.try_recv() {
            let rs = Resampler::new(s.rate, TARGET_RATE);
            src = Some((s, rs));
            pending.clear();
        }
        let Some((s, rs)) = src.as_mut() else { continue };

        let mut got = false;
        loop {
            let usable = (scratch.len() / s.channels) * s.channels;
            let n = s.cons.pop_slice(&mut scratch[..usable]);
            if n == 0 {
                break;
            }
            got = true;
            mono.clear();
            if s.channels == 1 {
                mono.extend_from_slice(&scratch[..n]);
            } else {
                let inv = 1.0 / s.channels as f32;
                mono.extend(scratch[..n].chunks_exact(s.channels).map(|f| f.iter().sum::<f32>() * inv));
            }
            resampled.clear();
            rs.process(&mono, &mut resampled);
            pending.extend_from_slice(&resampled);

            let mut offset = 0;
            while pending.len() - offset >= FRAME_SAMPLES {
                emit_frame(&shared, &frame_tx, &pending[offset..offset + FRAME_SAMPLES]);
                offset += FRAME_SAMPLES;
            }
            pending.drain(..offset);
        }

        if got {
            last_data = Instant::now();
        } else if last_data.elapsed() > Duration::from_millis(500) {
            shared.mic_level.store(0.0);
        }

        let dropped = shared.dropped_frames.load(Ordering::Relaxed);
        if dropped >= dropped_logged + 3000 {
            log::debug!("mic frames dropped while disconnected: {dropped}");
            dropped_logged = dropped;
        }
    }
}

fn emit_frame(shared: &AudioShared, frame_tx: &tmpsc::Sender<Vec<u8>>, frame: &[f32]) {
    let sum_sq: f32 = frame.iter().map(|v| v * v).sum();
    let rms = (sum_sq / frame.len() as f32).sqrt();
    shared.mic_level.store(rms_to_level(rms));

    if !shared.in_connected.load(Ordering::Relaxed) {
        shared.dropped_frames.fetch_add(1, Ordering::Relaxed);
        return;
    }
    let mut bytes = Vec::with_capacity(frame.len() * 2);
    for v in frame {
        let s = (v.clamp(-1.0, 1.0) * 32767.0).round() as i16;
        bytes.extend_from_slice(&s.to_le_bytes());
    }
    if frame_tx.try_send(bytes).is_err() {
        shared.dropped_frames.fetch_add(1, Ordering::Relaxed);
    }
}
