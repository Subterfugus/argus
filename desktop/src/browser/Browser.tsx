/**
 * The built-in browser's page in the main window (the top bar’s Browser, Ctrl+K "Open the browser", the tray): the tab
 * strip, the address row, the strip that says when Argus is working (Take over / Hand back), the Ask panel, and under
 * them the page area, where Rust puts the tab shown: a native webview of its own (src-tauri/src/browser.rs).
 *
 * This page tells Rust where that area is (`browserPlace`) while it's mounted, and which of the app's floating things
 * (the palette, menus, dialogs, toasts, the approvals dock) are over it: the tab is a native window above this page,
 * so Rust cuts their rectangles out of it and they show through. Leaving the page (or the window) takes the tab
 * off it; it keeps working out of sight.
 */
import { lazy, Suspense, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { ArrowLeft, ArrowRight, Globe, Hand, KeyRound, Lock, MessageSquare, Plus, RotateCw, Search, X } from "lucide-react";
import { isTauri, native, onNative, type BrowserKey } from "@/lib/native";
import "./browser.css";
import { setAskOpen, useAsk } from "./askStore";
import { addressToUrl, answerOffer, fillLogin, hold, loginsFor, preview, shownUrl, tabTitle, useBrowser, type BrowserView, type PageLogin } from "./state";

const Ask = lazy(() => import("./Ask"));

/** The Ask panel's width: 380, less on a narrow window (the page keeps 320). */
const askWidth = (w: number) => Math.round(Math.max(240, Math.min(380, w - 320)));

/** The app's floating things that can sit over the page area. Each gets a hole cut in the tab (browser.rs `holes_in`). */
const FLOATING = ".palette, .modal, .menu, .toast, .confirm-dock > *, .chat-card, .viz-img__full, .topbar__model-card, [role='menu'], [role='listbox']";

/** The owner's close of a tab, through Rust (browser.rs `listen_for_closes`): a page with unsaved work is asked about
 *  first ("browser-close-ask"); `force` after "Close". */
function requestClose(tab: string, force: boolean) {
  void import("@tauri-apps/api/event")
    .then(({ emit }) => emit("browser-close", { tab, force }))
    .catch(() => native.browserCloseTab(tab));
}

type Box = { x: number; y: number; w: number; h: number };
const boxOf = (r: DOMRect): Box => ({ x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) });
const sameBox = (a: Box | undefined, b: Box | undefined) => !!a && !!b && a.x === b.x && a.y === b.y && a.w === b.w && a.h === b.h;
const sameBoxes = (a: Box[], b: Box[]) => a.length === b.length && a.every((x, i) => sameBox(x, b[i]));

/** Keeps Rust told where the page area is and what floats over it, while this page is mounted. */
function usePlace(main: React.RefObject<HTMLDivElement | null>) {
  useLayoutEffect(() => {
    if (!isTauri) return;
    const el = main.current;
    if (!el) return;
    let last: { rect: Box; holes: Box[] } | null = null;
    let frame = 0;
    const send = () => {
      frame = 0;
      const rect = boxOf(el.getBoundingClientRect());
      const page = el.getBoundingClientRect();
      const holes: Box[] = [];
      for (const f of document.querySelectorAll<HTMLElement>(FLOATING)) {
        if (el.closest(".bw")?.contains(f)) continue;
        const r = f.getBoundingClientRect();
        if (r.width < 1 || r.height < 1 || r.right <= page.left || r.left >= page.right || r.bottom <= page.top || r.top >= page.bottom) continue;
        holes.push(boxOf(r));
      }
      if (last && sameBox(last.rect, rect) && sameBoxes(last.holes, holes)) return;
      last = { rect, holes };
      void native.browserPlace(rect, holes).catch(() => {});
    };
    const soon = () => {
      if (!frame) frame = requestAnimationFrame(send);
    };
    // A toast or menu slides in: look again once it has settled.
    let settle = 0;
    const changed = () => {
      soon();
      clearTimeout(settle);
      settle = window.setTimeout(soon, 320);
    };
    send();
    const ro = new ResizeObserver(soon);
    ro.observe(el);
    const mo = new MutationObserver(changed);
    mo.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["class", "style"] });
    window.addEventListener("resize", soon);
    return () => {
      ro.disconnect();
      mo.disconnect();
      window.removeEventListener("resize", soon);
      cancelAnimationFrame(frame);
      clearTimeout(settle);
      void native.browserPlace(null, []).catch(() => {});
    };
  }, [main]);
}

