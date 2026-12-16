//! Argus's phone line: Google Voice in webviews of the app's own (1.19.2), in place of a Brave window beside the app.
//! Core drives them over a DevTools port on 127.0.0.1 exactly as it drove Brave (core/src/calls/gvweb/page.ts).
//!
//! They live in a window the owner doesn't see ("phone": cloaked, off every monitor, out of the taskbar and Alt+Tab,
//! like the browser's host in browser.rs). It isn't hidden in the Win32 sense, so the page keeps running and drawing.
//! Settings -> Calls for me shows it as an ordinary window (to sign in, or to look); closing it there only puts it
//! out of sight again.
//!
//! Its own profile folder, %LOCALAPPDATA%\Argus Phone, so a process group apart from the built-in browser's:
//! nothing on it can reach the PC's speakers (--mute-audio, and each webview muted), audio plays without a click, and
//! it never sleeps in the background. Those are per process group and would be wrong for a browser the owner uses.
//! It also keeps this sign-in away from browser jobs, and the owner's tabs away from the phone's permanent connection.
//!
//! Signing in: the owner does it by hand, in a webview started without the debugging port ("phoneSignIn"), so nothing of
//! Argus's is attached to the page while they type a password, and the page is told what's true: no automation there
//! (with the port, `navigator.webdriver` is true). Once Google lands on Google Voice that webview closes, and the
//! line opens again with the port, out of sight.
//!
//! Microphone: only voice.google.com gets one, and core's in-page script pins it to the call cable. Every other
//! permission a page asks for is refused.

use std::path::PathBuf;
use std::sync::{Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use tauri::{
    webview::{NewWindowResponse, PageLoadEvent, WebviewBuilder},
    window::{Color, WindowBuilder},
    AppHandle, LogicalPosition, LogicalSize, Manager, WebviewUrl, WindowEvent,
};

use crate::browser;

pub const PHONE: &str = "phone";
const TAB_PREFIX: &str = "phone-tab-";
const SIZE: (f64, f64) = (1180.0, 760.0);

struct Inner {
    next: u32,
    /// Every webview's id ("p1"); the first is the calls page, the rest are texts being read or sent.
    tabs: Vec<String>,
    shown: bool,
    signin: SignIn,
}

/// Where the owner's sign-in is.
#[derive(Clone, Copy, Debug, PartialEq)]
enum SignIn {
    No,
    /// Its window is up (the webview's id number).
    Open(u32),
    /// Google landed on Google Voice for the account with this index (voice.google.com/u/<n>/).
    Done(u32),
}

static INNER: Mutex<Inner> = Mutex::new(Inner { next: 0, tabs: Vec::new(), shown: false, signin: SignIn::No });
/// One window or webview at a time (see browser.rs `MAKING`). Never taken on the main thread.
static MAKING: Mutex<()> = Mutex::new(());
/// Another profile folder (the probe in examples/).
static PROFILE: OnceLock<PathBuf> = OnceLock::new();

fn with<T>(f: impl FnOnce(&mut Inner) -> T) -> T {
    let mut g = INNER.lock().unwrap_or_else(|e| e.into_inner());
    f(&mut g)
}

fn making() -> MutexGuard<'static, ()> {
    MAKING.lock().unwrap_or_else(|e| e.into_inner())
}

pub fn use_profile(dir: PathBuf) {
    let _ = PROFILE.set(dir);
}

/// Outside the install folder, which an uninstall may clean (Brave's profile for this was inside it).
pub fn profile_dir() -> PathBuf {
    if let Some(d) = PROFILE.get() {
        return d.clone();
    }
    let base = std::env::var_os("LOCALAPPDATA").map(PathBuf::from).unwrap_or_else(std::env::temp_dir);
    crate::config::named_dir(&base, " Phone")
}

/// The same switches core gave Brave (gvweb/browser.ts `launchArgs`), plus the two Edge pieces Tauri turns off.
/// `by_hand`: for the owner's sign-in, without the debugging port.
fn args(by_hand: bool) -> String {
    let port = if by_hand { "" } else { "--remote-debugging-port=0 --remote-debugging-address=127.0.0.1 " };
    format!(
        "{port}--mute-audio --autoplay-policy=no-user-gesture-required \
         --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows \
         --disable-features=msWebOOUI,msPdfOOUI,SpareRendererForSitePerProcess,BackForwardCache"
    )
}

