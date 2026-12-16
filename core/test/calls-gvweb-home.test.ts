/**
 * Where Google Voice runs (calls/gvweb/home.ts): the app's own webviews, asked for over the desktop's relay, and the
 * move there from the browser window once the owner has signed in inside the app (page.ts openForSignIn / moveIn).
 * Fake relay, pages and browsers on a simulated clock; nothing is started and the real line is never touched.
 */
import "./virtual-time.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { AppBrowserOp } from "@jarvis/protocol";
import type { BrowserContext, Page } from "playwright-core";
import { appHome, type GvHome } from "../src/calls/gvweb/home.ts";
import { GoogleVoiceWeb, callsUrl, signInUrl } from "../src/calls/gvweb/page.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const log = createLogger("gv-home-test");

/** The desktop's side: pages by id, whether the process is alive, and the sign-in window. */
function desktop() {
  const d = {
    ops: [] as string[],
    pages: [] as string[],
    next: 0,
    alive: false,
    /** The desktop lists a page whose process died: opening changes nothing until phoneQuit. */
    stale: false,
    signin: null as "open" | "done" | null,
    account: 0,
    here: true,
    available: () => d.here,
    phone: async (op: AppBrowserOp): Promise<string | null> => {
      d.ops.push(op.op);
      switch (op.op) {
        case "phoneOpen":
          if (d.signin === "open") throw new Error("Google Voice's sign-in window is open on the PC.");
          if (!d.stale && !d.pages.length) d.pages.push(`p${++d.next}`);
          if (!d.stale) d.alive = true;
          return d.pages[0] ?? "p0";
        case "phoneTab":
          d.pages.push(`p${++d.next}`);
          return `p${d.next}`;
        case "phoneClose":
          d.pages = d.pages.filter((p) => p !== op.tab);
          return null;
        case "phoneQuit":
          d.pages = [];
          d.alive = d.stale = false;
          return null;
        case "phoneSignIn":
          d.pages = [];
          d.alive = false;
          d.signin = "open";
          return null;
        case "phoneState":
          return JSON.stringify({ signin: d.signin, account: d.signin === "done" ? d.account : null });
        default:
          return null;
      }
    },
  };
  return d;
}

const ctxOf = (d: ReturnType<typeof desktop>): BrowserContext =>
  ({ pages: () => d.pages.map((id) => ({ isClosed: () => false, evaluate: async () => id }) as unknown as Page) }) as unknown as BrowserContext;

