/**
 * The built-in browser (1.19), the overlay's part. The overlay is always loaded and connected to core, so it relays
 * between the two, as it does for the computer-use banner: core's `browser.do` (open the window, make, show or close a
 * tab) → Rust, the answer → `browser.done`; Rust's "browser-state" after every change → `browser.report`, so core
 * knows the tabs, the one shown and the DevTools port. Only the overlay reports with `relay: true`.
 */
import type { AppBrowserState, SatelliteStatus } from "@jarvis/protocol";
import { currentWindowKind, isTauri, native, onNative } from "./native";
import { onCoreEvent, rpc, useJarvis } from "./store";

export function startAppBrowserRelay() {
  // The tray's "Open the browser" goes on a PC connected to a main PC: Argus browses there, not here.
  let trayShown = true;
  const syncTray = (sat: SatelliteStatus | null) => {
    const shown = sat?.mode !== "satellite";
    if (shown === trayShown) return;
    trayShown = shown;
    void native.setTrayBrowser(shown);
  };
  syncTray(useJarvis.getState().satellite);
  useJarvis.subscribe((st, prev) => {
    if (st.satellite !== prev.satellite) syncTray(st.satellite);
  });
  void native.browserSupported().then((ok) => {
    if (!ok) return;
    let last: AppBrowserState | null = null;
    const report = (state: AppBrowserState) => {
      last = state;
      if (useJarvis.getState().conn !== "connected") return;
      void rpc("browser.report", { state, relay: true }).catch(() => {});
    };
    onNative("browser-state", report);
    useJarvis.subscribe((st, prev) => {
      if (st.conn === prev.conn || st.conn !== "connected") return;
      void native.browserState().then(report, () => last && report(last));
    });
    if (useJarvis.getState().conn === "connected") void native.browserState().then(report, () => {});
    onCoreEvent((e) => {
      if (e.ev !== "browser.do") return;
      const { reqId, ...op } = e.data;
      native.browserDo(op).then(
        (result) => void rpc("browser.done", { reqId, result: result ?? null }).catch(() => {}),
        (err) => void rpc("browser.done", { reqId, error: err instanceof Error ? err.message : String(err) }).catch(() => {}),
      );
    });
  });
}

/**
 * On a PC connected to a main PC (a satellite), what to say instead of opening the browser: its core never browses,
 * Argus works in the main PC's browser. Else null.
 */
export function browsesElsewhere(sat: SatelliteStatus | null | undefined, name: string): string | null {
  return sat?.mode === "satellite" ? `${name} browses on ${sat.mainName || "your main PC"}. Open the browser there.` : null;
}

/** The same, for the app's own store: null on the main PC (or until core has said which this PC is). */
export function useBrowsesElsewhere(): string | null {
  const sat = useJarvis((x) => x.satellite);
  const name = useJarvis((x) => x.settings?.persona.name || "Argus");
  return browsesElsewhere(sat, name);
}

const OPEN_VIEW_KEY = "jarvis.openView";
/** The main window's page a window asks for: the dashboard goes there (Dashboard.tsx `usePageRequests`). */
export const GO_EVENT = "jarvis:go";

/** Another window (the popup, for the tray) asks the main window to open on a page: it reads this when it opens, gets
 *  focus, or sees the change. */
export function takeOpenView(): string | null {
  try {
    const raw = localStorage.getItem(OPEN_VIEW_KEY);
    if (!raw) return null;
    localStorage.removeItem(OPEN_VIEW_KEY);
    const v = JSON.parse(raw) as { view?: unknown; at?: unknown };
    return typeof v.view === "string" && typeof v.at === "number" && Date.now() - v.at < 15_000 ? v.view : null;
  } catch {
    return null;
  }
}

/**
 * The owner opens Argus's browser (the rail, Ctrl+K, the tray, Settings): the main window on its Browser page, or
 * Argus's Chrome when they went back to it (Settings → Browser) or the app can't run the built-in one.
 */
export async function openBrowserWindow(): Promise<"app" | "chrome"> {
  const st = useJarvis.getState();
  const elsewhere = browsesElsewhere(st.satellite, st.settings?.persona.name || "Argus");
  if (elsewhere) throw new Error(elsewhere);
  const useApp = useJarvis.getState().settings?.browser?.app !== false && (!isTauri || (await native.browserSupported()));
  if (useApp) {
    if (currentWindowKind() === "dashboard") window.dispatchEvent(new CustomEvent(GO_EVENT, { detail: "browser" }));
    else {
      localStorage.setItem(OPEN_VIEW_KEY, JSON.stringify({ view: "browser", at: Date.now() }));
      await native.openDashboard();
    }
    return "app";
  }
  await rpc("chrome.open", {}, 40_000);
  return "chrome";
}
