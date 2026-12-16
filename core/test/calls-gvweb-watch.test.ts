/**
 * The Google Voice watcher (calls/gvweb/page.ts watch()) and the work that shares its window: the page is never
 * reloaded, reconnected or replaced while a call is being placed or answered, is up, or a text is being read or sent,
 * and nothing connects (or starts the browser) after dispose. A fake page and browser on a simulated clock; no
 * browser is started and the real Google Voice window is never touched.
 */
import "./virtual-time.ts";
import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { REFRESH_MS } from "../src/calls/gvweb/minder.ts";
import { GoogleVoiceWeb, OP_STUCK_MS, callsUrl } from "../src/calls/gvweb/page.ts";
import { createLogger } from "../src/util/log.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** A Google Voice tab: "ok" reads as the app with nothing ringing, "blank" as a page without the app. */
class FakePage {
  mode: "ok" | "blank" = "ok";
  ringing = false;
  /** Argus's in-page audio hooks are on this document. */
  hooked = true;
  /** A load gives a document with the hooks (Argus's init script runs on it). */
  hookOnLoad = true;
  closed = false;
  gotos: string[] = [];
  /** While set, goto waits this long (a dial or a load under way). */
  gotoMs = 0;
  constructor(private at = callsUrl()) {}
  url(): string {
    return this.at;
  }
  isClosed(): boolean {
    return this.closed;
  }
  on(): void {}
  async evaluate(js: unknown): Promise<unknown> {
    const src = String(js);
    if (src.includes("__jarvisHooked")) return this.hooked;
    if (src.includes("in-call-pickup-call")) return this.ringing ? { ringing: true, text: "(415) 555-2100" } : { ringing: false, text: "", app: this.mode === "ok" };
    return null;
  }
  async goto(u: string): Promise<null> {
    this.gotos.push(u);
    if (this.gotoMs) await sleep(this.gotoMs);
    this.at = u;
    this.hooked = this.hookOnLoad;
    return null;
  }
  async close(): Promise<void> {
    this.closed = true;
  }
  async bringToFront(): Promise<void> {}
}

function rig() {
  const gv = new GoogleVoiceWeb(createLogger("gv-watch-test"), path.join("unused", "gv.json"), 0, path.join("unused", "profile"));
  const page = new FakePage();
  const pages: FakePage[] = [page];
  const browser = { closes: 0, isConnected: () => true, close: async () => void browser.closes++ };
  const ctx = {
    newPages: 0,
    pages: () => pages.filter((p) => !p.closed),
    newPage: async () => {
      ctx.newPages++;
      const p = new FakePage("about:blank");
      pages.push(p);
      return p;
    },
  };
  const g = gv as unknown as { conn: unknown; page: unknown; open: () => Promise<unknown> };
  g.conn = { browser, ctx, port: 1 };
  g.page = page;
  let opens = 0;
  // Connecting again (after a reconnect) gets the same fake browser; never a real one.
  g.open = async () => {
    opens++;
    g.conn = { browser, ctx, port: 1 };
    return g.conn;
  };
  /** Everything the watcher did to the window: loads of the calls page, tabs closed or opened, reconnects. */
  const touched = () => ({ loads: pages.flatMap((p) => p.gotos).filter((u) => u === callsUrl()).length, closed: pages.filter((p) => p.closed).length, newPages: ctx.newPages, reconnects: browser.closes });
  /** Another tab in the same window (a restored calls tab, a texts tab, another site). */
  const tab = (url: string) => {
    const p = new FakePage(url);
    pages.push(p);
    return p;
  };
  /** Work on the window (a text being read, say) for `ms`, through the same door the real work uses. */
  const work = (ms: number) => (gv as unknown as { using(fn: () => Promise<void>): Promise<void> }).using(() => sleep(ms));
  const current = () => (gv as unknown as { page: FakePage | null }).page;
  return { gv, page, touched, tab, work, current, opens: () => opens };
}

const OTHER_CALLS_TAB = "https://voice.google.com/u/0/calls";
const TEXTS_TAB = "https://voice.google.com/u/0/messages?itemId=t.%2B14155552100";
const SIGN_IN_TAB = "https://accounts.google.com/v3/signin/identifier";

