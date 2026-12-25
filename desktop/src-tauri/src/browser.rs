//! The built-in browser (1.19): a page of the app's main window (the dashboard's Browser page), whose tabs are
//! WebView2 webviews (Edge's engine) on their own profile folder, %LOCALAPPDATA%\Argus Browser, started with a
//! DevTools port on 127.0.0.1, so core can drive them with Playwright (core/src/browser/inapp.ts, session.ts) without
//! the mouse or keyboard. The owner uses the same tabs by hand.
//!
//! Where the tabs live: every tab is a child webview of a host window ("browser") the owner never sees: cloaked (DWM
//! doesn't draw it), off every monitor, out of the taskbar and Alt+Tab, never activated. It isn't hidden: a hidden
//! WebView2 stops painting, and Argus reads, clicks and photographs tabs whatever page the owner is on. While the
//! Browser page is on screen it reports the rectangle its page area takes (`place`), and the tab shown is moved into
//! the main window there (`Webview::reparent`, which moves wry's own child window: a SetParent, no reload); it goes
//! back to the host when the owner leaves the page, minimises or closes the main window, or picks another tab. Why a
//! host and not tabs made in the main window itself: closing the main window destroys it (to give its memory back),
//! which would close every tab and stop a job under way, and a phone's request or research needs tabs while it isn't
//! open at all.
//!
//! The page's own floating things (the Ctrl+K palette, menus, dialogs, toasts, the approvals dock) are DOM under the
//! native tab, so the page sends their rectangles too (`holes`) and the tab's window gets a region with those cut out:
//! the page stays live around them and they show through.
//!
//! Which tab is which for core: each tab defines `window.__jarvisTab` (its id, "b3") in an init script, and a blank tab
//! starts at `about:blank#jarvis-b3`. Pages from the web have no way into the app: Tauri refuses IPC from any origin
//! that isn't the app's own unless a capability names it, and none does.
//!
//! A window with a child webview from elsewhere isn't a WebviewWindow any more (Tauri's `is_webview_window`), so the
//! main window and the host are looked up with `get_window` / `get_webview`, never `get_webview_window`. Webviews are
//! made and moved from async commands or other threads only: on Windows, creating one in a synchronous command or an
//! event handler deadlocks (wry#583), and a reparent waits for the main thread.
//!
//! Sized pop-ups ("Sign in with…") are windows of the app's own ("browser-popup-N", `popup`), handed to WebView2 as
//! the page's new window so `window.opener` still works: they follow the tabs' rules (no app pages, left out of
//! screen captures during computer use); they are the only browser windows the owner sees. Research tabs (`quiet`)
//! stay in the host, are never shown or made active.

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, MutexGuard, Once};
use std::time::{Duration, Instant, SystemTime};

use serde::{Deserialize, Serialize};
use tauri::{
    webview::{NewWindowFeatures, NewWindowResponse, PageLoadEvent, WebviewBuilder, WebviewWindowBuilder},
    window::{Color, WindowBuilder},
    AppHandle, Emitter, Listener, LogicalPosition, LogicalSize, Manager, Url, WebviewUrl, WindowEvent, Wry,
};

use crate::windows::DASHBOARD;

/// The host window that holds the tabs (never seen).
pub const BROWSER: &str = "browser";
const TAB_PREFIX: &str = "browser-tab-";
const POPUP_PREFIX: &str = "browser-popup-";
/// A tab's size before the Browser page has ever reported one (logical px).
const DEFAULT_SIZE: (f64, f64) = (1180.0, 760.0);

#[derive(Clone, Serialize, Debug, PartialEq)]
pub struct Tab {
    pub id: String,
    pub url: String,
    pub title: String,
    pub loading: bool,
    /// A research tab (`newTab` with `quiet`): never shown or active, left out of the page's tab strip.
    #[serde(skip_serializing_if = "is_false")]
    pub quiet: bool,
}

fn is_false(b: &bool) -> bool {
    !*b
}

/// What the Browser page shows and what core is told (`browser.report`).
#[derive(Clone, Serialize, Debug, PartialEq)]
pub struct State {
    /// The tab shown is on screen in the Browser page.
    pub open: bool,
    pub tabs: Vec<Tab>,
    pub active: Option<String>,
    pub port: Option<u16>,
}

/// A rectangle in the main window's client area, logical px (the page's CSS pixels).
#[derive(Clone, Copy, Debug, PartialEq, Deserialize)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

struct Inner {
    tabs: Vec<Tab>,
    active: Option<String>,
    next: u32,
    /// Where the Browser page wants the tab shown (None: the page isn't on screen).
    place: Option<Rect>,
    /// The page's floating things over that area (`holes_in`).
    holes: Vec<Rect>,
    /// The tab now in the main window (moved there by `apply`).
    embedded: Option<String>,
    /// The main window is closing: nothing goes into it any more.
    dash_closing: bool,
    /// The main window was left out of screen captures because a tab is in it (`HIDDEN_FROM_CAPTURE`).
    dash_hidden: bool,
    /// The tabs' size (logical px): the page area's last real size.
    size: (f64, f64),
    /// The engine's DevTools port, read from DevToolsActivePort once the browser process started (`find_port`).
    port: Option<u16>,
    /// Bumped whenever the browser process may change (the last tab closed): a port search for an older one stops.
    port_gen: u64,
    /// When this browser process's first tab was made: a DevToolsActivePort older than that is a previous run's.
    port_since: SystemTime,
    /// A port search is running for `port_gen`.
    seeking: bool,
    /// Open pop-up windows' labels.
    popups: Vec<String>,
    next_popup: u32,
}

/// Offers to save a sign-in the owner types (see the file). Not in research tabs or pop-ups.
const LOGIN_JS: &str = include_str!("login_capture.js");

/// What `LOGIN_JS` says was typed, as WebView2 hands it over. Any page can send one, but only about itself: the address
/// is WebView2's word, never the page's.
#[derive(Deserialize)]
struct LoginMessage {
    #[serde(rename = "jarvisLogin")]
    login: TypedLogin,
}

#[derive(Deserialize)]
struct TypedLogin {
    #[serde(default)]
    username: String,
    #[serde(default)]
    password: String,
}

/// To the Browser page ("browser-login"), which asks core whether to offer saving it. Holds a password: never logged.
#[derive(Clone, Serialize)]
struct LoginTyped {
    tab: String,
    url: String,
    username: String,
    password: String,
}

/// A sign-in message from the page at `url`, or None: another kind of message, not https, or oversized.
fn typed_login(tab: &str, url: &str, json: &str) -> Option<LoginTyped> {
    if json.len() > 8 * 1024 || !url.starts_with("https://") {
        return None;
    }
    let TypedLogin { username, password } = serde_json::from_str::<LoginMessage>(json).ok()?.login;
    Some(LoginTyped { tab: tab.to_string(), url: url.to_string(), username, password })
}

/// Set while Argus uses the screen (computer use): the browser's windows are then left out of every screen capture.
static HIDDEN_FROM_CAPTURE: AtomicBool = AtomicBool::new(false);

static INNER: Mutex<Inner> = Mutex::new(Inner {
    tabs: Vec::new(),
    active: None,
    next: 0,
    place: None,
    holes: Vec::new(),
    embedded: None,
    dash_closing: false,
    dash_hidden: false,
    size: DEFAULT_SIZE,
    port: None,
    port_gen: 0,
    port_since: SystemTime::UNIX_EPOCH,
    seeking: false,
    popups: Vec::new(),
    next_popup: 0,
});

/// Held while the host or a tab is being made. Two opens at once (a double click, or the owner and Argus together)
/// used to both see "no window", so the second build failed on the taken label and a second blank tab could appear.
/// With this the second waits, then finds the host and its first tab. Never taken on the main thread (the event
/// handlers there use only INNER), so waiting on the main thread while holding it can't deadlock.
static MAKING: Mutex<()> = Mutex::new(());

fn making() -> MutexGuard<'static, ()> {
    MAKING.lock().unwrap_or_else(|e| e.into_inner())
}

/// Held while `apply` moves tabs between the host and the main window, so two moves never interleave.
static PLACING: Mutex<()> = Mutex::new(());

fn with<T>(f: impl FnOnce(&mut Inner) -> T) -> T {
    let mut g = INNER.lock().unwrap_or_else(|e| e.into_inner());
    f(&mut g)
}

fn label(id: &str) -> String {
    format!("{TAB_PREFIX}{id}")
}

