//! Overlay, dashboard and agent wall window management.

use std::{
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

use serde::Serialize;
use crate::config::{ConfigStore, WindowPlace};
use tauri::{
    window::Color, AppHandle, Emitter, LogicalSize, Manager, PhysicalPosition, PhysicalSize, WebviewUrl,
    WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

pub const OVERLAY: &str = "overlay";
pub const DASHBOARD: &str = "dashboard";
/// The agent wall (agentwall.html): its own page, fullscreen, created on demand and destroyed on close.
pub const AGENT_WALL: &str = "agentwall";

const OVERLAY_WIDTH: f64 = 688.0;
const OVERLAY_INITIAL_HEIGHT: f64 = 220.0;
const OVERLAY_TOP_OFFSET: f64 = 72.0;
const OVERLAY_MIN_H: f64 = 120.0;
const OVERLAY_MAX_H: f64 = 900.0;
const BLUR_GRACE: Duration = Duration::from_millis(300);

#[derive(Default)]
pub struct OverlayState {
    shown_at: Mutex<Option<Instant>>,
    /// Set when the overlay was shown with SW_SHOWNOACTIVATE behind tao's back; tao then still
    /// believes it is hidden, so focusing must go through Win32 directly.
    shown_passively: AtomicBool,
    /// The overlay's webview memory target is LOW (set while it's hidden; see `native::set_memory_low`).
    memory_low: AtomicBool,
}

/// How long the overlay keeps its normal memory target after start: its page loads and settles first.
const OVERLAY_LOW_AFTER_START: Duration = Duration::from_secs(20);

/// Sets the overlay's memory target, only when it changes.
fn overlay_memory(app: &AppHandle, win: &WebviewWindow, low: bool) {
    if app.state::<OverlayState>().memory_low.swap(low, Ordering::Relaxed) != low {
        native::set_memory_low(win.as_ref(), low);
    }
}

#[derive(Clone, Serialize)]
struct OverlayShown<'a> {
    reason: &'a str,
    focus: bool,
}

pub fn create_overlay(app: &AppHandle) -> tauri::Result<WebviewWindow> {
    let win = WebviewWindowBuilder::new(app, OVERLAY, WebviewUrl::App("index.html".into()))
        .title("Argus")
        .inner_size(OVERLAY_WIDTH, OVERLAY_INITIAL_HEIGHT)
        .decorations(false)
        .transparent(true)
        .shadow(false)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .maximizable(false)
        .minimizable(false)
        .visible(false)
        .focused(false)
        .build()?;
    native::watch_overlay_activation(app, &win);
    // It starts hidden: once its page has loaded, it waits off screen with a low memory target.
    let later = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(OVERLAY_LOW_AFTER_START);
        let app = later.clone();
        let _ = later.run_on_main_thread(move || {
            if let Some(win) = overlay(&app) {
                if !is_overlay_visible(&win) {
                    overlay_memory(&app, &win, true);
                }
            }
        });
    });
    let handle = app.clone();
    win.on_window_event(move |ev| {
        if let WindowEvent::Focused(true) = ev {
            crate::hotkeys::overlay_escape(&handle, overlay_is_visible(&handle));
        }
        if matches!(ev, WindowEvent::Destroyed) {
            crate::hotkeys::overlay_escape(&handle, false);
        }
        if matches!(ev, WindowEvent::Focused(false)) && !overlay_is_foreground(&handle) {
            let state = handle.state::<OverlayState>();
            let recent = state
                .shown_at
                .lock()
                .ok()
                .and_then(|t| *t)
                .is_some_and(|t| t.elapsed() < BLUR_GRACE);
            if !recent {
                hide_overlay(&handle);
            }
        }
    });
    Ok(win)
}

fn overlay(app: &AppHandle) -> Option<WebviewWindow> {
    app.get_webview_window(OVERLAY)
}

/// Places the overlay top-center on the monitor containing the cursor (fallback: primary).
fn position_overlay(app: &AppHandle, win: &WebviewWindow) {
    let monitor = app
        .cursor_position()
        .ok()
        .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let Some(m) = monitor else { return };
    let scale = m.scale_factor();
    let pos = m.position();
    let size = m.size();
    let width_px = (OVERLAY_WIDTH * scale).round() as i32;
    let x = pos.x + (size.width as i32 - width_px) / 2;
    let y = pos.y + (OVERLAY_TOP_OFFSET * scale).round() as i32;
    let _ = win.set_position(PhysicalPosition::new(x, y));
    // Re-apply the logical size in case the window moved to a monitor with another scale.
    if let Ok(cur) = win.inner_size() {
        let cur_scale = win.scale_factor().unwrap_or(scale);
        let h = (cur.height as f64 / cur_scale).clamp(OVERLAY_MIN_H, OVERLAY_MAX_H);
        let _ = win.set_size(LogicalSize::new(OVERLAY_WIDTH, h));
    }
}

