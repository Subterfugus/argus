/**
 * One session with Argus's Chrome (launch.ts): Playwright over the Chrome DevTools Protocol, attached to the browser
 * the owner browses in (or started when it isn't running), with every tab in every window visible to Argus.
 *
 * Tabs: each has a short ref ("t3") for as long as the browser runs. Argus works in one tab at a time (the working
 * tab): one it opened itself, or the owner's tab it was pointed at (`use`, `read`, browser_task's `tab`). Without one,
 * reading and acting go to the tab the owner has in front, and `open` never replaces a page the owner had open: it
 * navigates Argus's own tab, a blank tab, or a new tab. `closeTab` closes only a tab Argus opened.
 *
 * The host rules of tools/web/guard.ts apply to what Argus does: while one of its actions runs, requests from the
 * working tab (and tabs that action opened) to this PC or the home network are refused unless the user approved that
 * host. The owner's own browsing is never filtered (no request interception outside Argus's actions).
 *
 * Attached with `noDefaults`: Playwright leaves the owner's downloads, focus and media settings alone. The connection
 * is dropped after a few idle minutes (the browser stays open) and made again on the next request.
 *
 * Background work (research) gets a session of its own on the same Chrome (`ownTabs`): it never touches a tab the
 * owner has open, its tabs open behind the one in front, it keeps a list of the addresses it read (`takeSeen`), and
 * `refuse` names addresses it may neither open nor read. The owner's `browser_task` and their own browsing go on in
 * the main session meanwhile: the two share nothing but the browser.
 *
 * The built-in browser (1.19, inapp.ts): with a `host`, the same session drives the desktop app's own browser instead.
 * Its tabs are made, shown and closed by the desktop (WebView2 can't do that over the DevTools protocol), every tab
 * paints whether it's shown or not (so a background tab can be read, clicked and photographed), and the owner can take
 * it over: Argus's steps then stop until they hand it back.
 *
 * playwright-core is loaded only when the browser is first used.
 */
import type { Browser, BrowserContext, Frame, Page, Route } from "playwright-core";
import type { Logger } from "../util/log.ts";
import { errMsg, truncate } from "../util/misc.ts";
import { privateAddress, privateName, guardDeps } from "../tools/web/guard.ts";
import { ToolError } from "../tools/types.ts";
import { ensureAgentBrowser, listTabsHttp } from "./launch.ts";
import { BLANK_TAB, HELD_TEXT, type BrowserHost } from "./inapp.ts";
import { ELEMENT_FACTS_JS, FOCUS_FACTS_JS, normRef, SECRET_FIELD_FN, SNAPSHOT_JS, type ElementFacts, type Snapshot } from "./snapshot.ts";
import { keyVerdict, refuseTyping, sensitiveReason, typingReason, type KeyTarget } from "./sensitive.ts";

/** Asks the user about one step (ToolContext.confirm). Absent = no one to ask: the step is refused. */
export type StepAsk = ((title: string, detail: string) => Promise<boolean>) | undefined;

export interface SessionOpts {
  log: Logger;
  /** Headless (tests; JARVIS_BROWSER_HEADLESS=1). */
  headless?: boolean;
  profileDir?: string;
  /** Connect to this debugging port instead of launching (tests). */
  port?: number;
  /** Why Argus's Chrome can't be used from this core (a PC connected to a main PC: it's the main PC's), or null. */
  unavailable?: () => string | null;
  /** Drop the connection after this long unused (the browser stays open). Default 5 min; 0 = keep it. */
  idleMs?: number;
  /** Background work: only ever in tabs this session opened, and those open behind the owner's tab. */
  ownTabs?: boolean;
  /** Start Chrome minimized when this session is what starts it. */
  minimized?: boolean;
  /** Why this session may not open or read an address (research's never-open list), or null. */
  refuse?: (url: URL) => string | null;
  /** The built-in browser to use instead of Argus's Chrome, asked at each connect (null = Argus's Chrome). */
  host?: () => BrowserHost | null;
}

/** Addresses a background session remembers having read, at most. */
const SEEN_MAX = 80;

/** One tab as Argus sees it. */
export interface TabView {
  /** Short ref for the model ("t3"). */
  ref: string;
  /** DevTools target id. */
  id: string;
  title: string;
  url: string;
  /** The tab the owner is looking at (the focused window's tab; else the most recently shown). */
  front: boolean;
  /** Shown in its window (each window has one). */
  visible: boolean;
  /** The tab Argus is working in. */
  working: boolean;
  /** Opened by Argus. */
  mine: boolean;
}

const ACTION_TIMEOUT_MS = 10_000;

/**
 * Chrome stops drawing a tab that isn't shown: a minimized window, or a tab behind another in its window (a window
 * covered by other apps too, unless Chrome was started with --disable-backgrounding-occluded-windows, which
 * chromeFlags adds). Playwright waits for a drawn frame before it clicks, and Chrome drops the mouse and key input it
 * sends to such a tab, so every click and typed word there failed after 10 s (Wikipedia, 2026-11-26). On a hidden tab
 * the step runs inside the page instead (IN_PAGE): the element's own click(), typing as insertText (the input events
 * a page's scripts see), Enter as key events and then the form's submit when nothing handled it.
 */
const pageHidden = (page: Page): Promise<boolean> => page.evaluate("document.visibilityState === 'hidden'").then((h) => h === true, () => false);
const HIDDEN_NOTE = " (this tab isn't shown, so the step ran inside the page)";
/** Steps run inside the page (no DOM types here: plain JS, like snapshot.ts). Each takes (ref, arg). */
const IN_PAGE = {
  click: String.raw`(ref) => {
  const el = document.querySelector('[data-jr="' + ref + '"]');
  if (!el) throw new Error("the element is gone");
  el.scrollIntoView({ block: "center" });
  const o = { bubbles: true, cancelable: true, view: window };
  el.dispatchEvent(new PointerEvent("pointerdown", o));
  el.dispatchEvent(new MouseEvent("mousedown", o));
  if (typeof el.focus === "function") el.focus();
  el.dispatchEvent(new PointerEvent("pointerup", o));
  el.dispatchEvent(new MouseEvent("mouseup", o));
  el.click();
}`,
  type: String.raw`(ref, a) => {
  const el = document.querySelector('[data-jr="' + ref + '"]');
  if (!el) throw new Error("the element is gone");
  el.scrollIntoView({ block: "center" });
  el.focus();
  const editable = el.isContentEditable;
  if (editable) {
    const r = document.createRange();
    r.selectNodeContents(el);
    if (!a.clear) r.collapse(false);
    const sel = getSelection();
    sel.removeAllRanges();
    sel.addRange(r);
  } else if (a.clear) { if (el.select) el.select(); }
  else { try { el.setSelectionRange(el.value.length, el.value.length); } catch {} }
  const now = () => (editable ? el.textContent || "" : el.value);
  const want = a.clear ? a.text : now() + a.text;
  document.execCommand("insertText", false, a.text);
  if (now() !== want) {
    // insertText refused (some fields): the value's own setter, which frameworks watch, then the event.
    if (editable) el.textContent = want;
    else {
      const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const set = Object.getOwnPropertyDescriptor(proto, "value");
      if (set && set.set) set.set.call(el, want); else el.value = want;
    }
    el.dispatchEvent(new InputEvent("input", { bubbles: true, inputType: "insertText", data: a.text }));
  }
  el.dispatchEvent(new Event("change", { bubbles: true }));
  if (a.submit) {
    const k = { key: "Enter", code: "Enter", keyCode: 13, which: 13, bubbles: true, cancelable: true };
    const unhandled = el.dispatchEvent(new KeyboardEvent("keydown", k));
    el.dispatchEvent(new KeyboardEvent("keypress", k));
    el.dispatchEvent(new KeyboardEvent("keyup", k));
    // What a browser does with Enter in a field: submit its form, unless the page took the key itself.
    if (unhandled && !editable && el.tagName !== "TEXTAREA" && el.form) el.form.requestSubmit();
  }
}`,
  select: String.raw`(ref, option) => {
  const el = document.querySelector('[data-jr="' + ref + '"]');
  if (!el) throw new Error("the element is gone");
  const norm = (x) => String(x || "").replace(/\s+/g, " ").trim().toLowerCase();
  const opts = [...el.options];
  const o = opts.find((x) => norm(x.label || x.text) === norm(option)) || opts.find((x) => x.value === option);
  if (!o) return false;
  el.value = o.value;
  el.dispatchEvent(new Event("input", { bubbles: true }));
  el.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
}`,
  /** Sets a checkbox or radio by clicking it when it isn't already as wanted. */
  check: String.raw`(ref, want) => {
  const el = document.querySelector('[data-jr="' + ref + '"]');
  if (!el) throw new Error("the element is gone");
  if (!!el.checked !== want) el.click();
}`,
  scrollTo: String.raw`(ref) => {
  const el = document.querySelector('[data-jr="' + ref + '"]');
  if (el) el.scrollIntoView({ block: "center" });
}`,
  hover: String.raw`(ref) => {
  const el = document.querySelector('[data-jr="' + ref + '"]');
  if (!el) throw new Error("the element is gone");
  el.scrollIntoView({ block: "center" });
  const o = { bubbles: true, cancelable: true, view: window };
  for (const t of ["pointerover", "pointerenter", "mouseover", "mouseenter", "pointermove", "mousemove"]) el.dispatchEvent(new (t.startsWith("pointer") ? PointerEvent : MouseEvent)(t, o));
}`,
  /** A key on the element (or what has focus), as key events; Enter in a field submits its form when nothing took it. */
  key: String.raw`(ref, a) => {
  let el = ref ? document.querySelector('[data-jr="' + ref + '"]') : document.activeElement || document.body;
  if (!el) throw new Error("the element is gone");
  // What has focus inside an open shadow root (the key was judged on that element).
  if (!ref) while (el.shadowRoot && el.shadowRoot.activeElement) el = el.shadowRoot.activeElement;
  if (ref && typeof el.focus === "function") el.focus();
  const k = { key: a.key, code: a.code, keyCode: a.keyCode, which: a.keyCode, shiftKey: a.shift, ctrlKey: a.ctrl, altKey: a.alt, metaKey: a.meta, bubbles: true, cancelable: true, composed: true };
  const unhandled = el.dispatchEvent(new KeyboardEvent("keydown", k));
  if (a.key.length === 1 || a.key === "Enter") el.dispatchEvent(new KeyboardEvent("keypress", k));
  el.dispatchEvent(new KeyboardEvent("keyup", k));
  if (unhandled && a.key === "Enter" && el.form && el.tagName !== "TEXTAREA" && !a.shift && !a.ctrl && !a.alt) el.form.requestSubmit();
}`,
  /** The scroller under the middle of the page (a mail list, a feed), else the page. */
  scroll: String.raw`(_ref, dy) => {
  for (let n = document.elementFromPoint(innerWidth / 2, innerHeight / 2); n && n !== document.documentElement; n = n.parentElement) {
    if (/(auto|scroll|overlay)/.test(getComputedStyle(n).overflowY) && n.scrollHeight > n.clientHeight) return void n.scrollBy(0, dy);
  }
  scrollBy(0, dy);
}`,
};
const inPage = (page: Page | Frame, fn: string, ref: string | null, arg?: unknown): Promise<unknown> =>
  page.evaluate(`(${fn})(${JSON.stringify(ref)}, ${JSON.stringify(arg ?? null)})`);