/// The browser process may be gone (no tabs left): its port goes with it, and the next one's is read afresh.
fn forget_port(s: &mut Inner) {
    s.port = None;
    s.port_gen += 1;
    s.seeking = false;
}

/// %LOCALAPPDATA%\Argus Browser (config.rs `named_dir`): outside the NSIS install folder (%LOCALAPPDATA%\Argus), which an uninstall may clean.
pub fn profile_dir() -> PathBuf {
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    crate::config::named_dir(&base, " Browser")
}

/// The arguments every webview on the profile starts with (WebView2 needs the same ones for every webview on one
/// folder). Port 0: the engine takes a free port itself as it starts and writes it to DevToolsActivePort
/// (`find_port`). A port picked here by binding and freeing it could be taken by another program before WebView2
/// started, which may be hours later.
pub fn browser_args() -> String {
    // msWebOOUI / msPdfOOUI: Edge's own pop-up UI pieces, which Tauri also turns off. SmartScreen stays on: this is a
    // browser for everyday use. --disable-backgrounding-occluded-windows: tabs in the host (never on screen) and the
    // tab behind a covering window keep painting, for Argus's reads and screenshots.
    "--remote-debugging-port=0 --remote-debugging-address=127.0.0.1 --disable-features=msWebOOUI,msPdfOOUI --disable-backgrounding-occluded-windows"
        .to_string()
}

/// Where the engine writes its port: WebView2 keeps its Chromium profile in `EBWebView` inside the folder it's
/// given (the folder itself is checked too).
fn port_files() -> [PathBuf; 2] {
    let d = profile_dir();
    [d.join("EBWebView").join("DevToolsActivePort"), d.join("DevToolsActivePort")]
}

/// DevToolsActivePort's first line is the port.
fn parse_port_file(text: &str) -> Option<u16> {
    text.lines().next()?.trim().parse::<u16>().ok().filter(|p| *p > 0)
}

fn read_port_file(p: &Path) -> Option<(u16, SystemTime)> {
    let port = parse_port_file(&std::fs::read_to_string(p).ok()?)?;
    let at = std::fs::metadata(p).ok()?.modified().ok()?;
    Some((port, at))
}

/// A DevTools endpoint's /json/version answer. `edge`: also its user agent is WebView2's (Edg/), for a file that may
/// be a previous run's, whose port another browser may have now.
fn is_devtools_answer(answer: &str, edge: bool) -> bool {
    answer.contains("webSocketDebuggerUrl") && (!edge || answer.contains("Edg/"))
}

/// The request `devtools_answers` sends. HTTP/1.1: Chromium's DevTools server closes an HTTP/1.0 request with an empty
/// reply (seen on Windows with WebView2 and Edge, 2026-12-14), so with 1.0 no port was ever trusted.
const VERSION_REQUEST: &[u8] = b"GET /json/version HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n";

/// A whole HTTP response is in `buf`: the headers and `Content-Length` bytes after them. Chromium keeps the
/// connection open after answering (even with `Connection: close`), so the reader can't wait for it to close.
fn response_complete(buf: &[u8]) -> bool {
    let Some(end) = buf.windows(4).position(|w| w == b"\r\n\r\n") else { return false };
    let head = String::from_utf8_lossy(&buf[..end]).to_ascii_lowercase();
    let len = head.lines().find_map(|l| l.strip_prefix("content-length:").and_then(|v| v.trim().parse::<usize>().ok()));
    match len {
        Some(n) => buf.len() >= end + 4 + n,
        None => false,
    }
}

fn devtools_answers(port: u16, edge: bool) -> bool {
    use std::io::{Read, Write};
    let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
    let Ok(mut s) = std::net::TcpStream::connect_timeout(&addr, Duration::from_millis(500)) else { return false };
    let _ = s.set_read_timeout(Some(Duration::from_millis(1500)));
    let _ = s.set_write_timeout(Some(Duration::from_millis(500)));
    if s.write_all(VERSION_REQUEST).is_err() {
        return false;
    }
    let mut body = Vec::new();
    let mut chunk = [0u8; 4096];
    // Until the whole answer is in, the server closes, 16 KB, or 1.5 s without a byte.
    while body.len() < 16 * 1024 && !response_complete(&body) {
        match s.read(&mut chunk) {
            Ok(0) | Err(_) => break,
            Ok(n) => body.extend_from_slice(&chunk[..n]),
        }
    }
    is_devtools_answer(&String::from_utf8_lossy(&body), edge)
}

/// Reads the port of the browser process the first tab started (it writes the file shortly after it starts), then
/// tells the page and core. A file from before this process's first tab is trusted only after 3 s with no newer
/// one (the process may still be the earlier one, which doesn't write it again) and only if WebView2 answers there.
fn find_port(app: AppHandle, gen: u64, since: SystemTime) {
    std::thread::spawn(move || {
        let start = Instant::now();
        while start.elapsed() < Duration::from_secs(20) {
            if with(|s| s.port_gen != gen) {
                return;
            }
            let waited = start.elapsed() > Duration::from_secs(3);
            for f in port_files() {
                let Some((port, at)) = read_port_file(&f) else { continue };
                // 2 s of slack for file-time granularity.
                let fresh = at + Duration::from_secs(2) >= since;
                if !(fresh || waited) || !devtools_answers(port, !fresh) {
                    continue;
                }
                let set = with(|s| {
                    if s.port_gen != gen {
                        return false;
                    }
                    s.seeking = false;
                    s.port = Some(port);
                    true
                });
                if set {
                    changed(&app);
                }
                return;
            }
            std::thread::sleep(Duration::from_millis(if waited { 250 } else { 100 }));
        }
        with(|s| {
            if s.port_gen == gen {
                s.seeking = false;
            }
        });
        log::warn!("browser: the engine's DevTools port never showed up (no fresh DevToolsActivePort that answers)");
    });
}

/// What the address bar may open: http(s), and about:blank. Everything else (file:, javascript:, app schemes) is refused.
pub fn allowed_url(raw: &str) -> Option<Url> {
    let url = Url::parse(raw.trim()).ok()?;
    match url.scheme() {
        "http" | "https" if is_app_host(&url) => None,
        "http" | "https" => Some(url),
        "about" if url.path() == "blank" => Some(url),
        _ => None,
    }
}

/// The app's own pages and IPC (`http://tauri.localhost`, `ipc.localhost`, `asset.localhost`): Tauri serves them in
/// every webview, tabs included, and a page there counts as local, so it may call the app's commands. A tab must
/// never load one, by typing or by a page's link or redirect (`on_navigation`).
pub(crate) fn is_app_host(url: &Url) -> bool {
    matches!(url.host_str().map(|h| h.trim_end_matches('.').to_ascii_lowercase()).as_deref(), Some("tauri.localhost" | "ipc.localhost" | "asset.localhost"))
}

/// A title WebView2 reports for a page with none is its address; a blank tab's (`about:blank#jarvis-b3`) means nothing
/// to the owner, so it's dropped (the page shows "New tab").
fn shown_title(title: &str) -> String {
    if title.trim_start().starts_with("about:blank") {
        String::new()
    } else {
        title.to_string()
    }
}

pub fn state(app: &AppHandle) -> State {
    // Pages that change their address without loading (a web app's own navigation) don't fire a page load: ask.
    let ids: Vec<String> = with(|s| s.tabs.iter().map(|t| t.id.clone()).collect());
    for id in ids {
        if let Some(wv) = app.get_webview(&label(&id)) {
            if let Ok(u) = wv.url() {
                let u = u.to_string();
                with(|s| {
                    if let Some(t) = s.tabs.iter_mut().find(|t| t.id == id) {
                        t.url = u;
                    }
                });
            }
        }
    }
    with(|s| State {
        open: s.embedded.is_some(),
        tabs: s.tabs.clone(),
        active: s.active.clone(),
        port: if s.tabs.is_empty() { None } else { s.port },
    })
}

/// Tell the Browser page and the overlay (which passes it on to core) after every change.
fn changed(app: &AppHandle) {
    let st = state(app);
    let _ = app.emit("browser-state", st);
}

/// A size worth laying pages out in: a minimised window or a page area not laid out yet can report 0×0 (or a few px).
fn usable_size(w: f64, h: f64) -> Option<(f64, f64)> {
    (w >= 100.0 && h >= 100.0).then_some((w, h))
}