fn is_overlay_visible(win: &WebviewWindow) -> bool {
    win.is_visible().unwrap_or(false)
}

/// Whether the overlay is on screen, active or not. Esc dismisses it whenever it is: a popup shown by
/// voice, the phone or a reminder isn't the active window, yet Esc is still how people close it.
pub fn overlay_is_visible(app: &AppHandle) -> bool {
    overlay(app).is_some_and(|win| is_overlay_visible(&win))
}

pub fn overlay_is_foreground(app: &AppHandle) -> bool {
    overlay(app).is_some_and(|win| is_overlay_visible(&win) && native::is_foreground(&win))
}

/// Shows the overlay. `focus = false` shows it without activating (doesn't steal focus).
/// When `reason` is given, emits `overlay-shown`.
pub fn show_overlay(app: &AppHandle, focus: bool, reason: Option<&str>) {
    let Some(win) = overlay(app) else { return };
    let state = app.state::<OverlayState>();
    let visible = is_overlay_visible(&win);
    // Someone using the Argus window already sees replies, voice and approvals there; a popup on top of
    // it would only get in the way. Only an explicit request (hotkey, tray) opens it then.
    if !focus && !visible && dashboard_in_front(app) {
        return;
    }
    overlay_memory(app, &win, false);
    if !visible {
        position_overlay(app, &win);
    }
    if let Ok(mut t) = state.shown_at.lock() {
        *t = Some(Instant::now());
    }
    if focus {
        if visible && state.shown_passively.load(Ordering::Relaxed) {
            native::bring_to_front(&win, true);
        } else {
            let _ = win.show();
            let _ = win.set_focus();
        }
    } else if !visible {
        native::bring_to_front(&win, false);
        state.shown_passively.store(true, Ordering::Relaxed);
    }
    crate::hotkeys::overlay_escape(app, overlay_is_visible(app));
    if let Some(reason) = reason {
        let _ = app.emit("overlay-shown", OverlayShown { reason, focus });
    }
}

/// Shows the overlay without stealing focus (core `overlay` requests, PTT).
pub fn show_overlay_passive(app: &AppHandle, reason: &str) {
    let handle = app.clone();
    let reason = reason.to_string();
    let _ = app.run_on_main_thread(move || show_overlay(&handle, false, Some(&reason)));
}

/// Whether the Argus window is the active window on screen.
pub fn dashboard_in_front(app: &AppHandle) -> bool {
    // get_window: the dashboard isn't a WebviewWindow while the Browser page holds a tab in it (browser.rs).
    app.get_window(DASHBOARD).is_some_and(|w| {
        w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false) && native::is_foreground(&w)
    })
}

pub fn hide_overlay(app: &AppHandle) {
    if let Some(win) = overlay(app) {
        let _ = win.hide();
        // A passive show goes through Win32 directly (no activation), so tao still thinks the window is
        // hidden and its hide() is a no-op. Hide the HWND itself as well, or the popup gets stuck on screen.
        native::hide(&win);
        app.state::<OverlayState>().shown_passively.store(false, Ordering::Relaxed);
        crate::hotkeys::overlay_escape(app, false);
        overlay_memory(app, &win, true);
    }
}

/// Hotkey/UI toggle: visible & focused → hide; otherwise show focused.
/// Returns true when the overlay was shown.
pub fn toggle_overlay(app: &AppHandle) -> bool {
    let Some(win) = overlay(app) else { return false };
    if is_overlay_visible(&win) && native::is_foreground(&win) {
        hide_overlay(app);
        false
    } else {
        show_overlay(app, true, None);
        true
    }
}

pub fn resize_overlay(app: &AppHandle, height: f64) {
    let Some(win) = overlay(app) else { return };
    let h = if height.is_finite() {
        height.clamp(OVERLAY_MIN_H, OVERLAY_MAX_H)
    } else {
        OVERLAY_INITIAL_HEIGHT
    };
    // Width and top-left position are unchanged, so the top-center anchor is preserved.
    let _ = win.set_size(LogicalSize::new(OVERLAY_WIDTH, h));
}