/// The account index of a signed-in Google Voice page (voice.google.com/u/<n>/...).
fn signed_in_account(url: &tauri::Url) -> Option<u32> {
    if url.scheme() != "https" || url.host_str() != Some("voice.google.com") {
        return None;
    }
    let mut p = url.path_segments()?;
    if p.next() != Some("u") {
        return None;
    }
    let n = p.next()?.parse().ok()?;
    p.next().map(|_| n)
}

/// WebView2 refuses new arguments while the profile's last process is still closing: wait for it to let go (Chromium
/// deletes `lockfile` as it ends).
fn wait_released() {
    let lock = profile_dir().join("EBWebView").join("lockfile");
    let until = Instant::now() + Duration::from_secs(10);
    while lock.exists() && Instant::now() < until {
        std::thread::sleep(Duration::from_millis(100));
    }
    if lock.exists() {
        log::warn!("phone: the last Google Voice process is still closing");
    }
}

/// May this page use the microphone?
fn mic_allowed(uri: &str) -> bool {
    tauri::Url::parse(uri).is_ok_and(|u| u.scheme() == "https" && u.host_str() == Some("voice.google.com"))
}

/// The ops core sends through the browser's relay (`browser.do`); None: not one of these.
pub fn run_op(app: &AppHandle, op: &serde_json::Value) -> Option<Result<Option<String>, String>> {
    let s = |k: &str| op.get(k).and_then(|v| v.as_str()).map(str::to_string);
    Some(match s("op").as_deref()? {
        "phoneOpen" => open(app, &s("url").unwrap_or_default()).map(Some),
        "phoneTab" => {
            let _making = making();
            make_tab(app, &s("url").unwrap_or_default(), false).map(Some)
        }
        "phoneClose" => close_tab(app, &s("tab").unwrap_or_default()).map(|_| None),
        "phoneShow" => show(app, true).map(|_| None),
        "phoneHide" => show(app, false).map(|_| None),
        "phoneQuit" => quit(app).map(|_| None),
        "phoneSignIn" => sign_in(app, &s("url").unwrap_or_default()).map(|_| None),
        "phoneState" => Ok(Some(state())),
        _ => return None,
    })
}

/// The calls page, opened out of sight when there is none. Returns its id.
pub fn open(app: &AppHandle, url: &str) -> Result<String, String> {
    let _making = making();
    if let SignIn::Open(_) = with(|s| s.signin) {
        return Err("Google Voice's sign-in window is open on the PC.".into());
    }
    if let Some(id) = with(|s| s.tabs.first().cloned()) {
        return Ok(id);
    }
    with(|s| s.signin = SignIn::No);
    make_tab(app, url, false)
}

/// The owner signs in by hand at `url`: the line's webviews close, and a window with no debugging port shows.
fn sign_in(app: &AppHandle, url: &str) -> Result<(), String> {
    let _making = making();
    if let SignIn::Open(_) = with(|s| s.signin) {
        return show(app, true);
    }
    for id in with(|s| s.tabs.clone()) {
        close_tab(app, &id)?;
    }
    make_tab(app, url, true)?;
    show(app, true)
}

/// The sign-in landed on Google Voice: its window goes, and core opens the line. Off the main thread.
fn signed_in(app: &AppHandle, n: u32, account: u32) {
    let _making = making();
    let mine = with(|s| {
        let mine = s.signin == SignIn::Open(n);
        if mine {
            s.signin = SignIn::Done(account);
        }
        mine
    });
    if !mine {
        return;
    }
    log::info!("phone: signed in to Google Voice");
    let _ = show(app, false);
    let _ = close_tab(app, &format!("p{n}"));
}

/// For core: `signin` is null, "open" or "done" (with the account's index).
fn state() -> String {
    with(|s| {
        let (signin, account) = match s.signin {
            SignIn::No => (None, None),
            SignIn::Open(_) => (Some("open"), None),
            SignIn::Done(a) => (Some("done"), Some(a)),
        };
        serde_json::json!({ "signin": signin, "account": account, "pages": s.tabs.len(), "shown": s.shown }).to_string()
    })
}