/**
 * For the owner watching: a blue ring round the element Argus is about to use, gone after ~1 s. Fixed position, no
 * pointer events and outside <body> (so a snapshot never reads it, and a click goes through it).
 */
const FLASH_JS = String.raw`(ref) => {
  const el = document.querySelector('[data-jr="' + ref + '"]');
  if (!el) return;
  const r = el.getBoundingClientRect();
  if (!r.width && !r.height) return;
  const d = document.createElement("div");
  d.setAttribute("data-jr-flash", "");
  d.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;border:2px solid #3b82f6;border-radius:6px;box-shadow:0 0 0 4px rgba(59,130,246,.25);transition:opacity .35s;left:" + (r.left - 4) + "px;top:" + (r.top - 4) + "px;width:" + (r.width + 4) + "px;height:" + (r.height + 4) + "px";
  document.documentElement.appendChild(d);
  setTimeout(() => { d.style.opacity = "0"; }, 700);
  setTimeout(() => d.remove(), 1100);
}`;

/**
 * Set-of-marks for a screenshot: every element with a ref that is on screen gets a box and its ref, so the model can
 * match what it sees to what it can click. Returns how many were marked; MARKS_OFF_JS takes them away again.
 */
const MARKS_ON_JS = String.raw`() => {
  let n = 0;
  const host = document.createElement("div");
  host.setAttribute("data-jr-marks", "");
  host.style.cssText = "position:fixed;inset:0;z-index:2147483647;pointer-events:none";
  for (const el of document.querySelectorAll("[data-jr]")) {
    const r = el.getBoundingClientRect();
    if (r.width < 4 || r.height < 4 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) continue;
    const b = document.createElement("div");
    b.style.cssText = "position:fixed;border:1.5px solid #e11d48;border-radius:3px;left:" + r.left + "px;top:" + r.top + "px;width:" + r.width + "px;height:" + r.height + "px";
    const t = document.createElement("span");
    t.textContent = el.getAttribute("data-jr");
    t.style.cssText = "position:absolute;left:-1px;top:-15px;font:600 11px/14px system-ui,sans-serif;color:#fff;background:#e11d48;padding:0 3px;border-radius:2px;white-space:nowrap";
    if (r.top < 15) t.style.top = "0";
    b.appendChild(t);
    host.appendChild(b);
    n++;
  }
  document.documentElement.appendChild(host);
  return n;
}`;
const MARKS_OFF_JS = `(() => { for (const e of document.querySelectorAll("[data-jr-marks]")) e.remove(); })()`;

/**
 * In-page, before every screenshot: a plain grey box over each private field on screen (SECRET_FIELD_FN: passwords,
 * card numbers, codes...), so a picture never shows what the owner typed there, even in a password box someone set to
 * "show". Run in every frame (a card form is often another site's frame). Returns how many it covered.
 */
/** In-page: cover one private field that's on screen (see MASK_ON_JS); true when it did. Put back by MASK_OFF_JS. */
const COVER_FN = String.raw`(el) => {
  const r = el.getBoundingClientRect();
  if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.right < 0 || r.top > innerHeight || r.left > innerWidth) return false;
  (window.__jrMasked = window.__jrMasked || []).push([el, el.getAttribute("style")]);
  for (const [k, v] of [["color", "transparent"], ["-webkit-text-fill-color", "transparent"], ["text-shadow", "none"], ["caret-color", "transparent"]]) el.style.setProperty(k, v, "important");
  const d = document.createElement("div");
  d.setAttribute("data-jr-mask", "");
  d.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;display:flex;align-items:center;overflow:hidden;white-space:nowrap;padding:0 8px;background:#e9e9ec;border:1px solid #9a9aa2;border-radius:3px;color:#55555c;font:12px/1 system-ui,sans-serif;left:" + (r.left - 1) + "px;top:" + (r.top - 1) + "px;width:" + (r.width + 2) + "px;height:" + (r.height + 2) + "px";
  const filled = el.tagName === "INPUT" || el.tagName === "TEXTAREA" ? !!el.value : !!el.textContent.trim();
  d.textContent = filled ? "\u2022\u2022\u2022\u2022\u2022\u2022  private" : "private, empty";
  document.documentElement.appendChild(d);
  return true;
}`;

export const MASK_ON_JS = String.raw`() => {
  const secretField = ${SECRET_FIELD_FN};
  const cover = ${COVER_FN};
  for (const e of document.querySelectorAll("[data-jr-mask]")) e.remove();
  // The field's own text goes invisible too: a box on <html> can't cover a field in the top layer (a modal
  // <dialog>, a popover), which always draws above it. Put back by MASK_OFF_JS.
  for (const [el, style] of window.__jrMasked || []) style === null ? el.removeAttribute("style") : el.setAttribute("style", style);
  window.__jrMasked = [];
  let n = 0;
  const visit = (root) => {
    for (const el of root.querySelectorAll("input,textarea,select,[contenteditable]")) if (secretField(el) && cover(el)) n++;
    for (const el of root.querySelectorAll("*")) if (el.shadowRoot) visit(el.shadowRoot);
  };
  visit(document);
  return n;
}`;

/**
 * For DevTools' Runtime.callFunctionOn on a field inside a closed shadow root (which the page's own code, MASK_ON_JS,
 * can't reach): cover it if it's private. `this` is the field.
 */
const COVER_CLOSED_FN = String.raw`function () {
  const secretField = ${SECRET_FIELD_FN};
  const cover = ${COVER_FN};
  return secretField(this) ? (cover(this) ? "covered" : "off-screen") : "not private";
}`;

/** A DevTools DOM node (DOM.getDocument with pierce), as far as maskClosed reads it. */
interface CdpNode {
  backendNodeId: number;
  nodeName: string;
  attributes?: string[];
  children?: CdpNode[];
  shadowRoots?: (CdpNode & { shadowRootType?: string })[];
  contentDocument?: CdpNode;
}

export const MASK_OFF_JS = `(() => {
  for (const e of document.querySelectorAll("[data-jr-mask]")) e.remove();
  for (const [el, style] of window.__jrMasked || []) style === null ? el.removeAttribute("style") : el.setAttribute("style", style);
  window.__jrMasked = [];
})()`;

/**
 * In a frame's parent, a grey box over the frame element itself: for an embedded frame whose own fields couldn't be
 * covered. A real function (Playwright calls only a function with the element; a string is evaluated, not called).
 */
export const MASK_FRAME_FN = new Function(
  "el",
  `const r = el.getBoundingClientRect();
  const d = document.createElement("div");
  d.setAttribute("data-jr-mask", "");
  d.style.cssText = "position:fixed;z-index:2147483647;pointer-events:none;box-sizing:border-box;background:#e9e9ec;border:1px solid #9a9aa2;left:" + r.left + "px;top:" + r.top + "px;width:" + r.width + "px;height:" + r.height + "px";
  document.documentElement.appendChild(d);
  return d.isConnected;`,
) as (el: unknown) => boolean;

/** Some of these elements (getByText's hits) are outside every private field. A real function, as MASK_FRAME_FN. */
const OUTSIDE_SECRETS_FN = new Function(
  "els",
  `const secretField = ${SECRET_FIELD_FN};
  const inSecret = (e) => { for (let n = e; n; n = n.parentElement || (n.getRootNode && n.getRootNode().host) || null) if (secretField(n)) return true; return false; };
  return els.some((e) => !inSecret(e));`,
) as (els: unknown) => boolean;

/** What FOCUS_FACTS_JS (snapshot.ts) says about one document. */
interface FocusProbe {
  facts?: ElementFacts;
  frame?: string;
  opaque?: boolean;
  none?: boolean;
  selSecret: boolean;
}

/**
 * Wait for the page to go quiet after a step: no DOM changes for `quietMs`, at most `capMs`. What a busy site's never-
 * ending network (analytics, ads, polling) would otherwise hold to the network-idle timeout on every step.
 */
const DOM_QUIET_JS = String.raw`(a) => new Promise((done) => {
  let last = performance.now();
  const start = last;
  const mo = new MutationObserver(() => { last = performance.now(); });
  mo.observe(document.documentElement || document, { subtree: true, childList: true, attributes: true, characterData: true });
  const tick = () => {
    const now = performance.now();
    if (now - last >= a.quietMs || now - start >= a.capMs) { mo.disconnect(); done(true); }
    else setTimeout(tick, 50);
  };
  setTimeout(tick, 50);
})`;

/** Keys `press` takes: a name, a letter or digit, with Control/Shift/Alt/Meta in front ("Control+a", "Shift+Tab"). */
const KEY_NAMES: Record<string, { key: string; code: string; keyCode: number }> = {
  enter: { key: "Enter", code: "Enter", keyCode: 13 },
  return: { key: "Enter", code: "Enter", keyCode: 13 },
  escape: { key: "Escape", code: "Escape", keyCode: 27 },
  esc: { key: "Escape", code: "Escape", keyCode: 27 },
  tab: { key: "Tab", code: "Tab", keyCode: 9 },
  backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  delete: { key: "Delete", code: "Delete", keyCode: 46 },
  space: { key: " ", code: "Space", keyCode: 32 },
  arrowup: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  up: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  arrowdown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  down: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  arrowleft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  left: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  arrowright: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  right: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  home: { key: "Home", code: "Home", keyCode: 36 },
  end: { key: "End", code: "End", keyCode: 35 },
  pageup: { key: "PageUp", code: "PageUp", keyCode: 33 },
  pagedown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};
const MODS: Record<string, "Control" | "Shift" | "Alt" | "Meta"> = { control: "Control", ctrl: "Control", shift: "Shift", alt: "Alt", option: "Alt", meta: "Meta", cmd: "Meta", command: "Meta", win: "Meta" };

