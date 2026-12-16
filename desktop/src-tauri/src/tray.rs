//! System tray icon + menu.

use serde_json::json;
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc, Mutex,
};

use tauri::{
    menu::{CheckMenuItem, Menu, MenuItem, PredefinedMenuItem},
    tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent},
    AppHandle, Emitter, Manager, Wry,
};

use crate::{
    core_proc::{CoreState, CoreStatus, CoreSupervisor},
    windows,
};

pub struct TrayState {
    pub listening: CheckMenuItem<Wry>,
    /// Always-on listening (1.14): a runtime state of core's voice, ticked by the webview.
    pub always_on: CheckMenuItem<Wry>,
    pub gaming: CheckMenuItem<Wry>,
    /// What the tooltip says: the core line while it isn't healthy, else whether Argus is always listening.
    tooltip: Mutex<(Option<&'static str>, bool)>,
    menu: Menu<Wry>,
    /// Shown at the top of the menu only while the core isn't healthy.
    core_line: MenuItem<Wry>,
    restart_core: MenuItem<Wry>,
    open_logs: MenuItem<Wry>,
    core_sep: PredefinedMenuItem<Wry>,
    core_shown: AtomicBool,
    /// "Open the browser": taken out of the menu on a PC connected to a main PC, whose browser is the main PC's.
    browser: MenuItem<Wry>,
    browser_shown: AtomicBool,
}

const TRAY_ID: &str = "jarvis";

const ID_OPEN: &str = "open";
const ID_LISTENING: &str = "listening";
const ID_ALWAYS_ON: &str = "always-on";
const ID_GAMING: &str = "gaming";
const ID_BRIEFING: &str = "briefing";
const ID_AGENT_WALL: &str = "agent-wall";
const ID_CHROME: &str = "chrome";
const ID_UNLOAD: &str = "unload";
const ID_QUIT: &str = "quit";
const ID_CORE: &str = "core-status";
const ID_RESTART_CORE: &str = "restart-core";
const ID_OPEN_LOGS: &str = "open-logs";

/// The tray line for a core that isn't healthy; None when it is (the menu then looks as usual).
fn core_line(status: &CoreStatus) -> Option<&'static str> {
    match status.state {
        CoreState::Ready | CoreState::External => None,
        CoreState::Starting if status.restarts == 0 => Some("Starting…"),
        CoreState::Starting => Some("Restarting…"),
        CoreState::Crashed => Some("Stopped, starting again…"),
        CoreState::Missing => Some("Part of Argus is missing"),
        CoreState::Failed => Some("Can't start"),
    }
}

/// The tray tooltip: the core's trouble first, else "Always listening" while that's on.
fn tooltip_text(core: Option<&str>, always_on: bool) -> String {
    match (core, always_on) {
        (Some(text), _) => format!("Argus · {text}"),
        (None, true) => "Argus · Always listening".to_string(),
        (None, false) => "Argus".to_string(),
    }
}