/// The holes to cut in the tab shown, in its own coordinates: each floating thing's rectangle (main window client
/// coordinates) moved to the page's origin and clipped to the page; ones outside it are dropped.
fn holes_in(page: Rect, holes: &[Rect]) -> Vec<Rect> {
    holes
        .iter()
        .filter_map(|h| {
            let x0 = (h.x - page.x).max(0.0);
            let y0 = (h.y - page.y).max(0.0);
            let x1 = (h.x + h.w - page.x).min(page.w);
            let y1 = (h.y + h.h - page.y).min(page.h);
            (x1 > x0 && y1 > y0).then_some(Rect { x: x0, y: y0, w: x1 - x0, h: y1 - y0 })
        })
        .collect()
}

/// The main window, while a tab may sit in it: open, shown, not minimised, not closing.
fn usable_dashboard(app: &AppHandle) -> Option<tauri::Window> {
    if with(|s| s.dash_closing) {
        return None;
    }
    app.get_window(DASHBOARD).filter(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false))
}

/// Puts every tab where it belongs: the active one in the main window over the Browser page while the page is on
/// screen, every other tab (and that one, otherwise) in the host, all at the page area's size so switching tabs or
/// pages never relays a page out. Moves wait for the main thread: never call this on it (see `apply_soon`).
pub fn apply(app: &AppHandle) {
    let _placing = PLACING.lock().unwrap_or_else(|e| e.into_inner());
    let Some(host) = app.get_window(BROWSER) else { return };
    let dash = usable_dashboard(app);
    let (place, holes, active, was, ids) = with(|s| (s.place, s.holes.clone(), s.active.clone(), s.embedded.clone(), s.tabs.iter().map(|t| t.id.clone()).collect::<Vec<_>>()));
    let target = if place.is_some() && dash.is_some() { active } else { None };
    let (w, h) = match place.and_then(|p| usable_size(p.w, p.h)) {
        Some(sz) => {
            with(|s| s.size = sz);
            sz
        }
        None => with(|s| s.size),
    };
    // The tab that was in the main window and shouldn't be any more goes back first.
    if let Some(e) = was.as_ref().filter(|e| Some(*e) != target.as_ref()) {
        if let Some(wv) = app.get_webview(&label(e)) {
            native::set_holes(&wv, &[], 1.0);
            match wv.reparent(&host) {
                Ok(()) => native::moved(&wv),
                Err(err) => log::warn!("browser: couldn't move tab {e} back out of the main window: {err}"),
            }
        }
        with(|s| s.embedded = None);
    }
    if let (Some(t), Some(d)) = (target.as_ref(), dash.as_ref()) {
        if was.as_ref() != Some(t) {
            if let Some(wv) = app.get_webview(&label(t)) {
                match wv.reparent(d) {
                    Ok(()) => {
                        native::raise(&wv);
                        native::moved(&wv);
                        with(|s| s.embedded = Some(t.clone()));
                    }
                    Err(err) => log::warn!("browser: couldn't show tab {t} in the main window: {err}"),
                }
            }
        }
    }
    let now = with(|s| s.embedded.clone());
    for id in &ids {
        let Some(wv) = app.get_webview(&label(id)) else { continue };
        let _ = wv.set_size(LogicalSize::new(w, h));
        match (Some(id) == now.as_ref(), place) {
            (true, Some(p)) => {
                let _ = wv.set_position(LogicalPosition::new(p.x, p.y));
                let scale = dash.as_ref().and_then(|d| d.scale_factor().ok()).unwrap_or(1.0);
                native::set_holes(&wv, &holes_in(Rect { x: p.x, y: p.y, w, h }, &holes), scale);
            }
            _ => {
                let _ = wv.set_position(LogicalPosition::new(0.0, 0.0));
            }
        }
    }
    let _ = host.set_size(LogicalSize::new(w, h));
    // While Argus uses the screen, the main window holding a tab is left out of screen captures like the tab was.
    let hide = HIDDEN_FROM_CAPTURE.load(Ordering::Relaxed) && now.is_some();
    if with(|s| std::mem::replace(&mut s.dash_hidden, hide)) != hide {
        if let Some(d) = app.get_window(DASHBOARD) {
            window_affinity(&d, hide);
        }
    }
    if was != now {
        changed(app);
    }
}

/// `apply` from anywhere (event handlers on the main thread included): on a thread of its own.
pub fn apply_soon(app: &AppHandle) {
    let app = app.clone();
    std::thread::spawn(move || apply(&app));
}

/// Whether the main window could hold a tab when last looked at (shown and not minimised).
static DASH_USABLE: AtomicBool = AtomicBool::new(false);

/// The main window was resized, minimised or restored (Windows reports all three as resizes): a tab moves out of it
/// when it's minimised, so Argus's reads and screenshots keep a painted page, and back when it returns. Sizes are
/// the page's business (it reports its area again).
pub fn dashboard_resized(app: &AppHandle) {
    let usable = app.get_window(DASHBOARD).is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false));
    if DASH_USABLE.swap(usable, Ordering::Relaxed) != usable && with(|s| s.place.is_some() || s.embedded.is_some()) {
        apply_soon(app);
    }
}

/// The Browser page's area (None: the page left the screen) and the floating things over it. From the page.
pub fn place(app: &AppHandle, rect: Option<Rect>, holes: Vec<Rect>) {
    let rect = rect.filter(|r| r.w.is_finite() && r.h.is_finite() && r.x.is_finite() && r.y.is_finite() && r.w > 0.0 && r.h > 0.0);
    let holes: Vec<Rect> = holes.into_iter().filter(|r| r.w.is_finite() && r.h.is_finite() && r.x.is_finite() && r.y.is_finite()).take(32).collect();
    with(|s| {
        s.place = rect;
        s.holes = holes;
    });
    DASH_USABLE.store(app.get_window(DASHBOARD).is_some_and(|w| w.is_visible().unwrap_or(false) && !w.is_minimized().unwrap_or(false)), Ordering::Relaxed);
    apply(app);
}

/// Whether a tab sits in the main window now (its close must first move it out: `dashboard_closing`).
pub fn has_embedded() -> bool {
    with(|s| s.embedded.is_some())
}

/// The main window is closing (its ×, Alt+F4, the taskbar): the tab in it goes back to the host first, or it would be
/// destroyed with the window. Off the main thread.
pub fn dashboard_closing(app: &AppHandle) {
    with(|s| s.dash_closing = true);
    apply(app);
}

/// The main window is gone. A tab still in it (closed some other way) went with it.
pub fn dashboard_destroyed(app: &AppHandle) {
    let lost = with(|s| {
        s.dash_closing = false;
        s.place = None;
        s.holes.clear();
        s.dash_hidden = false;
        s.embedded.take()
    });
    if let Some(id) = lost {
        log::warn!("browser: tab {id} closed with the main window");
        with(|s| {
            s.tabs.retain(|t| t.id != id);
            if s.active.as_deref() == Some(id.as_str()) {
                s.active = s.tabs.iter().rev().find(|t| !t.quiet).map(|t| t.id.clone());
            }
            if s.tabs.is_empty() {
                forget_port(s);
            }
        });
    }
    changed(app);
}

/// The host, made if there is none. Call with `making()` held, off the main thread.
fn ensure_host(app: &AppHandle) -> Result<tauri::Window, String> {
    if let Some(win) = app.get_window(BROWSER) {
        return Ok(win);
    }
    let (w, h) = with(|s| s.size);
    let win = WindowBuilder::new(app, BROWSER)
        .title("Argus Browser")
        .inner_size(w, h)
        .decorations(false)
        .skip_taskbar(true)
        .focused(false)
        .visible(false)
        .background_color(Color(0x1C, 0x1C, 0x1F, 0xFF))
        .build()
        .map_err(|e| e.to_string())?;
    // Cloaked, off every monitor, a tool window that never activates, then shown (no activation): see the top of the file.
    native::make_host(&win);
    if HIDDEN_FROM_CAPTURE.load(Ordering::Relaxed) {
        window_affinity(&win, true);
    }
    listen_for_closes(app);
    let handle = app.clone();
    win.on_window_event(move |e| {
        if let WindowEvent::Destroyed = e {
            // Not something the owner can do (they never see it); the app quitting.
            with(|s| {
                s.tabs.clear();
                s.active = None;
                s.embedded = None;
                forget_port(s);
            });
            changed(&handle);
        }
    });
    Ok(win)
}

/// The owner opened the Browser page: at least one tab they can see (research tabs don't count). Core's `ensure`
/// does the same, without showing anything.
pub fn open(app: &AppHandle) -> Result<(), String> {
    let _making = making();
    ensure_host(app)?;
    if with(|s| !s.tabs.iter().any(|t| !t.quiet)) {
        make_tab(app, None, false, false)?;
    }
    Ok(())
}

