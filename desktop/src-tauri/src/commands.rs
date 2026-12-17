//! Tauri commands invoked by the React UI (both windows).

use std::sync::Arc;

use tauri::{AppHandle, Manager, State};
use tauri_plugin_autostart::ManagerExt;

use crate::{
    audio::{self, AudioStatus, AudioSystem, DeviceList},
    config::{read_local_token, ConfigStore, InputFallback},
    core_proc::{CoreStatus, CoreSupervisor},
    hotkeys, tray, windows,
};

#[tauri::command]
pub fn core_status(core: State<'_, Arc<CoreSupervisor>>) -> CoreStatus {
    core.status()
}

#[tauri::command]
pub fn restart_core(core: State<'_, Arc<CoreSupervisor>>) {
    core.restart();
}

#[tauri::command]
pub fn core_logs(core: State<'_, Arc<CoreSupervisor>>) -> Vec<String> {
    core.logs()
}

/// The database backups, newest first, for restoring one while core can't start.
#[tauri::command]
pub fn core_backups() -> Vec<crate::core_proc::BackupFile> {
    crate::core_proc::list_backups(&crate::config::jarvis_data_dir())
}

/// Stage a backup for core's next start and start it again. Only while core isn't running (it can't
/// start, or keeps stopping): a running core restores through `backups.restore`, which keeps a copy first.
#[tauri::command]
pub fn restore_core_backup(core: State<'_, Arc<CoreSupervisor>>, name: String) -> Result<(), String> {
    use crate::core_proc::CoreState;
    if !matches!(core.status().state, CoreState::Failed | CoreState::Crashed) {
        return Err("Argus is running, so restore from Settings → Backups instead.".into());
    }
    crate::core_proc::stage_restore(&crate::config::jarvis_data_dir(), &name)?;
    log::warn!("restore of {name} staged by the desktop app; restarting core");
    core.restart();
    Ok(())
}

