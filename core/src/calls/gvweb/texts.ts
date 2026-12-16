/**
 * Text messages on Google Voice's web page: seeing that one came in, reading the user's conversation, sending a
 * reply. For "Answer my texts" (calls/incoming.ts, calls/scheduled.ts); the window itself is GoogleVoiceWeb's (page.ts).
 *
 * The page as seen live on 2026-11-29 (structure only; none of the owner's text was kept):
 *  • The side navigation's Messages tab, `[gv-test-id="sidenav-messages"]`, has `aria-label="Messages"`; the Calls
 *    tab beside it read "Calls: 1 unread" with a missed call, so an unread text is taken to read "Messages: 1 unread".
 *  • A conversation opens from its address, `…/messages?itemId=t.%2B14155552100` (checked: the pane came up with
 *    the header, the messages and the box), so nothing in the list of conversations is ever read or clicked, and
 *    nobody else's conversation is opened.
 *  • In the pane (`gv-thread-details`): `gv-thread-details-header` names who it's with ("(415) 555-2100" and the
 *    digits spelled out), each message is a `gv-message-item` whose `.full-container` is `incoming` or `outgoing`
 *    with its words in `gv-annotation.content`, then `textarea.message-input` and
 *    `button[aria-label="Send message"]`, which is disabled while the box is empty.
 *
 * Everything here happens in a tab of its own, opened behind the others and closed again, so the tab that answers
 * calls is never moved. The window is usually behind other windows or minimised, where a click sent through the
 * browser may never land: each step falls back to doing it inside the page.
 */
import { createHash } from "node:crypto";
import type { BrowserContext, Page } from "playwright-core";

/** One message of a conversation, oldest first. `mine`: sent from Argus's number. */
export interface TextLine {
  mine: boolean;
  text: string;
}

export function messagesUrl(origin: string, account = 0): string {
  return `${origin}/u/${account}/messages`;
}

/** What a conversation with one number (+E.164) is called in its address. */
export function threadId(number: string): string {
  if (!/^\+\d{8,15}$/.test(number)) throw new Error(`Not a +E.164 number: ${number}`);
  return `t.${number}`;
}

/** The conversation with one number, opened by its address. */
export function threadUrl(origin: string, number: string, account = 0): string {
  return `${messagesUrl(origin, account)}?itemId=${encodeURIComponent(threadId(number))}`;
}

/** The unread count on a navigation tab's label: "Messages: 2 unread" → 2, "Messages" → 0. */
export function unreadIn(label: string): number {
  const m = /(\d+)\s+unread/i.exec(label);
  return m ? Number(m[1]) : 0;
}

/** In the page: the Messages tab's label, or null while the page has no navigation (loading, signed out). */
export const MESSAGES_LABEL_JS = `(() => {
  const a = document.querySelector('[gv-test-id="sidenav-messages"]');
  return a ? a.getAttribute("aria-label") || "" : null;
})()`;

const PANE = "gv-thread-details";
const BOX = `${PANE} textarea.message-input`;
const SEND = `${PANE} button[aria-label="Send message"]`;
/** How many messages back a reading goes. */
const TAIL = 16;

const THREAD_JS = `(() => {
  const d = document.querySelector(${JSON.stringify(PANE)});
  if (!d) return null;
  const items = [...d.querySelectorAll("gv-message-item")].slice(-${TAIL}).map((e) => {
    const f = e.querySelector(".full-container");
    const way = f?.classList.contains("incoming") ? "in" : f?.classList.contains("outgoing") ? "out" : "";
    return { way, text: (e.querySelector("gv-annotation.content")?.innerText || "").trim() };
  });
  const box = document.querySelector(${JSON.stringify(BOX)});
  const send = document.querySelector(${JSON.stringify(SEND)});
  return {
    who: (d.querySelector("gv-thread-details-header")?.innerText || "").slice(0, 300),
    href: location.href,
    items,
    box: !!box,
    left: box ? box.value : "",
    canSend: !!send && !send.disabled,
  };
})()`;
/** Put the words in the box the way typing would (the page listens for "input"). */
const typeJs = (text: string) => `(() => {
  const box = document.querySelector(${JSON.stringify(BOX)});
  if (!box) return false;
  box.focus();
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value").set.call(box, ${JSON.stringify(text)});
  box.dispatchEvent(new Event("input", { bubbles: true }));
  box.dispatchEvent(new Event("change", { bubbles: true }));
  return true;
})()`;
/**
 * Let exactly one click reach Send in this tab (the tab is Argus's own and closed after the one text). A browser
 * click that timed out can still land late, after the in-page press below: seen under load, the page's handler was
 * still sending the first (box not yet cleared, button still enabled) and the text went twice.
 */