/// A new tab at `url` (else blank); `background`: behind the tab shown. Returns its id.
pub fn new_tab(app: &AppHandle, url: Option<&str>, background: bool) -> Result<String, String> {
    new_tab_with(app, url, background, false)
}

/// `new_tab`, and `quiet`: a research tab (see `Tab::quiet`).
pub fn new_tab_with(app: &AppHandle, url: Option<&str>, background: bool, quiet: bool) -> Result<String, String> {
    let _making = making();
    ensure_host(app)?;
    make_tab(app, url, background, quiet)
}

/// `native::make_host` / `native::raise`, for the phone line's window (phone.rs).
pub(crate) fn make_host(win: &tauri::Window) {
    native::make_host(win);
    if HIDDEN_FROM_CAPTURE.load(Ordering::Relaxed) {
        window_affinity(win, true);
    }
}

pub(crate) fn raise(wv: &tauri::Webview) {
    native::raise(wv);
}

pub(crate) fn moved(wv: &tauri::Webview) {
    native::moved(wv);
}

/// One thing core asks of the browser (`browser.do`): commands.rs's `browser_do` hands its op here.
pub fn run_op(app: &AppHandle, op: &serde_json::Value) -> Result<Option<String>, String> {
    let s = |k: &str| op.get(k).and_then(|v| v.as_str()).map(str::to_string);
    let b = |k: &str| op.get(k).and_then(|v| v.as_bool()).unwrap_or(false);
    match s("op").as_deref() {
        Some("ensure") => open(app).map(|_| None),
        Some("newTab") => new_tab_with(app, s("url").as_deref(), b("background"), b("quiet")).map(Some),
        Some("focus") => activate(app, &s("tab").unwrap_or_default()).map(|_| None),
        Some("close") => close_tab(app, &s("tab").unwrap_or_default()).map(|_| None),
        other => Err(format!("Unknown browser op {other:?}.")),
    }
}

/// Makes a tab in the host (which must exist). Call with `making()` held.
fn make_tab(app: &AppHandle, url: Option<&str>, background: bool, quiet: bool) -> Result<String, String> {
    let win = app.get_window(BROWSER).ok_or("The browser didn't start.")?;
    let given = match url {
        Some(u) => Some(allowed_url(u).ok_or_else(|| format!("The browser opens only web addresses, not {u}."))?),
        None => None,
    };
    let id = with(|s| {
        s.next += 1;
        if s.tabs.is_empty() {
            // The first tab starts the browser process (or joins one still closing): its port is read afresh.
            forget_port(s);
            s.port_since = SystemTime::now();
        }
        format!("b{}", s.next)
    });
    let start = match given {
        Some(u) => u,
        None => Url::parse(&format!("about:blank#jarvis-{id}")).map_err(|e| e.to_string())?,
    };
    let dir = profile_dir();
    let _ = std::fs::create_dir_all(&dir);
    let tab_id = id.clone();
    let load_app = app.clone();
    let title_app = app.clone();
    let popup_app = app.clone();
    let builder = WebviewBuilder::new(label(&id), WebviewUrl::External(start.clone()))
        .data_directory(dir)
        .additional_browser_args(&browser_args())
        .initialization_script(format!("Object.defineProperty(window, \"__jarvisTab\", {{ value: {:?} }});", id))
        .initialization_script(if quiet { "" } else { LOGIN_JS })
        .zoom_hotkeys_enabled(true)
        // Made in the host, which is never active: no keyboard until the owner clicks the page.
        .focused(false)
        // A link, redirect or script can't take a tab to the app's own pages (see `is_app_host`). Other schemes are
        // the engine's business (it refuses file: and data: from the web itself; blob: PDFs must still open).
        .on_navigation(|u| !is_app_host(u))
        .on_page_load(move |_wv, payload| {
            let url = payload.url().to_string();
            let loading = matches!(payload.event(), PageLoadEvent::Started);
            let id = tab_id.clone();
            with(|s| {
                if let Some(t) = s.tabs.iter_mut().find(|t| t.id == id) {
                    t.url = url;
                    t.loading = loading;
                }
            });
            changed(&load_app);
        })
        .on_document_title_changed({
            let id = id.clone();
            move |_wv, title| {
                let title = shown_title(&title);
                with(|s| {
                    if let Some(t) = s.tabs.iter_mut().find(|t| t.id == id) {
                        t.title = title;
                    }
                });
                changed(&title_app);
            }
        })
        .on_new_window({
            let id = id.clone();
            move |url, features| new_window(&popup_app, Some(&id), url, features)
        });
    // Every tab gets the page area's size, whether or not the page is on screen: a tab made while the main window was
    // minimised once got its 0×0 (WebView2 made a 144×1 page, which Argus read and photographed as a thin strip).
    let (w, h) = with(|s| s.size);
    with(|s| {
        s.tabs.push(Tab { id: id.clone(), url: start.to_string(), title: String::new(), loading: url.is_some(), quiet });
        // A research tab never becomes the one shown.
        if !quiet && (!background || s.active.is_none()) {
            s.active = Some(id.clone());
        }
    });
    let made = win.add_child(builder, LogicalPosition::new(0.0, 0.0), LogicalSize::new(w, h));
    if let Err(e) = &made {
        with(|s| {
            s.tabs.retain(|t| t.id != id);
            if s.active.as_deref() == Some(id.as_str()) {
                s.active = s.tabs.iter().rev().find(|t| !t.quiet).map(|t| t.id.clone());
            }
            if s.tabs.is_empty() {
                forget_port(s);
            }
        });
        changed(app);
        return Err(e.to_string());
    }
    #[cfg(windows)]
    if let Ok(wv) = &made {
        native::watch(app, wv);
        if !quiet {
            native::watch_logins(app, wv, &id);
        }
    }
    let seek = with(|s| {
        if s.port.is_none() && !s.seeking {
            s.seeking = true;
            Some((s.port_gen, s.port_since))
        } else {
            None
        }
    });
    if let Some((gen, since)) = seek {
        find_port(app.clone(), gen, since);
    }
    apply(app);
    changed(app);
    Ok(id)
}

/// A page asked for a new window (`window.open`, a link with target=_blank). `from`: the tab it came from (None: a
/// pop-up). Runs on the main thread (wry calls it from the message loop, after WebView2's own callback).
fn new_window(app: &AppHandle, from: Option<&str>, url: Url, features: NewWindowFeatures) -> NewWindowResponse<Wry> {
    log::info!("browser: a page asked for a new window (from {}, sized: {}, {})", from.unwrap_or("a pop-up"), features.size().is_some(), url.scheme());
    if let Some(id) = from {
        if with(|s| s.tabs.iter().any(|t| t.id == id && t.quiet)) {
            // A research tab stays out of the owner's way: no pop-up, no new tab (research opens pages itself).
            return NewWindowResponse::Deny;
        }
    }
    if features.size().is_some() {
        return popup(app, &url, features);
    }
    // A link that opens a new tab becomes a tab here. Off this thread: tabs are made off the main thread (wry#583).
    let app = app.clone();
    let u = url.to_string();
    std::thread::spawn(move || {
        if let Err(e) = new_tab(&app, Some(&u), false) {
            log::warn!("browser: couldn't open a new tab: {e}");
        }
    });
    NewWindowResponse::Deny
}

