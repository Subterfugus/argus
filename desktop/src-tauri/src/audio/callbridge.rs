//! Call audio bridge for calls Argus talks on (core's ws /audio/call; see the protocol's AUDIO SOCKETS notes).
//!
//! Idle until core sends `{"t":"start","loopback","uplink"}`. Then a dedicated audio thread:
//!   • captures the `loopback` render device (where Phone Link plays the other person) with WASAPI loopback,
//!     downmixes and resamples to 16 kHz, and sends 20 ms PCM frames paced by the wall clock — WASAPI loopback
//!     delivers nothing while the device is silent, so gaps are filled with silence and core's turn-taking
//!     clock keeps running;
//!   • plays core's speech into the `uplink` render device (VB-CABLE "CABLE Input", which Phone Link uses as its
//!     microphone for the call). `{"t":"flush"}` drops queued speech at once (barge-in).
//! `loopback` may be left out (uplink-only): Google Voice calls in the browser hand core the other person
//! straight from the page, so the bridge only plays Argus's voice into the cable and sends no frames.
//! Both devices must be found by their exact names: the bridge never falls back to the default device, so
//! call audio can't end up on the PC's speakers. Nothing is recorded or kept.

use std::{
    sync::{
        atomic::{AtomicBool, AtomicU32, Ordering},
        mpsc, Arc,
    },
    thread,
    time::{Duration, Instant},
};

use cpal::{
    traits::{DeviceTrait, HostTrait, StreamTrait},
    FromSample, SampleFormat, SizedSample,
};
use futures_util::{SinkExt, StreamExt};
use ringbuf::{traits::*, HeapCons, HeapProd, HeapRb};
use serde::Deserialize;
use tokio::sync::{mpsc as tmpsc, watch};
use tokio_tungstenite::tungstenite::Message;

use super::{
    device_name, is_benign_stream_error,
    resample::Resampler,
    sockets::{backoff_sleep, connect, wait_port, BACKOFF_MAX, BACKOFF_MIN},
};

const RATE: u32 = 16_000;
const FRAME: usize = 320; // 20 ms
/// Keep at most this much far-end audio buffered (a burst after a stall is dropped, not delayed).
const MAX_BACKLOG: usize = RATE as usize / 4;

#[derive(Deserialize)]
struct CoreMsg {
    t: String,
    #[serde(default)]
    loopback: Option<String>,
    #[serde(default)]
    uplink: Option<String>,
    #[serde(default, rename = "sampleRate")]
    sample_rate: Option<u32>,
}

enum ToAudio {
    Pcm(Vec<i16>),
    Rate(u32),
    Flush,
    Stop,
}

enum FromAudio {
    Frame(Vec<u8>),
    Started,
    Error(String),
    Stopped,
}