/// WebView2 keeps rendering a minimized window at full speed (the orb, the Home dial, every CSS
/// animation) unless the app says the page is hidden; wry doesn't. Marking it hidden makes the page
/// `document.hidden`, which stops all of that until the window comes back. Called on every resize
/// (Windows reports minimize and restore as resizes) of the dashboard and the agent wall (which also stops
/// its updates while hidden).
pub fn sync_visibility(app: &AppHandle, label: &str) {
    // The window and its own page (same label), looked up apart: see dashboard_in_front.
    let (Some(win), Some(page)) = (app.get_window(label), app.get_webview(label)) else { return };
    let shown = win.is_visible().unwrap_or(true) && !win.is_minimized().unwrap_or(false);
    native::set_webview_visible(&page, shown);
}

/// A rectangle in physical pixels: a monitor's work area.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Area {
    pub x: i32,
    pub y: i32,
    pub w: u32,
    pub h: u32,
}

fn overlap(a: (i64, i64), b: (i64, i64)) -> i64 {
    (a.1.min(b.1) - a.0.max(b.0)).max(0)
}

/// Fits the dashboard's saved place onto the monitors attached now: the monitor it overlaps most, shrunk to fit
/// and moved fully inside its work area (so the title bar can always be grabbed). `None` (open centred at the
/// default size) when it was on a monitor that is gone, or the saved size is nonsense.
pub fn fit_place(saved: WindowPlace, monitors: &[Area]) -> Option<WindowPlace> {
    if saved.width < 200 || saved.height < 150 || saved.width > 20_000 || saved.height > 20_000 {
        return None;
    }
    let (x, y, w, h) = (saved.x as i64, saved.y as i64, saved.width as i64, saved.height as i64);
    let best = monitors
        .iter()
        .map(|m| {
            let (mx, my, mw, mh) = (m.x as i64, m.y as i64, m.w as i64, m.h as i64);
            (overlap((x, x + w), (mx, mx + mw)) * overlap((y, y + h), (my, my + mh)), m)
        })
        .max_by_key(|(area, _)| *area)?;
    // Less than a 100 × 100 corner on screen: it was on a monitor that isn't there now.
    if best.0 < 100 * 100 {
        return None;
    }
    let m = best.1;
    let width = saved.width.min(m.w);
    let height = saved.height.min(m.h);
    let nx = (x).clamp(m.x as i64, m.x as i64 + (m.w - width) as i64) as i32;
    let ny = (y).clamp(m.y as i64, m.y as i64 + (m.h - height) as i64) as i32;
    Some(WindowPlace { x: nx, y: ny, width, height, maximized: saved.maximized })
}

/// The dashboard's place as last seen (its normal place is kept while it is maximized), and a counter so only
/// the last of a burst of moves writes desktop.json.
static DASH_PLACE: Mutex<Option<WindowPlace>> = Mutex::new(None);
static DASH_PLACE_GEN: AtomicU64 = AtomicU64::new(0);

/// Called on the dashboard's moves and resizes: remembers where it is, and saves it 0.7 s after the last change.
pub fn remember_dashboard_place(app: &AppHandle) {
    let Some(win) = app.get_window(DASHBOARD) else { return };
    // Minimized or hidden: keep the place it had.
    if win.is_minimized().unwrap_or(false) || !win.is_visible().unwrap_or(false) {
        return;
    }
    let maximized = win.is_maximized().unwrap_or(false);
    let next = {
        let Ok(mut slot) = DASH_PLACE.lock() else { return };
        let mut place = slot.unwrap_or(WindowPlace { x: 0, y: 0, width: 0, height: 0, maximized });
        place.maximized = maximized;
        if !maximized {
            if let (Ok(pos), Ok(size)) = (win.outer_position(), win.inner_size()) {
                place.x = pos.x;
                place.y = pos.y;
                place.width = size.width;
                place.height = size.height;
            }
        }
        if place.width == 0 {
            return; // Opened maximized with nothing saved: there's no normal place to keep yet.
        }
        *slot = Some(place);
        place
    };
    let gen = DASH_PLACE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(Duration::from_millis(700));
        if DASH_PLACE_GEN.load(Ordering::SeqCst) != gen {
            return;
        }
        let store = app.state::<ConfigStore>();
        if store.get().dashboard_window == Some(next) {
            return;
        }
        if let Err(e) = store.update(|c| c.dashboard_window = Some(next)) {
            log::warn!("couldn't save the dashboard's place: {e}");
        }
    });
}