/// A sized pop-up (a "Sign in with…" window). It used to be WebView2's own window (`Allow`), outside every rule here:
/// it could load the app's own pages and wasn't left out of screen captures during computer use. Now it's a window of
/// the app's own, handed to WebView2 as the page's new window (`Create`), so `window.opener` and the sign-in's message
/// back to the page still work: same profile and engine (the opener's environment), no app pages, out of captures
/// while computer use runs, owned by the main window when it's open (above it). The browser's keys aren't wired
/// here: they act on the Browser page's tab, not this window.
fn popup(app: &AppHandle, url: &Url, features: NewWindowFeatures) -> NewWindowResponse<Wry> {
    if allowed_url(url.as_str()).is_none() {
        log::warn!("browser: refused a pop-up to a page the browser doesn't open ({})", url.scheme());
        return NewWindowResponse::Deny;
    }
    let n = with(|s| {
        s.next_popup += 1;
        s.next_popup
    });
    let popup_label = format!("{POPUP_PREFIX}{n}");
    let Ok(blank) = Url::parse("about:blank") else { return NewWindowResponse::Deny };
    let handler_app = app.clone();
    let placed = features.position().is_some();
    let mut b = WebviewWindowBuilder::new(app, &popup_label, WebviewUrl::External(blank))
        .window_features(features)
        .title("Argus Browser")
        // The opener's environment (window_features) decides the profile and arguments; these match it anyway.
        .data_directory(profile_dir())
        .additional_browser_args(&browser_args())
        .zoom_hotkeys_enabled(true)
        .on_navigation(|u| !is_app_host(u))
        .on_document_title_changed(|w, title| {
            let _ = w.set_title(&shown_title(&title));
        })
        .on_new_window(move |u, f| new_window(&handler_app, None, u, f));
    // A pop-up that names no place opens in the middle of the screen, not in its top-left corner.
    if !placed {
        b = b.center();
    }
    #[cfg(windows)]
    if let Some(Ok(h)) = app.get_window(DASHBOARD).map(|w| w.hwnd()) {
        b = b.owner_raw(h);
    }
    match b.build() {
        Ok(w) => {
            with(|s| s.popups.push(popup_label.clone()));
            if HIDDEN_FROM_CAPTURE.load(Ordering::Relaxed) {
                popup_affinity(&w, true);
            }
            let l = popup_label.clone();
            w.on_window_event(move |e| {
                if let WindowEvent::Destroyed = e {
                    with(|s| s.popups.retain(|p| p != &l));
                }
            });
            NewWindowResponse::Create { window: w }
        }
        Err(e) => {
            // Refused rather than left to WebView2's own window, which follows none of the rules above.
            log::warn!("browser: couldn't make a pop-up window: {e}");
            NewWindowResponse::Deny
        }
    }
}

/// The Browser page asks to close a tab; `force`: the owner already said "Close anyway".
#[derive(Deserialize)]
struct CloseRequest {
    tab: Option<String>,
    #[serde(default)]
    force: bool,
}

/// To the Browser page: a page would ask "Leave site?".
#[derive(Clone, Serialize)]
struct CloseAsk {
    tab: Option<String>,
}

/// The page's closes come as events ("browser-close"), so the owner's close can ask first while core's own close
/// (`browser.do close`, which checks the page itself) doesn't. Registered once, when the host is first made.
fn listen_for_closes(app: &AppHandle) {
    static ONCE: Once = Once::new();
    ONCE.call_once(|| {
        let handle = app.clone();
        app.listen_any("browser-close", move |e| {
            let Ok(req) = serde_json::from_str::<CloseRequest>(e.payload()) else { return };
            let Some(id) = req.tab else { return };
            let app = handle.clone();
            std::thread::spawn(move || close_tab_asking(&app, &id, req.force));
        });
    });
}

/// The owner closes a tab (its ×, Ctrl+W, a middle click): a page with unsaved work gets the page's question
/// first. A tab's webview closes with no "Leave site?" of its own, so without this the work was lost silently.
fn close_tab_asking(app: &AppHandle, id: &str, force: bool) {
    if !force && would_ask(app, id) {
        let _ = app.emit_to(DASHBOARD, "browser-close-ask", CloseAsk { tab: Some(id.to_string()) });
        return;
    }
    if let Err(e) = close_tab(app, id) {
        log::debug!("browser: close: {e}");
    }
}

/// Would this tab's page ask "Leave site?" (a beforeunload handler that wants to). The same check as core's
/// `WOULD_ASK_TO_LEAVE` (session.ts). Never call on the main thread: it waits for the page's answer there.
fn would_ask(app: &AppHandle, id: &str) -> bool {
    #[cfg(windows)]
    if let Some(wv) = app.get_webview(&label(id)) {
        return native::would_ask(&wv);
    }
    let _ = (app, id);
    false
}

#[cfg(windows)]
const WOULD_ASK_JS: &str = r#"(() => {
  if (typeof window.onbeforeunload === "function") return true;
  const e = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented || e.returnValue === false || (typeof e.returnValue === "string" && e.returnValue !== "");
})()"#;

/// WebView2 and Win32 calls: the browser's keys, address changes without a load, back/forward/stop/reload, the
/// "Leave site?" check, the host window, and the tab shown inside the main window.
#[cfg(windows)]
mod native {
    use super::{changed, typed_login, with, Rect, DASHBOARD, WOULD_ASK_JS};
    use std::time::Duration;
    use tauri::{AppHandle, Emitter, Manager, Webview};
    use webview2_com::Microsoft::Web::WebView2::Win32::{COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN, COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN};
    use webview2_com::{take_pwstr, AcceleratorKeyPressedEventHandler, ExecuteScriptCompletedHandler, SourceChangedEventHandler, WebMessageReceivedEventHandler};
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::GetKeyState;

