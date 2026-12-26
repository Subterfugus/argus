import { Suspense, lazy, useEffect, useLayoutEffect, useState, type ReactNode } from "react";
import { Brain, CalendarClock, CalendarDays, Code2, Copy, MessageSquare, Minus, Orbit, Settings2, Smartphone, Square, Wallet, X } from "lucide-react";
import { create } from "zustand";
import { useOrbCssVars } from "@/orb/palettes";
import { useSceneAttr } from "@/scenes/scenes";
import { CoreBanner, Toasts } from "@/components/shell";
import { CommandPalette } from "@/components/Palette";
import { ShortcutsOverlay } from "@/components/Shortcuts";
import { OneTimeWarnings } from "@/components/Warnings";
import { ConfirmCard } from "@/components/chat";
import { CallBanner } from "@/components/CallBanner";
import { FactCheckBanner, ReadAloudBanner } from "@/components/ListenBanners";
import { cx } from "@/components/ui";
import { windowControls } from "@/lib/native";
import { useJarvis } from "@/lib/store";
import { GO_EVENT, takeOpenView, useBrowsesElsewhere } from "@/lib/appBrowser";
import { startBrowser } from "@/browser/state";
import { useAsk } from "@/browser/askStore";
import { takePendingOpen } from "@/lib/away";
import { startHotkeyStatus } from "@/lib/hotkeys";
import { startChecklist } from "@/lib/setupChecklist";
import { useGuide } from "@/lib/guide";
import { HomeView } from "./Home";
import { useThemedEclipse } from "@/looks/look";
import { TopBar } from "@/looks/eclipse/TopBar";

// Keep Home independent of the larger editors and settings panels. Hover and
// keyboard focus start the same import that React will use on navigation.
const loaders = {
  browser: () => import("@/browser/Browser"),
  chat: () => import("./Chat").then(m => ({ default: m.ChatView })),
  memory: () => import("./Memory").then(m => ({ default: m.MemoryView })),
  activity: () => import("./Activity").then(m => ({ default: m.ActivityView })),
  calendar: () => import("./Calendar").then(m => ({ default: m.CalendarView })),
  coding: () => import("./Coding").then(m => ({ default: m.CodingView })),
  devices: () => import("./Devices").then(m => ({ default: m.DevicesView })),
  money: () => import("./Money").then(m => ({ default: m.MoneyView })),
  settings: () => import("./settings/Settings").then(m => ({ default: m.SettingsView })),
  guide: () => import("./Guide").then(m => ({ default: m.GuideView })),
};
export function preloadView(view: ViewId) {
  if (view !== "home") void loaders[view]().catch(() => {});
}
const BrowserPage = lazy(loaders.browser);
const ChatView = lazy(loaders.chat);
const MemoryView = lazy(loaders.memory);
const ActivityView = lazy(loaders.activity);
const CalendarView = lazy(loaders.calendar);
const CodingView = lazy(loaders.coding);
const DevicesView = lazy(loaders.devices);
const MoneyView = lazy(loaders.money);
const SettingsView = lazy(loaders.settings);
const GuideView = lazy(loaders.guide);
const Onboarding = lazy(() => import("@/onboarding/Onboarding").then(m => ({ default: m.Onboarding })));

const EclipseStage = lazy(() => import("@/looks/eclipse/Stage"));
const ECLIPSE_ACCENT: [number, number, number] = [0.8, 0.84, 1];

/** Guide (F1) and Browser sit outside the numbered shortcuts so Ctrl+1–9 keep their original destinations. */
export type ViewId = "home" | "chat" | "activity" | "calendar" | "memory" | "coding" | "devices" | "money" | "settings" | "guide" | "browser";

export const NAV: { id: ViewId; label: string; icon: typeof Brain }[] = [
  { id: "home", label: "Home", icon: Orbit },
  { id: "chat", label: "Conversations", icon: MessageSquare },
  { id: "activity", label: "Activity", icon: CalendarClock },
  { id: "calendar", label: "Calendar", icon: CalendarDays },
  { id: "memory", label: "Memory", icon: Brain },
  { id: "coding", label: "Coding", icon: Code2 },
  { id: "devices", label: "Devices", icon: Smartphone },
  { id: "money", label: "Money", icon: Wallet },
  { id: "settings", label: "Settings", icon: Settings2 },
];

/** The dashboard always opens on Home; `?view=` is for deep links and screenshots. */
function initialView(): ViewId {
  const q = new URLSearchParams(location.search).get("view");
  if (q && (q === "guide" || q === "browser" || NAV.some((n) => n.id === q))) return q as ViewId;
  return "home";
}