pub fn open_dashboard(app: &AppHandle) {
    if let Some(win) = app.get_window(DASHBOARD) {
        let _ = win.unminimize();
        let _ = win.show();
        if let Some(page) = app.get_webview(DASHBOARD) {
            native::set_webview_visible(&page, true);
        }
        let _ = win.set_focus();
        return;
    }
    // Where it was last time, if that still fits on the monitors attached now.
    let monitors: Vec<Area> = app
        .available_monitors()
        .map(|ms| {
            ms.iter()
                .map(|m| {
                    let r = m.work_area();
                    Area { x: r.position.x, y: r.position.y, w: r.size.width, h: r.size.height }
                })
                .collect()
        })
        .unwrap_or_default();
    let place = app.state::<ConfigStore>().get().dashboard_window.and_then(|p| fit_place(p, &monitors));
    if let Ok(mut slot) = DASH_PLACE.lock() {
        *slot = place;
    }
    let mut builder = WebviewWindowBuilder::new(app, DASHBOARD, WebviewUrl::App("index.html".into()))
        .title("Argus")
        .inner_size(1240.0, 820.0)
        .min_inner_size(960.0, 640.0)
        .resizable(true)
        .decorations(false)
        .shadow(true)
        .background_color(Color(0x0A, 0x0B, 0x0D, 0xFF))
        // Placed while hidden, so it doesn't jump from the centre to its old place.
        .visible(place.is_none())
        .focused(true);
    if place.is_none() {
        builder = builder.center();
    }
    match builder.build() {
        Ok(win) => {
            native::round_corners(&win);
            if let Some(p) = place {
                // Move first: on a monitor with another scale Windows rescales the window as it arrives.
                let _ = win.set_position(PhysicalPosition::new(p.x, p.y));
                let _ = win.set_size(PhysicalSize::new(p.width, p.height));
                if p.maximized {
                    let _ = win.maximize();
                }
                let _ = win.show();
            }
            let _ = win.set_focus();
        }
        Err(e) => log::error!("failed to create dashboard window: {e}"),
    }
}

/// Opens the agent wall fullscreen, or brings an open one to the front. It opens on the monitor the user last
/// moved it to (`move_agent_wall`), while that monitor is attached; otherwise on the one with the mouse pointer
/// (where the user is looking when they ask by voice or pick it from the tray or the palette).
pub fn open_agent_wall(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(AGENT_WALL) {
        let _ = win.unminimize();
        let _ = win.show();
        native::set_webview_visible(win.as_ref(), true);
        raise(&win);
        return;
    }
    let remembered = app.state::<ConfigStore>().get().agent_wall_monitor;
    let monitor = remembered
        .and_then(|name| app.available_monitors().ok()?.into_iter().find(|m| m.name() == Some(&name)))
        .or_else(|| app.cursor_position().ok().and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten()))
        .or_else(|| app.primary_monitor().ok().flatten());
    let built = WebviewWindowBuilder::new(app, AGENT_WALL, WebviewUrl::App("agentwall.html".into()))
        .title("Agent wall")
        .inner_size(1280.0, 800.0)
        .decorations(false)
        .resizable(false)
        .background_color(Color(0x0A, 0x0B, 0x0D, 0xFF))
        .visible(false)
        .focused(true)
        .build();
    match built {
        Ok(win) => {
            // Move it onto that monitor first: fullscreen fills the monitor the window is on.
            if let Some(m) = monitor {
                let _ = win.set_position(*m.position());
            }
            let _ = win.set_fullscreen(true);
            let _ = win.show();
            raise(&win);
        }
        Err(e) => log::error!("failed to create the agent wall window: {e}"),
    }
}

/// Puts a window in front of every ordinary window. Asked for by voice or from a phone, Argus isn't the app
/// in front, and Windows then refuses `set_focus` (the window opens behind and only its taskbar button
/// flashes). A window that is briefly always-on-top is raised regardless; taking that flag off again leaves it
/// on top of the ordinary windows, where other apps can still be brought in front of it.
fn raise(win: &WebviewWindow) {
    let _ = win.set_always_on_top(true);
    let _ = win.set_focus();
    let _ = win.set_always_on_top(false);
}

/// How many monitors the wall could be on (the page offers "move" only when there is more than one).
pub fn agent_wall_monitors(app: &AppHandle) -> usize {
    app.available_monitors().map(|m| m.len()).unwrap_or(1)
}