    pub fn watch(app: &AppHandle, wv: &Webview) {
        let app = app.clone();
        let r = wv.with_webview(move |w| {
            let controller = w.controller();
            // The browser's own keys and the app's (Ctrl+K, Ctrl+1–9, F1) while a page has the keyboard. A page is a
            // webview of its own, so the main window's key handlers never hear them: WebView2's AcceleratorKeyPressed
            // sees a key before the page does, and the ones listed in `shortcut` go to the main window as a
            // `browser-key` event (the Browser page runs them as if pressed there). Native, so a page can't fake one.
            let key_app = app.clone();
            let handler = AcceleratorKeyPressedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                let (mut kind, mut vk) = (COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN, 0u32);
                // SAFETY: WebView2 calls this on the main thread with live event args.
                unsafe {
                    args.KeyEventKind(&mut kind)?;
                    args.VirtualKey(&mut vk)?;
                }
                if kind != COREWEBVIEW2_KEY_EVENT_KIND_KEY_DOWN && kind != COREWEBVIEW2_KEY_EVENT_KIND_SYSTEM_KEY_DOWN {
                    return Ok(());
                }
                // SAFETY: plain Win32 call; the high bit says the key is down.
                let down = |k: i32| unsafe { GetKeyState(k) } < 0;
                let Some(name) = super::shortcut(vk, down(0x11), down(0x10), down(0x12)) else { return Ok(()) };
                // SAFETY: as above.
                unsafe { args.SetHandled(true)? };
                let app = key_app.clone();
                // Not from inside WebView2's own callback: tabs are made and closed off it (wry#583).
                std::thread::spawn(move || {
                    // Every one of them works in the main window's own page: it takes the keyboard back from the tab.
                    if let Some(main) = app.get_webview(DASHBOARD) {
                        let _ = main.set_focus();
                    }
                    let _ = app.emit_to(DASHBOARD, "browser-key", name);
                });
                Ok(())
            }));
            let mut token = 0i64;
            // SAFETY: runs on the main thread with the tab's live controller.
            if let Err(e) = unsafe { controller.add_AcceleratorKeyPressed(&handler, &mut token) } {
                log::warn!("browser: the tab's keys won't reach the Browser page: {e}");
            }
            // A web app's own navigation (pushState, a #hash) changes the address without a page load, so the
            // address bar and core kept the old one until the next load. SourceChanged fires for those too.
            let source_app = app.clone();
            let handler = SourceChangedEventHandler::create(Box::new(move |_, _| {
                let app = source_app.clone();
                // `changed` reads every tab's address through Tauri: not from inside WebView2's callback.
                std::thread::spawn(move || changed(&app));
                Ok(())
            }));
            let mut token = 0i64;
            // SAFETY: as above.
            if let Err(e) = unsafe { controller.CoreWebView2().and_then(|core| core.add_SourceChanged(&handler, &mut token)) } {
                log::warn!("browser: a tab's in-page address changes won't show: {e}");
            }
        });
        if let Err(e) = r {
            log::warn!("browser: couldn't reach a tab's webview: {e}");
        }
    }

    /// Hears `LOGIN_JS`: a sign-in form was sent in the tab the owner is looking at. The script posts an object, not a
    /// string, so Tauri's own message handler (strings only) never sees it.
    pub fn watch_logins(app: &AppHandle, wv: &Webview, id: &str) {
        let (app, id) = (app.clone(), id.to_string());
        let r = wv.with_webview(move |w| {
            let handler = WebMessageReceivedEventHandler::create(Box::new(move |_, args| {
                let Some(args) = args else { return Ok(()) };
                // Typed by the owner only if they can see the tab; a page out of sight has nothing to offer.
                if with(|s| s.embedded.as_deref() != Some(id.as_str())) {
                    return Ok(());
                }
                let (mut url, mut json) = (windows_core::PWSTR::null(), windows_core::PWSTR::null());
                // SAFETY: WebView2 calls this on the main thread with live event args; take_pwstr frees both strings.
                let (url, json) = unsafe {
                    args.Source(&mut url)?;
                    let url = take_pwstr(url);
                    args.WebMessageAsJson(&mut json)?;
                    (url, take_pwstr(json))
                };
                if let Some(typed) = typed_login(&id, &url, &json) {
                    let _ = app.emit_to(DASHBOARD, "browser-login", typed);
                }
                Ok(())
            }));
            let mut token = 0i64;
            // SAFETY: runs on the main thread with the tab's live controller.
            if let Err(e) = unsafe { w.controller().CoreWebView2().and_then(|core| core.add_WebMessageReceived(&handler, &mut token)) } {
                log::warn!("browser: saving sign-ins won't be offered in a tab: {e}");
            }
        });
        if let Err(e) = r {
            log::warn!("browser: couldn't reach a tab's webview: {e}");
        }
    }

    /// Back, forward, reload and stop through WebView2 itself: run as page script (`history.back()`), a page could
    /// replace them and trap the owner on it.
    pub fn go(wv: &Webview, how: &str) -> Result<(), String> {
        let how = how.to_string();
        wv.with_webview(move |w| {
            // SAFETY: runs on the main thread with the tab's live controller.
            let r = unsafe {
                w.controller().CoreWebView2().and_then(|core| match how.as_str() {
                    "back" => core.GoBack(),
                    "forward" => core.GoForward(),
                    "stop" => core.Stop(),
                    _ => core.Reload(),
                })
            };
            if let Err(e) = r {
                log::warn!("browser: {how} failed: {e}");
            }
        })
        .map_err(|e| e.to_string())
    }

    /// Runs `WOULD_ASK_JS` in the page and waits (up to 1.5 s) for its answer; no answer counts as no.
    pub fn would_ask(wv: &Webview) -> bool {
        let (tx, rx) = std::sync::mpsc::channel::<bool>();
        let r = wv.with_webview(move |w| {
            let done = tx.clone();
            let handler = ExecuteScriptCompletedHandler::create(Box::new(move |res, json| {
                let _ = done.send(res.is_ok() && json.trim() == "true");
                Ok(())
            }));
            let js = windows_core::HSTRING::from(WOULD_ASK_JS);
            // SAFETY: runs on the main thread with the tab's live controller.
            let r = unsafe { w.controller().CoreWebView2().and_then(|core| core.ExecuteScript(&js, &handler)) };
            if r.is_err() {
                let _ = tx.send(false);
            }
        });
        if r.is_err() {
            return false;
        }
        rx.recv_timeout(Duration::from_millis(1500)).unwrap_or(false)
    }

    use windows_sys::Win32::Foundation::HWND;

    /// The child window wry made for a tab (its controller's parent): what `reparent` moves, and what gets the region.
    fn container(w: &tauri::webview::PlatformWebview) -> Option<HWND> {
        let mut h = Default::default();
        // SAFETY: runs on the main thread (with_webview) with the tab's live controller.
        unsafe { w.controller().ParentWindow(&mut h) }.ok()?;
        let raw = h.0 as HWND;
        (!raw.is_null()).then_some(raw)
    }

    /// The host: a tool window (no taskbar button, no Alt+Tab) that never activates, cloaked so DWM never draws it, and
    /// placed left of every monitor in case cloaking isn't honoured. Then shown without activation: a hidden window's
    /// webviews stop painting.
    pub fn make_host(win: &tauri::Window) {
        use windows_sys::Win32::Foundation::RECT;
        use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_CLOAK};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetSystemMetrics, GetWindowLongPtrW, GetWindowRect, IsIconic, IsWindowVisible, SetWindowLongPtrW, SetWindowPos, ShowWindow, GWL_EXSTYLE, HWND_BOTTOM,
            SM_XVIRTUALSCREEN, SM_YVIRTUALSCREEN, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOSIZE, SWP_SHOWWINDOW, SW_SHOWNOACTIVATE, WS_EX_APPWINDOW,
            WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
        };
        let Ok(h) = win.hwnd() else { return };
        let h = h.0 as HWND;
        // SAFETY: plain Win32 calls on the live window this process just made.
        unsafe {
            let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
            // Tao gives every window WS_EX_APPWINDOW, which would win over TOOLWINDOW for the taskbar and Alt+Tab.
            SetWindowLongPtrW(h, GWL_EXSTYLE, (ex | (WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) as isize) & !(WS_EX_APPWINDOW as isize));
            let on: i32 = 1;
            if DwmSetWindowAttribute(h, DWMWA_CLOAK as _, &on as *const i32 as *const _, 4) != 0 {
                log::warn!("browser: couldn't cloak the tabs' host window (it stays off screen)");
            }
            let mut r = RECT { left: 0, top: 0, right: 0, bottom: 0 };
            GetWindowRect(h, &mut r);
            let x = GetSystemMetrics(SM_XVIRTUALSCREEN) - (r.right - r.left) - 400;
            let y = GetSystemMetrics(SM_YVIRTUALSCREEN);
            SetWindowPos(h, HWND_BOTTOM, x, y, 0, 0, SWP_NOSIZE | SWP_NOACTIVATE | SWP_SHOWWINDOW | SWP_FRAMECHANGED);
            // Windows replaces a process's first ShowWindow with the show state it was started with (an Argus started
            // hidden or minimised by another program): a second call goes through as asked.
            for _ in 0..2 {
                if IsWindowVisible(h) != 0 && IsIconic(h) == 0 {
                    break;
                }
                ShowWindow(h, SW_SHOWNOACTIVATE);
            }
        }
    }

    /// The tab changed windows: WebView2 learns where it is now (window.screenX, pop-up placement, input). WebView2
    /// is told only when the window it was made in moves, never about a reparent.
    pub fn moved(wv: &Webview) {
        let r = wv.with_webview(|w| {
            // SAFETY: runs on the main thread (with_webview) with the tab's live controller.
            let _ = unsafe { w.controller().NotifyParentWindowPositionChanged() };
        });
        if let Err(e) = r {
            log::warn!("browser: couldn't tell the tab it moved: {e}");
        }
    }

    /// The tab just moved into the main window goes above the main window's own page (SetParent may leave it under).
    pub fn raise(wv: &Webview) {
        use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowPos, HWND_TOP, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE};
        let r = wv.with_webview(|w| {
            if let Some(h) = container(&w) {
                // SAFETY: plain Win32 call on the tab's live child window.
                unsafe { SetWindowPos(h, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE) };
            }
        });
        if let Err(e) = r {
            log::warn!("browser: couldn't raise the tab: {e}");
        }
    }

    /// Cuts the page's floating things (`holes`, in the tab's own logical px; `scale` = the main window's) out of the
    /// tab's window, so they show through it; none = the whole tab again.
    pub fn set_holes(wv: &Webview, holes: &[Rect], scale: f64) {
        use windows_sys::Win32::Graphics::Gdi::{CombineRgn, CreateRectRgn, DeleteObject, SetWindowRgn, RGN_DIFF};
        let cut: Vec<[i32; 4]> = holes
            .iter()
            .map(|r| [(r.x * scale).floor() as i32, (r.y * scale).floor() as i32, ((r.x + r.w) * scale).ceil() as i32, ((r.y + r.h) * scale).ceil() as i32])
            .collect();
        let r = wv.with_webview(move |w| {
            let Some(h) = container(&w) else { return };
            // SAFETY: GDI regions made and handed over here; the window owns the one SetWindowRgn takes.
            unsafe {
                if cut.is_empty() {
                    SetWindowRgn(h, std::ptr::null_mut(), 1);
                    return;
                }
                let rgn = CreateRectRgn(0, 0, 32767, 32767);
                for c in &cut {
                    let hole = CreateRectRgn(c[0], c[1], c[2], c[3]);
                    CombineRgn(rgn, rgn, hole, RGN_DIFF);
                    DeleteObject(hole);
                }
                if SetWindowRgn(h, rgn, 1) == 0 {
                    DeleteObject(rgn);
                }
            }
        });
        if let Err(e) = r {
            log::warn!("browser: couldn't cut the page's menus out of the tab: {e}");
        }
    }
}

/// Elsewhere (the browser is Windows-only; this keeps the crate building).
#[cfg(not(windows))]
mod native {
    use super::Rect;
    use tauri::Webview;
    pub fn make_host(_win: &tauri::Window) {}
    pub fn raise(_wv: &Webview) {}
    pub fn moved(_wv: &Webview) {}
    pub fn set_holes(_wv: &Webview, _holes: &[Rect], _scale: f64) {}
}