fn ensure_window(app: &AppHandle) -> Result<tauri::Window, String> {
    if let Some(w) = app.get_window(PHONE) {
        return Ok(w);
    }
    let win = WindowBuilder::new(app, PHONE)
        .title("Google Voice")
        .inner_size(SIZE.0, SIZE.1)
        .min_inner_size(640.0, 480.0)
        .skip_taskbar(true)
        .focused(false)
        .visible(false)
        .background_color(Color(0x1C, 0x1C, 0x1F, 0xFF))
        .build()
        .map_err(|e| e.to_string())?;
    browser::make_host(&win);
    let handle = app.clone();
    win.on_window_event(move |e| match e {
        // The owner closes it after signing in or looking: out of sight, still running.
        WindowEvent::CloseRequested { api, .. } => {
            api.prevent_close();
            let app = handle.clone();
            std::thread::spawn(move || {
                // Closed before signing in: that webview goes, and core carries on with what it had.
                let _making = making();
                if let SignIn::Open(n) = with(|s| s.signin) {
                    with(|s| s.signin = SignIn::No);
                    let _ = close_tab(&app, &format!("p{n}"));
                }
                if let Err(e) = show(&app, false) {
                    log::warn!("phone: couldn't put the window out of sight: {e}");
                }
            });
        }
        WindowEvent::Destroyed => with(|s| {
            s.tabs.clear();
            s.shown = false;
            s.signin = SignIn::No;
        }),
        // The page learns where it is now (its menus and sign-in prompts open beside it, not off screen).
        WindowEvent::Moved(_) => {
            let app = handle.clone();
            std::thread::spawn(move || {
                for id in with(|s| s.tabs.clone()) {
                    if let Some(wv) = app.get_webview(&format!("{TAB_PREFIX}{id}")) {
                        browser::moved(&wv);
                    }
                }
            });
        }
        _ => {}
    });
    Ok(win)
}

/// A webview at `url`. Call with `making()` held, off the main thread.
fn make_tab(app: &AppHandle, url: &str, by_hand: bool) -> Result<String, String> {
    let url = browser::allowed_url(url).ok_or_else(|| format!("Google Voice can't open {url}."))?;
    let win = ensure_window(app)?;
    let dir = profile_dir();
    let _ = std::fs::create_dir_all(&dir);
    let first = with(|s| s.tabs.is_empty());
    if first {
        wait_released();
        // A previous run's port may be another program's by now: core reads this file (gvweb/browser.ts `livePort`).
        // Still locked or in use by a process that is closing: it's written again when the new one starts.
        let _ = std::fs::remove_file(dir.join("EBWebView").join("DevToolsActivePort"));
    }
    let n = with(|s| {
        s.next += 1;
        s.next
    });
    let id = format!("p{n}");
    let load_app = app.clone();
    let builder = WebviewBuilder::new(format!("{TAB_PREFIX}{id}"), WebviewUrl::External(url))
        .data_directory(dir)
        .additional_browser_args(&args(by_hand))
        .initialization_script(format!("Object.defineProperty(window, \"__jarvisTab\", {{ value: {id:?} }});"))
        .focused(false)
        .auto_resize()
        .on_navigation(|u| !browser::is_app_host(u))
        .on_page_load(move |_, p| {
            let Some(account) = (by_hand && matches!(p.event(), PageLoadEvent::Finished)).then(|| signed_in_account(p.url())).flatten() else { return };
            let app = load_app.clone();
            std::thread::spawn(move || signed_in(&app, n, account));
        })
        .on_new_window(|u, _| {
            log::info!("phone: the page asked for a new window ({}); not opened", u.host_str().unwrap_or(""));
            NewWindowResponse::Deny
        });
    let scale = win.scale_factor().unwrap_or(1.0);
    let size = win.inner_size().map(|p| p.to_logical::<f64>(scale)).unwrap_or(LogicalSize::new(SIZE.0, SIZE.1));
    let wv = win.add_child(builder, LogicalPosition::new(0.0, 0.0), size).map_err(|e| e.to_string())?;
    #[cfg(windows)]
    native::prepare(&wv);
    #[cfg(not(windows))]
    let _ = &wv;
    with(|s| {
        s.tabs.push(id.clone());
        if by_hand {
            s.signin = SignIn::Open(n);
        }
    });
    // A texts page goes under the calls page, which is the one to see when the window is shown.
    if let Some(main) = with(|s| s.tabs.first().cloned()).filter(|m| *m != id) {
        if let Some(m) = app.get_webview(&format!("{TAB_PREFIX}{main}")) {
            browser::raise(&m);
        }
    }
    Ok(id)
}

