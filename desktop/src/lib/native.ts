/**
 * Bridge to the Rust side (src-tauri). Every call degrades gracefully when the UI
 * runs in a plain browser (vite dev against dev/mock-core.mjs), so the whole UI can be
 * developed and screenshotted without Tauri.
 */
import type { UnlistenFn } from "@tauri-apps/api/event";
import type { AppBrowserState, ComputerUseState, PcBusy } from "@jarvis/protocol";

export const isTauri: boolean =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

export type CoreState = "starting" | "ready" | "crashed" | "missing" | "external" | "failed";
export interface CoreStatus {
  state: CoreState;
  port: number | null;
  message: string | null;
  restarts: number;
  pid: number | null;
  /** With "failed": why core can't start ("db-damaged" offers a restore, "db-newer" needs an update). */
  fatal?: string | null;
}
/** A database backup on disk, listed by the app itself (core may not be running). */
export interface BackupFile {
  name: string;
  bytes: number;
}
export interface AudioDevice {
  name: string;
  isDefault: boolean;
}
export interface AudioDevices {
  inputs: AudioDevice[];
  outputs: AudioDevice[];
}
export interface AudioLevel {
  mic: number;
  out: number;
}
export type OverlayReason = "hotkey" | "ptt" | "wake" | "notify" | "reply" | "tray";
export interface OverlayShown {
  reason: OverlayReason;
  focus: boolean;
}
export type TrayAction =
  | { action: "listening"; enabled: boolean }
  | { action: "alwaysOn"; enabled: boolean }
  | { action: "gaming"; enabled: boolean }
  | { action: "briefing" }
  | { action: "unload" }
  | { action: "chrome" };
/** Per-PC policy for a missing, explicitly chosen mic. Mirrors config::InputFallback. */
export type InputFallback = "auto" | "wait" | { device: string };
export interface AudioStatus {
  in: "connected" | "disconnected";
  out: "connected" | "disconnected";
  inputDevice: string | null;
  inputFallback: InputFallback;
  error: string | null;
}

export type WindowKind = "overlay" | "dashboard";

const DEV_PARAMS = new URLSearchParams(typeof location !== "undefined" ? location.search : "");

export interface HotkeyStatus {
  overlay: string | null;
  ptt: string | null;
}