/// Moves the fullscreen wall to another monitor and remembers it for next time: the next one from left to
/// right, or (`to_cursor`, while the user drags the wall's top bar) the one the mouse pointer is on.
/// A fullscreen window can't be dragged, and fullscreen fills the monitor the window is on, so it leaves
/// fullscreen, moves, and goes fullscreen again.
pub fn move_agent_wall(app: &AppHandle, to_cursor: bool) {
    let Some(win) = app.get_webview_window(AGENT_WALL) else { return };
    let mut monitors = win.available_monitors().unwrap_or_default();
    if monitors.len() < 2 {
        return;
    }
    monitors.sort_by_key(|m| (m.position().x, m.position().y));
    let index_of = |m: Option<tauri::Monitor>| m.and_then(|m| monitors.iter().position(|x| x.position() == m.position()));
    let current = index_of(win.current_monitor().ok().flatten());
    let target = if to_cursor {
        index_of(app.cursor_position().ok().and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten()))
    } else {
        Some(current.map_or(0, |i| (i + 1) % monitors.len()))
    };
    let Some(target) = target.filter(|t| Some(*t) != current) else { return };
    let monitor = &monitors[target];
    let _ = win.set_fullscreen(false);
    let _ = win.set_position(*monitor.position());
    let _ = win.set_fullscreen(true);
    let _ = win.set_focus();
    let name = monitor.name().cloned();
    if let Err(e) = app.state::<ConfigStore>().update(|c| c.agent_wall_monitor = name) {
        log::warn!("couldn't remember the agent wall's monitor: {e}");
    }
}

/// Closes the agent wall and frees its webview (it costs nothing once closed).
pub fn close_agent_wall(app: &AppHandle) {
    if let Some(win) = app.get_webview_window(AGENT_WALL) {
        if let Err(e) = win.destroy() {
            log::warn!("couldn't close the agent wall: {e}");
        }
    }
}

/// The computer-use banner (computer.html): a thin always-on-top strip at the top of the monitor Argus is working
/// on, created when a task starts and destroyed when it ends. Its title is what core's own-window check expects.
pub const COMPUTER_BANNER: &str = "computer";
const COMPUTER_BANNER_TITLE: &str = "Argus is using your screen";
const BANNER_W: f64 = 640.0;
const BANNER_H: f64 = 40.0;
const BANNER_TOP: f64 = 8.0;

/// The latest `computer.state` (as core sent it), for the banner page to read when it loads.
static COMPUTER_STATE: Mutex<Option<serde_json::Value>> = Mutex::new(None);

pub fn computer_banner_state() -> Option<serde_json::Value> {
    COMPUTER_STATE.lock().ok().and_then(|s| s.clone())
}

/// Shows, updates or removes the banner for a `computer.state` from core (relayed by the overlay). While Argus is
/// acting the strip lets clicks through (the mouse it moves must reach the app under it); while it thinks or
/// waits for the user, Stop can be clicked. It is excluded from screen capture, so the model never sees it.
/// The stop key (Ctrl+Alt+End) is claimed for exactly as long as the banner is up.
pub fn computer_banner(app: &AppHandle, state: Option<serde_json::Value>) {
    let active = state.as_ref().and_then(|s| s.get("active")).and_then(|a| a.as_bool()).unwrap_or(false);
    if let Ok(mut slot) = COMPUTER_STATE.lock() {
        *slot = if active { state.clone() } else { None };
    }
    // Called from an async command (a worker thread): hotkeys and the Win32 window styles go to the main thread.
    let main = app.clone();
    let _ = app.run_on_main_thread(move || {
        crate::hotkeys::computer_stop_key(&main, active);
        crate::browser::hide_from_capture(&main, active);
    });
    let Some(state) = state.filter(|_| active) else {
        if let Some(win) = app.get_webview_window(COMPUTER_BANNER) {
            if let Err(e) = win.destroy() {
                log::warn!("couldn't remove the computer-use banner: {e}");
            }
        }
        return;
    };
    let rect = state.get("monitor").and_then(|m| {
        let n = |k: &str| m.get(k).and_then(|v| v.as_f64());
        Some((n("x")?, n("y")?, n("width")?, n("height")?))
    });
    let monitor = rect
        .and_then(|(x, y, w, h)| app.monitor_from_point(x + w / 2.0, y + h / 2.0).ok().flatten())
        .or_else(|| app.primary_monitor().ok().flatten());
    let (mx, my, mw, scale) = match (&monitor, rect) {
        (_, Some((x, y, w, _))) => (x, y, w, monitor.as_ref().map_or(1.0, |m| m.scale_factor())),
        (Some(m), None) => (m.position().x as f64, m.position().y as f64, m.size().width as f64, m.scale_factor()),
        (None, None) => (0.0, 0.0, 1920.0, 1.0),
    };
    let w = (BANNER_W * scale).min(mw - 32.0 * scale).round();
    let h = (BANNER_H * scale).round();
    let place = ((mx + (mw - w) / 2.0).round() as i32, (my + BANNER_TOP * scale).round() as i32, w as i32, h as i32);
    let click_through = state.get("phase").and_then(|p| p.as_str()) == Some("acting");

    let win = match app.get_webview_window(COMPUTER_BANNER) {
        Some(win) => win,
        None => {
            let built = WebviewWindowBuilder::new(app, COMPUTER_BANNER, WebviewUrl::App("computer.html".into()))
                .title(COMPUTER_BANNER_TITLE)
                .inner_size(BANNER_W, BANNER_H)
                .decorations(false)
                .resizable(false)
                .shadow(false)
                .skip_taskbar(true)
                .always_on_top(true)
                .focused(false)
                .visible(false)
                .background_color(Color(0x12, 0x13, 0x16, 0xFF))
                .build();
            match built {
                Ok(win) => win,
                Err(e) => {
                    log::error!("failed to create the computer-use banner: {e}");
                    return;
                }
            }
        }
    };
    let shown = win.clone();
    let _ = app.run_on_main_thread(move || native::place_banner(&shown, place, click_through));
    let _ = app.emit_to(COMPUTER_BANNER, "computer-banner", &state);
}