const APP_VIEWS: [&str; 9] = ["app-1", "app-2", "app-3", "app-4", "app-5", "app-6", "app-7", "app-8", "app-9"];

/// The Browser page's name for a key pressed in a page (virtual key + Ctrl, Shift, Alt), or None to leave it to the
/// page. Esc stays the page's (it closes the page's own dialogs and leaves full screen).
fn shortcut(vk: u32, ctrl: bool, shift: bool, alt: bool) -> Option<&'static str> {
    const TAB: u32 = 0x09;
    const LEFT: u32 = 0x25;
    const RIGHT: u32 = 0x27;
    const F5: u32 = 0x74;
    Some(match (vk, ctrl, alt) {
        (0x4C, true, false) => "address", // Ctrl+L
        (0x4A, true, false) if !shift => "ask", // Ctrl+J
        (0x54, true, false) if !shift => "new-tab", // Ctrl+T
        (0x57, true, false) if !shift => "close-tab", // Ctrl+W
        (TAB, true, false) if shift => "prev-tab",
        (TAB, true, false) => "next-tab",
        (F5, false, false) | (0x52, true, false) => "reload", // F5, Ctrl+R
        (LEFT, false, true) => "back",
        (RIGHT, false, true) => "forward",
        // The app's own keys, so they work while a page has the keyboard (the Browser page passes them on).
        (0x4B, true, false) if !shift => "app-palette", // Ctrl+K
        (0x31..=0x39, true, false) if !shift => APP_VIEWS[(vk - 0x31) as usize], // Ctrl+1–9
        (0xBC, true, false) if !shift => "app-settings", // Ctrl+,
        (0x70, false, false) if !shift => "app-guide", // F1
        _ => return None,
    })
}

pub fn activate(app: &AppHandle, id: &str) -> Result<(), String> {
    match with(|s| s.tabs.iter().find(|t| t.id == id).map(|t| t.quiet)) {
        None => return Err(format!("No tab {id}.")),
        Some(true) => return Err(format!("Tab {id} is a research tab, which is never shown.")),
        Some(false) => {}
    }
    with(|s| s.active = Some(id.to_string()));
    apply(app);
    changed(app);
    Ok(())
}

pub fn close_tab(app: &AppHandle, id: &str) -> Result<(), String> {
    let Some(pos) = with(|s| s.tabs.iter().position(|t| t.id == id)) else { return Err(format!("No tab {id}.")) };
    with(|s| {
        s.tabs.remove(pos);
        if s.active.as_deref() == Some(id) {
            // The neighbour to the right takes its place, as in other browsers (never a research tab).
            let right = s.tabs[pos..].iter().find(|t| !t.quiet);
            s.active = right.or_else(|| s.tabs.iter().rev().find(|t| !t.quiet)).map(|t| t.id.clone());
        }
        if s.tabs.is_empty() {
            forget_port(s);
        }
    });
    if let Some(wv) = app.get_webview(&label(id)) {
        let _ = wv.close();
    }
    apply(app);
    changed(app);
    Ok(())
}

pub fn navigate(app: &AppHandle, id: &str, raw: &str) -> Result<(), String> {
    let url = allowed_url(raw).ok_or_else(|| format!("The browser opens only web addresses, not {raw}."))?;
    let wv = app.get_webview(&label(id)).ok_or_else(|| format!("No tab {id}."))?;
    wv.navigate(url).map_err(|e| e.to_string())
}

/// back / forward / reload / stop in a tab.
pub fn go(app: &AppHandle, id: &str, how: &str) -> Result<(), String> {
    let wv = app.get_webview(&label(id)).ok_or_else(|| format!("No tab {id}."))?;
    if !matches!(how, "back" | "forward" | "reload" | "stop") {
        return Err(format!("Unknown action {how}."));
    }
    #[cfg(windows)]
    {
        native::go(&wv, how)
    }
    #[cfg(not(windows))]
    match how {
        "back" => wv.eval("history.back()"),
        "forward" => wv.eval("history.forward()"),
        "stop" => wv.eval("window.stop()"),
        _ => wv.reload(),
    }
    .map_err(|e| e.to_string())
}

/// While Argus uses the screen (`computer.state` active, from `computer_banner`), every window a tab is in (the host,
/// and the main window while the Browser page shows one) and the pop-ups are left out of every screen capture:
/// computer use photographs whole monitors, and a page here may show what the owner typed into a card or password
/// box. Computer use never works on websites (or on Argus's own windows), so it loses nothing. A tab moved into the
/// main window meanwhile, or a pop-up that opens, is left out as it arrives (`apply`, `popup`). Back to normal
/// (WDA_NONE) when the task ends. Call on the main thread.
pub fn hide_from_capture(app: &AppHandle, hide: bool) {
    if HIDDEN_FROM_CAPTURE.swap(hide, Ordering::Relaxed) == hide {
        return;
    }
    for label in [BROWSER, crate::phone::PHONE] {
        if let Some(win) = app.get_window(label) {
            window_affinity(&win, hide);
        }
    }
    let dash = hide && with(|s| s.embedded.is_some());
    if with(|s| std::mem::replace(&mut s.dash_hidden, dash)) != dash {
        if let Some(d) = app.get_window(DASHBOARD) {
            window_affinity(&d, dash);
        }
    }
    for l in with(|s| s.popups.clone()) {
        if let Some(p) = app.get_webview_window(&l) {
            popup_affinity(&p, hide);
        }
    }
}

fn window_affinity(win: &tauri::Window, hide: bool) {
    #[cfg(windows)]
    if let Ok(h) = win.hwnd() {
        set_affinity(h.0 as _, hide);
    }
    #[cfg(not(windows))]
    let _ = (win, hide);
}

fn popup_affinity(win: &tauri::WebviewWindow, hide: bool) {
    #[cfg(windows)]
    if let Ok(h) = win.hwnd() {
        set_affinity(h.0 as _, hide);
    }
    #[cfg(not(windows))]
    let _ = (win, hide);
}