fn close_tab(app: &AppHandle, id: &str) -> Result<(), String> {
    let known = with(|s| {
        let n = s.tabs.len();
        s.tabs.retain(|t| t != id);
        n != s.tabs.len()
    });
    if !known {
        return Ok(());
    }
    match app.get_webview(&format!("{TAB_PREFIX}{id}")) {
        Some(wv) => wv.close().map_err(|e| e.to_string()),
        None => Ok(()),
    }
}

/// Every webview closed (its processes end), the window kept.
fn quit(app: &AppHandle) -> Result<(), String> {
    let _making = making();
    with(|s| s.signin = SignIn::No);
    for id in with(|s| s.tabs.clone()) {
        close_tab(app, &id)?;
    }
    show(app, false)
}

/// Shows the window as an ordinary one, in front, or puts it out of sight again.
pub fn show(app: &AppHandle, on: bool) -> Result<(), String> {
    let Some(win) = app.get_window(PHONE) else { return if on { Err("Google Voice isn't open.".into()) } else { Ok(()) } };
    if with(|s| std::mem::replace(&mut s.shown, on)) == on {
        if on {
            let _ = win.unminimize();
            let _ = win.set_focus();
        }
        return Ok(());
    }
    if !on {
        // Back from minimised or maximised first: a minimised window's page is 0x0.
        let _ = win.unminimize();
        let _ = win.unmaximize();
        let _ = win.set_skip_taskbar(true);
        let w = win.clone();
        return app.run_on_main_thread(move || browser::make_host(&w)).map_err(|e| e.to_string());
    }
    let w = win.clone();
    app.run_on_main_thread(move || native::unhost(&w)).map_err(|e| e.to_string())?;
    let _ = win.set_skip_taskbar(false);
    // On the monitor the mouse is on, where the owner just asked for it: `center()` alone takes the one nearest the
    // place it was parked, the leftmost.
    let under = app.cursor_position().ok().and_then(|c| app.monitor_from_point(c.x, c.y).ok().flatten());
    match (under, win.outer_size()) {
        (Some(m), Ok(size)) => {
            let area = m.work_area();
            let (x, y) = centred((area.position.x, area.position.y), (area.size.width, area.size.height), (size.width, size.height));
            let _ = win.set_position(tauri::PhysicalPosition::new(x, y));
        }
        _ => {
            let _ = win.center();
        }
    }
    let _ = win.set_focus();
    Ok(())
}

/// Top left of a window of `size` in the middle of a monitor's work area; its title bar never above or left of it.
fn centred(at: (i32, i32), area: (u32, u32), size: (u32, u32)) -> (i32, i32) {
    let mid = |a: u32, s: u32| (a.saturating_sub(s) / 2) as i32;
    (at.0 + mid(area.0, size.0), at.1 + mid(area.1, size.1))
}

#[cfg(windows)]
mod native {
    use webview2_com::Microsoft::Web::WebView2::Win32::{
        ICoreWebView2_8, COREWEBVIEW2_PERMISSION_KIND, COREWEBVIEW2_PERMISSION_KIND_MICROPHONE, COREWEBVIEW2_PERMISSION_STATE_ALLOW,
        COREWEBVIEW2_PERMISSION_STATE_DENY,
    };
    use webview2_com::{take_pwstr, PermissionRequestedEventHandler};
    use windows_core::{Interface, PWSTR};
    use windows_sys::Win32::Foundation::HWND;

    /// Muted, and the microphone for Google Voice alone.
    pub fn prepare(wv: &tauri::Webview) {
        let r = wv.with_webview(|w| {
            // SAFETY: runs on the main thread with the webview's live controller.
            let r = unsafe {
                w.controller().CoreWebView2().and_then(|core| {
                    core.cast::<ICoreWebView2_8>()?.SetIsMuted(true)?;
                    let handler = PermissionRequestedEventHandler::create(Box::new(|_, args| {
                        let Some(args) = args else { return Ok(()) };
                        let mut kind = COREWEBVIEW2_PERMISSION_KIND::default();
                        let mut uri = PWSTR::null();
                        args.PermissionKind(&mut kind)?;
                        args.Uri(&mut uri)?;
                        let ok = kind == COREWEBVIEW2_PERMISSION_KIND_MICROPHONE && super::mic_allowed(&take_pwstr(uri));
                        args.SetState(if ok { COREWEBVIEW2_PERMISSION_STATE_ALLOW } else { COREWEBVIEW2_PERMISSION_STATE_DENY })
                    }));
                    let mut token = 0i64;
                    core.add_PermissionRequested(&handler, &mut token)
                })
            };
            if let Err(e) = r {
                log::warn!("phone: couldn't set up the webview's sound and microphone: {e}");
            }
        });
        if let Err(e) = r {
            log::warn!("phone: couldn't reach the webview: {e}");
        }
    }