export interface KeyPress {
  /** For Playwright ("Control+Shift+ArrowDown"). */
  combo: string;
  key: string;
  code: string;
  keyCode: number;
  ctrl: boolean;
  shift: boolean;
  alt: boolean;
  meta: boolean;
}

/** A key the model asked for, or null when it isn't one `press` takes. */
export function parseKey(raw: string): KeyPress | null {
  const parts = String(raw ?? "").trim().split(/\s*\+\s*/).filter(Boolean);
  if (!parts.length || parts.length > 4) return null;
  const last = parts.pop()!;
  const mods = new Set<string>();
  for (const m of parts) {
    const k = MODS[m.toLowerCase()];
    if (!k) return null;
    mods.add(k);
  }
  let base = KEY_NAMES[last.toLowerCase()];
  if (!base && /^f([1-9]|1[0-2])$/i.test(last)) base = { key: last.toUpperCase(), code: last.toUpperCase(), keyCode: 111 + Number(last.slice(1)) };
  if (!base && /^[a-z0-9]$/i.test(last)) {
    const c = last.toLowerCase();
    base = { key: mods.has("Shift") ? c.toUpperCase() : c, code: /\d/.test(c) ? `Digit${c}` : `Key${c.toUpperCase()}`, keyCode: c.toUpperCase().charCodeAt(0) };
  }
  // Any other printable character ("#", "/", "!"): Gmail-style shortcuts are often these, and Shift+3 already reached
  // them, so they're taken and judged like letters (keyVerdict asks outside a text box).
  if (!base && /^[!-~]$/.test(last)) base = { key: last, code: "", keyCode: last.charCodeAt(0) };
  if (!base) return null;
  const name = base.key === " " ? "Space" : base.key.length === 1 ? base.key.toLowerCase() : base.key;
  return {
    combo: [...["Control", "Alt", "Shift", "Meta"].filter((m) => mods.has(m)), name].join("+"),
    ...base,
    ctrl: mods.has("Control"),
    shift: mods.has("Shift"),
    alt: mods.has("Alt"),
    meta: mods.has("Meta"),
  };
}

