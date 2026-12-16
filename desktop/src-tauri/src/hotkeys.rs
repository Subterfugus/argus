//! Global hotkeys: overlay toggle (press) and push-to-talk (hold).

use std::{
    str::FromStr,
    sync::{
        atomic::{AtomicBool, Ordering},
        Mutex,
    },
};

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutEvent, ShortcutState};

use crate::{audio::AudioSystem, windows};

#[derive(Default)]
pub struct Hotkeys {
    overlay: Mutex<Option<Shortcut>>,
    ptt: Mutex<Option<Shortcut>>,
    ptt_down: AtomicBool,
    suspended: AtomicBool,
}

fn escape_shortcut() -> Shortcut {
    Shortcut::new(None, Code::Escape)
}

/// Claims Esc while the overlay is on screen, so Esc always closes it: the webview doesn't reliably
/// get keyboard focus when the frameless overlay is activated, and an overlay shown passively (voice,
/// phone, reminders) isn't the active window at all. Released as soon as the overlay hides, so other
/// apps get their Esc back.
pub fn overlay_escape(app: &AppHandle, on: bool) {
    let Some(hk) = app.try_state::<Hotkeys>() else { return };
    // Focus, hide and shortcut configuration all run on the main thread.
    let gs = app.global_shortcut();
    let sc = escape_shortcut();
    let on = on && !hk.suspended.load(Ordering::SeqCst);
    if gs.is_registered(sc) == on {
        return;
    }
    let res = if on { gs.register(sc) } else { gs.unregister(sc) };
    if let Err(e) = res {
        log::warn!("overlay Esc {}: {e}", if on { "register" } else { "unregister" });
    }
}

/// Ctrl+Alt+End: stops computer use. Claimed only while Argus is using the screen (core's `STOP_KEY`; core
/// refuses to press it itself, so only the user can).
fn computer_stop_shortcut() -> Shortcut {
    Shortcut::new(Some(Modifiers::CONTROL | Modifiers::ALT), Code::End)
}

/// Claims or releases the computer-use stop key. Not affected by `suspended` (recording a new hotkey): the
/// way to stop Argus must keep working whatever else is going on.
pub fn computer_stop_key(app: &AppHandle, on: bool) {
    let gs = app.global_shortcut();
    let sc = computer_stop_shortcut();
    if gs.is_registered(sc) == on {
        return;
    }
    let res = if on { gs.register(sc) } else { gs.unregister(sc) };
    if let Err(e) = res {
        log::warn!("computer-use stop key {}: {e}", if on { "register" } else { "unregister" });
    }
}

/// Asks core to stop computer use: the overlay (always loaded and connected to core) sends `computer.stop`.
pub fn computer_stop(app: &AppHandle) {
    let _ = app.emit_to(windows::OVERLAY, "computer-stop", ());
}

#[derive(Clone, Serialize)]
struct PttPayload {
    down: bool,
}

#[derive(Clone, Serialize)]
struct OverlayShown {
    reason: &'static str,
    focus: bool,
}

pub fn parse(accel: &str) -> Result<Shortcut, String> {
    let trimmed = accel.trim();
    if trimmed.is_empty() {
        return Err("Hotkey is empty".to_string());
    }
    let shortcut = Shortcut::from_str(trimmed).map_err(|e| format!("Invalid hotkey \"{trimmed}\": {e}"))?;
    if shortcut.id() == escape_shortcut().id() {
        return Err("Escape is reserved for dismissing the overlay".to_string());
    }
    if shortcut.id() == computer_stop_shortcut().id() {
        return Err("Ctrl+Alt+End is reserved for stopping Argus while it uses your screen".to_string());
    }
    Ok(shortcut)
}

/// Global handler installed on the plugin builder.
pub fn handle(app: &AppHandle, shortcut: &Shortcut, event: ShortcutEvent) {
    let hk = app.state::<Hotkeys>();
    let id = shortcut.id();
    let is = |m: &Mutex<Option<Shortcut>>| m.lock().ok().and_then(|s| *s).is_some_and(|s| s.id() == id);

    if id == computer_stop_shortcut().id() {
        if event.state == ShortcutState::Pressed {
            computer_stop(app);
        }
    } else if id == escape_shortcut().id() {
        if event.state == ShortcutState::Pressed {
            if hk.suspended.load(Ordering::SeqCst) || !windows::overlay_is_visible(app) {
                // Focus can change before a queued shortcut event is dispatched.
                overlay_escape(app, false);
            } else {
                let _ = app.emit_to(windows::OVERLAY, "overlay-escape", ());
            }
        }
    } else if is(&hk.overlay) {
        if event.state == ShortcutState::Pressed && windows::toggle_overlay(app) {
            let _ = app.emit(
                "overlay-shown",
                OverlayShown {
                    reason: "hotkey",
                    focus: true,
                },
            );
        }
    } else if is(&hk.ptt) {
        match event.state {
            ShortcutState::Pressed => {
                // Ignore key-repeat presses while held.
                if !hk.ptt_down.swap(true, Ordering::SeqCst) {
                    ptt(app, true, true);
                }
            }
            ShortcutState::Released => {
                if hk.ptt_down.swap(false, Ordering::SeqCst) {
                    ptt(app, false, false);
                }
            }
        }
    }
}

