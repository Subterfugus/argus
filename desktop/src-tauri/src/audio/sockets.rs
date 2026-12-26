//! WebSocket clients for core's /audio/in and /audio/out endpoints.
//!
//! Both tasks connect only while core is ready/external (port watch), read the local token fresh
//! on every attempt and reconnect with backoff (0.5 s → 5 s). A 20 ms tick runs while TTS
//! audio is queued or awaiting its `played` report. Stalled writes have a deadline.

use std::{
    collections::VecDeque,
    sync::{atomic::Ordering, Arc, Mutex},
    time::{Duration, Instant},
};

use futures_util::{stream::SplitSink, SinkExt, StreamExt};
use tokio::{
    net::TcpStream,
    sync::{mpsc, watch},
    time::{sleep, timeout},
};
use tokio_tungstenite::{tungstenite::Message, MaybeTlsStream, WebSocketStream};

use super::{playback::Playback, resample::Resampler, AudioShared};
use crate::config::read_local_token;

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

pub(super) const BACKOFF_MIN: Duration = Duration::from_millis(500);
pub(super) const BACKOFF_MAX: Duration = Duration::from_secs(5);
const DEFAULT_TTS_RATE: u32 = 24_000;
// Don't let a blocked write pin the entire task through a disconnect. One second also
// fills the 50-frame mic channel. On failure drop the socket and any queued old frames.
const WRITE_LIMIT: Duration = Duration::from_secs(1);

async fn send(sink: &mut SplitSink<Ws, Message>, message: Message) -> bool {
    matches!(timeout(WRITE_LIMIT, sink.send(message)).await, Ok(Ok(())))
}

pub enum OutCtrl {
    Stop,
}

/// Waits until core has a usable port. Returns None if the watch sender is gone (app exiting).
pub(super) async fn wait_port(rx: &mut watch::Receiver<Option<u16>>) -> Option<u16> {
    loop {
        if let Some(p) = *rx.borrow_and_update() {
            return Some(p);
        }
        rx.changed().await.ok()?;
    }
}

/// Sleeps for `dur` or until the port changes. Returns false if the app is exiting.
pub(super) async fn backoff_sleep(rx: &mut watch::Receiver<Option<u16>>, dur: Duration) -> bool {
    tokio::select! {
        _ = sleep(dur) => true,
        r = rx.changed() => r.is_ok(),
    }
}

fn encode_component(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    for b in s.bytes() {
        if b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_' | b'.' | b'~') {
            out.push(b as char);
        } else {
            out.push_str(&format!("%{b:02X}"));
        }
    }
    out
}

pub(super) async fn connect(port: u16, path: &str) -> Result<Ws, String> {
    let token = read_local_token()?;
    let url = format!("ws://127.0.0.1:{port}{path}?token={}", encode_component(&token));
    match timeout(Duration::from_secs(5), tokio_tungstenite::connect_async(url)).await {
        Ok(Ok((ws, _))) => Ok(ws),
        Ok(Err(e)) => Err(format!("{path}: {e}")),
        Err(_) => Err(format!("{path}: connect timed out")),
    }
}

// ───────────────────────────── /audio/in ─────────────────────────────

pub async fn audio_in_task(
    shared: Arc<AudioShared>,
    mut port_rx: watch::Receiver<Option<u16>>,
    mut frames: mpsc::Receiver<Vec<u8>>,
    mut ctrl: mpsc::UnboundedReceiver<String>,
    device_name: Arc<Mutex<Option<String>>>,
) {
    let mut backoff = BACKOFF_MIN;
    let mut last_err = String::new();
    loop {
        let Some(port) = wait_port(&mut port_rx).await else { return };
        let ws = match connect(port, "/audio/in").await {
            Ok(ws) => ws,
            Err(e) => {
                if e != last_err {
                    log::info!("audio/in connect failed: {e}");
                    last_err = e;
                }
                if !backoff_sleep(&mut port_rx, backoff).await {
                    return;
                }
                backoff = (backoff * 2).min(BACKOFF_MAX);
                continue;
            }
        };
        backoff = BACKOFF_MIN;
        last_err.clear();
        log::info!("audio/in connected on port {port}");
        let (mut sink, mut stream) = ws.split();

        // Drop anything that queued up while disconnected (stale PTT, old frames).
        while ctrl.try_recv().is_ok() {}
        while frames.try_recv().is_ok() {}
        let name = device_name.lock().ok().and_then(|n| n.clone());
        let hello = serde_json::json!({ "t": "mic", "device": name }).to_string();
        if !send(&mut sink, Message::text(hello)).await {
            if !backoff_sleep(&mut port_rx, BACKOFF_MIN).await {
                return;
            }
            continue;
        }
        shared.in_connected.store(true, Ordering::Relaxed);
        shared.update_status(|s| s.input = "connected");

        let exiting = loop {
            tokio::select! {
                f = frames.recv() => match f {
                    Some(bytes) => {
                        if !send(&mut sink, Message::binary(bytes)).await { break false; }
                    }
                    None => break true,
                },
                c = ctrl.recv() => match c {
                    Some(text) => {
                        if !send(&mut sink, Message::text(text)).await { break false; }
                    }
                    None => break true,
                },
                m = stream.next() => match m {
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break false,
                    Some(Ok(_)) => {}
                },
                r = port_rx.changed() => {
                    if r.is_err() { break true; }
                    if *port_rx.borrow() != Some(port) { break false; }
                }
            }
        };
        shared.in_connected.store(false, Ordering::Relaxed);
        shared.update_status(|s| s.input = "disconnected");
        let _ = timeout(WRITE_LIMIT, sink.close()).await;
        log::info!("audio/in disconnected");
        if exiting {
            return;
        }
        if !backoff_sleep(&mut port_rx, BACKOFF_MIN).await {
            return;
        }
    }
}