export const useNav = create<{
  view: ViewId;
  settingsSection: string | null;
  /** Latest request to show a Settings section (and maybe one setting on it). Counted, so asking for the section
   *  already open (or the same one twice) still jumps there. */
  settingsRequest: { section: string; setting?: string; n: number } | null;
  /** The conversation open in Chats (its approvals show inline there). */
  chatSelected: string | null;
  /** Latest request to show a conversation (null id = a new chat); Chats follows it. */
  chatRequest: { id: string | null; n: number; messageId?: string } | null;
  go: (v: ViewId, section?: string, setting?: string) => void;
  /** Open Conversations on this chat (or a new one). */
  openChat: (id: string | null, messageId?: string) => void;
}>((set, get) => ({
  view: initialView(),
  chatSelected: null,
  chatRequest: null,
  settingsSection: new URLSearchParams(location.search).get("section"),
  settingsRequest: null,
  go: (view, section, setting) =>
    set({
      view,
      settingsSection: section ?? null,
      ...(section ? { settingsRequest: { section, ...(setting ? { setting } : {}), n: (get().settingsRequest?.n ?? 0) + 1 } } : {}),
    }),
  openChat: (id, messageId) => {
    try {
      if (id) sessionStorage.setItem("jarvis.chat.selected", id);
      else sessionStorage.removeItem("jarvis.chat.selected");
    } catch {
      /* ignore */
    }
    set({ view: "chat", settingsSection: null, chatRequest: { id, n: (get().chatRequest?.n ?? 0) + 1, ...(messageId ? { messageId } : {}) } });
  },
}));

// A pending navigation request can outlive Chats (for example, while pairing on Devices).
useJarvis.subscribe((s, prev) => {
  if (s.chatSource !== prev.chatSource) useNav.setState({ chatSelected: null, chatRequest: null });
});

export default function Dashboard() {
  const setup = useJarvis((s) => s.setup);
  const forceOnboarding = new URLSearchParams(location.search).get("onboarding") === "1";
  const onboarding = forceOnboarding || (setup != null && !setup.onboarded);
  // Eclipse keeps its dark backdrop and controls, even when the sphere colour lights the disc.
  const eclipse = !onboarding;
  const themed = useThemedEclipse();
  useOrbCssVars(eclipse ? ECLIPSE_ACCENT : undefined, themed);
  useSceneAttr(eclipse ? "void" : undefined);
  useLayoutEffect(() => {
    if (eclipse) document.documentElement.dataset.look = "eclipse";
    else delete document.documentElement.dataset.look;
  }, [eclipse]);
  const view = useNav((s) => s.view);
  return (
    <div className={cx("dash", onboarding && "dash--onboarding", eclipse && !themed && "ecl-original")}>
      {eclipse && (
        <Suspense fallback={null}>
          <EclipseStage view={view} themed={themed} />
        </Suspense>
      )}
      {onboarding ? <Suspense fallback={null}><Onboarding /></Suspense> : <Shell />}
      {/* After the page in the DOM (it's drawn on top anyway), so Tab reaches the page before minimize/close. */}
      <Titlebar />
      <Toasts />
    </div>
  );
}

function Titlebar() {
  const [ctl, setCtl] = useState<Awaited<ReturnType<typeof windowControls>> | null>(null);
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    let off: (() => void) | undefined;
    void windowControls().then((c) => {
      setCtl(c);
      void c.isMaximized().then(setMaximized);
      off = c.onResized(() => void c.isMaximized().then(setMaximized));
    });
    return () => off?.();
  }, []);
  return (
    <header className="titlebar" data-tauri-drag-region>
      <div className="titlebar__drag" data-tauri-drag-region />
      <div className="titlebar__controls">
        <button className="wc" aria-label="Minimize" onClick={() => ctl?.minimize()}>
          <Minus size={15} strokeWidth={1.4} />
        </button>
        <button className="wc" aria-label={maximized ? "Restore" : "Maximize"} onClick={() => ctl?.toggleMaximize()}>
          {maximized ? <Copy size={12} strokeWidth={1.4} style={{ transform: "scaleX(-1)" }} /> : <Square size={11} strokeWidth={1.4} />}
        </button>
        <button className="wc wc--close" aria-label="Close" onClick={() => ctl?.close()}>
          <X size={16} strokeWidth={1.3} />
        </button>
      </div>
    </header>
  );
}