/// Push-to-talk state change (hotkey or on-screen button).
pub fn ptt(app: &AppHandle, down: bool, show_overlay: bool) {
    if let Some(audio) = app.try_state::<AudioSystem>() {
        audio.ptt(down);
    }
    let _ = app.emit("ptt", PttPayload { down });
    if down && show_overlay {
        windows::show_overlay(app, false, Some("ptt"));
    }
}

/// Unregisters both hotkeys (while recording a new one) and releases a held push-to-talk.
fn unregister_current(app: &AppHandle, hk: &Hotkeys) {
    let gs = app.global_shortcut();
    for slot in [&hk.overlay, &hk.ptt] {
        if let Some(s) = slot.lock().ok().and_then(|g| *g) {
            if gs.is_registered(s) {
                if let Err(e) = gs.unregister(s) {
                    log::warn!("unregister {s:?} failed: {e}");
                }
            }
        }
    }
    if hk.ptt_down.swap(false, Ordering::SeqCst) {
        ptt(app, false, false);
    }
}

/// Which hotkey a key belongs to.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Slot {
    Overlay,
    Ptt,
}

const SLOTS: [Slot; 2] = [Slot::Overlay, Slot::Ptt];

impl Slot {
    fn label(self) -> &'static str {
        match self {
            Slot::Overlay => "the overlay",
            Slot::Ptt => "push-to-talk",
        }
    }
}

/// The few global-shortcut calls the replace logic needs, so it can be tested without an app.
trait Registrar<K> {
    fn is_registered(&self, key: K) -> bool;
    fn register(&mut self, key: K) -> Result<(), String>;
    fn unregister(&mut self, key: K);
}

struct Global<'a>(&'a AppHandle);

impl Registrar<Shortcut> for Global<'_> {
    fn is_registered(&self, key: Shortcut) -> bool {
        self.0.global_shortcut().is_registered(key)
    }
    fn register(&mut self, key: Shortcut) -> Result<(), String> {
        self.0.global_shortcut().register(key).map_err(|e| e.to_string())
    }
    fn unregister(&mut self, key: Shortcut) {
        if let Err(e) = self.0.global_shortcut().unregister(key) {
            log::warn!("unregister {key:?} failed: {e}");
        }
    }
}

/// Registers each key on its own (skipping ones already held), so one taken key can't take the
/// other down with it. Returns the keys that failed.
fn register_each<K: Copy, R: Registrar<K>>(r: &mut R, keys: [Option<K>; 2]) -> Vec<(Slot, String)> {
    let mut failed = Vec::new();
    for (slot, key) in SLOTS.into_iter().zip(keys) {
        let Some(key) = key else { continue };
        if r.is_registered(key) {
            continue;
        }
        if let Err(e) = r.register(key) {
            failed.push((slot, e));
        }
    }
    failed
}

/// Result of replacing the hotkeys: what the slots hold now, and the new keys that couldn't be had
/// (empty = accepted).
#[derive(Debug, PartialEq)]
struct Outcome<K> {
    keys: [Option<K>; 2],
    failed: Vec<(Slot, String)>,
}

/// Swaps `old` for `new`. All or nothing: if either new key is taken, both slots keep their old keys,
/// each re-registered on its own. While suspended (a shortcut is being recorded, so Argus holds none
/// of its keys) the new keys are only tried and released again; `suspend(false)` registers them.
fn replace<K: Copy + PartialEq, R: Registrar<K>>(r: &mut R, suspended: bool, old: [Option<K>; 2], new: [K; 2]) -> Outcome<K> {
    if suspended {
        let mut failed = Vec::new();
        for (slot, key) in SLOTS.into_iter().zip(new) {
            match r.register(key) {
                Ok(()) => r.unregister(key),
                Err(e) => failed.push((slot, e)),
            }
        }
        let keys = if failed.is_empty() { new.map(Some) } else { old };
        return Outcome { keys, failed };
    }
    for key in old.into_iter().flatten() {
        if r.is_registered(key) {
            r.unregister(key);
        }
    }
    let failed = register_each(r, new.map(Some));
    if failed.is_empty() {
        return Outcome { keys: new.map(Some), failed };
    }
    for key in new {
        if !old.contains(&Some(key)) && r.is_registered(key) {
            r.unregister(key);
        }
    }
    for (slot, e) in register_each(r, old) {
        log::warn!("restoring the {} hotkey failed: {e}", slot.label());
    }
    Outcome { keys: old, failed }
}

