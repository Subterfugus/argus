/**
 * The built-in browser's state in the main window: its tabs come from Rust ("browser-state"), who is working in it
 * from core (`browser.agent`, over the app's own connection). Started with the window, so the rail can show that
 * Argus is working in the browser whatever page is open.
 *
 * Browser preview (no Tauri): made-up tabs, and ?agent=working|held shows the strip (dev/browser-shots.mjs).
 */
import { useSyncExternalStore } from "react";
import type { AppBrowserAgent, AppBrowserState } from "@jarvis/protocol";
import type { ConnState } from "@/lib/client";
import { isTauri, native, onNative } from "@/lib/native";
import { onCoreEvent, rpc, useJarvis } from "@/lib/store";
import { askConfirms, askConnected, askEvent, askQueued } from "./askStore";

export interface BrowserView {
  tabs: AppBrowserState["tabs"];
  active: string | null;
  agent: AppBrowserAgent;
  conn: ConnState;
  name: string;
}

const Q = new URLSearchParams(typeof location !== "undefined" ? location.search : "");

function previewTabs(): Pick<BrowserView, "tabs" | "active"> {
  return {
    tabs: [
      { id: "b1", url: "https://www.opentable.com/r/bistro-example", title: "Bistro Example - Reserve a table", loading: false },
      { id: "b2", url: "https://en.wikipedia.org/wiki/Tauri_(software_framework)", title: "Tauri (software framework) - Wikipedia", loading: false },
      { id: "b3", url: "about:blank#jarvis-b3", title: "", loading: false },
    ],
    active: Q.get("tab") ?? "b1",
  };
}

function previewAgent(): AppBrowserAgent {
  const a = Q.get("agent");
  return { active: a === "working", tab: "b1", task: Q.get("task") ?? "Book a table for two at 7 on Friday", heldByUser: a === "held", ...(Q.get("step") ? { step: Q.get("step")! } : {}) };
}

let state: BrowserView = {
  ...(isTauri ? { tabs: [], active: null } : previewTabs()),
  agent: isTauri ? { active: false, tab: null, task: "", heldByUser: false } : previewAgent(),
  conn: "connecting",
  name: "Argus",
};
const listeners = new Set<() => void>();
function set(patch: Partial<BrowserView>) {
  state = { ...state, ...patch };
  for (const l of listeners) l();
}

export function useBrowser(): BrowserView {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
  );
}

/** Preview only: what the tab buttons would do. */
export const preview = {
  activate: (id: string) => set({ active: id }),
  close: (id: string) => {
    const tabs = state.tabs.filter((t) => t.id !== id);
    set({ tabs, active: state.active === id ? (tabs[0]?.id ?? null) : state.active });
  },
  add: () => {
    const id = `b${Date.now() % 1000}`;
    set({ tabs: [...state.tabs, { id, url: `about:blank#jarvis-${id}`, title: "", loading: false }], active: id });
    return id;
  },
};

let started = false;

/** The tabs the owner sees: research tabs (`quiet`) live out of sight and stay out of the strip, Ctrl+Tab and the
 *  rest of the page. Rust never makes one the active tab; the check here is belt and braces. */
function shown(s: AppBrowserState): Pick<BrowserView, "tabs" | "active"> {
  const tabs = s.tabs.filter((t) => !t.quiet);
  return { tabs, active: tabs.some((t) => t.id === s.active) ? s.active : null };
}

function connected() {
  askConnected((m, p, t) => rpc(m as never, p as never, t) as never, useJarvis.getState().confirms);
  void rpc("browser.agent", {})
    .then((agent) => set({ agent }))
    .catch(() => {});
}

export function startBrowser(): void {
  if (started) return;
  started = true;
  if (isTauri) {
    onNative("browser-state", (s) => set(shown(s)));
    void native.browserState().then((s) => set(shown(s)));
  }
  const sync = () => {
    const st = useJarvis.getState();
    set({ conn: st.conn as ConnState, name: st.settings?.persona?.name || "Argus" });
  };
  sync();
  useJarvis.subscribe((st, prev) => {
    if (st.conn !== prev.conn || st.settings !== prev.settings) sync();
    if (st.conn === "connected" && prev.conn !== "connected") connected();
    // The Ask panel's waiting questions and cards come from the app's store, which has the authoritative copies (the
    // welcome's pending cards and chat.queue after a reconnect; the connection flips to "connected" before those land).
    if (st.queued !== prev.queued) askQueued(st.queued);
    if (st.confirms !== prev.confirms) askConfirms(st.confirms);
  });
  askQueued(useJarvis.getState().queued);
  askConfirms(useJarvis.getState().confirms);
  if (useJarvis.getState().conn === "connected") connected();
  onCoreEvent((e) => {
    askEvent(e);
    if (e.ev === "browser.agent") set({ agent: e.data });
  });
}

/** Take over (true) or Hand back (false). */
export async function hold(held: boolean): Promise<void> {
  if (!isTauri) {
    set({ agent: { ...state.agent, heldByUser: held, active: held ? false : state.agent.active } });
    return;
  }
  const agent = await rpc("browser.hold", { held });
  if (agent) set({ agent });
}

/** What the address bar shows for a page (nothing for a blank tab). */
export function shownUrl(url: string): string {
  if (/^about:blank/.test(url)) return "";
  return url;
}

/** A tab's name in the strip. */
export function tabTitle(t: { title: string; url: string }): string {
  // A blank tab's title can be its internal address (about:blank#jarvis-b3), which means nothing to the owner.
  const title = t.title.trim();
  if (title && !/^about:blank/i.test(title)) return title;
  if (/^about:blank/.test(t.url)) return "New tab";
  try {
    return new URL(t.url).hostname.replace(/^www\./, "");
  } catch {
    return t.url;
  }
}

/** What was typed in the address bar → a page to open: an address as it is, a bare "example.com" with https, else a
 *  search (Brave Search, the owner's own search engine). */
export function addressToUrl(raw: string, search = "https://search.brave.com/search?q="): string | null {
  const s = raw.trim();
  if (!s) return null;
  if (/^https?:\/\//i.test(s)) return s;
  if (/^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?(\/.*)?$/i.test(s)) return `http://${s}`;
  if (!/\s/.test(s) && /^[^/?#]+\.[a-z]{2,}(:\d+)?([/?#].*)?$/i.test(s)) return `https://${s}`;
  return `${search}${encodeURIComponent(s)}`;
}