// ───────────────────────────── /audio/out ─────────────────────────────

struct OutState {
    // Binary frames have no id. After a local stop, discard any in-flight tail until the next begin.
    receiving: Option<String>,
    in_rate: u32,
    rs: Option<Resampler>,
    backlog: VecDeque<f32>,
    /// (utterance id, sample mark in the playback `pushed` space)
    pending: VecDeque<(String, u64)>,
    pcm: Vec<f32>,
    resampled: Vec<f32>,
    no_device_since: Option<Instant>,
}

impl OutState {
    fn new() -> Self {
        Self {
            receiving: None,
            in_rate: DEFAULT_TTS_RATE,
            rs: None,
            backlog: VecDeque::new(),
            pending: VecDeque::new(),
            pcm: Vec::with_capacity(4096),
            resampled: Vec::with_capacity(8192),
            no_device_since: None,
        }
    }

    fn busy(&self, pb: &Playback) -> bool {
        !self.backlog.is_empty() || !self.pending.is_empty() || pb.pushed() > pb.consumed()
    }

    /// An end frame only finishes reception. The ring may still be playing this id.
    fn playback_id(&self) -> Option<&str> {
        self.receiving.as_deref().or_else(|| self.pending.back().map(|(id, _)| id.as_str()))
    }

    fn resampler(&mut self, dev_rate: u32) -> &mut Resampler {
        let stale = self
            .rs
            .as_ref()
            .is_none_or(|r| r.in_rate() != self.in_rate || r.out_rate() != dev_rate);
        if stale {
            self.rs = Some(Resampler::new(self.in_rate, dev_rate));
        }
        // `stale` guarantees Some.
        self.rs.get_or_insert_with(|| Resampler::new(self.in_rate, dev_rate))
    }

    fn handle_pcm(&mut self, bytes: &[u8], pb: &Playback) {
        if self.receiving.is_none() {
            return;
        }
        pb.wake();
        self.pcm.clear();
        self.pcm.extend(
            bytes
                .chunks_exact(2)
                .map(|b| f32::from(i16::from_le_bytes([b[0], b[1]])) / 32768.0),
        );
        let dev_rate = match pb.rate() {
            0 => self.in_rate, // no device yet: keep as-is; dropped in `tick` if it never opens
            r => r,
        };
        let mut resampled = std::mem::take(&mut self.resampled);
        resampled.clear();
        let pcm = std::mem::take(&mut self.pcm);
        self.resampler(dev_rate).process(&pcm, &mut resampled);
        self.pcm = pcm;
        self.backlog.extend(resampled.iter().copied());
        self.resampled = resampled;
        self.feed(pb);
    }

    fn end(&mut self, id: String, pb: &Playback) {
        if self.receiving.as_ref() != Some(&id) {
            return;
        }
        self.receiving = None;
        if let Some(rs) = self.rs.as_mut() {
            let mut tail = Vec::new();
            rs.flush(&mut tail);
            self.backlog.extend(tail);
        }
        self.feed(pb);
        let mark = pb.pushed() + self.backlog.len() as u64;
        self.pending.push_back((id, mark));
    }

    fn stop(&mut self, pb: &Playback) {
        self.receiving = None;
        self.no_device_since = None;
        self.backlog.clear();
        self.pending.clear();
        if let Some(rs) = self.rs.as_mut() {
            rs.reset();
        }
        pb.flush();
    }

    fn feed(&mut self, pb: &Playback) {
        if pb.rate() == 0 {
            return;
        }
        while !self.backlog.is_empty() {
            let (a, _) = self.backlog.as_slices();
            let n = pb.push(a);
            let full = n < a.len();
            self.backlog.drain(..n);
            if full || n == 0 {
                break;
            }
        }
    }

    /// Feeds the ring and returns ids whose audio has fully played.
    fn tick(&mut self, pb: &Playback) -> Vec<String> {
        if pb.rate() == 0 {
            let since = *self.no_device_since.get_or_insert_with(Instant::now);
            if since.elapsed() > Duration::from_secs(1) {
                // No output device: don't stall core's turn-taking.
                self.backlog.clear();
                return self.pending.drain(..).map(|(id, _)| id).collect();
            }
            return Vec::new();
        }
        self.no_device_since = None;
        self.feed(pb);
        let consumed = pb.consumed();
        let mut done = Vec::new();
        while let Some((_, mark)) = self.pending.front() {
            if consumed >= *mark {
                if let Some((id, _)) = self.pending.pop_front() {
                    done.push(id);
                }
            } else {
                break;
            }
        }
        done
    }
}