/// Opens the Argus logs folder (core supervisor and core logs) in the file manager.
#[tauri::command]
pub fn open_logs_dir(app: AppHandle) -> Result<(), String> {
    use tauri_plugin_opener::OpenerExt;
    let dir = crate::config::jarvis_data_dir().join("logs");
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    app.opener()
        .open_path(dir.to_string_lossy().to_string(), None::<&str>)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn local_token() -> Result<String, String> {
    read_local_token()
}

#[tauri::command]
pub fn get_launch_at_login(app: AppHandle) -> bool {
    app.autolaunch().is_enabled().unwrap_or(false)
}

#[tauri::command]
pub fn set_launch_at_login(app: AppHandle, enabled: bool) -> Result<(), String> {
    let al = app.autolaunch();
    if enabled { al.enable() } else { al.disable() }.map_err(|e| e.to_string())
}

#[tauri::command]
pub fn set_hotkeys(
    app: AppHandle,
    cfg: State<'_, ConfigStore>,
    overlay: String,
    ptt: String,
) -> Result<(), String> {
    hotkeys::set(&app, &overlay, &ptt)?;
    cfg.update(|c| {
        c.overlay_hotkey = overlay.trim().to_string();
        c.ptt_hotkey = ptt.trim().to_string();
    })
}

/// Which global hotkeys another app has (see `hotkeys::status`).
#[tauri::command]
pub fn hotkey_status(app: AppHandle, cfg: State<'_, ConfigStore>) -> hotkeys::HotkeyStatus {
    let c = cfg.get();
    hotkeys::status(&app, [&c.overlay_hotkey, &c.ptt_hotkey])
}

#[tauri::command]
pub fn suspend_hotkeys(app: AppHandle, suspended: bool) {
    hotkeys::suspend(&app, suspended);
}

#[tauri::command]
pub async fn list_audio_devices() -> Result<DeviceList, String> {
    tauri::async_runtime::spawn_blocking(audio::list_devices)
        .await
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn set_audio_devices(
    audio: State<'_, AudioSystem>,
    cfg: State<'_, ConfigStore>,
    input: Option<String>,
    output: Option<String>,
) -> Result<(), String> {
    let input = input.filter(|s| !s.trim().is_empty());
    let output = output.filter(|s| !s.trim().is_empty());
    audio.set_devices(input.clone(), output.clone());
    cfg.update(|c| {
        c.input_device = input;
        c.output_device = output;
    })
}

#[tauri::command]
pub async fn set_input_fallback(
    audio: State<'_, AudioSystem>,
    cfg: State<'_, ConfigStore>,
    fallback: InputFallback,
) -> Result<(), String> {
    cfg.update(|c| c.input_fallback = fallback.clone())?;
    audio.set_input_fallback(fallback);
    Ok(())
}

/// Extra (not in the original contract): current audio status snapshot (same shape as the
/// `audio-status` event) so a freshly loaded window can render without waiting for a change.
#[tauri::command]
pub fn audio_status(audio: State<'_, AudioSystem>) -> AudioStatus {
    audio.shared.status()
}

#[tauri::command]
// A Webview, not a WebviewWindow: the main window stops being one while the Browser page shows a tab in it.
pub fn set_level_stream(webview: tauri::Webview, audio: State<'_, AudioSystem>, enabled: bool) {
    audio.set_level_subscription(webview.label(), enabled);
}

#[tauri::command]
pub fn show_overlay(app: AppHandle, focus: bool) {
    windows::show_overlay(&app, focus, None);
}

#[tauri::command]
pub fn hide_overlay(app: AppHandle) {
    windows::hide_overlay(&app);
}

#[tauri::command]
pub fn toggle_overlay(app: AppHandle) {
    windows::toggle_overlay(&app);
}

#[tauri::command]
pub fn resize_overlay(app: AppHandle, height: f64) {
    windows::resize_overlay(&app, height);
}

#[tauri::command]
pub async fn open_dashboard(app: AppHandle) {
    windows::open_dashboard(&app);
}

/// Async: building a window from a synchronous command can deadlock on Windows.
#[tauri::command]
pub async fn open_agent_wall(app: AppHandle) {
    windows::open_agent_wall(&app);
}

#[tauri::command]
pub async fn close_agent_wall(app: AppHandle) {
    windows::close_agent_wall(&app);
}

#[tauri::command]
pub async fn agent_wall_monitors(app: AppHandle) -> usize {
    windows::agent_wall_monitors(&app)
}

#[tauri::command]
pub async fn move_agent_wall(app: AppHandle, to_cursor: bool) {
    windows::move_agent_wall(&app, to_cursor);
}

/// Computer use: show, update or (null / not active) remove the banner. Async: it may build a window.
#[tauri::command]
pub async fn computer_banner(app: AppHandle, state: Option<serde_json::Value>) {
    windows::computer_banner(&app, state);
}

/// The banner page reads the current state when it loads (the first update may arrive before it listens).
#[tauri::command]
pub fn computer_banner_state() -> Option<serde_json::Value> {
    windows::computer_banner_state()
}

/// The banner's Stop: relayed to core by the overlay, like the stop key.
#[tauri::command]
pub fn computer_stop_request(app: AppHandle) {
    hotkeys::computer_stop(&app);
}

#[tauri::command]
pub fn audio_cancel(audio: State<'_, AudioSystem>) {
    audio.cancel();
}

#[tauri::command]
pub fn ptt(app: AppHandle, down: bool) {
    hotkeys::ptt(&app, down, false);
}

#[tauri::command]
pub fn set_tray_listening(app: AppHandle, enabled: bool) {
    tray::set_listening(&app, enabled);
}

#[tauri::command]
pub fn set_tray_always_on(app: AppHandle, enabled: bool) {
    tray::set_always_on(&app, enabled);
}

/// "Open the browser" in the tray: out on a PC connected to a main PC (its browser is the main PC's).
#[tauri::command]
pub fn set_tray_browser(app: AppHandle, shown: bool) {
    tray::set_browser(&app, shown);
}

#[tauri::command]
pub fn set_tray_gaming(app: AppHandle, enabled: bool) {
    tray::set_gaming(&app, enabled);
}

#[tauri::command]
pub fn notify(app: AppHandle, title: String, body: String) {
    crate::notify(&app, &title, &body);
}

/// Where the user's attention is: is the dashboard in front, is the popup showing, and how long
/// since the last keyboard or mouse input (for "notify me when I'm away" and the morning briefing).
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Attention {
    dashboard_front: bool,
    overlay_visible: bool,
    idle_ms: u64,
    /// Windows says a fullscreen game ("game"), another fullscreen app ("fullscreen") or a presentation
    /// ("presentation") is in front: Argus holds notices that can wait. None = free.
    busy: Option<&'static str>,
    /// The process name of the app in front ("Code.exe"), never its window title: typing in an editor holds
    /// notices that can wait, and "remind me when I open Spotify" goes off. None = unknown.
    app: Option<String>,
}

#[tauri::command]
pub fn attention(app: AppHandle) -> Attention {
    let overlay_visible = app
        .get_webview_window(windows::OVERLAY)
        .is_some_and(|w| w.is_visible().unwrap_or(false));
    Attention {
        dashboard_front: windows::dashboard_in_front(&app),
        overlay_visible,
        idle_ms: idle_ms(),
        busy: busy_state(),
        app: foreground_app(),
    }
}

#[cfg(windows)]
fn foreground_app() -> Option<String> {
    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{OpenProcess, QueryFullProcessImageNameW, PROCESS_NAME_WIN32, PROCESS_QUERY_LIMITED_INFORMATION};
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetForegroundWindow, GetWindowThreadProcessId};
    // SAFETY: plain Win32 calls with valid out-pointers; the process handle is closed before returning.
    let hwnd = unsafe { GetForegroundWindow() };
    if hwnd.is_null() {
        return None;
    }
    let mut pid: u32 = 0;
    unsafe { GetWindowThreadProcessId(hwnd, &mut pid) };
    if pid == 0 {
        return None;
    }
    let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if process.is_null() {
        return None;
    }
    let mut buf = [0u16; 1024];
    let mut len = buf.len() as u32;
    let ok = unsafe { QueryFullProcessImageNameW(process, PROCESS_NAME_WIN32, buf.as_mut_ptr(), &mut len) } != 0;
    unsafe { CloseHandle(process) };
    if !ok || len == 0 {
        return None;
    }
    let path = String::from_utf16_lossy(&buf[..len as usize]);
    path.rsplit(['\\', '/']).next().filter(|s| !s.is_empty()).map(str::to_string)
}

#[cfg(not(windows))]
fn foreground_app() -> Option<String> {
    None
}

#[cfg(windows)]
fn busy_state() -> Option<&'static str> {
    use windows_sys::Win32::UI::Shell::{
        SHQueryUserNotificationState, QUERY_USER_NOTIFICATION_STATE, QUNS_BUSY, QUNS_PRESENTATION_MODE, QUNS_RUNNING_D3D_FULL_SCREEN,
    };
    let mut state: QUERY_USER_NOTIFICATION_STATE = 0;
    // SAFETY: plain Win32 call with a valid out-pointer.
    if unsafe { SHQueryUserNotificationState(&mut state) } < 0 {
        return None;
    }
    match state {
        QUNS_RUNNING_D3D_FULL_SCREEN => Some("game"),
        QUNS_BUSY => Some("fullscreen"),
        QUNS_PRESENTATION_MODE => Some("presentation"),
        _ => None,
    }
}

