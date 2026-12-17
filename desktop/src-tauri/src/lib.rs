//! Argus desktop shell (Tauri 2): tray, overlay + dashboard windows, global hotkeys,
//! native mic capture / TTS playback and supervision of the Node core sidecar.

mod audio;
mod browser;
mod commands;
mod config;
mod core_proc;
mod hotkeys;
pub mod phone;
mod tray;
mod windows;

use std::sync::Arc;

use tauri::{AppHandle, Manager, RunEvent, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};
use tauri_plugin_notification::NotificationExt;

use crate::{
    audio::AudioSystem,
    config::ConfigStore,
    core_proc::CoreSupervisor,
    hotkeys::Hotkeys,
    windows::OverlayState,
};

/// Shows a native notification.
pub(crate) fn notify(app: &AppHandle, title: &str, body: &str) {
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        log::warn!("notification failed: {e}");
    }
}

/// Stops audio + core cleanly and exits.
pub(crate) fn quit(app: &AppHandle) {
    shutdown(app);
    app.exit(0);
}

fn shutdown(app: &AppHandle) {
    if let Some(audio) = app.try_state::<AudioSystem>() {
        audio.shutdown();
    }
    if let Some(core) = app.try_state::<Arc<CoreSupervisor>>() {
        core.shutdown();
    }
}