const ONE_PRESS_JS = `(() => {
  if (window.__jarvisOnePress) return true;
  window.__jarvisOnePress = true;
  let pressed = false;
  for (const type of ["pointerdown", "mousedown", "pointerup", "mouseup", "click"])
    window.addEventListener(type, (e) => {
      const send = document.querySelector(${JSON.stringify(SEND)});
      if (!send || !(e.target instanceof Node) || !send.contains(e.target)) return;
      if (type === "click" && !pressed) return void (pressed = true);
      if (!pressed) return;
      e.stopImmediatePropagation();
      e.preventDefault();
    }, true);
  return true;
})()`;
/** Press Send inside the page, only while the box still holds something (so nothing is ever sent twice). */
const PRESS_SEND_JS = `(() => {
  const box = document.querySelector(${JSON.stringify(BOX)});
  const send = document.querySelector(${JSON.stringify(SEND)});
  if (!box || !send || !box.value.trim() || send.disabled) return false;
  send.click();
  return true;
})()`;

interface ThreadView {
  who: string;
  href: string;
  items: { way: "in" | "out" | ""; text: string }[];
  box: boolean;
  left: string;
  canSend: boolean;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor(page: Page, ok: (v: ThreadView) => boolean, ms: number): Promise<ThreadView | null> {
  const until = Date.now() + ms;
  for (;;) {
    const v = (await page.evaluate(THREAD_JS).catch(() => null)) as ThreadView | null;
    if (v && ok(v)) return v;
    if (Date.now() > until) return null;
    await sleep(300);
  }
}

async function targetIdOf(ctx: BrowserContext, page: Page): Promise<string | null> {
  const s = await ctx.newCDPSession(page).catch(() => null);
  if (!s) return null;
  try {
    return ((await s.send("Target.getTargetInfo")) as { targetInfo?: { targetId?: string } }).targetInfo?.targetId ?? null;
  } catch {
    return null;
  } finally {
    await s.detach().catch(() => {});
  }
}

/** A tab opened behind the one that's showing (so the calls tab isn't hidden by it), or null when that can't be done. */
async function backgroundTab(ctx: BrowserContext, url: string): Promise<Page | null> {
  const browser = ctx.browser();
  if (!browser) return null;
  const cdp = await browser.newBrowserCDPSession().catch(() => null);
  if (!cdp) return null;
  try {
    const making = cdp.send("Target.createTarget", { url, background: true }).catch(() => null) as Promise<{ targetId?: string } | null>;
    // The page made here, by its target id: another tab attaching meanwhile (seen under load: the browser's first
    // blank tab) was taken for it, read for 20 s and then closed.
    const coming = ctx
      .waitForEvent("page", { timeout: 8000, predicate: async (pg) => (await making)?.targetId === (await targetIdOf(ctx, pg)) })
      .catch(() => null);
    const made = await making;
    if (!made?.targetId) return null;
    const page = await coming;
    // Made, but not in this context: never leave it open.
    if (!page) await cdp.send("Target.closeTarget", { targetId: made.targetId }).catch(() => {});
    return page;
  } finally {
    await cdp.detach().catch(() => {});
  }
}

/** Run `fn` on a tab of its own showing `url`, closed afterwards whatever happens. */
async function onTab<T>(ctx: BrowserContext, p: TextPage, url: string, fn: (page: Page) => Promise<T>): Promise<T> {
  if (p.tabs) {
    const page = await p.tabs.open(ctx, url);
    try {
      await page.waitForLoadState("domcontentloaded", { timeout: 30_000 }).catch(() => {});
      return await fn(page);
    } finally {
      await p.tabs.close(page).catch(() => {});
    }
  }
  let page = await backgroundTab(ctx, url);
  try {
    if (page) await page.waitForLoadState("domcontentloaded", { timeout: 30_000 }).catch(() => {});
    else {
      page = await ctx.newPage();
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    }
    return await fn(page);
  } finally {
    await page?.close().catch(() => {});
  }
}

/** The messages arrive a moment after the pane: the view once they've stopped changing (at most ~4 s). */
async function settled(page: Page, first: ThreadView): Promise<ThreadView> {
  let view = first;
  for (let same = 0, i = 0; i < 12 && same < 2; i++) {
    await sleep(350);
    const now = (await page.evaluate(THREAD_JS).catch(() => null)) as ThreadView | null;
    if (!now) continue;
    same = JSON.stringify(now.items) === JSON.stringify(view.items) ? same + 1 : 0;
    view = now;
  }
  return view;
}

/** What a conversation holds, as lines; null when a message's direction can't be told (never guessed). */
export function linesOf(items: { way: "in" | "out" | ""; text: string }[]): TextLine[] | null {
  const out: TextLine[] = [];
  for (const m of items) {
    if (!m.way) return null;
    if (m.text) out.push({ mine: m.way === "out", text: m.text });
  }
  return out;
}

/** The messages that still want an answer: the ones from them after the last one sent from here. */
export function unanswered(lines: TextLine[]): string[] {
  const last = lines.findLastIndex((l) => l.mine);
  return lines.slice(last + 1).map((l) => l.text);
}

/** A conversation's state as one short string that holds none of its words (to tell "nothing new" from "new"). */
export function signature(lines: TextLine[]): string {
  return createHash("sha256").update(JSON.stringify(lines.map((l) => [l.mine, l.text]))).digest("hex").slice(0, 32);
}

/** The pane showing is the conversation with that number: by its address, and by its header when that names a number. */
function isThread(v: ThreadView, number: string, p: TextPage): boolean {
  let item = "";
  try {
    item = new URL(v.href).searchParams.get("itemId") ?? "";
  } catch {}
  if (item !== threadId(number)) return false;
  const shown = p.numbersIn(v.who);
  // A saved contact is shown by name, with no number: the address alone then says whose it is.
  return shown.length === 0 || (shown.length === 1 && shown[0] === p.plain(number));
}

export interface TextPage {
  origin: string;
  account: number;
  /** The phone numbers written in a piece of page text (page.ts numbersIn). */
  numbersIn(text: string): string[];
  /** A number the way numbersIn gives them. */
  plain(number: string): string;
  /** How a page is opened and closed where the DevTools protocol can't (the app's own webviews, home.ts). */
  tabs?: { open(ctx: BrowserContext, url: string): Promise<Page>; close(page: Page): Promise<void> };
}

/**
 * The last messages of the conversation with `number` (+E.164), oldest first; [] when there are none yet. Opening it
 * marks it read. Throws when the conversation doesn't come up (signed out, the page changed).
 */
export async function readThread(ctx: BrowserContext, p: TextPage, number: string): Promise<TextLine[]> {
  return onTab(ctx, p, threadUrl(p.origin, number, p.account), async (page) => {
    const first = await waitFor(page, (v) => v.box, 20_000);
    if (!first) throw new Error("the conversation didn't open.");
    if (!isThread(first, number, p)) throw new Error("the conversation that opened wasn't yours.");
    const view = await settled(page, first);
    const lines = linesOf(view.items);
    if (!lines) throw new Error("the page showed a message Argus couldn't tell the sender of.");
    return lines;
  });
}

/**
 * Send one text to `number` (+E.164): opens their conversation by its address, checks the pane is theirs, puts the
 * words in the box, presses Send and waits for the message to show as sent. Throws with a plain reason. Never sends
 * twice: Send is only pressed while the box still holds the words.
 */
export async function sendText(ctx: BrowserContext, p: TextPage, number: string, text: string, opts: { sentWaitMs?: number } = {}): Promise<void> {
  const body = text.trim();
  if (!body) throw new Error("there was nothing to send.");
  await onTab(ctx, p, threadUrl(p.origin, number, p.account), async (page) => {
    const view = await waitFor(page, (v) => v.box, 20_000);
    if (!view) throw new Error("the conversation didn't open.");
    if (!isThread(view, number, p)) throw new Error("the conversation that opened wasn't yours, so nothing was sent.");
    // Wait for the messages already there: sent before they load, the new one wouldn't be the last on the page and a
    // text that went out would be reported as not sent.
    const before = JSON.stringify((await settled(page, view)).items);
    const typed = await page
      .locator(BOX)
      .fill(body, { timeout: 3000 })
      .then(
        () => true,
        () => false,
      );
    if (!typed && !(await page.evaluate(typeJs(body)).catch(() => false))) throw new Error("the message box couldn't be typed in.");
    const ready = await waitFor(page, (v) => v.canSend && v.left.trim() === body, 5000);
    if (!ready) {
      // Typed through the browser but the page never noticed: once more, from inside it.
      await page.evaluate(typeJs(body)).catch(() => false);
      if (!(await waitFor(page, (v) => v.canSend && v.left.trim() === body, 4000))) throw new Error("Google Voice didn't take the words typed into its message box.");
    }
    if (!(await page.evaluate(ONE_PRESS_JS).catch(() => false))) throw new Error("Send couldn't be pressed safely, so nothing was sent.");
    const clicked = await page
      .locator(SEND)
      .click({ timeout: 2500 })
      .then(
        () => true,
        () => false,
      );
    if (!clicked) await page.evaluate(PRESS_SEND_JS).catch(() => false);
    // Sent: the box is empty again and the conversation now ends with a message from here.
    const done = await waitFor(page, (v) => !v.left.trim() && v.items.at(-1)?.way === "out" && JSON.stringify(v.items) !== before, opts.sentWaitMs ?? 15_000);
    if (!done) throw new Error("Google Voice didn't show the message as sent.");
  });
}
