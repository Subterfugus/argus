//! TTS playback: a mono f32 ring (at the device rate) feeding a cpal output stream.
//!
//! The `audio-playback` thread owns the stream. It is opened (paused) at startup so the device
//! rate is known, started on demand and paused again after a few idle seconds (≈0 idle CPU).
//! Sample counters (`pushed` / `consumed`) are monotonic across stream re-opens so the socket task
//! can tell exactly when an utterance has been played.

use std::{
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
        mpsc::{self, RecvTimeoutError},
        Arc, Mutex,
    },
    thread,
    time::{Duration, Instant},
};

use cpal::{
    traits::{DeviceTrait, StreamTrait},
    FromSample, SampleFormat, SizedSample,
};
use ringbuf::{traits::*, HeapCons, HeapProd, HeapRb};

use super::{device_name, find_device, is_benign_stream_error, rms_to_level, AudioShared};

const RING_SECONDS: usize = 4;
const IDLE_PAUSE: Duration = Duration::from_secs(3);

// A single command per device callback. The newest wins if a decision arrives before
// the hardware can render even one attenuated frame.
const DUCK_NONE: u32 = 0;
const DUCK_ON: u32 = 1;
const DUCK_OFF: u32 = 2;
const DUCK_RESET: u32 = 3;
const DUCK_GAIN: f32 = 0.16;

/// Apply the gain after the speaker ring, so even pre-buffered audio responds immediately.
/// The one-second limit uses the device clock and still works if the socket task stalls.
struct DuckEnvelope {
    gain: f32,
    attack: f32,
    release: f32,
    rate: u32,
    remaining: u32,
}

impl DuckEnvelope {
    fn new(rate: u32) -> Self {
        let step = (1.0 - DUCK_GAIN) / rate.max(1) as f32;
        Self { gain: 1.0, attack: step / 0.012, release: step / 0.065, rate, remaining: 0 }
    }

    fn command(&mut self, command: u32) {
        match command {
            DUCK_ON => self.remaining = self.rate,
            DUCK_OFF => self.remaining = 0,
            DUCK_RESET => {
                self.remaining = 0;
                self.gain = 1.0;
            }
            _ => {}
        }
    }

    fn next_gain(&mut self) -> f32 {
        if self.remaining > 0 {
            self.remaining -= 1;
            self.gain = (self.gain - self.attack).max(DUCK_GAIN);
        } else if self.gain < 1.0 {
            self.gain = (self.gain + self.release).min(1.0);
        }
        self.gain
    }
}

enum PlayCmd {
    Wake,
    SetDevice(Option<String>),
    StreamError(String),
    Shutdown,
}

pub struct Playback {
    shared: Arc<AudioShared>,
    tx: Mutex<mpsc::Sender<PlayCmd>>,
    prod: Mutex<Option<HeapProd<f32>>>,
    /// Device sample rate (0 = no device open).
    rate: AtomicU32,
    pushed: AtomicU64,
    consumed: Arc<AtomicU64>,
    flush_upto: Arc<AtomicU64>,
    flush_req: Arc<AtomicU32>,
    duck_cmd: Arc<AtomicU32>,
    running: AtomicBool,
}

struct OpenOutput {
    stream: cpal::Stream,
    name: String,
    matched: bool,
}

impl Playback {
    pub fn start(shared: Arc<AudioShared>, wanted: Option<String>) -> Arc<Self> {
        let (tx, rx) = mpsc::channel();
        let pb = Arc::new(Self {
            shared,
            tx: Mutex::new(tx),
            prod: Mutex::new(None),
            rate: AtomicU32::new(0),
            pushed: AtomicU64::new(0),
            consumed: Arc::new(AtomicU64::new(0)),
            flush_upto: Arc::new(AtomicU64::new(0)),
            flush_req: Arc::new(AtomicU32::new(0)),
            duck_cmd: Arc::new(AtomicU32::new(DUCK_NONE)),
            running: AtomicBool::new(false),
        });
        let runner = pb.clone();
        if let Err(e) = thread::Builder::new()
            .name("audio-playback".into())
            .spawn(move || runner.thread_loop(rx, wanted))
        {
            log::error!("failed to start playback thread: {e}");
        }
        pb
    }