test("one Google Voice tab: a second calls tab and a texts tab nothing uses are closed; other sites are left", { timeout: 60_000 }, async () => {
  const { gv, page, tab, current } = rig();
  const restored = tab(OTHER_CALLS_TAB);
  const texts = tab(TEXTS_TAB);
  const signIn = tab(SIGN_IN_TAB);
  const stop = gv.watch({ ring: () => {} });
  try {
    await sleep(5000);
    assert.ok(restored.closed, "the restored calls tab is closed");
    assert.ok(texts.closed, "a texts tab left behind is closed");
    assert.ok(!signIn.closed, "a tab on another site is never closed");
    assert.ok(!page.closed);
    assert.equal(current(), page, "the watcher's own tab stays Argus's tab");
  } finally {
    stop();
  }
});

test("spare tabs stay while a call is up or work is under way, and go once it's over", { timeout: 60_000 }, async () => {
  const { gv, tab, work } = rig();
  const end = gv.listen(
    () => {},
    () => {},
  );
  const restored = tab(OTHER_CALLS_TAB);
  const stop = gv.watch({ ring: () => {} });
  try {
    await sleep(60_000);
    assert.ok(!restored.closed, "nothing is closed during a call");
    end();
    // A text is being read: its own tab is open, and so is the spare.
    const texts = tab(TEXTS_TAB);
    const reading = work(60_000);
    await sleep(30_000);
    assert.ok(!restored.closed && !texts.closed, "nothing is closed while a text is read");
    await reading;
    texts.closed = true; // texts.ts closes its own tab when it's done
    await sleep(5000);
    assert.ok(restored.closed, "closed once nothing uses the window");
  } finally {
    stop();
  }
});

test("spare tabs stay while a call rings and for five minutes after", { timeout: 60_000 }, async () => {
  const { gv, page, tab } = rig();
  page.ringing = true;
  const restored = tab(OTHER_CALLS_TAB);
  let rings = 0;
  const stop = gv.watch({ ring: () => void rings++ });
  try {
    await sleep(30_000);
    assert.equal(rings, 1);
    page.ringing = false;
    await sleep(4 * 60_000);
    assert.ok(!restored.closed, "not within five minutes of a ring");
    await sleep(2 * 60_000);
    assert.ok(restored.closed, "closed once it has been quiet a while");
  } finally {
    stop();
  }
});

test("without a watcher, a spare tab is closed when work on the window ends", { timeout: 60_000 }, async () => {
  const { tab, work } = rig();
  const restored = tab(OTHER_CALLS_TAB);
  await work(1000);
  await sleep(100);
  assert.ok(restored.closed);
});

test("the audio-hooks reload waits for work on the window, and the hooks are checked again afterwards", { timeout: 60_000 }, async () => {
  const { gv, page, touched, work } = rig();
  // Argus has just started: the page loaded before Argus connected, and the texts check is reading a text.
  page.hooked = false;
  const reading = work(20_000);
  const stop = gv.watch({ ring: () => {} });
  try {
    await sleep(10_000);
    assert.equal(touched().loads, 0, "never reloaded under the text being read");
    await reading;
    await sleep(5000);
    assert.equal(touched().loads, 1, "reloaded once the window was free");
    assert.ok(page.hooked);
    await sleep(30 * 60_000);
    assert.equal(touched().loads, 1, "and not again: the hooks are there");
  } finally {
    stop();
  }
});

test("a page that keeps coming back without the hooks is loaded three times, then every ten minutes", { timeout: 60_000 }, async () => {
  const { gv, page, touched } = rig();
  page.hooked = false;
  page.hookOnLoad = false;
  const stop = gv.watch({ ring: () => {} });
  try {
    await sleep(30_000);
    assert.equal(touched().loads, 3);
    await sleep(21 * 60_000);
    assert.equal(touched().loads, 5);
    page.hookOnLoad = true;
    await sleep(11 * 60_000);
    const n = touched().loads;
    await sleep(30 * 60_000);
    assert.equal(touched().loads, n, "once hooked, no more loads");
  } finally {
    stop();
  }
});