#[cfg(not(windows))]
fn busy_state() -> Option<&'static str> {
    None
}

#[cfg(windows)]
fn idle_ms() -> u64 {
    use windows_sys::Win32::System::SystemInformation::GetTickCount;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetLastInputInfo, LASTINPUTINFO};
    let mut info = LASTINPUTINFO { cbSize: std::mem::size_of::<LASTINPUTINFO>() as u32, dwTime: 0 };
    // SAFETY: plain Win32 call with a correctly sized out-struct.
    let ok = unsafe { GetLastInputInfo(&mut info) } != 0;
    if !ok {
        return 0;
    }
    let now = unsafe { GetTickCount() };
    u64::from(now.wrapping_sub(info.dwTime))
}

#[cfg(not(windows))]
fn idle_ms() -> u64 {
    0
}

/// Unsubscribe a window from level events when it is destroyed.
pub fn on_window_destroyed(app: &AppHandle, label: &str) {
    if let Some(audio) = app.try_state::<AudioSystem>() {
        audio.set_level_subscription(label, false);
    }
}

// ───────────── the built-in browser (1.19, browser.rs) ─────────────
// Async: on Windows a webview made from a synchronous command (the main thread) deadlocks.

/// The Browser page is on screen: at least one tab the owner can see.
#[tauri::command]
pub async fn browser_open(app: AppHandle) -> Result<(), String> {
    crate::browser::open(&app)
}

/// The built-in browser works on this platform (WebView2 with a DevTools port: Windows only).
#[tauri::command]
pub fn browser_supported() -> bool {
    cfg!(windows)
}

#[tauri::command]
pub async fn browser_state(app: AppHandle) -> crate::browser::State {
    crate::browser::state(&app)
}

#[tauri::command]
pub async fn browser_new_tab(app: AppHandle, url: Option<String>, background: Option<bool>) -> Result<String, String> {
    crate::browser::new_tab(&app, url.as_deref(), background.unwrap_or(false))
}

#[tauri::command]
pub async fn browser_close_tab(app: AppHandle, id: String) -> Result<(), String> {
    crate::browser::close_tab(&app, &id)
}

#[tauri::command]
pub async fn browser_activate(app: AppHandle, id: String) -> Result<(), String> {
    crate::browser::activate(&app, &id)
}

#[tauri::command]
pub async fn browser_navigate(app: AppHandle, id: String, url: String) -> Result<(), String> {
    crate::browser::navigate(&app, &id, &url)
}

/// back, forward, reload or stop in a tab.
#[tauri::command]
pub async fn browser_go(app: AppHandle, id: String, how: String) -> Result<(), String> {
    crate::browser::go(&app, &id, &how)
}

/// Where the Browser page shows the tab (main window client area, CSS px; null: the page left the screen), and the
/// page's floating things over it (cut out of the tab).
#[tauri::command]
pub async fn browser_place(app: AppHandle, rect: Option<crate::browser::Rect>, holes: Option<Vec<crate::browser::Rect>>) {
    crate::browser::place(&app, rect, holes.unwrap_or_default());
}

/// One thing core asks of the browser (`browser.do`, relayed by the overlay). Never takes the keyboard.
#[tauri::command]
pub async fn browser_do(app: AppHandle, op: serde_json::Value) -> Result<Option<String>, String> {
    // Google Voice's own webviews (phone.rs) share this relay.
    if let Some(r) = crate::phone::run_op(&app, &op) {
        return r;
    }
    crate::browser::run_op(&app, &op)
}