function Shell() {
  const view = useNav((s) => s.view);
  const go = useNav((s) => s.go);

  useEffect(() => {
    startChecklist();
    startHotkeyStatus();
    startBrowser();
  }, []);
  usePageRequests(go);
  // The guide is fetched once connected, so the palette can offer its chapters and the page opens at once.
  const conn = useJarvis((s) => s.conn);
  useEffect(() => {
    if (conn === "connected") void useGuide.getState().load();
  }, [conn]);

  // A "reply ready" notification was just shown: opening Argus goes to that chat.
  useEffect(() => {
    const check = () => {
      const id = takePendingOpen();
      if (id) useNav.getState().openChat(id);
    };
    check();
    window.addEventListener("focus", check);
    return () => window.removeEventListener("focus", check);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "F1" && !e.defaultPrevented && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        e.preventDefault();
        go("guide");
        return;
      }
      if (e.defaultPrevented || e.isComposing || !e.ctrlKey || e.altKey || e.shiftKey) return;
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const n = Number(e.key);
      const item = NAV[n - 1];
      if (item) {
        e.preventDefault();
        go(item.id);
      } else if (e.key === ",") {
        e.preventDefault();
        go("settings");
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [go]);

  let content: ReactNode;
  const chatSource = useJarvis((s) => s.chatSource);
  switch (view) {
    case "home":
      content = <HomeView key={chatSource} />;
      break;
    case "chat":
      content = <ChatView key={chatSource} />;
      break;
    case "activity":
      content = <ActivityView />;
      break;
    case "calendar":
      content = <CalendarView />;
      break;
    case "memory":
      content = <MemoryView />;
      break;
    case "coding":
      content = <CodingView />;
      break;
    case "devices":
      content = <DevicesView />;
      break;
    case "money":
      content = <MoneyView />;
      break;
    case "settings":
      content = <SettingsView />;
      break;
    case "guide":
      content = <GuideView />;
      break;
    case "browser":
      content = <BrowserView />;
      break;
  }

  return (
    <div className={cx("shell", view === "home" && "shell--home")} data-view={view}>
      <TopBar view={view} go={go} />
      <main className="main" aria-label={NAV.find((n) => n.id === view)?.label ?? (view === "browser" ? "Browser" : "Guide")}>
        <CoreBanner />
        <CallBanner />
        <FactCheckBanner />
        <ReadAloudBanner />
        <div className="main__view" key={view}>
          <Suspense fallback={<div role="status" className="view-loading">Opening…</div>}>{content}</Suspense>
        </div>
        <ConfirmDock view={view} />
      </main>
      <CommandPalette />
      <ShortcutsOverlay />
      <OneTimeWarnings />
    </div>
  );
}

/**
 * Approvals that the current page doesn't show inline (Home shows all of them, Chats shows the open
 * conversation's). The popup stays away while this window is in front, so this is where they appear.
 */
function ConfirmDock({ view }: { view: ViewId }) {
  const confirms = useJarvis((s) => s.confirms);
  const chatSelected = useNav((s) => s.chatSelected);
  // The Browser page's Ask panel shows its own chat's cards.
  const ask = useAsk();
  const shown =
    view === "home"
      ? []
      : view === "chat"
        ? confirms.filter((c) => c.conversationId !== chatSelected)
        : view === "browser" && ask.open
          ? confirms.filter((c) => c.conversationId !== ask.conversationId)
          : confirms;
  if (!shown.length) return null;
  return (
    <aside className="confirm-dock" aria-label="Waiting for your approval">
      {shown.map((c) => (
        <ConfirmCard key={c.confirmId} req={c} autoFocus={false} />
      ))}
    </aside>
  );
}

/** Another window asked for a page (the tray's "Open the browser" from the popup), or this window did (the top bar,
 *  Ctrl+K, Settings: `openBrowserWindow`). */
function usePageRequests(go: (v: ViewId) => void) {
  useEffect(() => {
    const take = () => {
      const v = takeOpenView();
      if (v === "browser") go("browser");
    };
    const onGo = (e: Event) => {
      const d = (e as CustomEvent<unknown>).detail;
      if (d === "browser") go("browser");
      // A toast's "Open chat" (store.ts, a notice about one chat).
      else if (d && typeof d === "object" && typeof (d as { chat?: unknown }).chat === "string") useNav.getState().openChat((d as { chat: string }).chat);
    };
    take();
    window.addEventListener("focus", take);
    window.addEventListener("storage", take);
    window.addEventListener(GO_EVENT, onGo);
    return () => {
      window.removeEventListener("focus", take);
      window.removeEventListener("storage", take);
      window.removeEventListener(GO_EVENT, onGo);
    };
  }, [go]);
}

/** The Browser page, or why there is none here. */
function BrowserView() {
  const elsewhere = useBrowsesElsewhere();
  const off = useJarvis((s) => s.settings?.browser?.app === false);
  const name = useJarvis((s) => s.settings?.persona.name || "Argus");
  if (elsewhere || off)
    return (
      <div className="page">
        <h1 className="view-title">Browser</h1>
        <p className="dim">{elsewhere ?? `The built-in browser is switched off: ${name} works in Argus's Chrome instead. Switch it back on in Settings → Browser.`}</p>
      </div>
    );
  return <BrowserPage />;
}