/// Runs for the life of the app: keeps /audio/call connected while core is up.
pub async fn call_bridge_task(mut port_rx: watch::Receiver<Option<u16>>) {
    let mut backoff = BACKOFF_MIN;
    loop {
        let Some(port) = wait_port(&mut port_rx).await else { return };
        let ws = match connect(port, "/audio/call").await {
            Ok(ws) => ws,
            Err(e) => {
                log::debug!("audio/call connect failed: {e}");
                if !backoff_sleep(&mut port_rx, backoff).await {
                    return;
                }
                backoff = (backoff * 2).min(BACKOFF_MAX);
                continue;
            }
        };
        backoff = BACKOFF_MIN;
        log::info!("audio/call connected on port {port}");
        let (mut sink, mut stream) = ws.split();
        let (from_tx, mut from_rx) = tmpsc::channel::<FromAudio>(256);
        let mut call: Option<(mpsc::Sender<ToAudio>, thread::JoinHandle<()>)> = None;

        let exiting = loop {
            tokio::select! {
                m = stream.next() => match m {
                    Some(Ok(Message::Binary(b))) => {
                        if let Some((tx, _)) = &call {
                            let pcm: Vec<i16> = b.chunks_exact(2).map(|c| i16::from_le_bytes([c[0], c[1]])).collect();
                            let _ = tx.send(ToAudio::Pcm(pcm));
                        }
                    }
                    Some(Ok(Message::Text(t))) => {
                        let Ok(m) = serde_json::from_str::<CoreMsg>(t.as_str()) else { continue };
                        match m.t.as_str() {
                            "start" => {
                                if let Some((tx, h)) = call.take() {
                                    let _ = tx.send(ToAudio::Stop);
                                    let _ = h.join();
                                }
                                let Some(up) = m.uplink else {
                                    let _ = sink.send(Message::text(err_json("The call audio devices weren't named."))).await;
                                    continue;
                                };
                                let lb = m.loopback.filter(|s| !s.is_empty());
                                let (tx, rx) = mpsc::channel::<ToAudio>();
                                let ftx = from_tx.clone();
                                let h = thread::Builder::new()
                                    .name("jarvis-call-audio".into())
                                    .spawn(move || audio_thread(lb, up, rx, ftx))
                                    .ok();
                                match h {
                                    Some(h) => call = Some((tx, h)),
                                    None => { let _ = sink.send(Message::text(err_json("Couldn't start the call audio thread."))).await; }
                                }
                            }
                            "begin" => if let (Some((tx, _)), Some(r)) = (&call, m.sample_rate) { let _ = tx.send(ToAudio::Rate(r)); },
                            "flush" => if let Some((tx, _)) = &call { let _ = tx.send(ToAudio::Flush); },
                            "stop" => {
                                if let Some((tx, h)) = call.take() {
                                    let _ = tx.send(ToAudio::Stop);
                                    let _ = tokio::task::spawn_blocking(move || { let _ = h.join(); }).await;
                                }
                                let _ = sink.send(Message::text(r#"{"t":"stopped"}"#.to_string())).await;
                            }
                            _ => {}
                        }
                    }
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break false,
                    Some(Ok(_)) => {}
                },
                f = from_rx.recv() => match f {
                    Some(FromAudio::Frame(bytes)) => {
                        if call.is_some() && sink.send(Message::binary(bytes)).await.is_err() { break false; }
                    }
                    Some(FromAudio::Started) => { let _ = sink.send(Message::text(r#"{"t":"started"}"#.to_string())).await; }
                    Some(FromAudio::Error(e)) => {
                        call = None;
                        let _ = sink.send(Message::text(err_json(&e))).await;
                    }
                    Some(FromAudio::Stopped) | None => {}
                },
                r = port_rx.changed() => {
                    if r.is_err() { break true; }
                    if *port_rx.borrow() != Some(port) { break false; }
                }
            }
        };
        // Core went away: never leave a call's devices open.
        if let Some((tx, h)) = call.take() {
            let _ = tx.send(ToAudio::Stop);
            let _ = tokio::task::spawn_blocking(move || {
                let _ = h.join();
            })
            .await;
        }
        let _ = sink.close().await;
        log::info!("audio/call disconnected");
        if exiting || !backoff_sleep(&mut port_rx, BACKOFF_MIN).await {
            return;
        }
    }
}

fn err_json(msg: &str) -> String {
    serde_json::json!({ "t": "error", "message": msg }).to_string()
}

/// Finds a render device by its exact name (no fallback to the default).
fn render_device(name: &str) -> Option<cpal::Device> {
    cpal::default_host()
        .output_devices()
        .ok()?
        .find(|d| device_name(d).as_deref() == Some(name))
}

struct Uplink {
    _stream: cpal::Stream,
    prod: HeapProd<f32>,
    rate: u32,
    flush: Arc<AtomicU32>,
    rs: Option<Resampler>,
    in_rate: u32,
}

/// Owns both streams for one call (cpal streams stay on the thread that made them).
fn audio_thread(loopback: Option<String>, uplink: String, rx: mpsc::Receiver<ToAudio>, tx: tmpsc::Sender<FromAudio>) {
    let fail = |e: String| {
        log::warn!("call audio: {e}");
        let _ = tx.blocking_send(FromAudio::Error(e));
    };
    let lb_dev = match &loopback {
        Some(name) => match render_device(name) {
            Some(d) => Some(d),
            None => return fail(format!("The speaker \"{name}\" (where Phone Link plays the call) wasn't found.")),
        },
        None => None,
    };
    let Some(up_dev) = render_device(&uplink) else {
        return fail(format!("\"{uplink}\" wasn't found. Is VB-Audio Virtual Cable installed?"));
    };
    let stop = Arc::new(AtomicBool::new(false));
    let mut cap: Option<Loopback> = match &lb_dev {
        Some(d) => match open_loopback(d, stop.clone()) {
            Ok(v) => Some(v),
            Err(e) => return fail(format!("Couldn't listen to \"{}\": {e}", loopback.as_deref().unwrap_or(""))),
        },
        None => None,
    };
    let mut up = match open_uplink(&up_dev) {
        Ok(v) => v,
        Err(e) => return fail(format!("Couldn't play into \"{uplink}\": {e}")),
    };
    let _ = tx.blocking_send(FromAudio::Started);
    log::info!("call audio started: loopback={} uplink={uplink}", loopback.as_deref().unwrap_or("(none: uplink only)"));

    let mut rs_in = Resampler::new(cap.as_ref().map_or(RATE, |c| c.3), RATE);
    let mut scratch = vec![0f32; 8192];
    let mut mono: Vec<f32> = Vec::with_capacity(4096);
    let mut resampled: Vec<f32> = Vec::with_capacity(4096);
    let mut pending: std::collections::VecDeque<f32> = std::collections::VecDeque::with_capacity(RATE as usize);
    let t0 = Instant::now();
    let mut sent: u64 = 0;
    let mut tmp: Vec<f32> = Vec::with_capacity(8192);

    'run: loop {
        // Commands from core (speech for the other person, flush, stop).
        loop {
            match rx.try_recv() {
                Ok(ToAudio::Pcm(p)) => {
                    let rate = up.in_rate;
                    let dev_rate = up.rate;
                    let rs = up.rs.get_or_insert_with(|| Resampler::new(rate, dev_rate));
                    let f: Vec<f32> = p.iter().map(|&s| f32::from(s) / 32768.0).collect();
                    tmp.clear();
                    rs.process(&f, &mut tmp);
                    let n = tmp.len().min(up.prod.vacant_len());
                    up.prod.push_slice(&tmp[..n]);
                }
                Ok(ToAudio::Rate(r)) => {
                    if r != up.in_rate {
                        up.in_rate = r;
                        up.rs = None;
                    }
                }
                Ok(ToAudio::Flush) => {
                    up.flush.fetch_add(1, Ordering::AcqRel);
                    if let Some(rs) = up.rs.as_mut() {
                        rs.reset();
                    }
                }
                Ok(ToAudio::Stop) | Err(mpsc::TryRecvError::Disconnected) => break 'run,
                Err(mpsc::TryRecvError::Empty) => break,
            }
        }
        // Uplink only: no far-end frames (core gets the other person elsewhere).
        let Some((_, cap_cons, cap_channels, _)) = cap.as_mut() else {
            if stop.load(Ordering::Relaxed) {
                fail("The call audio device stopped working.".into());
                break;
            }
            thread::sleep(Duration::from_millis(10));
            continue;
        };
        let cap_channels = *cap_channels;
        // Far end: drain the loopback ring → mono 16 kHz.
        loop {
            let usable = (scratch.len() / cap_channels) * cap_channels;
            let n = cap_cons.pop_slice(&mut scratch[..usable]);
            if n == 0 {
                break;
            }
            mono.clear();
            if cap_channels == 1 {
                mono.extend_from_slice(&scratch[..n]);
            } else {
                let inv = 1.0 / cap_channels as f32;
                mono.extend(scratch[..n].chunks_exact(cap_channels).map(|f| f.iter().sum::<f32>() * inv));
            }
            resampled.clear();
            rs_in.process(&mono, &mut resampled);
            pending.extend(resampled.iter().copied());
        }
        if pending.len() > MAX_BACKLOG {
            let drop = pending.len() - MAX_BACKLOG / 2;
            pending.drain(..drop);
        }
        // Send by the wall clock, padding with silence when loopback had nothing.
        let due = (t0.elapsed().as_secs_f64() * f64::from(RATE)) as u64;
        while sent + FRAME as u64 <= due {
            let mut bytes = Vec::with_capacity(FRAME * 2);
            for _ in 0..FRAME {
                let v = pending.pop_front().unwrap_or(0.0);
                let s = (v.clamp(-1.0, 1.0) * 32767.0).round() as i16;
                bytes.extend_from_slice(&s.to_le_bytes());
            }
            sent += FRAME as u64;
            if tx.try_send(FromAudio::Frame(bytes)).is_err() {
                log::debug!("call audio: frame dropped (core slow)");
            }
        }
        if stop.load(Ordering::Relaxed) {
            fail("The call audio device stopped working.".into());
            break;
        }
        thread::sleep(Duration::from_millis(10));
    }
    drop(cap);
    drop(up);
    let _ = tx.blocking_send(FromAudio::Stopped);
    log::info!("call audio stopped");
}

type Loopback = (cpal::Stream, HeapCons<f32>, usize, u32);

fn open_loopback(dev: &cpal::Device, failed: Arc<AtomicBool>) -> Result<Loopback, String> {
    // On WASAPI, an input stream on a render device is a loopback capture of what it plays.
    let supported = dev.default_output_config().map_err(|e| e.to_string())?;
    let channels = usize::from(supported.channels().max(1));
    let rate = supported.sample_rate();
    let config = supported.config();
    let (prod, cons) = HeapRb::<f32>::new((rate as usize * channels).max(8192)).split();
    macro_rules! build {
        ($t:ty) => {
            build_capture::<$t>(dev, config, prod, channels, failed)
        };
    }
    let stream = match supported.sample_format() {
        SampleFormat::F32 => build!(f32),
        SampleFormat::I16 => build!(i16),
        SampleFormat::I32 => build!(i32),
        SampleFormat::U16 => build!(u16),
        other => Err(format!("unsupported sample format {other:?}")),
    }?;
    stream.play().map_err(|e| e.to_string())?;
    Ok((stream, cons, channels, rate))
}

fn build_capture<T>(dev: &cpal::Device, config: cpal::StreamConfig, mut prod: HeapProd<f32>, channels: usize, failed: Arc<AtomicBool>) -> Result<cpal::Stream, String>
where
    T: SizedSample + Send + 'static,
    f32: FromSample<T>,
{
    dev.build_input_stream::<T, _, _>(
        config,
        move |data: &[T], _: &cpal::InputCallbackInfo| {
            let vacant = prod.vacant_len();
            let n = data.len().min(vacant - vacant % channels);
            prod.push_iter(data[..n].iter().map(|s| s.to_sample::<f32>()));
        },
        move |e: cpal::Error| {
            if !is_benign_stream_error(e.kind()) {
                failed.store(true, Ordering::Relaxed);
            }
        },
        None,
    )
    .map_err(|e| e.to_string())
}

fn open_uplink(dev: &cpal::Device) -> Result<Uplink, String> {
    let supported = dev.default_output_config().map_err(|e| e.to_string())?;
    let channels = usize::from(supported.channels().max(1));
    let rate = supported.sample_rate();
    let config = supported.config();
    let (prod, cons) = HeapRb::<f32>::new(rate as usize * 30).split();
    let flush = Arc::new(AtomicU32::new(0));
    macro_rules! build {
        ($t:ty) => {
            build_play::<$t>(dev, config, cons, channels, flush.clone())
        };
    }
    let stream = match supported.sample_format() {
        SampleFormat::F32 => build!(f32),
        SampleFormat::I16 => build!(i16),
        SampleFormat::I32 => build!(i32),
        SampleFormat::U16 => build!(u16),
        other => Err(format!("unsupported sample format {other:?}")),
    }?;
    stream.play().map_err(|e| e.to_string())?;
    Ok(Uplink {
        _stream: stream,
        prod,
        rate,
        flush,
        rs: None,
        in_rate: 24_000,
    })
}

fn build_play<T>(dev: &cpal::Device, config: cpal::StreamConfig, mut cons: HeapCons<f32>, channels: usize, flush: Arc<AtomicU32>) -> Result<cpal::Stream, String>
where
    T: SizedSample + FromSample<f32> + Send + 'static,
{
    let mut seen = 0u32;
    dev.build_output_stream::<T, _, _>(
        config,
        move |data: &mut [T], _: &cpal::OutputCallbackInfo| {
            let f = flush.load(Ordering::Acquire);
            if f != seen {
                seen = f;
                let n = cons.occupied_len();
                cons.skip(n);
            }
            for frame in data.chunks_mut(channels) {
                let s = T::from_sample(cons.try_pop().unwrap_or(0.0));
                for out in frame.iter_mut() {
                    *out = s;
                }
            }
        },
        move |e: cpal::Error| {
            if !is_benign_stream_error(e.kind()) {
                log::warn!("call uplink stream error: {e}");
            }
        },
        None,
    )
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Manual check on a real PC (`cargo test call_bridge_devices -- --ignored --nocapture`): opens the
    /// bridge on the default speaker (loopback, listen-only) and VB-CABLE "CABLE Input" (plays silence only),
    /// checks frames arrive at 50 per second, then stops. Plays nothing audible.
    #[test]
    #[ignore]
    fn call_bridge_devices() {
        let host = cpal::default_host();
        let names: Vec<String> = host.output_devices().unwrap().filter_map(|d| device_name(&d)).collect();
        println!("render devices: {names:?}");
        let speaker = host.default_output_device().and_then(|d| device_name(&d)).expect("default speaker");
        let cable = names.iter().find(|n| n.starts_with("CABLE Input")).cloned().expect("VB-CABLE installed");
        assert_ne!(speaker, cable, "default speaker must not be the cable");
        let (tx, rx) = mpsc::channel();
        let (ftx, mut frx) = tmpsc::channel(4096);
        let h = thread::spawn(move || audio_thread(Some(speaker), cable, rx, ftx));
        let t0 = Instant::now();
        let mut frames = 0;
        let mut started = false;
        tx.send(ToAudio::Rate(24_000)).unwrap();
        tx.send(ToAudio::Pcm(vec![0i16; 2400])).unwrap(); // 100 ms of silence into the cable
        tx.send(ToAudio::Flush).unwrap();
        while t0.elapsed() < Duration::from_millis(1500) {
            match frx.try_recv() {
                Ok(FromAudio::Started) => started = true,
                Ok(FromAudio::Frame(b)) => {
                    assert_eq!(b.len(), FRAME * 2);
                    frames += 1;
                }
                Ok(FromAudio::Error(e)) => panic!("bridge error: {e}"),
                _ => thread::sleep(Duration::from_millis(5)),
            }
        }
        tx.send(ToAudio::Stop).unwrap();
        h.join().unwrap();
        println!("started={started} frames={frames} in 1.5 s");
        assert!(started);
        assert!((60..=80).contains(&frames), "about 50 frames per second, got {frames}");
    }
}