    fn send(&self, cmd: PlayCmd) {
        if let Ok(tx) = self.tx.lock() {
            let _ = tx.send(cmd);
        }
    }

    /// Makes sure the output stream is running (cheap if it already is).
    pub fn wake(&self) {
        if !self.running.load(Ordering::Relaxed) || self.rate() == 0 {
            self.send(PlayCmd::Wake);
        }
    }

    pub fn set_device(&self, name: Option<String>) {
        self.send(PlayCmd::SetDevice(name));
    }

    pub fn shutdown(&self) {
        self.send(PlayCmd::Shutdown);
    }

    pub fn rate(&self) -> u32 {
        self.rate.load(Ordering::Acquire)
    }

    pub fn pushed(&self) -> u64 {
        self.pushed.load(Ordering::Acquire)
    }

    pub fn consumed(&self) -> u64 {
        self.consumed.load(Ordering::Acquire)
    }

    /// Pushes as many samples as fit; returns how many were accepted.
    pub fn push(&self, samples: &[f32]) -> usize {
        let Ok(mut guard) = self.prod.lock() else { return 0 };
        let Some(prod) = guard.as_mut() else { return 0 };
        let n = prod.push_slice(samples);
        self.pushed.fetch_add(n as u64, Ordering::AcqRel);
        n
    }

    pub fn duck(&self, on: bool) {
        self.duck_cmd.store(if on { DUCK_ON } else { DUCK_OFF }, Ordering::Release);
    }

    pub fn reset_duck(&self) {
        self.duck_cmd.store(DUCK_RESET, Ordering::Release);
    }

    /// Drops everything queued so far (barge-in). Takes effect on the next device callback.
    pub fn flush(&self) {
        let _guard = self.prod.lock();
        self.reset_duck();
        self.flush_upto.store(self.pushed.load(Ordering::Acquire), Ordering::Release);
        self.flush_req.fetch_add(1, Ordering::AcqRel);
    }

    fn thread_loop(self: Arc<Self>, rx: mpsc::Receiver<PlayCmd>, mut wanted: Option<String>) {
        let mut out = self.open(wanted.as_deref());
        let mut playing = false;
        let mut idle_since: Option<Instant> = None;
        loop {
            let timeout = if playing {
                Duration::from_millis(250)
            } else {
                Duration::from_secs(3600)
            };
            match rx.recv_timeout(timeout) {
                Ok(PlayCmd::Wake) => {
                    idle_since = None;
                    let stale = match &out {
                        None => true,
                        Some(o) => !playing && default_changed(wanted.as_deref(), o),
                    };
                    if stale {
                        drop(out.take());
                        out = self.open(wanted.as_deref());
                    }
                    if !playing {
                        playing = self.play(&mut out, wanted.as_deref());
                    }
                }
                Ok(PlayCmd::SetDevice(d)) => {
                    wanted = d;
                    drop(out.take());
                    out = self.open(wanted.as_deref());
                    if playing {
                        playing = self.play(&mut out, wanted.as_deref());
                    }
                }
                Ok(PlayCmd::StreamError(e)) => {
                    log::warn!("output stream error: {e}");
                    drop(out.take());
                    thread::sleep(Duration::from_millis(300));
                    out = self.open(wanted.as_deref());
                    if playing {
                        playing = self.play(&mut out, wanted.as_deref());
                    }
                }
                Ok(PlayCmd::Shutdown) | Err(RecvTimeoutError::Disconnected) => return,
                Err(RecvTimeoutError::Timeout) => {
                    if !playing {
                        continue;
                    }
                    if self.pushed() > self.consumed() {
                        idle_since = None;
                        continue;
                    }
                    let since = *idle_since.get_or_insert_with(Instant::now);
                    if since.elapsed() >= IDLE_PAUSE {
                        if let Some(o) = &out {
                            if let Err(e) = o.stream.pause() {
                                log::debug!("output pause failed: {e}");
                            }
                        }
                        playing = false;
                        idle_since = None;
                        self.running.store(false, Ordering::Relaxed);
                        self.shared.out_level.store(0.0);
                    }
                }
            }
        }
    }