#[cfg(windows)]
mod native {
    use tauri::{AppHandle, WebviewWindow};
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, WPARAM},
        Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_WINDOW_CORNER_PREFERENCE, DWMWCP_ROUND},
        UI::{
            Shell::{DefSubclassProc, RemoveWindowSubclass, SetWindowSubclass},
            WindowsAndMessaging::{
                GetForegroundWindow, GetWindowLongPtrW, IsWindowVisible, SetForegroundWindow,
                SetLayeredWindowAttributes, SetWindowDisplayAffinity, SetWindowLongPtrW, SetWindowPos, ShowWindow,
                GWL_EXSTYLE, HWND_TOPMOST, LWA_ALPHA, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
                SWP_SHOWWINDOW, SW_HIDE, SW_SHOWNOACTIVATE, WDA_EXCLUDEFROMCAPTURE, WM_NCDESTROY, WM_SHOWWINDOW,
                WS_EX_APPWINDOW, WS_EX_LAYERED, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW, WS_EX_TOPMOST,
                WS_EX_TRANSPARENT,
            },
        },
    };

    /// A window's handle, for a WebviewWindow and for a plain Window (the dashboard while the Browser page holds a
    /// tab in it: see browser.rs).
    pub trait Hwnd {
        fn raw_hwnd(&self) -> Option<HWND>;
    }
    impl Hwnd for WebviewWindow {
        fn raw_hwnd(&self) -> Option<HWND> {
            self.hwnd().ok().map(|h| h.0 as HWND)
        }
    }
    impl Hwnd for tauri::Window {
        fn raw_hwnd(&self) -> Option<HWND> {
            self.hwnd().ok().map(|h| h.0 as HWND)
        }
    }

    fn hwnd(win: &impl Hwnd) -> Option<HWND> {
        win.raw_hwnd()
    }

    pub fn is_foreground(win: &impl Hwnd) -> bool {
        hwnd(win).is_some_and(|h| h == unsafe { GetForegroundWindow() })
    }

    /// Tauri's Windows focus event comes from WebView2. Watch the top-level HWND too, since the
    /// overlay can be activated and deactivated without the webview ever receiving focus.
    pub fn watch_overlay_activation(app: &AppHandle, win: &WebviewWindow) {
        let Some(h) = hwnd(win) else { return };
        let app = Box::into_raw(Box::new(app.clone()));
        // SAFETY: installed on the window's owning thread. The callback frees app at WM_NCDESTROY.
        unsafe {
            if SetWindowSubclass(h, Some(overlay_activation), 0, app as usize) == 0 {
                drop(Box::from_raw(app));
                log::warn!("could not observe native overlay activation");
            }
        }
    }

    unsafe extern "system" fn overlay_activation(
        h: HWND, msg: u32, wparam: WPARAM, lparam: LPARAM, id: usize, data: usize,
    ) -> LRESULT {
        let app = data as *mut AppHandle;
        if msg == WM_NCDESTROY {
            RemoveWindowSubclass(h, Some(overlay_activation), id);
            let app = Box::from_raw(app);
            crate::hotkeys::overlay_escape(&app, false);
        } else if msg == WM_SHOWWINDOW {
            // Covers every way the overlay appears or disappears, including Win32 shows behind tao's back.
            let app = (*app).clone();
            let result = DefSubclassProc(h, msg, wparam, lparam);
            crate::hotkeys::overlay_escape(&app, wparam != 0 && IsWindowVisible(h) != 0);
            return result;
        }
        DefSubclassProc(h, msg, wparam, lparam)
    }

    pub fn hide(win: &WebviewWindow) {
        let Some(h) = hwnd(win) else { return };
        // SAFETY: valid HWND owned by this process.
        unsafe {
            ShowWindow(h, SW_HIDE);
        }
    }

    /// Tells WebView2 whether the page is on screen (ICoreWebView2Controller::IsVisible), and sets its memory
    /// target to match (see `set_memory_low`).
    pub fn set_webview_visible(win: &tauri::Webview, visible: bool) {
        let label = win.label().to_string();
        let r = win.with_webview(move |w| {
            // SAFETY: runs on the main thread with the window's live controller.
            if let Err(e) = unsafe { w.controller().SetIsVisible(visible) } {
                log::warn!("couldn't set {label} webview visibility: {e}");
            }
            set_level(&w.controller(), !visible);
        });
        if let Err(e) = r {
            log::warn!("couldn't reach the webview to set its visibility: {e}");
        }
    }

    /// WebView2's memory target (ICoreWebView2_19, runtime 114+): LOW while a window is off screen lets its
    /// renderer give back its working set (measured: the hidden popup's renderer 90-115 MB → 6-15 MB), while its
    /// scripts and the WebSocket to core keep running as before. NORMAL again before it's shown (a shown page
    /// faults its memory back in; first paint was 11-20 ms either way). Older runtimes: nothing happens.
    pub fn set_memory_low(win: &tauri::Webview, low: bool) {
        if let Err(e) = win.with_webview(move |w| set_level(&w.controller(), low)) {
            log::warn!("couldn't reach the webview to set its memory target: {e}");
        }
    }

    fn set_level(controller: &webview2_com::Microsoft::Web::WebView2::Win32::ICoreWebView2Controller, low: bool) {
        use webview2_com::Microsoft::Web::WebView2::Win32::{
            ICoreWebView2_19, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW, COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL,
        };
        use windows_core::Interface;
        let level = if low { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_LOW } else { COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL };
        // SAFETY: called on the main thread (with_webview) with the window's live controller.
        let r = unsafe {
            controller.CoreWebView2().and_then(|wv| wv.cast::<ICoreWebView2_19>()).and_then(|wv| {
                // Resizes call this too (sync_visibility): only a change goes to WebView2.
                let mut now = COREWEBVIEW2_MEMORY_USAGE_TARGET_LEVEL_NORMAL;
                wv.MemoryUsageTargetLevel(&mut now)?;
                if now == level { Ok(()) } else { wv.SetMemoryUsageTargetLevel(level) }
            })
        };
        if let Err(e) = r {
            log::debug!("webview memory target not set (older WebView2 runtime?): {e}");
        }
    }

    /// Shows (if needed) and raises the window to the top of the topmost band, optionally
    /// activating it.
    pub fn bring_to_front(win: &WebviewWindow, activate: bool) {
        let Some(h) = hwnd(win) else { return };
        // SAFETY: valid HWND owned by this process; plain Win32 calls.
        unsafe {
            ShowWindow(h, SW_SHOWNOACTIVATE);
            SetWindowPos(h, HWND_TOPMOST, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE);
            if activate {
                SetForegroundWindow(h);
            }
        }
    }

    /// Shows the computer-use banner at `place` (physical x, y, width, height) on top of everything without
    /// activating it, keeps it out of screen capture, and lets clicks through while `click_through`. Done with
    /// Win32 directly: tao rewrites the extended style from its own flags whenever one of its setters runs,
    /// which would drop WS_EX_NOACTIVATE, so none of them is used after the window is built.
    pub fn place_banner(win: &WebviewWindow, place: (i32, i32, i32, i32), click_through: bool) {
        let Some(h) = hwnd(win) else { return };
        let (x, y, w, ht) = place;
        // SAFETY: valid HWND owned by this process; plain Win32 calls.
        unsafe {
            let base = (GetWindowLongPtrW(h, GWL_EXSTYLE) as u32) & !(WS_EX_TRANSPARENT | WS_EX_APPWINDOW);
            let mut ex = base | WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW | WS_EX_TOPMOST | WS_EX_LAYERED;
            if click_through {
                ex |= WS_EX_TRANSPARENT;
            }
            SetWindowLongPtrW(h, GWL_EXSTYLE, ex as isize);
            // A layered window draws nothing until it is given an opacity.
            SetLayeredWindowAttributes(h, 0, 255, LWA_ALPHA);
            // WDA_EXCLUDEFROMCAPTURE (Windows 10 2004+): screenshots, including Argus's own, don't see it.
            if SetWindowDisplayAffinity(h, WDA_EXCLUDEFROMCAPTURE) == 0 {
                log::warn!("couldn't exclude the computer-use banner from capture");
            }
            SetWindowPos(h, HWND_TOPMOST, x, y, w, ht, SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED);
        }
        round_corners(win);
    }

    /// Windows 11: ask DWM for rounded corners on the undecorated dashboard.
    pub fn round_corners(win: &WebviewWindow) {
        let Some(h) = hwnd(win) else { return };
        let pref: i32 = DWMWCP_ROUND;
        // SAFETY: valid HWND; attribute value is a DWORD-sized enum. Harmless no-op on Windows 10.
        unsafe {
            DwmSetWindowAttribute(
                h,
                DWMWA_WINDOW_CORNER_PREFERENCE as u32,
                &pref as *const i32 as *const core::ffi::c_void,
                std::mem::size_of::<i32>() as u32,
            );
        }
    }
}

