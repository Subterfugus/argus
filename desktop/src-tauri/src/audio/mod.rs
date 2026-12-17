//! Native audio: mic capture → core (/audio/in), core TTS (/audio/out) → speakers, level meters, and the
//! call audio bridge for calls Argus talks on (/audio/call, callbridge.rs).

pub mod callbridge;
pub mod capture;
pub mod playback;
pub mod resample;
pub mod sockets;

use std::{
    collections::HashSet,
    sync::{
        atomic::{AtomicBool, AtomicU32, AtomicU64, Ordering},
        Arc, Mutex,
    },
    time::Duration,
};

use cpal::traits::{DeviceTrait, HostTrait};
use serde::Serialize;
use tauri::{AppHandle, Emitter};
use tokio::sync::{mpsc, watch, Notify};
use crate::config::InputFallback;

/// Atomic f32 (bit-cast through a u32).
#[derive(Default)]
pub struct AtomicF32(AtomicU32);

impl AtomicF32 {
    pub fn load(&self) -> f32 {
        f32::from_bits(self.0.load(Ordering::Relaxed))
    }
    pub fn store(&self, v: f32) {
        self.0.store(v.to_bits(), Ordering::Relaxed)
    }
}

/// Maps an RMS amplitude (0..1 full scale) to a perceptual 0..1 level: -60 dBFS → 0, -6 dBFS → 1.
pub fn rms_to_level(rms: f32) -> f32 {
    if rms <= 1e-6 {
        return 0.0;
    }
    let db = 20.0 * rms.log10();
    ((db + 60.0) / 54.0).clamp(0.0, 1.0)
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AudioStatus {
    #[serde(rename = "in")]
    pub input: &'static str,
    pub out: &'static str,
    pub input_device: Option<String>,
    pub input_fallback: InputFallback,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub name: String,
    pub is_default: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct DeviceList {
    pub inputs: Vec<DeviceInfo>,
    pub outputs: Vec<DeviceInfo>,
}

/// State shared between the audio threads, the socket tasks and the Tauri commands.
pub struct AudioShared {
    pub app: AppHandle,
    pub mic_level: AtomicF32,
    pub out_level: AtomicF32,
    pub in_connected: AtomicBool,
    pub dropped_frames: AtomicU64,
    /// True while TTS audio is queued or playing (drives the level stream).
    pub out_active: AtomicBool,
    pub level_subs: Mutex<HashSet<String>>,
    pub level_notify: Notify,
    status: Mutex<AudioStatus>,
}

impl AudioShared {
    pub fn status(&self) -> AudioStatus {
        self.status.lock().map(|s| s.clone()).unwrap_or(AudioStatus {
            input: "disconnected",
            out: "disconnected",
            input_device: None,
            input_fallback: InputFallback::Auto,
            error: None,
        })
    }

    /// Mutates the status and emits `audio-status` if anything changed.
    pub fn update_status(&self, f: impl FnOnce(&mut AudioStatus)) {
        let snapshot = {
            let Ok(mut s) = self.status.lock() else { return };
            let before = s.clone();
            f(&mut s);
            if *s == before {
                return;
            }
            s.clone()
        };
        if let Err(e) = self.app.emit("audio-status", &snapshot) {
            log::warn!("emit audio-status failed: {e}");
        }
    }

    pub fn set_out_active(&self, active: bool) {
        if self.out_active.swap(active, Ordering::Relaxed) != active && active {
            self.level_notify.notify_one();
        }
    }
}

/// Owner of the whole audio subsystem (managed as Tauri state).
pub struct AudioSystem {
    pub shared: Arc<AudioShared>,
    capture: capture::CaptureHandle,
    playback: Arc<playback::Playback>,
    /// Text frames to send on /audio/in (ptt, cancel, mic info).
    in_ctrl: mpsc::UnboundedSender<String>,
    /// Requests for the /audio/out task (stop).
    out_ctrl: mpsc::UnboundedSender<sockets::OutCtrl>,
}

impl AudioSystem {
    pub fn start(
        app: AppHandle,
        port_rx: watch::Receiver<Option<u16>>,
        input_device: Option<String>,
        input_fallback: InputFallback,
        output_device: Option<String>,
    ) -> Self {
        let shared = Arc::new(AudioShared {
            app,
            mic_level: AtomicF32::default(),
            out_level: AtomicF32::default(),
            in_connected: AtomicBool::new(false),
            dropped_frames: AtomicU64::new(0),
            out_active: AtomicBool::new(false),
            level_subs: Mutex::new(HashSet::new()),
            level_notify: Notify::new(),
            status: Mutex::new(AudioStatus {
                input: "disconnected",
                out: "disconnected",
                input_device: None,
                input_fallback,
                error: None,
            }),
        });

        let (frame_tx, frame_rx) = mpsc::channel::<Vec<u8>>(50);
        let (in_ctrl, in_ctrl_rx) = mpsc::unbounded_channel::<String>();
        let (out_ctrl, out_ctrl_rx) = mpsc::unbounded_channel::<sockets::OutCtrl>();

        let capture = capture::start(shared.clone(), input_device, frame_tx, in_ctrl.clone());
        let playback = playback::Playback::start(shared.clone(), output_device);

        tauri::async_runtime::spawn(sockets::audio_in_task(
            shared.clone(),
            port_rx.clone(),
            frame_rx,
            in_ctrl_rx,
            capture.device_name.clone(),
        ));
        // Calls Argus talks on (idle until core starts one).
        tauri::async_runtime::spawn(callbridge::call_bridge_task(port_rx.clone()));
        tauri::async_runtime::spawn(sockets::audio_out_task(
            shared.clone(),
            port_rx,
            playback.clone(),
            out_ctrl_rx,
        ));
        tauri::async_runtime::spawn(level_task(shared.clone()));

        Self {
            shared,
            capture,
            playback,
            in_ctrl,
            out_ctrl,
        }
    }

    pub fn send_in_text(&self, text: String) {
        let _ = self.in_ctrl.send(text);
    }

    pub fn ptt(&self, down: bool) {
        self.send_in_text(serde_json::json!({ "t": "ptt", "down": down }).to_string());
    }

    /// Esc in the overlay: tell core and stop local playback immediately.
    pub fn cancel(&self) {
        self.send_in_text(r#"{"t":"cancel"}"#.to_string());
        let _ = self.out_ctrl.send(sockets::OutCtrl::Stop);
        self.playback.flush();
    }

    pub fn set_devices(&self, input: Option<String>, output: Option<String>) {
        self.capture.set_device(input);
        self.playback.set_device(output);
    }

    pub fn set_input_fallback(&self, fallback: InputFallback) {
        self.shared.update_status(|s| s.input_fallback = fallback);
        self.capture.fallback_changed();
    }

    pub fn set_level_subscription(&self, label: &str, enabled: bool) {
        if let Ok(mut subs) = self.shared.level_subs.lock() {
            if enabled {
                subs.insert(label.to_string());
            } else {
                subs.remove(label);
            }
        }
        if enabled {
            self.shared.level_notify.notify_one();
        }
    }

    pub fn shutdown(&self) {
        self.capture.shutdown();
        self.playback.shutdown();
    }
}

#[derive(Clone, Serialize)]
struct LevelPayload {
    mic: f32,
    out: f32,
}

/// Emits `audio-level` at ~30 Hz while someone subscribed or TTS is playing; sleeps otherwise.
async fn level_task(shared: Arc<AudioShared>) {
    let active = |s: &AudioShared| {
        s.out_active.load(Ordering::Relaxed)
            || s.level_subs.lock().map(|l| !l.is_empty()).unwrap_or(false)
    };
    loop {
        if !active(&shared) {
            let notified = shared.level_notify.notified();
            tokio::pin!(notified);
            notified.as_mut().enable();
            if !active(&shared) {
                notified.await;
            }
            continue;
        }
        let mut ticker = tokio::time::interval(Duration::from_millis(33));
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        while active(&shared) {
            ticker.tick().await;
            let payload = LevelPayload {
                mic: shared.mic_level.load(),
                out: if shared.out_active.load(Ordering::Relaxed) {
                    shared.out_level.load()
                } else {
                    0.0
                },
            };
            let _ = shared.app.emit("audio-level", payload);
        }
        // Let the UI settle to silence.
        let _ = shared.app.emit("audio-level", LevelPayload { mic: 0.0, out: 0.0 });
    }
}

/// Enumerates devices (blocking; call off the main thread).
pub fn list_devices() -> DeviceList {
    let host = cpal::default_host();
    let default_in = host.default_input_device().and_then(|d| device_name(&d));
    let default_out = host.default_output_device().and_then(|d| device_name(&d));
    let mut list = DeviceList {
        inputs: Vec::new(),
        outputs: Vec::new(),
    };
    if let Ok(devs) = host.input_devices() {
        for d in devs {
            if let Some(name) = device_name(&d) {
                let is_default = default_in.as_deref() == Some(name.as_str());
                list.inputs.push(DeviceInfo { name, is_default });
            }
        }
    }
    if let Ok(devs) = host.output_devices() {
        for d in devs {
            if let Some(name) = device_name(&d) {
                let is_default = default_out.as_deref() == Some(name.as_str());
                list.outputs.push(DeviceInfo { name, is_default });
            }
        }
    }
    list
}

pub fn device_name(d: &cpal::Device) -> Option<String> {
    d.description().ok().map(|desc| desc.name().to_string())
}

/// Finds a device by name (input or output), falling back to the default device.
/// Returns the device and whether it was the requested one.
pub fn find_device(input: bool, wanted: Option<&str>) -> Option<(cpal::Device, bool)> {
    if let Some(d) = wanted.and_then(|name| named_device(input, name)) {
        return Some((d, true));
    }
    let d = default_device(input)?;
    Some((d, wanted.is_none()))
}

/// Exact lookup only. A mic set to wait must never open the default device on a miss.
fn named_device(input: bool, name: &str) -> Option<cpal::Device> {
    let host = cpal::default_host();
    let devices = if input { host.input_devices() } else { host.output_devices() };
    devices.ok()?.find(|d| device_name(d).as_deref() == Some(name))
}

/// VB-Audio's call cable (and its A/B and Hi-Fi variants). Calls open it by name; Argus's own voice never follows
/// the system default onto it, since nothing is heard there (2026-12-03: with the Yeti unplugged, Windows made
/// "CABLE Output" the default mic and Argus listened to the cable for a week).
pub fn is_cable_name(name: &str) -> bool {
    let n = name.to_lowercase();
    let cable_end = |rest: &str| rest.starts_with(" input") || rest.starts_with(" output");
    (n.starts_with("cable") && {
        let rest = n.trim_start_matches("cable");
        let rest = if rest.starts_with('-') { rest.get(2..).unwrap_or("") } else { rest };
        cable_end(rest)
    }) || n.contains("vb-audio virtual cable")
        || n.contains("vb-audio cable")
        || n.contains("hi-fi cable")
}

/// A capture endpoint that records what the PC plays (Stereo Mix and the like): following the default off the cable
/// onto one of these, Argus's voice would hear itself and everything the PC plays, so it's never picked that way.
pub fn is_loopback_name(name: &str) -> bool {
    let n = name.to_lowercase();
    ["stereo mix", "what u hear", "wave out mix", "loopback"].iter().any(|w| n.contains(w))
}

/// The device Argus's voice uses when it follows the system default: the default, unless that is the call cable
/// and a real device exists (then the first real one; for a mic never a loopback like Stereo Mix). The cable only
/// when there is nothing else.
pub fn default_device(input: bool) -> Option<cpal::Device> {
    let host = cpal::default_host();
    let def = if input {
        host.default_input_device()
    } else {
        host.default_output_device()
    };
    if !def.as_ref().and_then(device_name).is_some_and(|n| is_cable_name(&n)) {
        return def;
    }
    let devices = if input { host.input_devices() } else { host.output_devices() };
    if let Ok(mut devs) = devices {
        if let Some(d) = devs.find(|d| device_name(d).is_some_and(|n| !is_cable_name(&n) && !(input && is_loopback_name(&n)))) {
            return Some(d);
        }
    }
    def
}

#[cfg(test)]
mod cable_tests {
    use super::{is_cable_name, is_loopback_name};

    #[test]
    fn loopback_names() {
        assert!(is_loopback_name("Stereo Mix (Realtek(R) Audio)"));
        assert!(!is_loopback_name("Microphone (Yeti Stereo Microphone)"));
        assert!(!is_loopback_name("Microphone Array (Realtek(R) Audio)"));
    }

    #[test]
    fn cable_names() {
        for n in [
            "CABLE Input (VB-Audio Virtual Cable)",
            "CABLE Output (VB-Audio Virtual Cable)",
            "CABLE-A Input (VB-Audio Cable A)",
            "Hi-Fi Cable Output (VB-Audio Hi-Fi Cable)",
        ] {
            assert!(is_cable_name(n), "{n}");
        }
        for n in [
            "C27G4 (NVIDIA High Definition Audio)",
            "Microphone (Yeti Stereo Microphone)",
            "Headphones (SteelSeries Sonar - Gaming)",
            "Cable Modem Speaker",
        ] {
            assert!(!is_cable_name(n), "{n}");
        }
    }
}

/// Errors from a cpal stream that do not require rebuilding it.
pub fn is_benign_stream_error(kind: cpal::ErrorKind) -> bool {
    matches!(
        kind,
        cpal::ErrorKind::Xrun | cpal::ErrorKind::RealtimeDenied | cpal::ErrorKind::DeviceChanged
    )
}