/** One of the app's own keys pressed while a web page had the keyboard (browser.rs `shortcut`): pressed again here,
 *  so the palette, the page keys and F1 do what they always do. */
function appKey(key: BrowserKey): boolean {
  const init: KeyboardEventInit | null =
    key === "app-palette"
      ? { key: "k", code: "KeyK", ctrlKey: true }
      : key === "app-settings"
        ? { key: ",", code: "Comma", ctrlKey: true }
        : key === "app-guide"
          ? { key: "F1", code: "F1" }
          : /^app-[1-9]$/.test(key)
            ? { key: key.slice(4), code: `Digit${key.slice(4)}`, ctrlKey: true }
            : null;
  if (!init) return false;
  (document.activeElement ?? document.body).dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }));
  return true;
}

/** "Save this login?", after the owner signed in somewhere themselves. The password is in core, not here. */
function OfferStrip({ offer, name }: { offer: NonNullable<BrowserView["offer"]>; name: string }) {
  const [user, setUser] = useState("");
  const [busy, setBusy] = useState(false);
  const answer = (a: "save" | "no" | "never") => {
    setBusy(true);
    void answerOffer(a, user.trim() || undefined).finally(() => setBusy(false));
  };
  return (
    <form
      className="bw__strip"
      role="region"
      aria-label="Save this login"
      onSubmit={(e) => {
        e.preventDefault();
        if (offer.username || user.trim()) answer("save");
      }}
    >
      <KeyRound className="bw__stripicon" size={15} strokeWidth={1.8} aria-hidden />
      <span className="bw__striptext" role="status">
        <strong>{offer.changed ? `Update your saved password for ${offer.site}?` : `Save this login for ${offer.site}?`}</strong> {offer.username || `${name} will ask before using it.`}
      </span>
      {!offer.username && <input className="bw__stripinput" aria-label="Username or email" placeholder="Username or email" spellCheck={false} autoComplete="off" maxLength={200} value={user} onChange={(e) => setUser(e.target.value)} />}
      <button type="submit" className="bw__btn bw__btn--primary" disabled={busy || (!offer.username && !user.trim())}>
        {offer.changed ? "Update" : "Save"}
      </button>
      <button type="button" className="bw__btn" disabled={busy} onClick={() => answer("no")}>
        Not now
      </button>
      {!offer.changed && (
        <button type="button" className="bw__btn" disabled={busy} onClick={() => answer("never")}>
          Never for this site
        </button>
      )}
    </form>
  );
}

/** The key button's logins for the page on screen, and the strip to choose between several. */
function usePageLogins(tab: { id: string; url: string } | null, connected: boolean, saved: number) {
  const [logins, setLogins] = useState<PageLogin[]>([]);
  const [picking, setPicking] = useState(false);
  useEffect(() => {
    setLogins([]);
    setPicking(false);
    if (!tab || !(connected || !isTauri)) return;
    let gone = false;
    void loginsFor(tab.url).then((l) => !gone && setLogins(l));
    return () => {
      gone = true;
    };
  }, [tab?.id, tab?.url, connected, saved]); // eslint-disable-line react-hooks/exhaustive-deps
  return { logins, picking, setPicking };
}