    /// Starts the stream; on failure reopens once. Returns whether it is now playing.
    fn play(&self, out: &mut Option<OpenOutput>, wanted: Option<&str>) -> bool {
        for attempt in 0..2 {
            if out.is_none() {
                *out = self.open(wanted);
            }
            let Some(o) = out.as_ref() else { break };
            match o.stream.play() {
                Ok(()) => {
                    self.running.store(true, Ordering::Relaxed);
                    return true;
                }
                Err(e) => {
                    log::warn!("output play failed (attempt {attempt}): {e}");
                    *out = None;
                }
            }
        }
        self.running.store(false, Ordering::Relaxed);
        false
    }

    fn open(&self, wanted: Option<&str>) -> Option<OpenOutput> {
        match self.try_open(wanted) {
            Ok(o) => {
                log::info!("speaker opened: {} at {} Hz (requested {:?})", o.name, self.rate(), wanted);
                self.shared.update_status(|s| {
                    if s.error.as_deref().is_some_and(|e| e.starts_with("Speaker")) {
                        s.error = None;
                    }
                });
                Some(o)
            }
            Err(e) => {
                log::warn!("speaker open failed: {e}");
                self.rate.store(0, Ordering::Release);
                self.running.store(false, Ordering::Relaxed);
                self.shared.update_status(|s| s.error = Some(format!("Speaker: {e}")));
                None
            }
        }
    }