#[cfg(windows)]
fn set_affinity(h: windows_sys::Win32::Foundation::HWND, hide: bool) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{SetWindowDisplayAffinity, WDA_EXCLUDEFROMCAPTURE, WDA_NONE};
    // SAFETY: plain Win32 call on a live window handle.
    let ok = unsafe { SetWindowDisplayAffinity(h, if hide { WDA_EXCLUDEFROMCAPTURE } else { WDA_NONE }) };
    if ok == 0 {
        log::warn!("couldn't change a browser window's screen-capture setting (hide: {hide})");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_typed_sign_in_is_taken_only_from_https_pages_and_in_its_own_shape() {
        let msg = r#"{"jarvisLogin":{"username":"sam","password":"pw \"1\""}}"#;
        let t = typed_login("b2", "https://example.com/login", msg).unwrap();
        assert_eq!((t.tab.as_str(), t.url.as_str(), t.username.as_str(), t.password.as_str()), ("b2", "https://example.com/login", "sam", "pw \"1\""));
        assert!(typed_login("b2", "http://example.com/login", msg).is_none());
        assert!(typed_login("b2", "https://example.com/", r#""{\"jarvisLogin\":{}}""#).is_none());
        assert!(typed_login("b2", "https://example.com/", r#"{"cmd":"x"}"#).is_none());
        assert!(typed_login("b2", "https://example.com/", &format!(r#"{{"jarvisLogin":{{"password":"{}"}}}}"#, "a".repeat(9000))).is_none());
    }

    #[test]
    fn browser_keys_from_a_page() {
        assert_eq!(shortcut(0x54, true, false, false), Some("new-tab"));
        assert_eq!(shortcut(0x54, true, true, false), None); // Ctrl+Shift+T: the page's
        assert_eq!(shortcut(0x09, true, true, false), Some("prev-tab"));
        assert_eq!(shortcut(0x25, false, false, true), Some("back"));
        assert_eq!(shortcut(0x25, false, false, false), None); // a plain arrow key stays the page's
        assert_eq!(shortcut(0x43, true, false, false), None); // Ctrl+C
        assert_eq!(shortcut(0x74, false, false, false), Some("reload"));
        assert_eq!(shortcut(0x4A, true, false, false), Some("ask"));
        // The app's own keys work while a page has the keyboard; Esc and the page's own Ctrl+Shift ones stay the page's.
        assert_eq!(shortcut(0x4B, true, false, false), Some("app-palette"));
        assert_eq!(shortcut(0x31, true, false, false), Some("app-1"));
        assert_eq!(shortcut(0x39, true, false, false), Some("app-9"));
        assert_eq!(shortcut(0x30, true, false, false), None); // Ctrl+0: the page's zoom
        assert_eq!(shortcut(0xBC, true, false, false), Some("app-settings"));
        assert_eq!(shortcut(0x70, false, false, false), Some("app-guide"));
        assert_eq!(shortcut(0x1B, false, false, false), None); // Esc
        assert_eq!(shortcut(0x4B, true, true, false), None);
    }

    #[test]
    fn the_page_s_menus_are_cut_out_of_the_tab() {
        let page = Rect { x: 220.0, y: 96.0, w: 1000.0, h: 700.0 };
        // A toast over the page's bottom right corner, and one half over the rail: each clipped to the page, in the
        // tab's own coordinates.
        let holes = holes_in(page, &[Rect { x: 900.0, y: 700.0, w: 300.0, h: 80.0 }, Rect { x: 100.0, y: 200.0, w: 200.0, h: 50.0 }]);
        assert_eq!(holes, vec![Rect { x: 680.0, y: 604.0, w: 300.0, h: 80.0 }, Rect { x: 0.0, y: 104.0, w: 80.0, h: 50.0 }]);
        // Outside the page (the rail, the toolbar above): nothing to cut.
        assert!(holes_in(page, &[Rect { x: 0.0, y: 0.0, w: 200.0, h: 900.0 }, Rect { x: 300.0, y: 10.0, w: 400.0, h: 80.0 }]).is_empty());
        // A dialog wider than the page is cut to the page.
        assert_eq!(holes_in(page, &[Rect { x: 0.0, y: 0.0, w: 4000.0, h: 4000.0 }]), vec![Rect { x: 0.0, y: 0.0, w: 1000.0, h: 700.0 }]);
    }

    #[test]
    fn the_address_bar_opens_only_web_pages() {
        assert!(allowed_url("https://example.com/a?b=1").is_some());
        assert!(allowed_url("http://192.168.1.1/").is_some());
        assert!(allowed_url("about:blank").is_some());
        assert!(allowed_url("about:blank#jarvis-b2").is_some());
        assert!(allowed_url("file:///C:/Windows/win.ini").is_none());
        assert!(allowed_url("javascript:alert(1)").is_none());
        assert!(allowed_url("tauri://localhost/index.html").is_none());
        assert!(allowed_url("http://tauri.localhost/index.html").is_none());
        assert!(allowed_url("https://TAURI.localhost./").is_none());
        assert!(allowed_url("http://ipc.localhost/plugin%3Aevent%7Clisten").is_none());
        assert!(allowed_url("http://asset.localhost/C%3A/x").is_none());
        assert!(allowed_url("http://localhost:3000/").is_some());
        assert!(allowed_url("about:settings").is_none());
        assert!(allowed_url("not a url").is_none());
    }

    #[test]
    fn the_debugging_port_is_the_engines_own_on_this_pc_only() {
        let a = browser_args();
        // Port 0: the engine picks a free one and writes DevToolsActivePort (never one picked ahead and freed).
        assert!(a.contains("--remote-debugging-port=0 "));
        assert!(a.contains("--remote-debugging-address=127.0.0.1"));
        // The same arguments for every webview on the profile (tabs and pop-ups), or WebView2 refuses the second.
        assert_eq!(a, browser_args());
    }

    #[test]
    fn the_port_file_and_the_answer_behind_it() {
        assert_eq!(parse_port_file("51234\n/devtools/browser/0d1c-uuid\n"), Some(51234));
        assert_eq!(parse_port_file("51234\r\n/devtools/browser/x"), Some(51234));
        assert_eq!(parse_port_file("0\n"), None);
        assert_eq!(parse_port_file(""), None);
        assert_eq!(parse_port_file("garbage"), None);
        let edge = r#"{"Browser": "Edg/131.0.2903.70", "User-Agent": "Mozilla/5.0 ... Edg/131.0.2903.70", "webSocketDebuggerUrl": "ws://127.0.0.1:51234/devtools/browser/x"}"#;
        let chrome = r#"{"Browser": "Chrome/131.0.6778.86", "webSocketDebuggerUrl": "ws://127.0.0.1:51234/devtools/browser/x"}"#;
        assert!(is_devtools_answer(edge, true));
        assert!(is_devtools_answer(chrome, false));
        assert!(!is_devtools_answer(chrome, true)); // an old file's port now held by another browser
        assert!(!is_devtools_answer("HTTP/1.1 404 Not Found", false));
    }

    #[test]
    fn a_page_area_not_laid_out_yet_has_no_size_to_lay_pages_out_in() {
        assert_eq!(usable_size(0.0, 0.0), None); // a minimised window reports 0×0
        assert_eq!(usable_size(160.0, 28.0), None);
        assert_eq!(usable_size(1280.0, 860.0), Some((1280.0, 860.0)));
        // Until the page has had a real size, a new tab gets a reasonable one.
        assert_eq!(with(|s| s.size).0 >= 640.0, true);
    }

    #[test]
    fn a_response_is_whole_once_its_content_length_is_in() {
        assert!(!response_complete(b""));
        assert!(!response_complete(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n"));
        assert!(!response_complete(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nabc"));
        assert!(response_complete(b"HTTP/1.1 200 OK\r\nContent-Length:5\r\n\r\nabcde"));
        assert!(response_complete(b"HTTP/1.1 200 OK\r\ncontent-length: 2\r\n\r\n{}"));
        assert!(!response_complete(b"HTTP/1.1 200 OK\r\n\r\n{}")); // no length: read until close or timeout
    }

    /// A stand-in for Chromium's DevTools server as it behaves on Windows: an HTTP/1.0 request is closed with nothing,
    /// an HTTP/1.1 one is answered and the connection left open. The port check must answer at once, not after its
    /// read timeout (and never fail as it did with HTTP/1.0).
    #[test]
    fn the_port_check_speaks_to_chromiums_devtools_server() {
        use std::io::{Read, Write};
        let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        std::thread::spawn(move || {
            for s in l.incoming().take(2) {
                let mut s = s.unwrap();
                let mut req = [0u8; 1024];
                let n = s.read(&mut req).unwrap_or(0);
                let req = String::from_utf8_lossy(&req[..n]).to_string();
                if req.contains("HTTP/1.0") {
                    continue; // dropped: closed with an empty reply
                }
                let body = r#"{"Browser": "Edg/158.0.4370.61", "webSocketDebuggerUrl": "ws://127.0.0.1:1/devtools/browser/x"}"#;
                let _ = write!(s, "HTTP/1.1 200 OK\r\nContent-Length:{}\r\nContent-Type:application/json\r\n\r\n{body}", body.len());
                std::thread::sleep(Duration::from_secs(5)); // keeps the connection open, as Chromium does
            }
        });
        let t = Instant::now();
        assert!(devtools_answers(port, true));
        assert!(t.elapsed() < Duration::from_millis(1000), "waited {:?} for a connection that stays open", t.elapsed());
    }

    /// Against a real engine: `JARVIS_DEVTOOLS_PORT=<port> cargo test -- --ignored real_devtools` (a headless Edge
    /// started with `--remote-debugging-port=0` will do; its port is in DevToolsActivePort).
    #[test]
    #[ignore]
    fn real_devtools_port_answers() {
        let port: u16 = std::env::var("JARVIS_DEVTOOLS_PORT").expect("JARVIS_DEVTOOLS_PORT").parse().unwrap();
        let t = Instant::now();
        assert!(devtools_answers(port, true));
        assert!(t.elapsed() < Duration::from_millis(1000));
    }

    #[test]
    fn a_blank_tab_has_no_title_of_its_own() {
        assert_eq!(shown_title("about:blank#jarvis-b3"), "");
        assert_eq!(shown_title("about:blank"), "");
        assert_eq!(shown_title("Wikipedia"), "Wikipedia");
    }

    #[test]
    fn a_research_tab_is_reported_as_quiet_and_others_unchanged() {
        let t = Tab { id: "b1".into(), url: "about:blank".into(), title: String::new(), loading: false, quiet: false };
        assert!(!serde_json::to_string(&t).unwrap().contains("quiet"));
        let q = Tab { quiet: true, ..t };
        assert!(serde_json::to_string(&q).unwrap().contains("\"quiet\":true"));
    }

    #[test]
    fn the_profile_is_outside_the_install_folder() {
        let p = profile_dir();
        assert!(p.ends_with("Argus Browser") || p.ends_with("Jarvis Browser"));
        let s = p.to_string_lossy().to_string();
        assert!(!s.contains("\\Argus\\") && !s.contains("\\Jarvis\\"));
    }
}