test("a fresh tab isn't opened when a working calls tab is already there: that one is used", { timeout: 60_000 }, async () => {
  const { gv, page, touched, tab, current } = rig();
  const stop = gv.watch({ ring: () => {} });
  try {
    await sleep(5000);
    page.mode = "blank";
    page.hookOnLoad = true;
    // The browser was started again by a reconnect, with its own calls tab.
    const started = tab(OTHER_CALLS_TAB);
    await sleep(5 * 60_000);
    assert.equal(current(), started, "the working tab is Argus's tab now");
    assert.equal(touched().newPages, 0, "no tab opened");
    assert.ok(page.closed, "the broken one is gone");
  } finally {
    stop();
  }
});

test("a blank page gets help, but never while a call is being placed on it", { timeout: 60_000 }, async () => {
  const { gv, page, touched } = rig();
  const stop = gv.watch({ ring: () => {} });
  try {
    await sleep(10_000);
    // The dial is under way (its page load takes two minutes here) when the page starts to read as blank.
    page.gotoMs = 120_000;
    const dial = gv.dial("+14155552100").catch(() => {});
    await sleep(1000);
    page.mode = "blank";
    const before = touched();
    await sleep(110_000);
    assert.deepEqual(touched(), before, "nothing reloads, reconnects or replaces the tab a call is being placed on");
    page.gotoMs = 0;
    await dial;
    // Once the dial is over (here it failed: the fake page has no Call button), a page still blank gets its help.
    await sleep(90_000);
    const after = touched();
    assert.ok(after.loads + after.reconnects + after.newPages > before.loads + before.reconnects + before.newPages, `help came afterwards: ${JSON.stringify(after)}`);
  } finally {
    stop();
  }
});

test("the 6-hour refresh waits while a call is up, and comes once it's over", { timeout: 60_000 }, async () => {
  const { gv, touched } = rig();
  const stop = gv.watch({ ring: () => {} });
  try {
    await sleep(REFRESH_MS - 60_000);
    assert.equal(touched().loads, 0);
    // A call (an outgoing one, so no ring held the refresh back) is up across the six-hour mark.
    const end = gv.listen(
      () => {},
      () => {},
    );
    await sleep(10 * 60_000);
    assert.equal(touched().loads, 0, "never reloaded during the call (a reload drops the call)");
    end();
    await sleep(10_000);
    assert.equal(touched().loads, 1, "refreshed once the call was over");
  } finally {
    stop();
  }
});

test("a page that hangs gets no help during a call either", { timeout: 60_000 }, async () => {
  const { gv, page, touched } = rig();
  const stop = gv.watch({ ring: () => {} });
  try {
    await sleep(5000);
    const end = gv.listen(
      () => {},
      () => {},
    );
    page.mode = "blank";
    page.evaluate = () => new Promise(() => {}); // frozen
    await sleep(10 * 60_000);
    assert.deepEqual(touched(), { loads: 0, closed: 0, newPages: 0, reconnects: 0 });
    end();
  } finally {
    stop();
  }
});

test("work on the window that has hung stops holding the watcher off after a while", { timeout: 60_000 }, async () => {
  const { gv, page, touched } = rig();
  const stop = gv.watch({ ring: () => {} });
  try {
    await sleep(5000);
    page.gotoMs = 24 * 3600_000; // a dial whose page load never comes back
    void gv.dial("+14155552100").catch(() => {});
    await sleep(1000);
    page.gotoMs = 0;
    page.mode = "blank";
    await sleep(OP_STUCK_MS - 10_000);
    const held = touched();
    assert.equal(held.loads + held.reconnects + held.newPages, 0);
    await sleep(3 * 60_000);
    const later = touched();
    assert.ok(later.loads + later.reconnects + later.newPages > 0, `the stuck page got help: ${JSON.stringify(later)}`);
  } finally {
    stop();
  }
});

test("after dispose nothing connects again (a page's help still under way can't start the browser)", async () => {
  const { gv, opens } = rig();
  await gv.dispose();
  assert.equal(await (gv as unknown as { connect(start: boolean): Promise<unknown> }).connect(true), null);
  assert.equal(await gv.readTexts("+14155552100").catch((e: Error) => e.message), "Argus's Google Voice page won't open.");
  assert.equal(opens(), 0);
});