pub fn create(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, ID_OPEN, "Open Argus", true, None::<&str>)?;
    let listening = CheckMenuItem::with_id(app, ID_LISTENING, "Listening", true, true, None::<&str>)?;
    let always_on = CheckMenuItem::with_id(app, ID_ALWAYS_ON, "Always listening", true, false, None::<&str>)?;
    let gaming = CheckMenuItem::with_id(app, ID_GAMING, "Gaming mode", true, false, None::<&str>)?;
    let briefing = MenuItem::with_id(app, ID_BRIEFING, "Morning briefing", true, None::<&str>)?;
    let agent_wall = MenuItem::with_id(app, ID_AGENT_WALL, "Agent wall", true, None::<&str>)?;
    let chrome = MenuItem::with_id(app, ID_CHROME, "Open the browser", true, None::<&str>)?;
    let unload = MenuItem::with_id(app, ID_UNLOAD, "Unload model", true, None::<&str>)?;
    let sep = PredefinedMenuItem::separator(app)?;
    let quit = MenuItem::with_id(app, ID_QUIT, "Quit", true, None::<&str>)?;
    // The core starts in the "starting" state, so the menu does too; `set_core_status` updates it.
    let core_text = "Starting…";
    let core_line = MenuItem::with_id(app, ID_CORE, core_text, false, None::<&str>)?;
    let restart_core = MenuItem::with_id(app, ID_RESTART_CORE, "Restart Argus", true, None::<&str>)?;
    let open_logs = MenuItem::with_id(app, ID_OPEN_LOGS, "Open logs", true, None::<&str>)?;
    let core_sep = PredefinedMenuItem::separator(app)?;
    let menu = Menu::with_items(
        app,
        &[
            &core_line,
            &restart_core,
            &open_logs,
            &core_sep,
            &open,
            &listening,
            &always_on,
            &gaming,
            &unload,
            &briefing,
            &agent_wall,
            &chrome,
            &sep,
            &quit,
        ],
    )?;

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| match event.id().as_ref() {
            ID_OPEN => windows::open_dashboard(app),
            ID_LISTENING => {
                let enabled = app
                    .try_state::<TrayState>()
                    .and_then(|t| t.listening.is_checked().ok())
                    .unwrap_or(true);
                let _ = app.emit("tray-action", json!({ "action": "listening", "enabled": enabled }));
            }
            // The webview asks core (voice.alwaysOn) and ticks the item back if it couldn't switch.
            ID_ALWAYS_ON => {
                let enabled = app
                    .try_state::<TrayState>()
                    .and_then(|t| t.always_on.is_checked().ok())
                    .unwrap_or(false);
                let _ = app.emit("tray-action", json!({ "action": "alwaysOn", "enabled": enabled }));
            }
            ID_GAMING => {
                let enabled = app
                    .try_state::<TrayState>()
                    .and_then(|t| t.gaming.is_checked().ok())
                    .unwrap_or(false);
                let _ = app.emit("tray-action", json!({ "action": "gaming", "enabled": enabled }));
            }
            ID_BRIEFING => {
                windows::show_overlay(app, true, Some("tray"));
                let _ = app.emit("tray-action", json!({ "action": "briefing" }));
            }
            ID_AGENT_WALL => windows::open_agent_wall(app),
            // Core starts it (or brings it forward); the webview does the RPC.
            ID_CHROME => {
                let _ = app.emit("tray-action", json!({ "action": "chrome" }));
            }
            // Frees the local models now (core llm.unload); the webview does the RPC.
            ID_UNLOAD => {
                let _ = app.emit("tray-action", json!({ "action": "unload" }));
            }
            ID_RESTART_CORE => {
                if let Some(core) = app.try_state::<Arc<CoreSupervisor>>() {
                    core.restart();
                }
            }
            ID_OPEN_LOGS => {
                if let Err(e) = crate::commands::open_logs_dir(app.clone()) {
                    log::warn!("open logs from tray: {e}");
                }
            }
            ID_QUIT => crate::quit(app),
            _ => {}
        })
        .on_tray_icon_event(|tray, event| {
            if let TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            } = event
            {
                windows::open_dashboard(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder = builder.tooltip(tooltip_text(Some(core_text), false));
    builder.build(app)?;
    app.manage(TrayState {
        listening,
        always_on,
        gaming,
        tooltip: Mutex::new((Some(core_text), false)),
        menu,
        core_line,
        restart_core,
        open_logs,
        core_sep,
        core_shown: AtomicBool::new(true),
        browser: chrome,
        browser_shown: AtomicBool::new(true),
    });
    Ok(())
}

/// Shows the core's state at the top of the menu while it isn't healthy, with "Restart Argus" and
/// "Open logs"; hides all three once it is. Runs on the main thread.
pub fn set_core_status(app: &AppHandle, status: &CoreStatus) {
    let Some(t) = app.try_state::<TrayState>() else { return };
    let line = core_line(status);
    let always_on = match t.tooltip.lock() {
        Ok(mut tip) => {
            tip.0 = line;
            tip.1
        }
        Err(_) => false,
    };
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(tooltip_text(line, always_on)));
    }
    if let Some(text) = line {
        let _ = t.core_line.set_text(text);
    }
    let show = line.is_some();
    if t.core_shown.swap(show, Ordering::SeqCst) == show {
        return;
    }
    let res = if show {
        t.menu
            .insert_items(&[&t.core_line, &t.restart_core, &t.open_logs, &t.core_sep], 0)
    } else {
        [&t.core_line as &dyn tauri::menu::IsMenuItem<Wry>, &t.restart_core, &t.open_logs, &t.core_sep]
            .into_iter()
            .try_for_each(|item| t.menu.remove(item))
    };
    if let Err(e) = res {
        log::warn!("tray core status: {e}");
    }
}