/** One step of a `batch` (the browser tool's own argument names). */
export interface BatchStep {
  action: string;
  ref?: string;
  text?: string;
  submit?: boolean;
  option?: string;
  key?: string;
  direction?: "up" | "down";
  seconds?: number;
}
export const BATCH_ACTIONS = ["click", "type", "select", "press", "hover", "scroll", "wait"] as const;
export const BATCH_MAX = 12;
const NAV_TIMEOUT_MS = 30_000;
/** A step run inside the page waits for the page it opens, as Playwright's own click does: when a navigation starts within 0.8 s, until it lands. */
const withNavigation = async (page: Page, act: () => Promise<unknown>): Promise<void> => {
  const main = page.mainFrame();
  const started = page.waitForRequest((r) => r.isNavigationRequest() && r.frame() === main, { timeout: 800 }).then(() => true, () => false);
  const landed = page.waitForEvent("framenavigated", { predicate: (f) => f === main, timeout: NAV_TIMEOUT_MS }).catch(() => null);
  await act();
  if (await started) await landed;
};
const PROBE_MS = 1500;
const noHash = (u: string) => u.replace(/#.*$/, "");
/** The steps after step i+1 of n: "Step 4 wasn't" / "Steps 3-5 weren't". */
const later = (i: number, n: number) => (i + 2 === n ? `Step ${n} wasn't` : `Steps ${i + 2}-${n} weren't`);
const BLANK = /^(about:blank(#jarvis-b\d+)?|chrome:\/\/(newtab|new-tab-page)\/?|edge:\/\/newtab\/?|chrome-search:\/\/local-ntp\/.*)$/i;
/** tabs(): for how long, and how far apart, to look again for a tab Chrome lists that Playwright hasn't attached yet
 *  (a hung tab that never answers costs at most this plus one look). */
const TAB_RETRY_FOR_MS = 1500;
const TAB_RETRY_MS = 250;
const NOT_A_TAB = (u: string) => /^(devtools|chrome-untrusted|chrome-extension):/i.test(u) || /^chrome:\/\/[^/]*\.top-chrome\//i.test(u);

const withTimeout = <T>(p: Promise<T>, ms: number, fallback: T): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([p.catch(() => fallback), new Promise<T>((r) => (timer = setTimeout(() => r(fallback), ms)))]).finally(() => clearTimeout(timer));
};

/**
 * Would this page ask "Leave site?" (unsaved changes)? A synthetic beforeunload that a listener cancels, or an
 * `onbeforeunload` handler set at all (its return value only counts on a real one, so it's taken as a yes).
 */
const WOULD_ASK_TO_LEAVE = `(() => {
  if (typeof window.onbeforeunload === "function") return true;
  const e = new Event("beforeunload", { cancelable: true });
  window.dispatchEvent(e);
  return e.defaultPrevented || e.returnValue === false || (typeof e.returnValue === "string" && e.returnValue !== "");
})()`;

export class BrowserSession {
  private browser: Browser | null = null;
  private context: BrowserContext | null = null;
  private port: number | null = null;
  private connecting: Promise<BrowserContext> | null = null;
  /** The built-in browser this connection is to (null = Argus's Chrome). */
  private hostNow: BrowserHost | null = null;
  /** Built-in browser: each page's tab id ("b3"). */
  private readonly marks = new WeakMap<Page, string>();
  /** The working tab (target id), kept across reconnects. */
  private workingId: string | null = null;
  /** Tabs Argus opened (target ids). */
  private readonly mine = new Set<string>();
  private readonly refs = new Map<string, number>();
  private nextRef = 1;
  private readonly ids = new WeakMap<Page, string>();
  /** Per page: the embedded frames of its latest snapshot by id (f1, f2...), where frame refs ("f2e7") point. */
  private readonly frameIds = new WeakMap<Page, Map<string, Frame>>();
  /** Hosts on this PC or the home network the user approved for this session. */
  readonly allowPrivate = new Set<string>();
  /** host → why it's private ("" = public), so each host is looked up once. */
  private hostCache = new Map<string, string>();
  /** The last navigation the host rules refused (reported with the next result). */
  private blockedNav: string | null = null;
  /** Argus's actions running now (the guard is on while > 0), and the tabs they opened. */
  private acting = 0;
  private readonly actionPages = new Set<Page>();
  private readonly routeHandler = (route: Route) => this.guard(route);
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  /** ownTabs: the pages read, in order, once each. */
  private readonly seen: string[] = [];

  constructor(private o: SessionOpts) {}

  // ───────────── connection ─────────────

  private async ctx(): Promise<BrowserContext> {
    const why = this.o.unavailable?.();
    if (why) throw new ToolError(why);
    this.touch();
    const host = this.o.host?.() ?? null;
    if (this.context && this.browser?.isConnected() && host !== this.hostNow) {
      // Switched between the built-in browser and Argus's Chrome: another browser, other tabs.
      await this.disconnect();
      this.workingId = null;
      this.mine.clear();
    }
    if (this.context && this.browser?.isConnected()) return this.context;
    if (!this.connecting) this.connecting = this.connect().finally(() => (this.connecting = null));
    return this.connecting;
  }

  private async connect(): Promise<BrowserContext> {
    let port: number;
    const host = this.o.host?.() ?? null;
    try {
      port = host ? await host.port() : this.o.port ?? (await ensureAgentBrowser({ headless: this.o.headless ?? process.env.JARVIS_BROWSER_HEADLESS === "1", ...(this.o.minimized ? { minimized: true } : {}), ...(this.o.profileDir ? { profileDir: this.o.profileDir } : {}) })).port;
    } catch (e) {
      throw new ToolError(errMsg(e));
    }
    const { chromium } = await import("playwright-core");
    // noDefaults: the owner's own browser keeps its downloads folder, focus and colour scheme as they are.
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 20_000, noDefaults: true });
    const context = browser.contexts()[0] ?? (await browser.newContext());
    // A tab opened while one of Argus's actions runs (a link into a new tab, a popup) is guarded like the working tab.
    context.on("page", (p) => {
      if (this.acting > 0) this.actionPages.add(p);
    });
    browser.on("disconnected", () => {
      if (this.browser === browser) this.browser = this.context = null;
    });
    this.browser = browser;
    this.context = context;
    this.port = port;
    this.hostNow = host;
    this.o.log.info(host ? "the Argus browser attached" : "Argus's Chrome attached", { port });
    return context;
  }

  /** Each use pushes the idle disconnect back. */
  private touch(): void {
    const idle = this.o.idleMs ?? 5 * 60_000;
    if (!idle) return;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      if (this.acting > 0) return this.touch();
      void this.disconnect();
    }, idle);
    this.idleTimer.unref?.();
  }

  // ───────────── tabs ─────────────

  private async targetId(page: Page): Promise<string> {
    const known = this.ids.get(page);
    if (known) return known;
    const s = await page.context().newCDPSession(page);
    try {
      const { targetInfo } = (await s.send("Target.getTargetInfo")) as { targetInfo: { targetId: string } };
      this.ids.set(page, targetInfo.targetId);
      return targetInfo.targetId;
    } finally {
      await s.detach().catch(() => {});
    }
  }

  private refOf(id: string): string {
    let n = this.refs.get(id);
    if (!n) {
      n = this.nextRef++;
      this.refs.set(id, n);
    }
    return `t${n}`;
  }

  /** The browser in a sentence. */
  private get label(): string {
    return this.hostNow ? "The Argus browser" : "Argus's Chrome";
  }

  /** Built-in browser: the desktop's id for this page's tab ("b3"), or "" when it can't be read yet. */
  private async mark(page: Page): Promise<string> {
    const known = this.marks.get(page);
    if (known) return known;
    const blank = BLANK_TAB.exec(page.url());
    let id = blank ? blank[1]! : String(await withTimeout(page.evaluate("(typeof window.__jarvisTab === 'string' ? window.__jarvisTab : '')") as Promise<string>, PROBE_MS, ""));
    if (!/^b\d+$/.test(id) && this.hostNow?.tabs) {
      // No mark yet (a blank first page can miss the init script): the one tab at this address that no page claims.
      const url = page.url().replace(/#.*$/, "");
      const claimed = new Set<string>();
      for (const p of this.context ? this.livePages(this.context) : []) {
        const m = this.marks.get(p);
        if (m) claimed.add(m);
      }
      const fits = this.hostNow.tabs().filter((t) => t.url.replace(/#.*$/, "") === url && !claimed.has(t.id));
      if (fits.length === 1) id = fits[0]!.id;
    }
    if (/^b\d+$/.test(id)) this.marks.set(page, id);
    return /^b\d+$/.test(id) ? id : "";
  }

  /** Built-in browser: the page of a tab the desktop just made (it arrives over the DevTools protocol a moment later). */
  private async pageOfTab(context: BrowserContext, tab: string): Promise<Page> {
    const until = Date.now() + 10_000;
    while (Date.now() < until) {
      for (const p of this.livePages(context)) if ((await this.mark(p)) === tab) return p;
      await new Promise((r) => setTimeout(r, 150));
    }
    throw new ToolError("The new tab didn't come up in the Argus browser.");
  }

  /**
   * The owner took the built-in browser over: Argus does nothing more in it until they hand it back. Research
   * (`ownTabs`) isn't held: it works only in its own quiet tabs, which the owner never sees in the tab strip, and Take
   * over is about the tabs the owner sees.
   */
  ownerHolds(): boolean {
    return !this.o.ownTabs && !!(this.hostNow ?? this.o.host?.() ?? null)?.held();
  }

  private checkHeld(): void {
    if (this.ownerHolds()) throw new ToolError(HELD_TEXT);
  }

  /**
   * A step that types into `page` outside `guarded` (a Proton Pass fill, vault/index.ts): refused while the owner holds
   * the built-in browser, shown on its strip while it runs, and `held()` for the fill to check again between stages.
   * No request guard (`guarded`'s route): a sign-in only goes to the login's own https sites, checked at every stage.
   */
  async ownerStep<T>(page: Page, step: string, fn: (held: () => boolean) => Promise<T>): Promise<T> {
    await this.ctx();
    this.checkHeld();
    const host = this.o.ownTabs ? null : this.hostNow;
    const tab = host ? (await this.mark(page)) || null : null;
    host?.acting(tab, true, step);
    try {
      return await fn(() => this.ownerHolds());
    } finally {
      host?.acting(null, false);
      this.touch();
    }
  }

  private livePages(context: BrowserContext): Page[] {
    return context.pages().filter((p) => !p.isClosed() && !NOT_A_TAB(p.url()));
  }

  /** Every tab, in the order Chrome last showed them (most recent first), with which one is in front. */
  async tabs(): Promise<TabView[]> {
    const context = await this.ctx();
    const order = (this.port ? await listTabsHttp(this.port) : null) ?? [];
    const rank = new Map(order.map((t, i) => [t.id, i]));
    const look = () =>
      Promise.all(
        this.livePages(context).map(async (page) => {
          const id = await withTimeout(this.targetId(page), PROBE_MS, "");
          const state = await withTimeout(page.evaluate("[document.visibilityState, document.hasFocus()]") as Promise<[string, boolean]>, PROBE_MS, ["unknown", false] as [string, boolean]);
          const title = await withTimeout(page.title(), PROBE_MS, "");
          return { id, url: page.url(), title, visible: state[0] === "visible", focused: state[1] === true };
        }),
      );
    let rows = await look();
    // A tab Chrome already lists can be missing here for a moment: one the owner has just opened that Playwright
    // hasn't attached yet, or one whose probe ran out of time on a busy PC. Look again briefly rather than leave it out.
    const missing = () => order.some((t) => !rows.some((r) => r.id === t.id));
    const until = Date.now() + TAB_RETRY_FOR_MS;
    while (missing() && Date.now() < until) {
      await new Promise((r) => setTimeout(r, TAB_RETRY_MS));
      rows = await look();
    }
    let known = rows.filter((r) => r.id);
    known.sort((a, b) => (rank.get(a.id) ?? 1e6) - (rank.get(b.id) ?? 1e6));
    let front = known.find((r) => r.focused) ?? known.find((r) => r.visible) ?? known[0];
    const host = this.hostNow;
    if (host) {
      // The window shows one tab; every tab paints (the hidden ones sit outside the window), so all count as visible.
      const shown = host.front();
      const byId = new Map(await Promise.all(this.livePages(context).map(async (p) => [await withTimeout(this.targetId(p), PROBE_MS, ""), await this.mark(p)] as const)));
      // Research's quiet tabs are never the owner's: not listed, read, focused or "in front" for anyone but research.
      if (!this.o.ownTabs) {
        const quiet = new Set((host.tabs?.() ?? []).filter((t) => t.quiet).map((t) => t.id));
        if (quiet.size) known = known.filter((r) => !quiet.has(byId.get(r.id) ?? ""));
      }
      front = known.find((r) => shown && byId.get(r.id) === shown) ?? known[0];
      for (const r of known) r.visible = true;
    }
    return known.map((r) => ({
      ref: this.refOf(r.id),
      id: r.id,
      title: r.title,
      url: r.url,
      front: r === front,
      visible: r.visible,
      working: r.id === this.workingId,
      mine: this.mine.has(r.id),
    }));
  }

  private async pageById(id: string): Promise<Page | null> {
    const context = await this.ctx();
    for (const p of this.livePages(context)) if ((await withTimeout(this.targetId(p), PROBE_MS, "")) === id) return p;
    return null;
  }

  /** A tab by ref ("t3", "3", a target id), "front"/"current" (the owner's tab in front) or "working". */
  async tab(which?: string): Promise<{ page: Page; view: TabView }> {
    const all = await this.tabs();
    const w = String(which ?? "").trim().toLowerCase();
    let view: TabView | undefined;
    if (!w || /^(front|current|this|active)$/.test(w)) view = all.find((t) => t.front);
    else if (w === "working" || w === "jarvis") view = all.find((t) => t.working);
    else if (/^b\d{1,9}$/.test(w) && this.hostNow) {
      // The built-in browser's own tab id ("b3"): the Ask panel's question names the tab it was asked about this way,
      // so it stays that tab even when another one is in front by the time the turn runs (inapp.ts askContext).
      for (const p of this.livePages(await this.ctx())) {
        if ((await this.mark(p)) !== w) continue;
        const id = await withTimeout(this.targetId(p), PROBE_MS, "");
        view = all.find((t) => t.id === id);
        break;
      }
      if (!view) throw new ToolError(`Tab ${which} has been closed. ${all.length ? `Tabs now: ${all.map((t) => `${t.ref} ${truncate(t.title || t.url, 40)}`).join("; ")}.` : `${this.label} has no tabs open.`}`);
    } else {
      const m = /^t?(\d{1,4})$/.exec(w);
      view = m ? all.find((t) => t.ref === `t${m[1]}`) : all.find((t) => t.id.toLowerCase() === w);
    }
    if (!view) throw new ToolError(all.length ? `There's no tab "${which}". Tabs now: ${all.map((t) => `${t.ref} ${truncate(t.title || t.url, 40)}`).join("; ")}.` : `${this.label} has no tabs open.`);
    const page = await this.pageById(view.id);
    if (!page) throw new ToolError(`Tab ${view.ref} just closed.`);
    return { page, view };
  }

  /** Work in this tab from now on (the next snapshot, click or type goes there). */
  async use(which?: string): Promise<TabView> {
    const { view } = await this.tab(which);
    this.workingId = view.id;
    return { ...view, working: true };
  }

  /** Forget the working tab (a new job starts from the tab in front, or a new tab for `open`). */
  resetWorking(): void {
    this.workingId = null;
  }

  /** The working tab, connecting (and starting the browser) when needed: Argus's tab, else the owner's tab in front. */
  async current(): Promise<Page> {
    const context = await this.ctx();
    if (this.workingId) {
      const p = await this.pageById(this.workingId);
      if (p) return p;
      this.workingId = null;
    }
    if (this.o.ownTabs) return this.newTab(context);
    if (this.livePages(context).length) {
      const { page, view } = await this.tab("front");
      this.workingId = view.id;
      return page;
    }
    return this.newTab(context);
  }

  private async newTab(context?: BrowserContext): Promise<Page> {
    const c = context ?? (await this.ctx());
    const host = this.hostNow;
    // Research's tabs are quiet: parked off the window, never shown or in the owner's tab strip (inapp.ts).
    const page = host ? await this.pageOfTab(c, await host.newTab({ background: !!this.o.ownTabs, ...(this.o.ownTabs ? { quiet: true } : {}) })) : this.o.ownTabs ? await this.backgroundTab(c) : await c.newPage();
    const id = await this.targetId(page);
    this.mine.add(id);
    this.workingId = id;
    return page;
  }

  /**
   * A tab behind the one the owner is looking at (Playwright's newPage would bring its tab to the front of the
   * window). Asked of the browser itself; the page arrives as an event.
   */
  private async backgroundTab(c: BrowserContext): Promise<Page> {
    const b = this.browser;
    if (b) {
      let cdp: Awaited<ReturnType<Browser["newBrowserCDPSession"]>> | null = null;
      try {
        cdp = await b.newBrowserCDPSession();
        const coming = c.waitForEvent("page", { timeout: 8000 });
        coming.catch(() => {});
        const { targetId } = (await cdp.send("Target.createTarget", { url: "about:blank", background: true })) as { targetId: string };
        try {
          const page = await coming;
          this.ids.set(page, targetId);
          return page;
        } catch {
          await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
        }
      } catch {
        // A browser that won't open one this way (older, headless quirks): an ordinary new tab.
      } finally {
        await cdp?.detach().catch(() => {});
      }
    }
    return c.newPage();
  }

  /** Where `open` navigates: Argus's own tab or a blank one; never a page the owner had open (a new tab then). */
  private async tabForOpen(newTab: boolean): Promise<Page> {
    const context = await this.ctx();
    if (this.o.ownTabs) {
      const p = !newTab && this.workingId && this.mine.has(this.workingId) ? await this.pageById(this.workingId) : null;
      return p ?? this.newTab(context);
    }
    if (!newTab) {
      if (this.workingId) {
        const p = await this.pageById(this.workingId);
        if (p && (this.mine.has(this.workingId) || BLANK.test(p.url()))) {
          this.mine.add(this.workingId);
          return p;
        }
      } else if (this.livePages(context).length) {
        const front = await this.tab("front").catch(() => null);
        if (front && BLANK.test(front.page.url())) {
          this.workingId = front.view.id;
          this.mine.add(front.view.id);
          return front.page;
        }
      }
    }
    return this.newTab(context);
  }

  /** The last step that said what it does in words ("Clicking “Book a table”"), for browser_task's progress line. */
  lastStep = "";

  /** Run one of Argus's actions with the host guard on for the working tab and what it opens. */
  private async guarded<T>(fn: () => Promise<T>, step?: string): Promise<T> {
    const context = await this.ctx();
    this.checkHeld();
    if (step) this.lastStep = step;
    // Research's steps in its quiet tabs don't light the owner's strip or a tab's blue dot.
    const host = this.o.ownTabs ? null : this.hostNow;
    const tab = host && this.workingId ? await this.workingMark() : null;
    host?.acting(tab, true, step);
    if (this.acting++ === 0) await context.route("**/*", this.routeHandler).catch(() => {});
    try {
      return await fn();
    } finally {
      host?.acting(null, false);
      if (--this.acting === 0) {
        this.actionPages.clear();
        await context.unroute("**/*", this.routeHandler).catch(() => {});
      }
      this.touch();
    }
  }

  /** Built-in browser: the working tab's desktop id. */
  private async workingMark(): Promise<string | null> {
    const page = this.workingId ? await this.pageById(this.workingId).catch(() => null) : null;
    return page ? (await this.mark(page)) || null : null;
  }

  /** Close a tab: the desktop closes a built-in browser's tab (WebView2 can't over the DevTools protocol). */
  private async closePage(page: Page, opts?: { runBeforeUnload?: boolean }): Promise<boolean> {
    const host = this.hostNow;
    const tab = host ? await this.mark(page) : "";
    if (host && tab) {
      // The desktop closes the webview outright, with no "Leave site?" question: a page that would ask stays open.
      if (opts?.runBeforeUnload && (await page.evaluate(WOULD_ASK_TO_LEAVE).catch(() => false))) return false;
      await host.close(tab);
      return true;
    }
    await page.close(opts).catch(() => {});
    return true;
  }

  /** Why a host is on this PC or the home network ("" = public). */
  private async hostReason(host: string): Promise<string> {
    const cached = this.hostCache.get(host);
    if (cached !== undefined) return cached;
    let why = privateName(host) ?? privateAddress(host) ?? "";
    if (!why) {
      try {
        for (const a of await guardDeps.lookup(host)) {
          const w = privateAddress(a.address);
          if (w) {
            why = `${w}, ${a.address}`;
            break;
          }
        }
      } catch {}
    }
    if (this.hostCache.size > 500) this.hostCache.clear();
    this.hostCache.set(host, why);
    return why;
  }

  private async guard(route: Route): Promise<void> {
    const req = route.request();
    // Only the tab Argus is acting in and tabs its action opened: the owner's other tabs pass untouched.
    let page: Page | null = null;
    try {
      page = req.frame().page();
    } catch {}
    const ours = !!page && (this.actionPages.has(page) || (this.workingId !== null && this.ids.get(page) === this.workingId));
    if (!ours) return route.continue().catch(() => {});
    let url: URL;
    try {
      url = new URL(req.url());
    } catch {
      return route.continue().catch(() => {});
    }
    if (url.protocol !== "http:" && url.protocol !== "https:") {
      if (url.protocol === "file:") return route.abort("blockedbyclient").catch(() => {});
      return route.continue().catch(() => {});
    }
    // A never-open address the page itself is heading for (a link, a redirect): the tab doesn't go there.
    if (this.o.refuse && req.isNavigationRequest() && req.frame() === page?.mainFrame()) {
      const no = this.o.refuse(url);
      if (no) {
        this.blockedNav = no;
        return route.abort("blockedbyclient").catch(() => {});
      }
    }
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (!this.allowPrivate.has(host)) {
      const why = await this.hostReason(host);
      if (why) {
        if (req.isNavigationRequest()) this.blockedNav = `${host} is ${why}, so the browser didn't open it (pages on this PC or your home network open only when you approve that one).`;
        return route.abort("blockedbyclient").catch(() => {});
      }
    }
    return route.continue().catch(() => {});
  }

  /** Whether a URL's host is on this PC or the home network (the reason) — browser `open` asks first then. */
  async privateReason(url: URL): Promise<string | undefined> {
    const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
    if (this.allowPrivate.has(host)) return undefined;
    return (await this.hostReason(host)) || undefined;
  }

  // ───────────── reading ─────────────

  async snapshot(max = 12_000, onPage?: Page): Promise<Snapshot> {
    const page = onPage ?? (await this.current());
    let s: Snapshot;
    try {
      s = (await page.evaluate(`(${SNAPSHOT_JS})(${JSON.stringify({ max })})`)) as Snapshot;
    } catch (e) {
      // Mid-navigation: wait for the new document and try once more.
      await page.waitForLoadState("domcontentloaded", { timeout: 5000 }).catch(() => {});
      try {
        s = (await page.evaluate(`(${SNAPSHOT_JS})(${JSON.stringify({ max })})`)) as Snapshot;
      } catch {
        throw new ToolError(`Couldn't read the page: ${errMsg(e)}`);
      }
    }
    return this.withFrames(page, s, max);
  }

  /**
   * The main page's embedded frames (a booking widget, a cookie banner, a checkout, a form someone embedded), read one
   * level deep and added under the page, their refs carrying the frame's id ("f2e7"). A frame that can't be read in
   * time (a stuck or cross-site one mid-load) is counted, not waited on.
   */
  private async withFrames(page: Page, s: Snapshot, max: number): Promise<Snapshot> {
    const byId = new Map<string, Frame>();
    this.frameIds.set(page, byId);
    if (!s.frames) return s;
    const parts: string[] = [];
    let unread = 0;
    let room = Math.max(1500, max - s.text.length);
    for (const frame of page.mainFrame().childFrames()) {
      if (byId.size >= s.frames || room < 300) break;
      const id = await withTimeout(
        frame.frameElement().then((el) => el.getAttribute("data-jrf")),
        PROBE_MS,
        null,
      );
      if (!id || byId.has(id)) continue;
      const each = Math.min(room, Math.max(1500, Math.floor(max / 2)));
      const fs = (await withTimeout(frame.evaluate(`(${SNAPSHOT_JS})(${JSON.stringify({ max: each, prefix: id })})`), 3000, null)) as Snapshot | null;
      if (!fs) {
        unread++;
        continue;
      }
      byId.set(id, frame);
      let host = "";
      try {
        host = new URL(fs.url).hostname;
      } catch {}
      const body = fs.text.trim() || "(nothing to read or use)";
      parts.push(`--- in frame ${id}${host ? ` (${host})` : ""} ---\n${body}${fs.truncated ? "\n(The frame goes on.)" : ""}`);
      room -= body.length;
      s.refs += fs.refs;
    }
    unread += Math.max(0, s.frames - byId.size - unread);
    return { ...s, text: parts.length ? `${s.text}\n\n${parts.join("\n\n")}` : s.text, frames: unread };
  }

  /** Where a ref lives: the page, or the embedded frame its prefix names. */
  private where(page: Page, ref: string): Page | Frame {
    const m = /^(f\d+)e/.exec(ref);
    if (!m) return page;
    const f = this.frameIds.get(page)?.get(m[1]!);
    if (!f || f.isDetached()) throw new ToolError(`Frame ${m[1]} isn't on the page now (it changed). Take a new snapshot and use its refs.`);
    return f;
  }

  /** The page as the model reads it: where it is, then the snapshot. */
  async render(max = 12_000, note?: string, onPage?: Page): Promise<string> {
    const at = onPage ?? (await this.current());
    // A page that got to a never-open address after the action ended (a timed redirect) is left, not read.
    const leave = async (no: string): Promise<never> => {
      await at.goto("about:blank").catch(() => {});
      this.blockedNav = null;
      throw new ToolError(no);
    };
    const no = this.refused(at.url());
    if (no) return leave(no);
    const s = await this.snapshot(max, at);
    // And the page that was actually read: a redirect landing between the check above and the snapshot made its
    // first read fail mid-navigation, and the retry read the never-open page (seen in a test under load).
    const late = this.refused(s.url);
    if (late) return leave(late);
    if (this.o.ownTabs && /^https?:/i.test(s.url) && !this.seen.includes(s.url) && this.seen.length < SEEN_MAX) this.seen.push(s.url);
    const head = [`Page: ${truncate(s.title || "(untitled)", 120)}`, `URL: ${s.url}`];
    const blocked = this.takeBlocked();
    if (blocked) head.unshift(blocked);
    if (note) head.unshift(note);
    const tail: string[] = [];
    if (s.truncated) tail.push(`(The page goes on; scroll or read with a larger max_chars to see more.)`);
    if (s.frames) tail.push(`(${s.frames} embedded frame${s.frames === 1 ? "" : "s"} couldn't be read; a screenshot shows ${s.frames === 1 ? "it" : "them"}.)`);
    return `${head.join("\n")}\n\n${s.text || "(no readable content)"}${tail.length ? `\n\n${tail.join("\n")}` : ""}`;
  }

  private refused(raw: string): string | null {
    if (!this.o.refuse) return null;
    try {
      return this.o.refuse(new URL(raw));
    } catch {
      return null;
    }
  }

  /** ownTabs: the pages read since the last call (for the job's own record of where it went). */
  takeSeen(): string[] {
    return this.seen.splice(0);
  }

  /** ownTabs: the job is over. Every tab it opened is closed (a blank one stays if it would be the browser's last). */
  async closeMine(): Promise<void> {
    this.workingId = null;
    if (!this.mine.size || !this.context || !this.browser?.isConnected()) return void this.mine.clear();
    const context = this.context;
    for (const id of [...this.mine]) {
      this.mine.delete(id);
      const page = await this.pageById(id).catch(() => null);
      if (!page) continue;
      if (this.hostNow) await this.closePage(page).catch(() => {});
      else if (this.livePages(context).length <= 1) await page.goto("about:blank").catch(() => {});
      else await page.close().catch(() => {});
    }
  }

  private takeBlocked(): string | null {
    const b = this.blockedNav;
    this.blockedNav = null;
    return b;
  }

  /** The working tab as a JPEG (base64). `marks`: each element with a ref boxed and labelled (a fresh snapshot first). */
  async screenshot(onPage?: Page, opts: { marks?: boolean } = {}): Promise<string> {
    const page = onPage ?? (await this.current());
    let marked = false;
    if (opts.marks) {
      await this.snapshot(12_000, page).catch(() => null);
      marked = ((await page.evaluate(`(${MARKS_ON_JS})()`).catch(() => 0)) as number) > 0;
    }
    // Private fields are covered in every frame first. The main page must say it did, or there's no picture.
    const frames = page.frames();
    const masked = await Promise.all(frames.map((f) => withTimeout(f.evaluate(`(${MASK_ON_JS})()`).then(() => true, () => false), 2000, false)));
    // An embedded frame that couldn't be covered (slow, mid-load: often another site's payment form) is covered whole
    // from its parent. If even that fails and it's still there, no picture.
    const covered = await Promise.all(
      frames.map(async (f, i) => {
        if (masked[i] || f === page.mainFrame() || f.isDetached()) return masked[i] || f !== page.mainFrame();
        const el = await withTimeout(f.frameElement().catch(() => null), 2000, null);
        const ok = el ? await withTimeout(el.evaluate(MASK_FRAME_FN).then((r) => r === true, () => false), 2000, false) : false;
        return ok || f.isDetached();
      }),
    );
    try {
      if (covered.some((c) => !c)) throw new ToolError("Couldn't cover the page's private fields, so no screenshot was taken. Read the page as text instead.");
      if ((await this.maskClosed(page)) === "failed") throw new ToolError("Couldn't cover the page's private fields, so no screenshot was taken. Read the page as text instead.");
      const buf = await page.screenshot({ type: "jpeg", quality: 60, timeout: ACTION_TIMEOUT_MS });
      return buf.toString("base64");
    } finally {
      await Promise.all(frames.map((f) => withTimeout(f.evaluate(MASK_OFF_JS).catch(() => {}), 2000, undefined)));
      if (marked) await page.evaluate(MARKS_OFF_JS).catch(() => {});
    }
  }

  /**
   * Private fields inside closed shadow roots, which the page's own code can't reach (security review, 2026-12-14):
   * found through DevTools (DOM.getDocument with pierce, which also descends into same-process frames; another site's
   * frame has its own session) and covered as MASK_ON_JS covers the rest. "failed" when a field there couldn't be
   * judged or covered (no picture then); "unavailable" when DevTools couldn't be asked or took too long (a page this
   * big rarely has closed roots: the picture goes ahead, as before this pass).
   */
  private async maskClosed(page: Page): Promise<"ok" | "unavailable" | "failed"> {
    const one = async (target: Page | Frame): Promise<"ok" | "unavailable" | "failed"> => {
      const cdp = await page.context().newCDPSession(target).catch(() => null);
      if (!cdp) return "unavailable";
      try {
        const doc = (await withTimeout(cdp.send("DOM.getDocument", { depth: -1, pierce: true }), 2000, null)) as { root: CdpNode } | null;
        if (!doc) return "unavailable";
        const found: number[] = [];
        const walk = (n: CdpNode, closed: boolean): void => {
          if (closed && (/^(INPUT|TEXTAREA|SELECT)$/.test(n.nodeName) || (n.attributes ?? []).some((a, i) => i % 2 === 0 && a.toLowerCase() === "contenteditable"))) found.push(n.backendNodeId);
          for (const c of n.children ?? []) walk(c, closed);
          for (const r of n.shadowRoots ?? []) walk(r, closed || r.shadowRootType === "closed");
          if (n.contentDocument) walk(n.contentDocument, false);
        };
        walk(doc.root, false);
        for (const backendNodeId of found.slice(0, 200)) {
          const r = (await cdp.send("DOM.resolveNode", { backendNodeId }).catch(() => null)) as { object?: { objectId?: string } } | null;
          const objectId = r?.object?.objectId;
          if (!objectId) return "failed";
          const res = (await cdp.send("Runtime.callFunctionOn", { objectId, functionDeclaration: COVER_CLOSED_FN, returnByValue: true }).catch(() => null)) as { result?: { value?: unknown } } | null;
          if (!res || typeof res.result?.value !== "string") return "failed";
        }
        return found.length > 200 ? "failed" : "ok";
      } finally {
        await cdp.detach().catch(() => {});
      }
    };
    let worst: "ok" | "unavailable" | "failed" = await one(page);
    // Frames in a process of their own (another site's) aren't in the page's document tree: each its own session.
    for (const f of page.frames()) {
      if (f === page.mainFrame() || f.isDetached()) continue;
      const own = await page.context().newCDPSession(f).then((c) => (c.detach().catch(() => {}), true), () => false);
      if (!own) continue;
      const r = await one(f);
      if (r === "failed") worst = "failed";
    }
    return worst;
  }

  /**
   * A tab as a JPEG, or null when it isn't on screen: a visible Chrome doesn't paint background tabs, so capturing one
   * would wait forever (the caller reads its text instead, or brings it to the front first).
   */
  async screenshotTab(which?: string): Promise<{ base64: string; view: TabView } | { base64: null; view: TabView }> {
    const { page, view } = await this.tab(which);
    if (!view.visible && !this.o.headless && !this.hostNow) return { base64: null, view };
    return { base64: await this.screenshot(page), view };
  }

  /** Bring a tab to the front of its window (and work in it). */
  async focus(which?: string): Promise<TabView> {
    await this.ctx();
    this.checkHeld();
    const { page, view } = await this.tab(which);
    const host = this.hostNow;
    const tab = host ? await this.mark(page) : "";
    if (host && tab) await host.focus(tab);
    else
      await page.bringToFront().catch((e) => {
        throw new ToolError(`Couldn't switch to ${view.ref}: ${errMsg(e).split("\n")[0]}`);
      });
    this.workingId = view.id;
    return { ...view, front: true, working: true };
  }

  // ───────────── acting ─────────────

  /** Open a page: in Argus's own tab (or a blank one), else a new tab; `newTab` always opens one. */
  async open(rawUrl: string, opts: { newTab?: boolean; front?: boolean } = {}): Promise<string> {
    const url = parseUrl(rawUrl);
    const no = this.o.refuse?.(url);
    if (no) throw new ToolError(no);
    await this.ctx();
    this.checkHeld();
    const page = await this.tabForOpen(!!opts.newTab);
    if (opts.front) {
      const tab = this.hostNow ? await this.mark(page) : "";
      if (this.hostNow && tab) await this.hostNow.focus(tab).catch(() => {});
      else await page.bringToFront().catch(() => {});
    }
    return this.guarded(async () => {
      const from = page.url();
      this.blockedNav = null;
      for (let attempt = 0; ; attempt++) {
        try {
          await page.goto(url.toString(), { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS });
          break;
        } catch (e) {
          const blocked = this.takeBlocked();
          if (blocked) {
            await this.leaveErrorPage(page, from);
            throw new ToolError(blocked);
          }
          // A late error page from the previous navigation can interrupt this one; or this one won the race anyway.
          if (attempt === 0 && /interrupted by another navigation/i.test(errMsg(e))) {
            await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {});
            if (sameDoc(page.url(), url)) break;
            continue;
          }
          throw new ToolError(`Couldn't open ${url.hostname}: ${errMsg(e).split("\n")[0]}`);
        }
      }
      await this.settle(page);
      return this.render(12_000, undefined, page);
    });
  }

  async back(): Promise<string> {
    const page = await this.current();
    return this.guarded(async () => {
      // A page brought back from Chrome's back/forward cache fires no load events, so waiting for one sat out the
      // whole 30 s (seen in a background tab, 2026-11-29): wait for the address to change, then only for a page still loading.
      await page.goBack({ waitUntil: "commit", timeout: 10_000 }).catch(() => null);
      const loading = await page.evaluate("document.readyState").then((r) => r === "loading", () => true);
      if (loading) await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {});
      await page.waitForLoadState("networkidle", { timeout: 1500 }).catch(() => {});
      return this.render(12_000, undefined, page);
    });
  }

  private async facts(page: Page, ref: string): Promise<ElementFacts> {
    const at = this.where(page, ref);
    const f = (await at.evaluate(`(${ELEMENT_FACTS_JS})(${JSON.stringify(ref)})`).catch(() => null)) as ElementFacts | null;
    if (!f) throw new ToolError(`There's no element ${ref} on the page now (the page changed). Take a new snapshot and use its refs.`);
    return { ...f, pageUrl: at.url() };
  }

  private locator(page: Page, ref: string) {
    return this.where(page, ref).locator(`[data-jr="${ref}"]`).first();
  }

  /** The ring round what Argus is about to use, when someone could be watching (the tab is drawn). */
  private async flash(page: Page, ref: string, hidden: boolean): Promise<void> {
    if (hidden || this.o.ownTabs) return;
    await inPage(this.where(page, ref), FLASH_JS, ref).catch(() => {});
  }

  private ref(raw: unknown): string {
    const r = normRef(raw);
    if (!r) throw new ToolError(`"${String(raw)}" isn't an element ref. Use a ref from the snapshot, like e12.`);
    return r;
  }

  /** Ask before a sensitive step; throws when the user says no or there's no one to ask. */
  private async gate(reason: string | null, what: string, ask: StepAsk, page: Page): Promise<void> {
    if (!reason) return;
    if (!ask) throw new ToolError(`Stopped before "${what}": ${reason} That needs the user's OK, which can't be asked for here.`);
    const ok = await ask(`${what} on ${hostOf(page.url())}?`, `${reason}\n\nPage: ${truncate(page.url(), 160)}`);
    if (!ok) throw new ToolError(`The user declined "${what}". Don't try it another way; stop and say so.`);
  }

  async click(rawRef: unknown, ask: StepAsk, quiet = false): Promise<string> {
    const page = await this.current();
    const ref = this.ref(rawRef);
    const f = await this.facts(page, ref);
    const what = `Click "${truncate(f.name || f.label || f.tag, 60)}"`;
    await this.gate(sensitiveReason(f, "click"), what, ask, page);
    return this.guarded(async () => {
      // A link into a new tab: wait for that tab, so the result shows it (and Argus works there next).
      const from = page.url();
      const popup = f.newTab && this.context ? this.context.waitForEvent("page", { timeout: 5000 }).catch(() => null) : null;
      const hidden = await pageHidden(page);
      await this.flash(page, ref, hidden);
      try {
        if (hidden) await withNavigation(page, () => inPage(this.where(page, ref), IN_PAGE.click, ref));
        else await this.locator(page, ref).click({ timeout: ACTION_TIMEOUT_MS });
      } catch (e) {
        throw new ToolError(`Couldn't click ${ref}: ${errMsg(e).split("\n")[0]}`);
      }
      const opened = popup ? await popup : null;
      let now = page;
      if (opened) {
        const id = await this.targetId(opened).catch(() => "");
        if (id) {
          this.workingId = id;
          this.mine.add(id);
          now = opened;
        }
      }
      await this.settle(now);
      if (this.blockedNav) await this.leaveErrorPage(now, from);
      const note = `Clicked ${ref}${opened && now === opened ? " (it opened a new tab, where Argus works now)" : ""}${hidden ? HIDDEN_NOTE : ""}.`;
      return quiet ? note : this.render(8000, note, now);
    }, `Clicking “${truncate(f.name || f.label || f.tag, 40)}”`);
  }

  async type(rawRef: unknown, text: string, opts: { submit?: boolean; clear?: boolean }, ask: StepAsk, quiet = false): Promise<string> {
    const page = await this.current();
    const ref = this.ref(rawRef);
    const f = await this.facts(page, ref);
    const refuse = refuseTyping(f);
    if (refuse) throw new ToolError(refuse);
    const field = truncate(f.name || f.label || "the field", 50);
    await this.gate(typingReason(f), `Type into "${field}"`, ask, page);
    if (opts.submit) await this.gate(sensitiveReason(f, "submit"), `Submit the form after typing in "${field}"`, ask, page);
    return this.guarded(async () => {
      const loc = this.locator(page, ref);
      const hidden = await pageHidden(page);
      await this.flash(page, ref, hidden);
      try {
        if (hidden) await withNavigation(page, () => inPage(this.where(page, ref), IN_PAGE.type, ref, { text, clear: opts.clear !== false, submit: opts.submit === true }));
        else if (opts.clear !== false) await loc.fill(text, { timeout: ACTION_TIMEOUT_MS });
        else await loc.pressSequentially(text, { timeout: ACTION_TIMEOUT_MS });
        if (opts.submit && !hidden) await loc.press("Enter", { timeout: ACTION_TIMEOUT_MS });
      } catch (e) {
        throw new ToolError(`Couldn't type into ${ref}: ${errMsg(e).split("\n")[0]}`);
      }
      if (opts.submit) await this.settle(page);
      else await this.quiet(page, 250, 1200);
      const note = `Typed into ${ref}${opts.submit ? " and pressed Enter" : ""}${hidden ? HIDDEN_NOTE : ""}.`;
      return quiet ? note : this.render(8000, note, page);
    }, `Typing into “${field}”`);
  }

  async select(rawRef: unknown, option: string, ask: StepAsk, quiet = false): Promise<string> {
    const page = await this.current();
    const ref = this.ref(rawRef);
    const f = await this.facts(page, ref);
    const loc = this.locator(page, ref);
    if (f.tag === "select") {
      // A card's expiry month or year: the owner chooses it, as they type the number.
      if (f.cardField || f.secret) throw new ToolError("That's a card field. Please choose it yourself in the browser window, then tell me to carry on.");
      await this.gate(sensitiveReason(f, "choose"), `Choose "${truncate(option, 40)}" in "${truncate(f.label || f.name, 40)}"`, ask, page);
      return this.guarded(async () => {
        try {
          // By label first (what the snapshot shows), then by value.
          if (await pageHidden(page)) {
            if (!(await inPage(this.where(page, ref), IN_PAGE.select, ref, option))) throw new Error(`no option "${option}"`);
          } else await loc.selectOption({ label: option }, { timeout: ACTION_TIMEOUT_MS }).catch(() => loc.selectOption(option, { timeout: ACTION_TIMEOUT_MS }));
        } catch (e) {
          throw new ToolError(`Couldn't choose "${option}" in ${ref}: ${errMsg(e).split("\n")[0]}`);
        }
        await this.quiet(page, 250, 1500);
        const note = `Chose "${option}" in ${ref}.`;
        return quiet ? note : this.render(8000, note, page);
      }, `Choosing “${truncate(option, 40)}”`);
    }
    // A checkbox, radio or custom control: setting it is a click, under the same rules.
    if (f.type === "checkbox" || f.type === "radio") {
      const want = !/^(off|false|no|unchecked|0)$/i.test(option.trim());
      await this.gate(want ? sensitiveReason(f, "click") : sensitiveReason(f, "choose"), `${want ? "Tick" : "Untick"} "${truncate(f.label || f.name, 60)}"`, ask, page);
      return this.guarded(async () => {
        try {
          if (!(await pageHidden(page))) await loc.setChecked(want, { timeout: ACTION_TIMEOUT_MS });
          else await inPage(this.where(page, ref), IN_PAGE.check, ref, want);
        } catch (e) {
          throw new ToolError(`Couldn't set ${ref}: ${errMsg(e).split("\n")[0]}`);
        }
        await this.quiet(page, 250, 1500);
        const note = `${want ? "Ticked" : "Unticked"} ${ref}.`;
        return quiet ? note : this.render(8000, note, page);
      }, `${want ? "Ticking" : "Unticking"} “${truncate(f.label || f.name, 40)}”`);
    }
    throw new ToolError(`${ref} isn't a dropdown or checkbox; click it, then click the option in the new snapshot.`);
  }

  async scroll(direction: "up" | "down", rawRef?: unknown, quiet = false): Promise<string> {
    await this.ctx();
    this.checkHeld();
    const page = await this.current();
    if (rawRef !== undefined && rawRef !== "") {
      const ref = this.ref(rawRef);
      if (await pageHidden(page)) await inPage(this.where(page, ref), IN_PAGE.scrollTo, ref).catch(() => {});
      else await this.locator(page, ref).scrollIntoViewIfNeeded({ timeout: ACTION_TIMEOUT_MS }).catch(() => {});
      return quiet ? `Scrolled to ${ref}.` : this.render(8000, `Scrolled to ${ref}.`, page);
    }
    // A wheel turn in the middle of the page (sent into the page, not the PC's real pointer), so an inner scroller
    // (a mail list, a feed) scrolls too; the document itself when that fails.
    const dy = direction === "up" ? -700 : 700;
    try {
      if (await pageHidden(page)) await inPage(page, IN_PAGE.scroll, null, dy);
      else {
        const [w, h] = (await page.evaluate("[innerWidth, innerHeight]")) as [number, number];
        await page.mouse.move(Math.round(w / 2), Math.round(h / 2));
        await page.mouse.wheel(0, dy);
      }
    } catch {
      await page.evaluate(`window.scrollBy(0, ${dy})`).catch(() => {});
    }
    await this.quiet(page, 200, 1000);
    return quiet ? `Scrolled ${direction}.` : this.render(8000, `Scrolled ${direction}.`, page);
  }

  async wait(opts: { text?: string; seconds?: number }, quiet = false): Promise<string> {
    const page = await this.current();
    const secs = Math.max(0.2, Math.min(20, opts.seconds ?? (opts.text ? 10 : 2)));
    return this.guarded(async () => {
      if (opts.text) {
        const hits = page.getByText(opts.text, { exact: false });
        // Text inside a private field doesn't count (an editable one has text): else "wait for 'hunter2'" would tell
        // the model whether that's what the owner typed there.
        const found =
          (await hits
            .first()
            .waitFor({ state: "visible", timeout: secs * 1000 })
            .then(() => true)
            .catch(() => false)) && (await hits.evaluateAll(OUTSIDE_SECRETS_FN).catch(() => false)) === true;
        const note = found ? `"${opts.text}" is on the page.` : `"${opts.text}" didn't appear within ${secs} s.`;
        return quiet ? note : this.render(8000, note, page);
      }
      // A wait ends early once the page has been still for a moment: most "wait for it to load" needs far less.
      const t0 = Date.now();
      await page.waitForLoadState("domcontentloaded", { timeout: secs * 1000 }).catch(() => {});
      await this.quiet(page, 500, Math.max(200, secs * 1000 - (Date.now() - t0)));
      const note = `Waited ${Math.round((Date.now() - t0) / 100) / 10} s (until the page was still).`;
      return quiet ? note : this.render(8000, note, page);
    });
  }

  /** What a key pressed on `ref` lands on (and whether that document's selection holds a private field). */
  private async refTarget(page: Page, ref: string): Promise<KeyTarget & { frame: Page | Frame }> {
    const frame = this.where(page, ref);
    const facts = await this.facts(page, ref);
    const probe = (await withTimeout(frame.evaluate(`(${FOCUS_FACTS_JS})("k0")`), PROBE_MS, null)) as FocusProbe | null;
    return { frame, facts, opaque: false, selSecret: probe ? probe.selSecret : true, host: "" };
  }

  /**
   * What a key pressed now lands on: the element with focus, looked for in the frame that has it, frame by frame (a
   * cross-site frame through its frame element in the parent, which can always be read). A frame that can't be reached
   * or read in time, or a closed shadow root, is `opaque`: keys there are asked about, copies refused.
   */
  private async focusTarget(page: Page): Promise<KeyTarget & { frame: Page | Frame }> {
    let frame: Frame = page.mainFrame();
    const at = (fr: Frame): Page | Frame => (fr === page.mainFrame() ? page : fr);
    for (let depth = 0; depth < 6; depth++) {
      const mark = `k${depth}${Math.random().toString(36).slice(2, 8)}`;
      const r = (await withTimeout(frame.evaluate(`(${FOCUS_FACTS_JS})(${JSON.stringify(mark)})`), PROBE_MS, null)) as FocusProbe | null;
      if (!r) return { frame: at(frame), facts: null, opaque: true, selSecret: false, host: "" };
      if (r.frame) {
        let next: Frame | null = null;
        for (const child of frame.childFrames()) {
          const m = await withTimeout(child.frameElement().then((el) => el.getAttribute("data-jr-focusframe")), PROBE_MS, null);
          if (m === r.frame) {
            next = child;
            break;
          }
        }
        if (!next) return { frame: at(frame), facts: null, opaque: true, selSecret: r.selSecret, host: "" };
        frame = next;
        continue;
      }
      return { frame: at(frame), facts: r.facts ? { ...r.facts, pageUrl: frame.url() } : null, opaque: !!r.opaque, selSecret: r.selSecret, host: "" };
    }
    return { frame: at(frame), facts: null, opaque: true, selSecret: false, host: "" };
  }

  /**
   * A key: on the element with `ref` (focused first), else on whatever has focus, followed into the frame that has it
   * (another site's payment frame too) and into open shadow roots. The rules are `keyVerdict` (sensitive.ts): Enter and
   * Space ask as a click or a submit there would; a character into a password, card or ID field is refused as typing
   * is; copying a private field is refused; any other key outside a text box may be a site's own shortcut and asks.
   */
  async press(rawKey: string, ask: StepAsk, rawRef?: unknown, quiet = false): Promise<string> {
    const k = parseKey(rawKey);
    if (!k)
      throw new ToolError(
        `"${rawKey}" isn't a key press takes: Enter, Escape, Tab, Backspace, Delete, Space, the arrows, Home, End, PageUp, PageDown, F1-F12, a letter or digit, with Control/Shift/Alt in front ("Control+a", "Shift+Tab").`,
      );
    const page = await this.current();
    const ref = rawRef !== undefined && rawRef !== null && rawRef !== "" ? this.ref(rawRef) : null;
    const t = ref ? await this.refTarget(page, ref) : await this.focusTarget(page);
    const f = t.facts;
    const verdict = keyVerdict(k, { ...t, host: hostOf(t.frame.url()) });
    if ("refuse" in verdict) throw new ToolError(verdict.refuse);
    await this.gate(verdict.reason, `Press ${k.combo}${f ? ` on "${truncate(f.name || f.label || f.tag, 50)}"` : ""}`, ask, page);
    return this.guarded(async () => {
      const hidden = await pageHidden(page);
      const from = page.url();
      if (ref) await this.flash(page, ref, hidden);
      try {
        if (hidden) await withNavigation(page, () => inPage(t.frame, IN_PAGE.key, ref, { key: k.key, code: k.code, keyCode: k.keyCode, ctrl: k.ctrl, shift: k.shift, alt: k.alt, meta: k.meta }));
        else if (ref) await this.locator(page, ref).press(k.combo, { timeout: ACTION_TIMEOUT_MS });
        else await page.keyboard.press(k.combo);
      } catch (e) {
        throw new ToolError(`Couldn't press ${k.combo}: ${errMsg(e).split("\n")[0]}`);
      }
      if (k.key === "Enter") await this.settle(page);
      else await this.quiet(page, 200, 1000);
      if (this.blockedNav) await this.leaveErrorPage(page, from);
      const note = `Pressed ${k.combo}${ref ? ` on ${ref}` : ""}${hidden ? HIDDEN_NOTE : ""}.`;
      return quiet ? note : this.render(8000, note, page);
    }, `Pressing ${k.combo}`);
  }

  /** Point at an element (menus that open on hover, tooltips). */
  async hover(rawRef: unknown, quiet = false): Promise<string> {
    const page = await this.current();
    const ref = this.ref(rawRef);
    const f = await this.facts(page, ref);
    return this.guarded(async () => {
      const hidden = await pageHidden(page);
      try {
        if (hidden) await inPage(this.where(page, ref), IN_PAGE.hover, ref);
        else await this.locator(page, ref).hover({ timeout: ACTION_TIMEOUT_MS });
      } catch (e) {
        throw new ToolError(`Couldn't point at ${ref}: ${errMsg(e).split("\n")[0]}`);
      }
      await this.quiet(page, 250, 1500);
      const note = `Pointed at ${ref}${hidden ? HIDDEN_NOTE : ""}.`;
      return quiet ? note : this.render(8000, note, page);
    }, `Pointing at “${truncate(f.name || f.label || f.tag, 40)}”`);
  }

  /**
   * Several steps on one page in one call (filling a form: type, type, select, click), so a job takes a few model turns
   * instead of one per field. Each step gets every rule it gets alone (the questions, the refusals). Stops at the first
   * that fails or is declined, and when a step leaves the page or opens a new tab (the rest were planned with that
   * page's refs). One snapshot at the end.
   */
  async batch(steps: BatchStep[], ask: StepAsk): Promise<string> {
    if (!Array.isArray(steps) || !steps.length) throw new ToolError(`batch needs steps: [{ action, ref, ... }] (${BATCH_ACTIONS.join(", ")}).`);
    if (steps.length > BATCH_MAX) throw new ToolError(`At most ${BATCH_MAX} steps in one batch.`);
    const start = await this.current();
    const startUrl = noHash(start.url());
    const lines: string[] = [];
    for (const [i, st] of steps.entries()) {
      const action = String(st?.action ?? "");
      const rest = i + 1 < steps.length ? ` ${later(i, steps.length)} done.` : "";
      if (!(BATCH_ACTIONS as readonly string[]).includes(action)) {
        lines.push(`Step ${i + 1} ("${action}") can't be in a batch (only ${BATCH_ACTIONS.join(", ")}).${i ? "" : " Nothing was done."}${rest}`);
        break;
      }
      try {
        lines.push(`${i + 1}. ${await this.step(st, ask)}`);
      } catch (e) {
        lines.push(`Step ${i + 1} (${action}${st.ref ? ` ${st.ref}` : ""}) didn't happen: ${errMsg(e)}${rest}`);
        break;
      }
      if (i + 1 < steps.length) {
        const now = await this.current();
        if (now !== start || noHash(now.url()) !== startUrl) {
          lines.push(`The page changed after step ${i + 1}, so ${later(i, steps.length).replace(/^S/, "s")} done (planned with the page before). Carry on from this snapshot.`);
          break;
        }
      }
    }
    return this.render(8000, lines.join("\n"), await this.current());
  }

  private step(st: BatchStep, ask: StepAsk): Promise<string> {
    switch (st.action) {
      case "click":
        return this.click(st.ref, ask, true);
      case "type":
        if (typeof st.text !== "string") throw new ToolError("type needs text.");
        return this.type(st.ref, st.text, { submit: st.submit === true }, ask, true);
      case "select":
        if (typeof st.option !== "string" || !st.option.trim()) throw new ToolError("select needs an option.");
        return this.select(st.ref, st.option, ask, true);
      case "press":
        return this.press(String(st.key ?? st.text ?? ""), ask, st.ref, true);
      case "hover":
        return this.hover(st.ref, true);
      case "scroll":
        return this.scroll(st.direction === "up" ? "up" : "down", st.ref, true);
      case "wait":
        return this.wait({ ...(st.text ? { text: st.text } : {}), ...(st.seconds !== undefined ? { seconds: st.seconds } : {}) }, true);
      default:
        throw new ToolError(`Unknown step "${String(st.action)}".`);
    }
  }

  /**
   * After a refused navigation the tab shows Chromium's error page, which reloads itself later (and would then
   * cut into the next navigation): go back to where it was, or to a blank page.
   */
  private async leaveErrorPage(page: Page, backTo?: string): Promise<void> {
    await page.waitForURL(/^chrome-error:/, { timeout: 2000 }).catch(() => {});
    if (!page.url().startsWith("chrome-error:")) return;
    const to = backTo && /^https?:/.test(backTo) ? backTo : "about:blank";
    await page.goto(to, { waitUntil: "domcontentloaded", timeout: NAV_TIMEOUT_MS }).catch(() => page.goto("about:blank").catch(() => {}));
  }

  /**
   * A short pause for what a click or navigation started: the document loaded, then the network quiet or the page
   * still for 400 ms, whichever comes first (at most ~2.5 s). Busy sites never go network-quiet, and used to hold
   * every step for the whole 2.5 s.
   */
  private async settle(page: Page): Promise<void> {
    await page.waitForLoadState("domcontentloaded", { timeout: 8000 }).catch(() => {});
    await Promise.race([page.waitForLoadState("networkidle", { timeout: 2500 }).catch(() => {}), this.quiet(page, 400, 2500)]);
  }

  /** No DOM changes for `quietMs` (at most `capMs`). */
  private async quiet(page: Page, quietMs: number, capMs: number): Promise<void> {
    await withTimeout(page.evaluate(`(${DOM_QUIET_JS})(${JSON.stringify({ quietMs, capMs })})`), capMs + 500, null);
  }

  /** Done with the working tab: closed when Argus opened it; a tab of the owner's is left open as it is. */
  async closeTab(): Promise<string> {
    const context = await this.ctx();
    this.checkHeld();
    const page = this.workingId ? await this.pageById(this.workingId) : null;
    if (!page) {
      this.workingId = null;
      return "No page of Argus's is open.";
    }
    const id = this.workingId!;
    this.workingId = null;
    if (!this.mine.has(id)) return "That's one of your tabs, so it stays open. Argus is done with it.";
    this.mine.delete(id);
    if (this.hostNow) {
      await this.closePage(page);
      return "Closed the tab.";
    }
    // The last tab: leave a blank one, so closing Argus's tab never closes the owner's whole browser.
    if (this.livePages(context).length <= 1) {
      await page.goto("about:blank").catch(() => {});
      return "Closed the page (left a blank tab, so the browser stays open).";
    }
    await page.close().catch(() => {});
    return "Closed the tab.";
  }

  /** Close a tab the owner asked to close (by ref). Never the last one. */
  async closeTabRef(which: string): Promise<string> {
    const context = await this.ctx();
    this.checkHeld();
    const { page, view } = await this.tab(which);
    if (!this.hostNow && this.livePages(context).length <= 1) throw new ToolError("That's the only tab; closing it would close Argus's Chrome.");
    // runBeforeUnload: a page with unsaved changes gets its "Leave site?" question, which stays unanswered (so it
    // stays open) rather than losing the owner's work.
    const closed = page.isClosed() ? Promise.resolve(true) : page.waitForEvent("close", { timeout: 3000 }).then(() => true, () => false);
    const sent = await this.closePage(page, { runBeforeUnload: true }).catch(() => true);
    if (!sent || !(await closed)) return `${view.ref} didn't close (it may have unsaved changes). It's still open.`;
    this.mine.delete(view.id);
    if (this.workingId === view.id) this.workingId = null;
    return `Closed ${view.ref} (${truncate(view.title || view.url, 80)}).`;
  }

  /** A whole job (browser_task) starts in this browser, or ends (null): the built-in browser shows it over the tab. */
  job(task: string | null): void {
    this.lastStep = "";
    if (this.o.ownTabs) return; // research's job isn't shown on the owner's strip
    (this.o.host?.() ?? null)?.setTask?.(task);
  }

  /** Drop the connection (the browser window itself stays as the user left it). */
  private async disconnect(): Promise<void> {
    const b = this.browser;
    this.browser = this.context = null;
    if (b) await b.close().catch(() => {}); // over CDP this disconnects; it doesn't quit the user's window
  }

  async dispose(): Promise<void> {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = null;
    await this.disconnect();
  }

  /** Quit the browser (tests). */
  async quit(): Promise<void> {
    const b = this.browser;
    if (!b) return;
    try {
      const cdp = await b.newBrowserCDPSession();
      await cdp.send("Browser.close");
    } catch {}
    await this.dispose();
  }
}

/** Why typing into this field needs the user's OK first (a sign-in code), or null. */
/** The page is at this URL (ignoring the fragment). */
function sameDoc(at: string, want: URL): boolean {
  try {
    const a = new URL(at);
    return a.origin === want.origin && a.pathname === want.pathname && a.search === want.search;
  } catch {
    return false;
  }
}

function hostOf(u: string): string {
  try {
    return new URL(u).hostname || u;
  } catch {
    return u;
  }
}

/** A URL the model gave: http(s) only; a bare "example.com" gets https. */
export function parseUrl(raw: string): URL {
  let s = String(raw ?? "").trim();
  if (!s) throw new ToolError("Which page? Give a URL.");
  if (!/^[a-z][a-z0-9+.-]*:(\/\/|[^\d])/i.test(s)) s = `https://${s}`;
  let url: URL;
  try {
    url = new URL(s);
  } catch {
    throw new ToolError(`Not a valid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new ToolError("The browser agent only opens http and https pages.");
  return url;
}