fn setup(app: &mut tauri::App) -> Result<(), Box<dyn std::error::Error>> {
    let handle = app.handle().clone();

    // Config (desktop.json in the app config dir).
    let config_dir = app.path().app_config_dir()?;
    let (store, existed) = ConfigStore::load(&config_dir);
    let cfg = store.get();
    app.manage(store);
    // First run: launch at login defaults to on. Release builds only; dev builds neither touch
    // autostart nor consume the first-run flag (so a later installed build still gets it).
    if !cfg!(debug_assertions) && (!existed || !cfg.first_run_done) {
        if let Err(e) = handle.autolaunch().enable() {
            log::warn!("enabling launch at login failed: {e}");
        }
        if let Err(e) = app.state::<ConfigStore>().update(|c| c.first_run_done = true) {
            log::warn!("could not write desktop.json: {e}");
        }
    }

    // Windows: pre-warm the overlay (hidden). The dashboard is created lazily.
    app.manage(OverlayState::default());
    windows::create_overlay(&handle)?;

    // Tray.
    tray::create(&handle)?;

    // Core supervisor + audio.
    let core = CoreSupervisor::start(handle.clone());
    let port_rx = core.port_watch();
    app.manage(core);
    app.manage(AudioSystem::start(
        handle.clone(),
        port_rx,
        cfg.input_device.clone(),
        cfg.input_fallback.clone(),
        cfg.output_device.clone(),
    ));

    // Hotkeys.
    app.manage(Hotkeys::default());
    hotkeys::init(&handle, &cfg.overlay_hotkey, &cfg.ptt_hotkey);

    Ok(())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Minimal stderr logger (visible in dev consoles; release builds have no console).
    log::set_max_level(if cfg!(debug_assertions) {
        log::LevelFilter::Debug
    } else {
        log::LevelFilter::Info
    });
    let _ = log::set_logger(&StderrLogger);

    let app = tauri::Builder::default()
        // Must be first: a second launch focuses the running instance's dashboard.
        .plugin(tauri_plugin_single_instance::init(|app, _argv, _cwd| {
            windows::open_dashboard(app);
        }))
        .plugin(tauri_plugin_autostart::init(
            MacosLauncher::LaunchAgent,
            Some(vec!["--autostart"]),
        ))
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(hotkeys::handle)
                .build(),
        )
        .plugin(tauri_plugin_notification::init())
        // Without the plugin's link-click script: it goes into every webview, the browser's tabs included, and turned
        // each target=_blank or Ctrl/Shift+click on a link into `opener|open_url`, which a web page may not call, so
        // the click did nothing. The app opens outside links itself (`native.openUrl`).
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .setup(setup)
        .on_window_event(|window, event| {
            if let WindowEvent::Destroyed = event {
                commands::on_window_destroyed(window.app_handle(), window.label());
            }
            // The built-in browser's tab shown in the Browser page lives in the dashboard while it's on screen
            // (browser.rs): it goes back to its host when the dashboard is minimised, closes, or goes.
            if window.label() == windows::DASHBOARD {
                match event {
                    WindowEvent::Resized(_) => browser::dashboard_resized(window.app_handle()),
                    WindowEvent::CloseRequested { api, .. } if browser::has_embedded() => {
                        // Closing destroys the window, and a tab in it with it: the tab moves out first.
                        api.prevent_close();
                        let (app, win) = (window.app_handle().clone(), window.clone());
                        std::thread::spawn(move || {
                            browser::dashboard_closing(&app);
                            let _ = win.destroy();
                        });
                    }
                    WindowEvent::Destroyed => {
                        let app = window.app_handle().clone();
                        std::thread::spawn(move || browser::dashboard_destroyed(&app));
                    }
                    _ => {}
                }
            }
            // Minimize and restore arrive as resizes on Windows.
            if matches!(event, WindowEvent::Resized(_)) && (window.label() == windows::DASHBOARD || window.label() == windows::AGENT_WALL) {
                windows::sync_visibility(window.app_handle(), window.label());
            }
            // The dashboard opens where it was last time (desktop.json, clamped to the monitors attached then).
            if matches!(event, WindowEvent::Moved(_) | WindowEvent::Resized(_)) && window.label() == windows::DASHBOARD {
                windows::remember_dashboard_place(window.app_handle());
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::core_status,
            commands::restart_core,
            commands::core_logs,
            commands::core_backups,
            commands::restore_core_backup,
            commands::open_logs_dir,
            commands::local_token,
            commands::get_launch_at_login,
            commands::set_launch_at_login,
            commands::set_hotkeys,
            commands::suspend_hotkeys,
            commands::hotkey_status,
            commands::list_audio_devices,
            commands::set_audio_devices,
            commands::set_input_fallback,
            commands::audio_status,
            commands::set_level_stream,
            commands::show_overlay,
            commands::hide_overlay,
            commands::toggle_overlay,
            commands::resize_overlay,
            commands::open_dashboard,
            commands::open_agent_wall,
            commands::close_agent_wall,
            commands::agent_wall_monitors,
            commands::move_agent_wall,
            commands::computer_banner,
            commands::computer_banner_state,
            commands::computer_stop_request,
            commands::audio_cancel,
            commands::ptt,
            commands::set_tray_listening,
            commands::set_tray_always_on,
            commands::set_tray_gaming,
            commands::set_tray_browser,
            commands::notify,
            commands::attention,
            commands::browser_open,
            commands::browser_supported,
            commands::browser_state,
            commands::browser_new_tab,
            commands::browser_close_tab,
            commands::browser_activate,
            commands::browser_navigate,
            commands::browser_go,
            commands::browser_place,
            commands::browser_do,
        ])
        .build(tauri::generate_context!());

    let app = match app {
        Ok(app) => app,
        Err(e) => {
            log::error!("failed to build Argus: {e}");
            eprintln!("failed to build Argus: {e}");
            std::process::exit(1);
        }
    };

    app.run(|handle, event| match event {
        // Closing the dashboard must not quit: Argus lives in the tray.
        RunEvent::ExitRequested { code: None, api, .. } => api.prevent_exit(),
        RunEvent::Exit => shutdown(handle),
        _ => {}
    });
}

struct StderrLogger;

impl log::Log for StderrLogger {
    fn enabled(&self, metadata: &log::Metadata) -> bool {
        metadata.level() <= log::max_level()
            && (metadata.target().starts_with("jarvis") || metadata.level() <= log::Level::Warn)
    }

    fn log(&self, record: &log::Record) {
        if self.enabled(record.metadata()) {
            eprintln!(
                "{} {:<5} [{}] {}",
                core_proc::timestamp(),
                record.level(),
                record.target(),
                record.args()
            );
        }
    }

    fn flush(&self) {}
}
