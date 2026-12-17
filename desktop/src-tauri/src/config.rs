//! Small persisted desktop config (`desktop.json` in the app config dir) plus well-known paths.

use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

use serde::{Deserialize, Serialize};

pub const DEFAULT_OVERLAY_HOTKEY: &str = "Alt+J";
pub const DEFAULT_PTT_HOTKEY: &str = "Ctrl+Alt+Space";

/// Applies only when a microphone was selected by name on this PC.
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub enum InputFallback {
    #[default]
    Auto,
    Wait,
    Device(String),
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct DesktopConfig {
    pub overlay_hotkey: String,
    pub ptt_hotkey: String,
    /// Input device name; `None` = system default.
    pub input_device: Option<String>,
    pub input_fallback: InputFallback,
    /// Output device name; `None` = system default.
    pub output_device: Option<String>,
    pub first_run_done: bool,
    /// The monitor the user last moved the agent wall to (its device name); `None` = the one under the mouse.
    pub agent_wall_monitor: Option<String>,
    /// Where the dashboard was last (outer position, inner size, physical pixels; maximized). Restored on the
    /// next open while it still fits on an attached monitor.
    pub dashboard_window: Option<WindowPlace>,
}

#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct WindowPlace {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
    #[serde(default)]
    pub maximized: bool,
}

impl Default for DesktopConfig {
    fn default() -> Self {
        Self {
            overlay_hotkey: DEFAULT_OVERLAY_HOTKEY.to_string(),
            ptt_hotkey: DEFAULT_PTT_HOTKEY.to_string(),
            input_device: None,
            input_fallback: InputFallback::Auto,
            output_device: None,
            first_run_done: false,
            agent_wall_monitor: None,
            dashboard_window: None,
        }
    }
}

pub struct ConfigStore {
    path: PathBuf,
    data: Mutex<DesktopConfig>,
}

impl ConfigStore {
    /// Loads `desktop.json` from `dir`. Returns the store and whether the file already existed.
    pub fn load(dir: &Path) -> (Self, bool) {
        let path = dir.join("desktop.json");
        let (data, existed) = match fs::read_to_string(&path) {
            Ok(text) => match serde_json::from_str::<DesktopConfig>(&text) {
                Ok(cfg) => (cfg, true),
                Err(e) => {
                    log::warn!("desktop.json is invalid ({e}); using defaults");
                    (DesktopConfig::default(), true)
                }
            },
            Err(_) => (DesktopConfig::default(), false),
        };
        (
            Self {
                path,
                data: Mutex::new(data),
            },
            existed,
        )
    }

    pub fn get(&self) -> DesktopConfig {
        self.data.lock().map(|g| g.clone()).unwrap_or_default()
    }

    /// Applies `f` and persists the result atomically (write temp file, then rename).
    pub fn update(&self, f: impl FnOnce(&mut DesktopConfig)) -> Result<(), String> {
        let snapshot = {
            let mut guard = self.data.lock().map_err(|_| "config lock poisoned".to_string())?;
            f(&mut guard);
            guard.clone()
        };
        self.write(&snapshot)
    }

    fn write(&self, cfg: &DesktopConfig) -> Result<(), String> {
        if let Some(parent) = self.path.parent() {
            fs::create_dir_all(parent).map_err(|e| format!("create {}: {e}", parent.display()))?;
        }
        let text = serde_json::to_string_pretty(cfg).map_err(|e| e.to_string())?;
        let tmp = self.path.with_extension("json.tmp");
        fs::write(&tmp, text).map_err(|e| format!("write {}: {e}", tmp.display()))?;
        fs::rename(&tmp, &self.path).map_err(|e| format!("rename {}: {e}", self.path.display()))
    }
}

/// The app's folder under `base`. It was called Jarvis until 1.20, and a PC that has a folder by that name keeps using
/// it (the old one always wins); every other PC gets the Argus name. core/src/util/appdirs.ts `namedDir` is the same
/// rule: change both together.
pub fn named_dir(base: &Path, suffix: &str) -> PathBuf {
    let old = base.join(format!("Jarvis{suffix}"));
    if old.exists() {
        old
    } else {
        base.join(format!("Argus{suffix}"))
    }
}

/// `%APPDATA%\Argus` (or `Jarvis`, see `named_dir`): the core's data dir (local-token, logs, …).
pub fn jarvis_data_dir() -> PathBuf {
    if let Some(appdata) = std::env::var_os("APPDATA") {
        return named_dir(Path::new(&appdata), "");
    }
    let home = std::env::var_os("USERPROFILE")
        .or_else(|| std::env::var_os("HOME"))
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from("."));
    named_dir(&home.join("AppData").join("Roaming"), "")
}

pub fn local_token_path() -> PathBuf {
    jarvis_data_dir().join("local-token")
}

/// Reads the local token fresh from disk (core may (re)create it at any time).
pub fn read_local_token() -> Result<String, String> {
    let path = local_token_path();
    let text = fs::read_to_string(&path)
        .map_err(|e| format!("local token not available at {}: {e}", path.display()))?;
    let token = text.trim().to_string();
    if token.is_empty() {
        return Err(format!("local token at {} is empty", path.display()));
    }
    Ok(token)
}

#[cfg(test)]
mod tests {
    use super::named_dir;
    use std::fs;
    use std::path::PathBuf;

    /// A fresh, empty folder of this test's own under %TEMP% (removed again by the test).
    fn scratch(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("argus-named-dir-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn named_dir_is_argus_on_a_new_pc() {
        let base = scratch("new");
        assert_eq!(named_dir(&base, ""), base.join("Argus"));
        assert_eq!(named_dir(&base, " Browser"), base.join("Argus Browser"));
        // Nothing is made on the way.
        assert!(!base.join("Argus").exists());
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn named_dir_keeps_the_old_jarvis_folder() {
        let base = scratch("old");
        fs::create_dir_all(base.join("Jarvis")).unwrap();
        fs::create_dir_all(base.join("Jarvis Phone")).unwrap();
        assert_eq!(named_dir(&base, ""), base.join("Jarvis"));
        assert_eq!(named_dir(&base, " Phone"), base.join("Jarvis Phone"));
        // Only the folder with that suffix counts.
        assert_eq!(named_dir(&base, " Browser"), base.join("Argus Browser"));
        let _ = fs::remove_dir_all(&base);
    }

    #[test]
    fn named_dir_old_folder_wins_over_a_new_one() {
        let base = scratch("both");
        fs::create_dir_all(base.join("Jarvis")).unwrap();
        fs::create_dir_all(base.join("Argus")).unwrap();
        assert_eq!(named_dir(&base, ""), base.join("Jarvis"));
        fs::remove_dir_all(base.join("Jarvis")).unwrap();
        assert_eq!(named_dir(&base, ""), base.join("Argus"));
        let _ = fs::remove_dir_all(&base);
    }
}