/** Which view this webview renders. Tauri: from the window label; browser: ?window=. */
export function currentWindowKind(): WindowKind {
  if (isTauri) {
    const label = (window as unknown as { __TAURI_INTERNALS__: { metadata?: { currentWindow?: { label?: string } } } })
      .__TAURI_INTERNALS__.metadata?.currentWindow?.label;
    return label === "overlay" ? "overlay" : "dashboard";
  }
  return DEV_PARAMS.get("window") === "overlay" ? "overlay" : "dashboard";
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

/** Invoke when running in Tauri; otherwise return the fallback. Never throws for missing Tauri. */
async function tryCall<T>(cmd: string, args: Record<string, unknown> | undefined, fallback: T): Promise<T> {
  if (!isTauri) return fallback;
  return call<T>(cmd, args);
}

/**
 * The browser preview of "core can't start" (?core=failed&fatal=…&msg=…): no core is running then, so the preview
 * doesn't connect to ?port= either (a live mock there would hide the banner), and it lists two made-up backups.
 */
export const PREVIEW_CORE_FAILED: boolean = !isTauri && DEV_PARAMS.get("core") === "failed";

/** The browser preview's core port (?port=, a mock core); 7717 only when none is given. */
export const DEV_PORT = Number(DEV_PARAMS.get("port") ?? 7717);

export const native = {
  coreStatus: () =>
    tryCall<CoreStatus>(
      "core_status",
      undefined,
      // ?core=failed&fatal=db-damaged&msg=… previews the "can't start" banner (dev/reliability-shots.mjs).
      DEV_PARAMS.get("core") === "failed"
        ? { state: "failed", port: null, message: DEV_PARAMS.get("msg") ?? "Argus can't start.", restarts: 3, pid: null, fatal: DEV_PARAMS.get("fatal") }
        : { state: "external", port: DEV_PORT, message: "Browser preview", restarts: 0, pid: null },
    ),
  audioStatus: () => tryCall<AudioStatus | null>("audio_status", undefined, null),
  restartCore: () => tryCall<void>("restart_core", undefined, undefined),
  coreLogs: () => tryCall<string[]>("core_logs", undefined, []),
  /** Backups, newest first, read by the app (works while core can't start). */
  coreBackups: () =>
    tryCall<BackupFile[]>(
      "core_backups",
      undefined,
      PREVIEW_CORE_FAILED
        ? [
            { name: "jarvis-20261203-090000-daily.db", bytes: 41_200_000 },
            { name: "jarvis-20261202-090000-daily.db", bytes: 40_900_000 },
          ]
        : [],
    ),
  /** Stage a backup for core's next start and start it again (only while core isn't running). */
  restoreCoreBackup: (name: string) => tryCall<void>("restore_core_backup", { name }, undefined),
  /** Open the Argus logs folder in Explorer. */
  openLogsDir: () => tryCall<void>("open_logs_dir", undefined, undefined),
  localToken: () => tryCall<string>("local_token", undefined, DEV_PARAMS.get("token") ?? "dev-token"),

  getLaunchAtLogin: () => tryCall<boolean>("get_launch_at_login", undefined, true),
  setLaunchAtLogin: (enabled: boolean) => tryCall<void>("set_launch_at_login", { enabled }, undefined),

  setHotkeys: (overlay: string, ptt: string) => tryCall<void>("set_hotkeys", { overlay, ptt }, undefined),
  suspendHotkeys: (suspended: boolean) => tryCall<void>("suspend_hotkeys", { suspended }, undefined),
  /** The global hotkeys another app holds (their key names); null = Argus has it. In a browser: ?unclaimed=overlay,ptt. */
  hotkeyStatus: () =>
    tryCall<HotkeyStatus>("hotkey_status", undefined, {
      overlay: DEV_PARAMS.get("unclaimed")?.includes("overlay") ? "Alt+J" : null,
      ptt: DEV_PARAMS.get("unclaimed")?.includes("ptt") ? "Ctrl+Alt+Space" : null,
    }),

  listAudioDevices: () =>
    tryCall<AudioDevices>("list_audio_devices", undefined, {
      inputs: [
        { name: "Microphone (Shure MV7+)", isDefault: true },
        { name: "Headset Microphone (Arctis Nova 7)", isDefault: false },
        { name: "Webcam Microphone (Logitech BRIO)", isDefault: false },
      ],
      outputs: [
        { name: "Speakers (Realtek(R) Audio)", isDefault: true },
        { name: "Headphones (Arctis Nova 7)", isDefault: false },
        { name: "LG ULTRAGEAR (NVIDIA High Definition Audio)", isDefault: false },
      ],
    }),
  setAudioDevices: (input: string | null, output: string | null) =>
    tryCall<void>("set_audio_devices", { input, output }, undefined),
  setInputFallback: (fallback: InputFallback) => call<void>("set_input_fallback", { fallback }),
  setLevelStream: (enabled: boolean) => tryCall<void>("set_level_stream", { enabled }, undefined),

  showOverlay: (focus: boolean) => tryCall<void>("show_overlay", { focus }, undefined),
  hideOverlay: () => tryCall<void>("hide_overlay", undefined, undefined),
  toggleOverlay: () => tryCall<void>("toggle_overlay", undefined, undefined),
  resizeOverlay: (height: number) => tryCall<void>("resize_overlay", { height }, undefined),
  openDashboard: () => {
    if (!isTauri) {
      window.open("/?window=dashboard", "_blank");
      return Promise.resolve();
    }
    return call<void>("open_dashboard");
  },

  /** The agent wall: its own fullscreen window (browser preview: a new tab on agentwall.html). */
  openAgentWall: () => {
    if (!isTauri) {
      window.open(`/agentwall.html?port=${DEV_PORT}`, "_blank");
      return Promise.resolve();
    }
    return call<void>("open_agent_wall");
  },
  closeAgentWall: () => tryCall<void>("close_agent_wall", undefined, undefined),
  /** Monitors the wall could be on (1 in a browser preview). */
  agentWallMonitors: () => tryCall<number>("agent_wall_monitors", undefined, 1),
  /** Move the fullscreen wall to the next monitor, or to the one under the mouse; it reopens there. */
  moveAgentWall: (toCursor: boolean) => tryCall<void>("move_agent_wall", { toCursor }, undefined),
  /** Computer use: show/update the banner for core's `computer.state`, or remove it (null / not active). */
  computerBanner: (state: ComputerUseState | null) => tryCall<void>("computer_banner", { state }, undefined),
  /** The banner page's first look at the state (updates then come as "computer-banner"). */
  computerBannerState: () => tryCall<ComputerUseState | null>("computer_banner_state", undefined, null),
  /** The banner's Stop: Rust hands it to the overlay, which tells core (`computer.stop`). */
  computerStopRequest: () => tryCall<void>("computer_stop_request", undefined, undefined),
  // ── the built-in browser (1.19): a page of this window; its tabs are webviews core drives over the DevTools protocol ──
  /** WebView2 with a DevTools port: Windows only (false in a browser preview). */
  browserSupported: () => tryCall<boolean>("browser_supported", undefined, false),
  /** The Browser page is on screen: at least one tab to show. */
  browserOpen: () => tryCall<void>("browser_open", undefined, undefined),
  /** Where the page area is (main window client, CSS px; null: the page left the screen) and what floats over it. */
  browserPlace: (rect: { x: number; y: number; w: number; h: number } | null, holes: { x: number; y: number; w: number; h: number }[]) =>
    tryCall<void>("browser_place", { rect, holes }, undefined),
  browserState: () => tryCall<AppBrowserState>("browser_state", undefined, { open: false, tabs: [], active: null, port: null }),
  browserNewTab: (url?: string, background = false) => tryCall<string>("browser_new_tab", { url: url ?? null, background }, ""),
  browserCloseTab: (id: string) => tryCall<void>("browser_close_tab", { id }, undefined),
  browserActivate: (id: string) => tryCall<void>("browser_activate", { id }, undefined),
  browserNavigate: (id: string, url: string) => tryCall<void>("browser_navigate", { id, url }, undefined),
  browserGo: (id: string, how: "back" | "forward" | "reload" | "stop") => tryCall<void>("browser_go", { id, how }, undefined),
  /** One thing core asked of the browser (the overlay relays `browser.do`). */
  browserDo: (op: Record<string, unknown>) => tryCall<string | null>("browser_do", { op }, null),
  audioCancel: () => tryCall<void>("audio_cancel", undefined, undefined),
  ptt: (down: boolean) => tryCall<void>("ptt", { down }, undefined),
  setTrayListening: (enabled: boolean) => tryCall<void>("set_tray_listening", { enabled }, undefined),
  setTrayGaming: (enabled: boolean) => tryCall<void>("set_tray_gaming", { enabled }, undefined),
  /** Always-on listening (1.14): the tray's "Always listening" tick and its tooltip. */
  setTrayAlwaysOn: (enabled: boolean) => tryCall<void>("set_tray_always_on", { enabled }, undefined),
  /** The tray's "Open the browser": taken out on a PC connected to a main PC (it browses on the main PC). */
  setTrayBrowser: (shown: boolean) => tryCall<void>("set_tray_browser", { shown }, undefined),
  notify: (title: string, body: string) => tryCall<void>("notify", { title, body }, undefined),
  /** Dashboard in front, popup visible, milliseconds since the last keyboard/mouse input, and whether a
   *  fullscreen game/app or presentation is in front (Windows' own "busy" state). */
  attention: () =>
    tryCall<{ dashboardFront: boolean; overlayVisible: boolean; idleMs: number; busy?: PcBusy | null; app?: string | null }>("attention", undefined, {
      dashboardFront: document.hasFocus(),
      overlayVisible: false,
      idleMs: 0,
      busy: null,
    }),

  openUrl: async (url: string) => {
    if (!isTauri) {
      window.open(url, "_blank", "noopener");
      return;
    }
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  },
  openPath: async (path: string) => {
    if (!isTauri) return;
    const { openPath } = await import("@tauri-apps/plugin-opener");
    await openPath(path);
  },
};

export interface NativeEvents {
  "core-status": CoreStatus;
  "audio-level": AudioLevel;
  ptt: { down: boolean };
  "overlay-shown": OverlayShown;
  "tray-action": TrayAction;
  "audio-status": AudioStatus;
  /** Esc while the overlay is in front (claimed natively; the webview may not have keyboard focus). */
  "overlay-escape": null;
  /** Ctrl+Alt+End or the banner's Stop while Argus uses the screen (sent to the overlay). */
  "computer-stop": null;
  /** The computer-use banner's state (sent to the banner window). */
  "computer-banner": ComputerUseState;
  /** The built-in browser's tabs changed (to the Browser page, and the overlay, which tells core). */
  "browser-state": AppBrowserState;
  /** A browser key, or one of the app's own, pressed while a web page had the keyboard (browser.rs `shortcut`). */
  "browser-key": BrowserKey;
  /** The owner sent a sign-in form in the tab on screen (browser.rs `LOGIN_JS`). Holds a password: hand it to core, keep nothing. */
  "browser-login": { tab: string; url: string; username: string; password: string };
}

export type BrowserKey =
  | "address"
  | "new-tab"
  | "close-tab"
  | "next-tab"
  | "prev-tab"
  | "reload"
  | "back"
  | "forward"
  | "ask"
  | "app-palette"
  | "app-settings"
  | "app-guide"
  | `app-${1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9}`;

/** Subscribe to a Rust → webview event. Returns a sync unsubscribe function. */
export function onNative<K extends keyof NativeEvents>(
  name: K,
  handler: (payload: NativeEvents[K]) => void,
): () => void {
  if (!isTauri) {
    const listener = (e: Event) => handler((e as CustomEvent<NativeEvents[K]>).detail);
    window.addEventListener(`native:${name}`, listener);
    return () => window.removeEventListener(`native:${name}`, listener);
  }
  let unlisten: UnlistenFn | null = null;
  let disposed = false;
  void import("@tauri-apps/api/event").then(({ listen }) =>
    listen<NativeEvents[K]>(name, (e) => handler(e.payload)).then((u) => {
      if (disposed) u();
      else unlisten = u;
    }),
  );
  return () => {
    disposed = true;
    unlisten?.();
  };
}

export async function windowControls() {
  if (!isTauri) {
    return { minimize() {}, toggleMaximize() {}, close() {}, isMaximized: async () => false, onResized: (_: () => void) => () => {} };
  }
  const { getCurrentWindow } = await import("@tauri-apps/api/window");
  const w = getCurrentWindow();
  return {
    minimize: () => void w.minimize(),
    toggleMaximize: () => void w.toggleMaximize(),
    close: () => void w.close(),
    isMaximized: () => w.isMaximized(),
    onResized: (cb: () => void) => {
      let un: UnlistenFn | null = null;
      void w.onResized(cb).then((u) => (un = u));
      return () => un?.();
    },
  };
}