    fn try_open(&self, wanted: Option<&str>) -> Result<OpenOutput, String> {
        self.running.store(false, Ordering::Relaxed);
        let (dev, matched) = find_device(false, wanted).ok_or_else(|| "no output device found".to_string())?;
        let name = device_name(&dev).unwrap_or_else(|| "Speakers".to_string());
        let supported = dev.default_output_config().map_err(|e| format!("{name}: {e}"))?;
        let channels = usize::from(supported.channels().max(1));
        let rate = supported.sample_rate();
        let config = supported.config();
        let (prod, cons) = HeapRb::<f32>::new((rate as usize * RING_SECONDS).max(8192)).split();

        // Swap in the new ring. Anything still queued in the old ring is considered played.
        let base = {
            let mut guard = self.prod.lock().map_err(|_| "playback lock poisoned".to_string())?;
            *guard = Some(prod);
            let base = self.pushed.load(Ordering::Acquire);
            self.consumed.store(base, Ordering::Release);
            base
        };
        self.rate.store(rate, Ordering::Release);

        let ctx = CallbackCtx {
            cons,
            channels,
            local: base,
            seen_flush: self.flush_req.load(Ordering::Acquire),
            consumed: self.consumed.clone(),
            flush_upto: self.flush_upto.clone(),
            flush_req: self.flush_req.clone(),
            duck_cmd: self.duck_cmd.clone(),
            duck: DuckEnvelope::new(rate),
            shared: self.shared.clone(),
        };
        let err_tx = self
            .tx
            .lock()
            .map(|t| t.clone())
            .map_err(|_| "playback lock poisoned".to_string())?;
        macro_rules! build {
            ($t:ty) => {
                build_stream::<$t>(&dev, config, ctx, err_tx)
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
            other => Err(format!("unsupported output sample format {other:?}")),
        }
        .map_err(|e| format!("{name}: {e}"))?;
        // Some backends start immediately on build; keep it paused until there is audio.
        let _ = stream.pause();
        Ok(OpenOutput { stream, name, matched })
    }
}

fn default_changed(wanted: Option<&str>, o: &OpenOutput) -> bool {
    match wanted {
        None => super::default_device(false)
            .and_then(|d| device_name(&d))
            .is_some_and(|n| n != o.name),
        Some(want) if !o.matched => find_device(false, Some(want)).is_some_and(|(_, found)| found),
        Some(_) => false,
    }
}

struct CallbackCtx {
    cons: HeapCons<f32>,
    channels: usize,
    local: u64,
    seen_flush: u32,
    consumed: Arc<AtomicU64>,
    flush_upto: Arc<AtomicU64>,
    flush_req: Arc<AtomicU32>,
    duck_cmd: Arc<AtomicU32>,
    duck: DuckEnvelope,
    shared: Arc<AudioShared>,
}

fn build_stream<T>(
    dev: &cpal::Device,
    config: cpal::StreamConfig,
    mut ctx: CallbackCtx,
    err_tx: mpsc::Sender<PlayCmd>,
) -> Result<cpal::Stream, String>
where
    T: SizedSample + FromSample<f32> + Send + 'static,
{
    dev.build_output_stream::<T, _, _>(
        config,
        move |data: &mut [T], _: &cpal::OutputCallbackInfo| {
            // Realtime: no allocation, no locks.
            let req = ctx.flush_req.load(Ordering::Acquire);
            if req != ctx.seen_flush {
                let upto = ctx.flush_upto.load(Ordering::Acquire);
                if upto > ctx.local {
                    let want = usize::try_from(upto - ctx.local).unwrap_or(usize::MAX);
                    let n = ctx.cons.skip(want.min(ctx.cons.occupied_len()));
                    ctx.local += n as u64;
                }
                ctx.seen_flush = req;
            }
            ctx.duck.command(ctx.duck_cmd.swap(DUCK_NONE, Ordering::AcqRel));
            let mut sum = 0f32;
            let mut frames = 0usize;
            for frame in data.chunks_mut(ctx.channels) {
                let v = match ctx.cons.try_pop() {
                    Some(v) => {
                        ctx.local += 1;
                        v
                    }
                    None => 0.0,
                };
                let v = v * ctx.duck.next_gain();
                sum += v * v;
                frames += 1;
                let s = T::from_sample(v);
                for out in frame.iter_mut() {
                    *out = s;
                }
            }
            ctx.consumed.store(ctx.local, Ordering::Release);
            if frames > 0 {
                ctx.shared.out_level.store(rms_to_level((sum / frames as f32).sqrt()));
            }
        },
        move |e: cpal::Error| {
            if !is_benign_stream_error(e.kind()) {
                let _ = err_tx.send(PlayCmd::StreamError(e.to_string()));
            }
        },
        None,
    )
    .map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn duck_ramps_on_device_time_and_expires_without_a_restore() {
        for rate in [16_000, 44_100, 48_000, 96_000] {
            let mut env = DuckEnvelope::new(rate);
            env.command(DUCK_ON);
            assert!((DUCK_GAIN..1.0).contains(&env.next_gain()));
            for _ in 1..rate * 13 / 1000 {
                env.next_gain();
            }
            assert_eq!(env.gain, DUCK_GAIN);
            for _ in 0..rate {
                env.next_gain();
            }
            assert!(env.gain > DUCK_GAIN && env.gain < 1.0);
            for _ in 0..rate / 15 {
                env.next_gain();
            }
            assert_eq!(env.gain, 1.0);
        }
    }

    #[test]
    fn rejected_interrupt_fades_back_but_flush_starts_fresh() {
        let mut env = DuckEnvelope::new(48_000);
        env.command(DUCK_ON);
        for _ in 0..2000 {
            env.next_gain();
        }
        env.command(DUCK_OFF);
        let gain = env.next_gain();
        assert!(gain > DUCK_GAIN && gain < 1.0);
        env.command(DUCK_ON);
        assert!(env.next_gain() < gain);
        env.command(DUCK_RESET);
        assert_eq!(env.next_gain(), 1.0);
    }
}