export default function BrowserPage() {
  const b = useBrowser();
  const main = useRef<HTMLDivElement>(null);
  const address = useRef<HTMLInputElement>(null);
  const active = b.tabs.find((t) => t.id === b.active) ?? null;
  const [draft, setDraft] = useState<string | null>(null);
  const ask = useAsk();
  const [askFocus, setAskFocus] = useState(0);
  const [width, setWidth] = useState(() => main.current?.parentElement?.clientWidth ?? window.innerWidth);
  // The address bar takes the keyboard for a blank tab the owner made (or found on opening the page), never for one
  // Argus opens while they type somewhere else.
  const ownerNew = useRef(true);
  // A page would ask "Leave site?": the owner's close waits for Close or Cancel here. Preview: ?closeAsk shows it.
  const [closeAsk, setCloseAsk] = useState<{ tab: string } | null>(() =>
    !isTauri && new URLSearchParams(location.search).has("closeAsk") && b.active ? { tab: b.active } : null,
  );
  const side = ask.open ? askWidth(width) : 0;
  const { logins, picking, setPicking } = usePageLogins(active, b.conn === "connected", b.saved);
  const fill = (id: string) => {
    setPicking(false);
    if (active) void fillLogin(active.id, id);
  };

  usePlace(main);

  // Opening the page: at least one tab to look at.
  useEffect(() => {
    if (isTauri) void native.browserOpen().catch(() => {});
  }, []);

  useLayoutEffect(() => {
    const el = main.current?.closest(".bw");
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const toggleAsk = (open = !ask.open) => {
    setAskOpen(open);
    if (open) setAskFocus((n) => n + 1);
  };

  useEffect(() => {
    if (!isTauri) return;
    let off: (() => void) | undefined;
    let gone = false;
    void import("@tauri-apps/api/event").then(({ listen }) =>
      listen<{ tab: string | null }>("browser-close-ask", (e) => e.payload?.tab && setCloseAsk({ tab: e.payload.tab })).then((u) => {
        if (gone) u();
        else off = u;
      }),
    );
    return () => {
      gone = true;
      off?.();
    };
  }, []);
  // The tab asked about closed some other way (Argus, or the page itself): nothing left to ask.
  useEffect(() => {
    if (closeAsk && !b.tabs.some((t) => t.id === closeAsk.tab)) setCloseAsk(null);
  }, [b.tabs, closeAsk]);

  // A new blank tab the owner made: straight to the address bar.
  useEffect(() => {
    setDraft(null);
    if (active && !shownUrl(active.url) && ownerNew.current) address.current?.focus();
    if (active) ownerNew.current = false;
  }, [active?.id]); // eslint-disable-line react-hooks/exhaustive-deps

  const newTab = async () => {
    ownerNew.current = true;
    if (!isTauri) preview.add();
    else await native.browserNewTab().catch(() => {});
    setTimeout(() => address.current?.focus(), 50);
  };
  const close = (id: string) => (isTauri ? requestClose(id, false) : preview.close(id));
  const closeAnyway = () => {
    if (!closeAsk) return;
    setCloseAsk(null);
    if (isTauri) requestClose(closeAsk.tab, true);
    else preview.close(closeAsk.tab);
  };
  const activate = (id: string) => (isTauri ? void native.browserActivate(id).catch(() => {}) : preview.activate(id));
  const go = (how: "back" | "forward" | "reload" | "stop") => active && void native.browserGo(active.id, how).catch(() => {});
  const open = (raw: string) => {
    const url = addressToUrl(raw);
    if (!url) return;
    setDraft(null);
    address.current?.blur();
    if (active) void native.browserNavigate(active.id, url).catch(() => {});
    else void native.browserNewTab(url).catch(() => {});
  };

  const run = (key: BrowserKey) => {
    if (appKey(key)) return;
    if (key === "address") {
      address.current?.focus();
      address.current?.select();
    } else if (key === "new-tab") void newTab();
    else if (key === "close-tab") active && close(active.id);
    else if ((key === "next-tab" || key === "prev-tab") && b.tabs.length > 1) {
      const i = b.tabs.findIndex((t) => t.id === b.active);
      const next = b.tabs[(i + (key === "prev-tab" ? -1 : 1) + b.tabs.length) % b.tabs.length];
      if (next) activate(next.id);
    } else if (key === "ask") toggleAsk();
    else if (key === "reload") go("reload");
    else if (key === "back" || key === "forward") go(key);
  };
  const runRef = useRef(run);
  runRef.current = run;

  useEffect(() => {
    // Keys while the app has the keyboard and this page is shown. While a web page has it, Rust hears them first and
    // sends "browser-key".
    const onKey = (e: globalThis.KeyboardEvent) => {
      if (e.defaultPrevented || document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const k = e.key.toLowerCase();
      const key: BrowserKey | null =
        e.ctrlKey && k === "l"
          ? "address"
          : e.ctrlKey && !e.shiftKey && k === "t"
            ? "new-tab"
            : e.ctrlKey && !e.shiftKey && k === "w"
              ? "close-tab"
              : e.ctrlKey && k === "tab"
                ? e.shiftKey
                  ? "prev-tab"
                  : "next-tab"
                : k === "f5" || (e.ctrlKey && k === "r")
                  ? "reload"
                  : e.altKey && k === "arrowleft"
                    ? "back"
                    : e.altKey && k === "arrowright"
                      ? "forward"
                      : e.ctrlKey && !e.shiftKey && k === "j"
                        ? "ask"
                        : null;
      if (!key) return;
      e.preventDefault();
      runRef.current(key);
    };
    window.addEventListener("keydown", onKey);
    const off = onNative("browser-key", (key) => runRef.current(key));
    return () => {
      window.removeEventListener("keydown", onKey);
      off();
    };
  }, []);

  const onAddressKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter") open(e.currentTarget.value);
    else if (e.key === "Escape") {
      setDraft(null);
      e.currentTarget.blur();
    }
  };

  const agent = b.agent;
  const jarvisTab = agent.active ? (agent.tab ?? b.active) : null;
  const strip = agent.heldByUser ? "held" : agent.active && (!agent.tab || agent.tab === b.active) ? "working" : null;

  return (
    <div className="bw" aria-label="Browser">
      <div className="bw__bar">
        <div className="bw__tabs">
          <ul className="bw__tablist" role="tablist" aria-label="Tabs">
            {b.tabs.map((t) => (
              <li key={t.id} className="bw__tabitem" role="presentation">
                <button
                  role="tab"
                  aria-selected={t.id === b.active}
                  className={`bw__tab${t.id === b.active ? " is-active" : ""}${t.id === jarvisTab ? " is-jarvis" : ""}`}
                  title={`${tabTitle(t)}${shownUrl(t.url) ? `\n${t.url}` : ""}`}
                  onClick={() => activate(t.id)}
                  onAuxClick={(e) => e.button === 1 && close(t.id)}
                >
                  {t.id === jarvisTab ? (
                    <span className="bw__jarvisdot" aria-label={`${b.name} is working here`} />
                  ) : t.loading ? (
                    <span className="bw__spin" aria-label="Loading" />
                  ) : (
                    <Globe className="bw__favicon" size={14} strokeWidth={1.7} aria-hidden />
                  )}
                  <span className="bw__tabtitle">{tabTitle(t)}</span>
                </button>
                <button className="bw__tabclose" aria-label={`Close ${tabTitle(t)}`} onClick={() => close(t.id)}>
                  <X size={13} strokeWidth={1.6} />
                </button>
              </li>
            ))}
          </ul>
          <button className="bw__icon bw__newtab" aria-label="New tab" title="New tab (Ctrl+T)" onClick={() => void newTab()}>
            <Plus size={16} strokeWidth={1.6} />
          </button>
        </div>
        <div className="bw__nav">
          <button className="bw__icon" aria-label="Back" title="Back (Alt+Left)" disabled={!active} onClick={() => go("back")}>
            <ArrowLeft size={16} strokeWidth={1.6} />
          </button>
          <button className="bw__icon" aria-label="Forward" title="Forward (Alt+Right)" disabled={!active} onClick={() => go("forward")}>
            <ArrowRight size={16} strokeWidth={1.6} />
          </button>
          <button className="bw__icon" aria-label={active?.loading ? "Stop" : "Reload"} title={active?.loading ? "Stop" : "Reload (F5)"} disabled={!active} onClick={() => go(active?.loading ? "stop" : "reload")}>
            {active?.loading ? <X size={16} strokeWidth={1.6} /> : <RotateCw size={15} strokeWidth={1.6} />}
          </button>
          <label className="bw__omni">
            {draft === null && active && /^https:/i.test(active.url) ? (
              <Lock size={13} strokeWidth={2} aria-label="Secure connection" />
            ) : (
              <Search size={14} strokeWidth={2} aria-hidden />
            )}
            <input
              ref={address}
              className="bw__address"
              aria-label="Address"
              placeholder="Search or type an address"
              spellCheck={false}
              autoComplete="off"
              value={draft ?? shownUrl(active?.url ?? "")}
              onChange={(e) => setDraft(e.target.value)}
              onFocus={(e) => e.currentTarget.select()}
              onBlur={() => setDraft(null)}
              onKeyDown={onAddressKey}
            />
          </label>
          {logins.length > 0 && (
            <button
              className="bw__icon"
              aria-label="Fill a saved login"
              title={logins.length === 1 ? `Fill ${logins[0]!.username}` : "Fill a saved login"}
              {...(logins.length > 1 ? { "aria-expanded": picking } : {})}
              onClick={() => (logins.length === 1 ? fill(logins[0]!.id) : setPicking(!picking))}
            >
              <KeyRound size={15} strokeWidth={1.7} />
            </button>
          )}
          <button className={`bw__btn bw__askbtn${ask.open ? " is-on" : ""}`} aria-pressed={ask.open} title={`Ask ${b.name} about this page (Ctrl+J)`} onClick={() => toggleAsk()}>
            <MessageSquare size={14} strokeWidth={1.8} aria-hidden />
            Ask {b.name}
          </button>
        </div>
        {closeAsk && (
          <div className="bw__strip" role="alertdialog" aria-label="Unsaved changes">
            <span className="bw__striptext">
              <strong>This page may have unsaved changes.</strong> Close it anyway?
            </span>
            <button className="bw__btn" onClick={closeAnyway}>
              Close
            </button>
            <button className="bw__btn" autoFocus onClick={() => setCloseAsk(null)}>
              Cancel
            </button>
          </div>
        )}
        {b.offer && <OfferStrip key={b.offer.id} offer={b.offer} name={b.name} />}
        {picking && (
          <div className="bw__strip" role="group" aria-label="Saved logins for this site">
            <KeyRound className="bw__stripicon" size={15} strokeWidth={1.8} aria-hidden />
            <span className="bw__striptext">
              <strong>Fill which login?</strong>
            </span>
            <span className="bw__picks">
              {logins.map((l) => (
                <button key={l.id} className="bw__btn" title={l.username} onClick={() => fill(l.id)}>
                  <span>{l.username}</span>
                </button>
              ))}
            </span>
            <button className="bw__btn" onClick={() => setPicking(false)}>
              Cancel
            </button>
          </div>
        )}
        {strip && (
          <div className={`bw__strip bw__strip--${strip}`} role="status">
            {strip === "working" ? (
              <>
                <span className="bw__pulse" aria-hidden />
                <span className="bw__striptext">
                  <strong>{b.name} is working in this tab</strong>
                  {agent.task && agent.task !== "Working in this tab" ? <span className="bw__task">{agent.task}</span> : null}
                  {agent.step ? <span className="bw__step">{agent.step}</span> : null}
                </span>
                <button className="bw__btn" onClick={() => void hold(true)}>
                  Take over
                </button>
              </>
            ) : (
              <>
                <Hand className="bw__stripicon" size={15} strokeWidth={1.8} aria-hidden />
                <span className="bw__striptext">
                  <strong>You have the browser.</strong> {b.name} stopped and won't touch it until you hand it back or ask again.
                </span>
                <button className="bw__btn" onClick={() => void hold(false)}>
                  Hand back
                </button>
              </>
            )}
          </div>
        )}
      </div>
      <div className="bw__body">
        <div className="bw__main" ref={main}>
          {b.tabs.length === 0 && (
            <div className="bw__empty">
              <p>No tabs open.</p>
              <button className="bw__btn" onClick={() => void newTab()}>
                New tab
              </button>
            </div>
          )}
          {!isTauri && active && (
            <div className="bw__page" aria-hidden>
              <p>{shownUrl(active.url) ? `(${tabTitle(active)} shows here)` : ""}</p>
            </div>
          )}
        </div>
        {ask.open && (
          <div className="bw__side" style={{ width: side }}>
            <Suspense fallback={null}>
              <Ask name={b.name} page={active ? { id: active.id, title: tabTitle(active), url: active.url } : null} focusKey={askFocus} />
            </Suspense>
          </div>
        )}
      </div>
    </div>
  );
}