/// Registers hotkeys at startup, each on its own. Failures are logged, the app keeps running.
pub fn init(app: &AppHandle, overlay: &str, ptt_accel: &str) {
    let hk = app.state::<Hotkeys>();
    let gs = app.global_shortcut();
    let set = |slot: &Mutex<Option<Shortcut>>, accel: &str, what: &str| match parse(accel) {
        Ok(sc) => {
            if let Ok(mut g) = slot.lock() {
                *g = Some(sc);
            }
            if let Err(e) = gs.register(sc) {
                log::warn!("could not register {what} hotkey {accel}: {e}");
            }
        }
        Err(e) => log::warn!("{what} hotkey: {e}"),
    };
    set(&hk.overlay, overlay, "overlay");
    set(&hk.ptt, ptt_accel, "push-to-talk");
}

/// Replaces both hotkeys. If a new key is taken (another app owns it), nothing changes: the previous
/// keys stay (each registered on its own) and the error names the key that couldn't be had. This also
/// holds while hotkeys are suspended for recording, so Settings never saves a shortcut that won't work.
pub fn set(app: &AppHandle, overlay: &str, ptt_accel: &str) -> Result<(), String> {
    let new_overlay = parse(overlay)?;
    let new_ptt = parse(ptt_accel)?;
    if new_overlay.id() == new_ptt.id() {
        return Err("The overlay and push-to-talk hotkeys must be different".to_string());
    }
    let hk = app.state::<Hotkeys>();
    let old = [hk.overlay.lock().ok().and_then(|g| *g), hk.ptt.lock().ok().and_then(|g| *g)];
    let suspended = hk.suspended.load(Ordering::SeqCst);
    if !suspended && hk.ptt_down.swap(false, Ordering::SeqCst) {
        ptt(app, false, false);
    }
    let out = replace(&mut Global(app), suspended, old, [new_overlay, new_ptt]);
    if let Ok(mut g) = hk.overlay.lock() {
        *g = out.keys[0];
    }
    if let Ok(mut g) = hk.ptt.lock() {
        *g = out.keys[1];
    }
    if out.failed.is_empty() {
        return Ok(());
    }
    let accels = [overlay.trim(), ptt_accel.trim()];
    let msg = out
        .failed
        .iter()
        .map(|(slot, e)| {
            log::warn!("could not register the {} hotkey: {e}", slot.label());
            let accel = accels[if *slot == Slot::Overlay { 0 } else { 1 }];
            format!("{accel} couldn't be claimed for {}", slot.label())
        })
        .collect::<Vec<_>>()
        .join("; ");
    Err(msg)
}

/// The hotkeys Argus doesn't hold right now (another app had the key when Argus tried, or the saved key
/// isn't valid), as their key names. Settings warns about these and the app stops advertising them. Empty
/// while a new key is being recorded: they are released on purpose then.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct HotkeyStatus {
    pub overlay: Option<String>,
    pub ptt: Option<String>,
}

pub fn status(app: &AppHandle, accels: [&str; 2]) -> HotkeyStatus {
    let hk = app.state::<Hotkeys>();
    if hk.suspended.load(Ordering::SeqCst) {
        return HotkeyStatus::default();
    }
    let gs = app.global_shortcut();
    let missing = |slot: &Mutex<Option<Shortcut>>, accel: &str| match slot.lock().ok().and_then(|g| *g) {
        Some(s) if gs.is_registered(s) => None,
        _ => Some(accel.trim().to_string()),
    };
    HotkeyStatus { overlay: missing(&hk.overlay, accels[0]), ptt: missing(&hk.ptt, accels[1]) }
}