test("the app's page is opened through the desktop, and started clean once when its process had died", async () => {
  const d = desktop();
  const h = appHome(d, { live: async () => (d.alive ? 4000 : null) });
  assert.deepEqual(await h.start(callsUrl()), { port: 4000, started: true });
  assert.deepEqual(await h.start(callsUrl()), { port: 4000, started: false }, "already up: nothing asked of the desktop");
  assert.deepEqual(d.ops, ["phoneOpen"]);

  d.alive = false;
  d.stale = true;
  d.ops = [];
  assert.equal((await h.start(callsUrl())).port, 4000);
  assert.deepEqual(d.ops, ["phoneOpen", "phoneQuit", "phoneOpen"]);

  const dead = appHome(d, { live: async () => null });
  await assert.rejects(dead.start(callsUrl()), /didn't start/);
});

test("pages are made and closed by the desktop's id, and one that can't be reached isn't left open", async () => {
  const d = desktop();
  const h = appHome(d, { live: async () => 1 });
  await h.start(callsUrl());
  const page = await h.newPage(ctxOf(d), `${callsUrl()}?x`);
  assert.equal(await page.evaluate("window.__jarvisTab"), d.pages.at(-1));
  const id = d.pages.at(-1)!;
  await h.closePage(page);
  assert.ok(!d.pages.includes(id));
  await assert.rejects(h.newPage({ pages: () => [] } as unknown as BrowserContext, callsUrl()), /can't reach it/);
  assert.equal(d.ops.at(-1), "phoneClose");
  await assert.rejects(h.closePage({ evaluate: () => new Promise(() => {}) } as unknown as Page), /isn't answering/, "a hung page can't be closed by guess");
});

/** GoogleVoiceWeb with a working browser window, the app beside it, and signed-in checks answered by `signedIn`. */
function rig(o: { saved?: object; signedIn?: (where: string) => boolean } = {}) {
  const file = path.join(tempDir("jarvis-gv-home-"), "gvweb.json");
  if (o.saved) fs.writeFileSync(file, JSON.stringify(o.saved));
  const d = desktop();
  const app = appHome(d, { live: async () => (d.alive ? 4000 : null) });
  const gv = new GoogleVoiceWeb(log, file, 0, path.join("unused", "profile"), app);
  const win = { quits: 0 };
  const g = gv as unknown as { window: GvHome; home: GvHome; conn: unknown; page: unknown; account: number; sink: unknown; open(): Promise<unknown>; checkSignedIn(p: unknown): Promise<unknown>; remember(r: object): void };
  g.window = { kind: "browser", name: () => "Brave", live: async () => 1, start: async () => ({ port: 1, started: false }), newPage: async () => ({}) as Page, closePage: async () => {}, show: async () => {}, quit: async () => void win.quits++ };
  const opened: string[] = [];
  g.open = async () => {
    const where = g.home.kind;
    await g.home.start(callsUrl(g.account));
    opened.push(where);
    const page = { where, url: () => callsUrl(g.account), isClosed: () => false, on: () => {} };
    g.conn = { browser: { isConnected: () => true, close: async () => {} }, ctx: { pages: () => [page] }, port: 1 };
    return g.conn;
  };
  g.checkSignedIn = async (p) => {
    const r = { signedIn: (o.signedIn ?? (() => true))((p as { where: string }).where), account: "a@example.com", at: 1 };
    g.remember(r);
    return r;
  };
  const saved = () => JSON.parse(fs.readFileSync(file, "utf8")) as { home?: string; index?: number; signedIn: boolean };
  return { gv, g, d, win, opened, saved };
}

test("signing in inside the app moves the line there and closes the browser window", async () => {
  const r = rig({ saved: { signedIn: true, at: 1 } });
  const before = await r.gv.status();
  assert.equal(before.browser, "Brave");
  assert.equal(before.canMoveIn, true);
  assert.equal(before.inApp, undefined);

  const st = await r.gv.openForSignIn();
  assert.equal(st.signingIn, true, "returns at once, with the window open");
  assert.equal(await r.gv.ready(), null, "calls still work in the browser window meanwhile");
  assert.equal(r.win.quits, 0);
  assert.equal(r.opened.at(-1), "browser");

  r.d.signin = "done";
  r.d.account = 2;
  await sleep(5000);
  const after = await r.gv.status();
  assert.equal(after.inApp, true);
  assert.equal(after.signingIn, undefined);
  assert.equal(after.signedIn, true);
  assert.equal(r.opened.at(-1), "app");
  assert.equal(r.win.quits, 1);
  assert.deepEqual([r.saved().home, r.saved().index], ["app", 2], "remembered over a restart, with the account's place");
});

test("after a restart the line opens inside the app, on the same account", async () => {
  const r = rig({ saved: { signedIn: true, at: 1, home: "app", index: 2 } });
  assert.equal(await r.gv.ready(), null);
  assert.deepEqual(r.opened, ["app"]);
  assert.equal(r.g.account, 2);
});

test("an account without Google Voice, or a window closed early, leaves the browser window as it was", async () => {
  const r = rig({ saved: { signedIn: true, at: 1 }, signedIn: (where) => where === "browser" });
  await r.gv.openForSignIn();
  r.d.signin = "done";
  await sleep(5000);
  let st = await r.gv.status();
  assert.equal(st.inApp, undefined);
  assert.match(st.signInProblem ?? "", /account that has your Google Voice number/);
  assert.equal(st.signedIn, true);
  assert.equal(r.saved().home, undefined);
  assert.equal(r.win.quits, 0);
  assert.deepEqual(r.d.pages, [], "nothing left open in the app");

  r.d.signin = null;
  await r.gv.openForSignIn();
  r.d.signin = null;
  await sleep(5000);
  st = await r.gv.status();
  assert.equal(st.signingIn, undefined);
  assert.equal(st.signInProblem, undefined);
  assert.equal(r.win.quits, 0);
});

test("the line never moves during a call", async () => {
  const r = rig({ saved: { signedIn: true, at: 1 } });
  await r.gv.openForSignIn();
  r.g.sink = () => {};
  r.d.signin = "done";
  await sleep(60_000);
  assert.equal(r.win.quits, 0);
  assert.equal(r.g.home.kind, "browser");
  r.g.sink = null;
  await sleep(5000);
  assert.equal(r.g.home.kind, "app");
  assert.equal(r.win.quits, 1);
});

test("signing in again inside the app: the page is let go first, and the watcher doesn't call it broken", async () => {
  let ok = false;
  const r = rig({ saved: { signedIn: false, at: 1, home: "app", index: 0 }, signedIn: () => ok });
  const st = await r.gv.openForSignIn();
  assert.equal(st.signingIn, true);
  assert.equal(r.d.ops.at(-1) === "phoneSignIn" || r.d.ops.includes("phoneSignIn"), true);
  const told: (string | null)[] = [];
  const stop = r.gv.watch({ ring: () => {}, state: (p) => void told.push(p) });
  await sleep(5 * 60_000);
  assert.deepEqual(told, []);
  ok = true;
  r.d.signin = "done";
  await sleep(5000);
  stop();
  assert.equal((await r.gv.status()).signedIn, true);
  assert.equal(r.win.quits, 0, "no browser window to close");
});

test("without a desktop app the browser window is used, as before", async () => {
  const r = rig({ saved: { signedIn: false, at: 1 } });
  r.d.here = false;
  const st = await r.gv.openForSignIn();
  assert.equal(st.signingIn, undefined);
  assert.equal(st.canMoveIn, undefined);
  assert.deepEqual(r.opened, ["browser"]);
  assert.deepEqual(r.d.ops, []);
});

test("Google's sign-in lands on Google Voice", () => {
  assert.equal(new URL(signInUrl()).searchParams.get("continue"), callsUrl(0));
});