    /// Undoes browser.rs `make_host`: an ordinary window again (the caller centres and focuses it). On the main thread.
    pub fn unhost(win: &tauri::Window) {
        use windows_sys::Win32::Graphics::Dwm::{DwmSetWindowAttribute, DWMWA_CLOAK};
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            GetWindowLongPtrW, SetWindowLongPtrW, SetWindowPos, GWL_EXSTYLE, HWND_TOP, SWP_FRAMECHANGED, SWP_NOACTIVATE, SWP_NOMOVE, SWP_NOSIZE,
            WS_EX_APPWINDOW, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW,
        };
        let Ok(h) = win.hwnd() else { return };
        let h = h.0 as HWND;
        // SAFETY: plain Win32 calls on this process's live window.
        unsafe {
            let ex = GetWindowLongPtrW(h, GWL_EXSTYLE);
            SetWindowLongPtrW(h, GWL_EXSTYLE, (ex & !((WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE) as isize)) | WS_EX_APPWINDOW as isize);
            let off: i32 = 0;
            DwmSetWindowAttribute(h, DWMWA_CLOAK as _, &off as *const i32 as *const _, 4);
            SetWindowPos(h, HWND_TOP, 0, 0, 0, 0, SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE | SWP_FRAMECHANGED);
        }
    }
}

#[cfg(not(windows))]
mod native {
    pub fn unhost(_win: &tauri::Window) {}
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_google_voice_gets_the_microphone() {
        assert!(mic_allowed("https://voice.google.com/u/0/calls"));
        for u in ["http://voice.google.com/", "https://voice.google.com.evil.example/", "https://accounts.google.com/", "https://evil.example/?voice.google.com", ""] {
            assert!(!mic_allowed(u), "{u}");
        }
    }

    #[test]
    fn the_window_opens_in_the_middle_of_the_monitor_asked_for() {
        assert_eq!(centred((1920, 0), (1920, 1040), (1196, 799)), (2282, 120));
        assert_eq!(centred((-1920, 0), (1920, 1040), (1196, 799)), (-1558, 120));
        assert_eq!(centred((0, 40), (1000, 700), (1196, 799)), (0, 40));
    }

    #[test]
    fn never_audible_never_asleep_and_only_on_this_pc() {
        let a = args(false);
        for want in ["--mute-audio", "--remote-debugging-port=0", "--remote-debugging-address=127.0.0.1", "--disable-renderer-backgrounding", "--disable-background-timer-throttling"] {
            assert!(a.split_whitespace().any(|x| x == want), "{want}");
        }
        assert_eq!(a.matches("--disable-features=").count(), 1, "Chromium honours only the last one");
    }

    #[test]
    fn nothing_is_attached_while_the_owner_signs_in() {
        let a = args(true);
        assert!(!a.contains("remote-debugging"), "{a}");
        assert!(a.contains("--mute-audio"));
    }

    #[test]
    fn signed_in_is_google_voices_own_page() {
        let n = |u: &str| signed_in_account(&tauri::Url::parse(u).unwrap());
        assert_eq!(n("https://voice.google.com/u/0/calls"), Some(0));
        assert_eq!(n("https://voice.google.com/u/2/messages?x=1"), Some(2));
        for u in [
            "https://voice.google.com/",
            "https://voice.google.com/about",
            "https://voice.google.com/u/0",
            "https://workspace.google.com/products/voice/",
            "https://accounts.google.com/v3/signin/identifier?continue=https://voice.google.com/u/0/calls",
            "http://voice.google.com/u/0/calls",
        ] {
            assert_eq!(n(u), None, "{u}");
        }
    }
}