pub async fn audio_out_task(
    shared: Arc<AudioShared>,
    mut port_rx: watch::Receiver<Option<u16>>,
    pb: Arc<Playback>,
    mut ctrl: mpsc::UnboundedReceiver<OutCtrl>,
) {
    let mut backoff = BACKOFF_MIN;
    let mut last_err = String::new();
    let mut st = OutState::new();
    loop {
        let Some(port) = wait_port(&mut port_rx).await else { return };
        let ws = match connect(port, "/audio/out").await {
            Ok(ws) => ws,
            Err(e) => {
                if e != last_err {
                    log::info!("audio/out connect failed: {e}");
                    last_err = e;
                }
                if !backoff_sleep(&mut port_rx, backoff).await {
                    return;
                }
                backoff = (backoff * 2).min(BACKOFF_MAX);
                continue;
            }
        };
        backoff = BACKOFF_MIN;
        last_err.clear();
        log::info!("audio/out connected on port {port}");
        shared.update_status(|s| s.out = "connected");
        let (mut sink, mut stream) = ws.split();

        let exiting = 'connected: loop {
            let busy = st.busy(&pb);
            tokio::select! {
                m = stream.next() => match m {
                    Some(Ok(Message::Binary(bytes))) => st.handle_pcm(&bytes, &pb),
                    Some(Ok(Message::Text(text))) => handle_text(&text, &mut st, &pb, &shared),
                    Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break false,
                    Some(Ok(_)) => {}
                },
                c = ctrl.recv() => match c {
                    Some(OutCtrl::Stop) => st.stop(&pb),
                    None => break true,
                },
                _ = sleep(Duration::from_millis(20)), if busy => {
                    for id in st.tick(&pb) {
                        if st.playback_id().is_none() {
                            pb.reset_duck();
                        }
                        let msg = serde_json::json!({ "t": "played", "id": id }).to_string();
                        if !send(&mut sink, Message::text(msg)).await { break 'connected false; }
                    }
                },
                r = port_rx.changed() => {
                    if r.is_err() { break true; }
                    if *port_rx.borrow() != Some(port) { break false; }
                }
            }
            shared.set_out_active(st.busy(&pb));
        };
        st.stop(&pb);
        shared.set_out_active(false);
        shared.update_status(|s| s.out = "disconnected");
        let _ = timeout(WRITE_LIMIT, sink.close()).await;
        log::info!("audio/out disconnected");
        if exiting {
            return;
        }
        if !backoff_sleep(&mut port_rx, BACKOFF_MIN).await {
            return;
        }
    }
}

fn handle_text(text: &str, st: &mut OutState, pb: &Playback, shared: &Arc<AudioShared>) {
    let Ok(v) = serde_json::from_str::<serde_json::Value>(text) else {
        log::debug!("audio/out: ignoring non-JSON text frame");
        return;
    };
    let str_field = |k: &str| v.get(k).and_then(|x| x.as_str()).map(str::to_string);
    match v.get("t").and_then(|t| t.as_str()) {
        Some("begin") => {
            pb.reset_duck();
            st.receiving = str_field("id");
            let rate = v
                .get("sampleRate")
                .and_then(|r| r.as_u64())
                .and_then(|r| u32::try_from(r).ok())
                .filter(|r| (4_000..=192_000).contains(r))
                .unwrap_or(DEFAULT_TTS_RATE);
            if rate != st.in_rate {
                st.in_rate = rate;
                st.rs = None;
            }
            pb.wake();
            shared.set_out_active(true);
        }
        Some("end") => {
            let id = str_field("id").unwrap_or_default();
            st.end(id, pb);
        }
        Some("duck") => {
            if let (Some(id), Some(on)) = (v["id"].as_str(), v["on"].as_bool()) {
                if st.playback_id() == Some(id) {
                    pb.duck(on);
                }
            }
        }
        Some("stop") => st.stop(pb),
        Some("overlay") => {
            let reason = str_field("reason").unwrap_or_else(|| "notify".to_string());
            let app = shared.app.clone();
            crate::windows::show_overlay_passive(&app, &reason);
        }
        Some("toast") => {
            let title = str_field("title").unwrap_or_else(|| "Argus".to_string());
            let body = str_field("body").unwrap_or_default();
            crate::notify(&shared.app, &title, &body);
        }
        other => log::debug!("audio/out: unknown message type {other:?}"),
    }
}

#[cfg(test)]
mod tests {
    use super::OutState;

    #[test]
    fn duck_follows_the_latest_begin_until_played() {
        let mut st = OutState::new();
        assert_eq!(st.playback_id(), None);
        st.pending.push_back(("earcon".into(), 2));
        st.receiving = Some("speech".into());
        assert_eq!(st.playback_id(), Some("speech"));
        st.receiving = None;
        st.pending.push_back(("speech".into(), 10));
        assert_eq!(st.playback_id(), Some("speech"));
        st.pending.clear();
        assert_eq!(st.playback_id(), None);
    }
}