/// Unregisters everything while the UI records a new hotkey; re-registers on `false`.
pub fn suspend(app: &AppHandle, suspended: bool) {
    let hk = app.state::<Hotkeys>();
    let was = hk.suspended.swap(suspended, Ordering::SeqCst);
    if was == suspended {
        return;
    }
    if suspended {
        overlay_escape(app, false);
        unregister_current(app, &hk);
    } else {
        let gs = app.global_shortcut();
        for slot in [&hk.overlay, &hk.ptt] {
            if let Some(s) = slot.lock().ok().and_then(|g| *g) {
                if !gs.is_registered(s) {
                    if let Err(e) = gs.register(s) {
                        log::warn!("re-register {s:?} failed: {e}");
                    }
                }
            }
        }
        overlay_escape(app, windows::overlay_is_visible(app));
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::HashSet;

    /// Keys are plain numbers; `taken` are held by other apps.
    #[derive(Default)]
    struct Fake {
        taken: HashSet<u32>,
        ours: HashSet<u32>,
    }

    impl Registrar<u32> for Fake {
        fn is_registered(&self, key: u32) -> bool {
            self.ours.contains(&key)
        }
        fn register(&mut self, key: u32) -> Result<(), String> {
            if self.taken.contains(&key) || !self.ours.insert(key) {
                return Err(format!("{key} already registered"));
            }
            Ok(())
        }
        fn unregister(&mut self, key: u32) {
            self.ours.remove(&key);
        }
    }

    fn fake(taken: &[u32], ours: &[u32]) -> Fake {
        Fake {
            taken: taken.iter().copied().collect(),
            ours: ours.iter().copied().collect(),
        }
    }

    fn slots(out: &Outcome<u32>) -> Vec<Slot> {
        out.failed.iter().map(|(s, _)| *s).collect()
    }

    #[test]
    fn free_keys_replace_the_old_ones() {
        let mut r = fake(&[], &[1, 2]);
        let out = replace(&mut r, false, [Some(1), Some(2)], [3, 4]);
        assert_eq!(out.keys, [Some(3), Some(4)]);
        assert!(out.failed.is_empty());
        assert_eq!(r.ours, HashSet::from([3, 4]));
    }

    #[test]
    fn swapping_the_two_keys_works() {
        let mut r = fake(&[], &[1, 2]);
        let out = replace(&mut r, false, [Some(1), Some(2)], [2, 1]);
        assert_eq!(out.keys, [Some(2), Some(1)]);
        assert!(out.failed.is_empty());
        assert_eq!(r.ours, HashSet::from([1, 2]));
    }

    #[test]
    fn taken_push_to_talk_keeps_the_overlay_key() {
        // Startup with a push-to-talk key another app owns: only the overlay key is ours. Setting the
        // same pair again must not lose the overlay key.
        let mut r = fake(&[2], &[1]);
        let out = replace(&mut r, false, [Some(1), Some(2)], [1, 2]);
        assert_eq!(slots(&out), vec![Slot::Ptt]);
        assert_eq!(out.keys, [Some(1), Some(2)]);
        assert_eq!(r.ours, HashSet::from([1]));
    }

    #[test]
    fn taken_new_key_restores_both_old_keys() {
        let mut r = fake(&[4], &[1, 2]);
        let out = replace(&mut r, false, [Some(1), Some(2)], [3, 4]);
        assert_eq!(slots(&out), vec![Slot::Ptt]);
        assert_eq!(out.keys, [Some(1), Some(2)]);
        assert_eq!(r.ours, HashSet::from([1, 2]));
    }

    #[test]
    fn each_taken_key_is_reported() {
        let mut r = fake(&[3, 4], &[1, 2]);
        let out = replace(&mut r, false, [Some(1), Some(2)], [3, 4]);
        assert_eq!(slots(&out), vec![Slot::Overlay, Slot::Ptt]);
        assert_eq!(r.ours, HashSet::from([1, 2]));
    }

    #[test]
    fn changing_one_key_to_a_taken_one_keeps_the_other() {
        let mut r = fake(&[5], &[1, 2]);
        let out = replace(&mut r, false, [Some(1), Some(2)], [1, 5]);
        assert_eq!(slots(&out), vec![Slot::Ptt]);
        assert_eq!(out.keys, [Some(1), Some(2)]);
        assert_eq!(r.ours, HashSet::from([1, 2]));
    }

    #[test]
    fn while_recording_a_taken_key_is_reported_and_not_kept() {
        // Suspended: Argus holds none of its keys.
        let mut r = fake(&[4], &[]);
        let out = replace(&mut r, true, [Some(1), Some(2)], [1, 4]);
        assert_eq!(slots(&out), vec![Slot::Ptt]);
        assert_eq!(out.keys, [Some(1), Some(2)]);
        assert!(r.ours.is_empty());
    }

    #[test]
    fn while_recording_a_free_key_is_accepted_but_not_held() {
        let mut r = fake(&[], &[]);
        let out = replace(&mut r, true, [Some(1), Some(2)], [1, 3]);
        assert!(out.failed.is_empty());
        assert_eq!(out.keys, [Some(1), Some(3)]);
        assert!(r.ours.is_empty());
    }
}