#[cfg(not(windows))]
mod native {
    use tauri::{AppHandle, WebviewWindow};

    pub fn watch_overlay_activation(_app: &AppHandle, _win: &WebviewWindow) {}

    pub trait Hwnd {
        fn focused(&self) -> bool;
    }
    impl Hwnd for WebviewWindow {
        fn focused(&self) -> bool {
            self.is_focused().unwrap_or(false)
        }
    }
    impl Hwnd for tauri::Window {
        fn focused(&self) -> bool {
            self.is_focused().unwrap_or(false)
        }
    }

    pub fn is_foreground(win: &impl Hwnd) -> bool {
        win.focused()
    }

    pub fn hide(win: &WebviewWindow) {
        let _ = win.hide();
    }

    /// Other platforms' webviews already pause hidden and minimized pages.
    pub fn set_webview_visible(_win: &tauri::Webview, _visible: bool) {}

    pub fn set_memory_low(_win: &tauri::Webview, _low: bool) {}

    pub fn bring_to_front(win: &WebviewWindow, activate: bool) {
        let _ = win.show();
        if activate {
            let _ = win.set_focus();
        }
    }

    pub fn round_corners(_win: &WebviewWindow) {}

    pub fn place_banner(win: &WebviewWindow, place: (i32, i32, i32, i32), click_through: bool) {
        let _ = win.set_position(tauri::PhysicalPosition::new(place.0, place.1));
        let _ = win.set_size(tauri::PhysicalSize::new(place.2 as u32, place.3 as u32));
        let _ = win.set_ignore_cursor_events(click_through);
        let _ = win.show();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MAIN: Area = Area { x: 0, y: 0, w: 2560, h: 1400 };
    const LEFT: Area = Area { x: -1920, y: 200, w: 1920, h: 1040 };
    fn place(x: i32, y: i32, width: u32, height: u32) -> WindowPlace {
        WindowPlace { x, y, width, height, maximized: false }
    }

    #[test]
    fn keeps_a_place_that_fits() {
        assert_eq!(fit_place(place(300, 200, 1240, 820), &[MAIN, LEFT]), Some(place(300, 200, 1240, 820)));
        assert_eq!(fit_place(place(-1500, 300, 1240, 820), &[MAIN, LEFT]), Some(place(-1500, 300, 1240, 820)));
    }

    #[test]
    fn pulls_a_window_hanging_off_the_edge_back_on() {
        // Title bar above the top of the screen, right edge past the monitor.
        assert_eq!(fit_place(place(2000, -30, 1240, 820), &[MAIN]), Some(place(1320, 0, 1240, 820)));
    }

    #[test]
    fn shrinks_to_a_smaller_monitor() {
        let small = Area { x: 0, y: 0, w: 1280, h: 680 };
        assert_eq!(fit_place(place(100, 100, 1600, 1000), &[small]), Some(place(0, 0, 1280, 680)));
    }

    #[test]
    fn forgets_a_place_on_a_monitor_that_is_gone() {
        assert_eq!(fit_place(place(-1500, 300, 1240, 820), &[MAIN]), None);
        assert_eq!(fit_place(place(300, 200, 1240, 820), &[]), None);
    }

    #[test]
    fn keeps_maximized_and_rejects_nonsense() {
        let mut p = place(300, 200, 1240, 820);
        p.maximized = true;
        assert_eq!(fit_place(p, &[MAIN]).map(|p| p.maximized), Some(true));
        assert_eq!(fit_place(place(300, 200, 0, 0), &[MAIN]), None);
    }
}