/// Shows or takes out "Open the browser". A PC connected to a main PC (a satellite) never browses itself: Argus
/// works in the main PC's browser, so the webview takes the item out once core says what this PC is.
pub fn set_browser(app: &AppHandle, shown: bool) {
    let Some(t) = app.try_state::<TrayState>() else { return };
    if t.browser_shown.swap(shown, Ordering::SeqCst) == shown {
        return;
    }
    let res = if shown {
        // Back where it was: right after "Agent wall" (the core lines above it come and go).
        let at = t
            .menu
            .items()
            .ok()
            .and_then(|items| items.iter().position(|i| *i.id() == ID_AGENT_WALL))
            .map(|i| i + 1);
        match at {
            Some(at) => t.menu.insert(&t.browser, at),
            None => t.menu.append(&t.browser),
        }
    } else {
        t.menu.remove(&t.browser)
    };
    if let Err(e) = res {
        log::warn!("tray browser item: {e}");
    }
}

pub fn set_listening(app: &AppHandle, enabled: bool) {
    if let Some(t) = app.try_state::<TrayState>() {
        let _ = t.listening.set_checked(enabled);
    }
}

/// Always-on listening switched (from anywhere): the menu tick and the tooltip follow.
pub fn set_always_on(app: &AppHandle, enabled: bool) {
    let Some(t) = app.try_state::<TrayState>() else { return };
    let _ = t.always_on.set_checked(enabled);
    let core = match t.tooltip.lock() {
        Ok(mut tip) => {
            tip.1 = enabled;
            tip.0
        }
        Err(_) => None,
    };
    if let Some(tray) = app.tray_by_id(TRAY_ID) {
        let _ = tray.set_tooltip(Some(tooltip_text(core, enabled)));
    }
}

pub fn set_gaming(app: &AppHandle, enabled: bool) {
    if let Some(t) = app.try_state::<TrayState>() {
        let _ = t.gaming.set_checked(enabled);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn status(state: CoreState, restarts: u32) -> CoreStatus {
        CoreStatus {
            state,
            port: None,
            message: None,
            restarts,
            pid: None,
            fatal: None,
        }
    }

    #[test]
    fn healthy_core_shows_nothing() {
        assert_eq!(core_line(&status(CoreState::Ready, 3)), None);
        assert_eq!(core_line(&status(CoreState::External, 0)), None);
    }

    #[test]
    fn unhealthy_core_says_what_it_is_doing() {
        assert_eq!(core_line(&status(CoreState::Starting, 0)), Some("Starting…"));
        assert_eq!(core_line(&status(CoreState::Starting, 1)), Some("Restarting…"));
        assert_eq!(core_line(&status(CoreState::Crashed, 1)), Some("Stopped, starting again…"));
        assert_eq!(core_line(&status(CoreState::Missing, 0)), Some("Part of Argus is missing"));
    }

    #[test]
    fn tooltip_says_always_listening_unless_core_is_in_trouble() {
        assert_eq!(tooltip_text(None, false), "Argus");
        assert_eq!(tooltip_text(None, true), "Argus · Always listening");
        assert_eq!(tooltip_text(Some("Restarting…"), true), "Argus · Restarting…");
    }
}
