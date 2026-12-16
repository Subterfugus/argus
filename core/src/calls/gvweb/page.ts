/**
 * Google Voice on the web, driven by Argus: one long-lived connection (Playwright over the browser's local
 * debugging port, see browser.ts) to Argus's own Google Voice page, signed in to voice.google.com: a webview
 * of the app's, or a browser window (home.ts).
 *
 *  • dial: open voice.google.com/u/<account>/calls?a=nc,<number> (the account index in the URL means no
 *    account picker), then press the page's Call button after checking it shows exactly that number.
 *  • call state: the page's end-call control and the call's WebRTC connections (inpage.ts).
 *  • hang up: click the end-call control; if that fails, reload the page, which drops the call.
 *  • the other person's audio comes from the call's incoming track inside the page (inpage.ts), padded with
 *    silence by the wall clock so the conversation's clock keeps running before the call connects.
 *  • calling in (watch, answer): the page rings when someone calls the Google Voice number. Argus reads who the
 *    prompt says is calling and can press its Answer button; it never declines a call (one it doesn't answer rings
 *    on to Google's voicemail, as it would with no Argus).
 *
 * playwright-core is loaded only when a Google Voice call or check needs it.
 */
import fs from "node:fs";
import path from "node:path";
import type { Browser, BrowserContext, Page } from "playwright-core";
import type { Logger } from "../../util/log.ts";
import { CALL_SR } from "../session.ts";
import { gvProfileDir } from "./browser.ts";
import { browserHome, type AppHome, type GvHome } from "./home.ts";
import { BINDING, INPAGE_SCRIPT } from "./inpage.ts";
import { LOOK_TIMEOUT_MS, PageMinder, WATCH_NOT_ANSWERING, withTimeout, type Help, type LookOutcome } from "./minder.ts";
import { MESSAGES_LABEL_JS, readThread, sendText, unreadIn, type TextLine, type TextPage } from "./texts.ts";

export const GV_ORIGIN = "https://voice.google.com";

/** The calls page for a Google account index (0 = the first account signed in to the browser). */
export function callsUrl(account = 0): string {
  return `${GV_ORIGIN}/u/${account}/calls`;
}

/** Google Voice's "new call" link for a number in +E.164 form. */
export function dialUrl(number: string, account = 0): string {
  if (!/^\+\d{8,15}$/.test(number)) throw new Error(`Not a +E.164 number: ${number}`);
  return `${callsUrl(account)}?a=nc,${encodeURIComponent(number)}`;
}

/** Google's sign-in, landing on Google Voice afterwards (straight there when it's signed in already). */
export function signInUrl(): string {
  return `https://accounts.google.com/ServiceLogin?continue=${encodeURIComponent(callsUrl(0))}`;
}

/** Does a Call button's label (e.g. "Call + 1 4 1 5 5 5 5 2 1 0 0") name exactly this number? */
export function labelMatchesNumber(label: string, number: string): boolean {
  const want = number.replace(/\D/g, "");
  const got = label.replace(/\D/g, "");
  if (!want || !got) return false;
  if (got === want) return true;
  // A North American number may be shown without its leading 1.
  return want.length === 11 && want.startsWith("1") && got === want.slice(1);
}

/** Is this page URL Google Voice's signed-in app for that account (not a sign-in or landing page)? */
export function isSignedInUrl(url: string, account = 0): boolean {
  try {
    const u = new URL(url);
    return u.origin === GV_ORIGIN && u.pathname.startsWith(`/u/${account}/`);
  } catch {
    return false;
  }
}

/** Google Voice's Answer button on a call that's ringing in (seen live 2026-11-29; the end-call control shows too). */
const PICKUP = '[gv-test-id="in-call-pickup-call"]';
export const RING_GONE = "the ringing stopped first.";

/** What Argus's Google Voice window shows of a call ringing in. */
export interface RingState {
  ringing: boolean;
  /** The words and labels of the ringing call's panel (who is calling). */
  text: string;
  /** Google Voice's app is on the page at all (false: a blank, broken or half-loaded page). Absent: not read. */
  app?: boolean;
}

/**
 * Read the ringing call's panel, inside the page. Plain JavaScript in a string, so it doesn't depend on Argus's
 * in-page script being there (a page loaded before Argus connected doesn't have it).
 */
const RING_JS = `(() => {
  const b = document.querySelector(${JSON.stringify(PICKUP)});
  if (!b || !(b.offsetWidth || b.offsetHeight)) return { ringing: false, text: "", app: !!document.querySelector("[gv-test-id],[ng-version]") };
  let panel = b.parentElement || b;
  for (let e = b.parentElement, i = 0; e && e !== document.body && i < 12; e = e.parentElement, i++) {
    panel = e;
    if (e.querySelector('[gv-test-id="in-call-end-call"]') && /\\d{3}\\D{0,3}\\d{4}/.test(e.innerText || "")) break;
  }
  const labels = [...panel.querySelectorAll("[aria-label],[title]")].map((e) => (e.getAttribute("aria-label") || "") + " " + (e.getAttribute("title") || ""));
  return { ringing: true, text: ((panel.innerText || "") + "\\n" + labels.join("\\n")).slice(0, 3000) };
})()`;
const HOOKED_JS = "!!window.__jarvisHooked";
const HEAP_JS = "performance.memory ? Math.round(performance.memory.usedJSHeapSize / 1048576) : null";
const PRESS_PICKUP_JS = `(() => { const b = document.querySelector(${JSON.stringify(PICKUP)}); if (!b) return false; b.click(); return true; })()`;

/** A phone number as digits, a North American one without its leading 1 ("+1 (415) 555-2671" → "4155552671"). */
export function plainNumber(s: string): string {
  const d = s.replace(/\D/g, "");
  return d.length === 11 && d.startsWith("1") ? d.slice(1) : d;
}

/**
 * The ways Google Voice writes a number: the visible one ("(415) 555-2100", inside direction marks), any country's
 * with its +, and the one spelled out for screen readers in labels ("Missed call from 4 1 5 5 5 5 2 1 0 0.").
 * A +number stays on its line: spanning a line break, "+1 415-555-2100" followed by a line "(415) 555-2100" read
 * as a second, made-up number ("14155552100415"), so a ring from Your number wasn't picked up.
 */
const NUMBER_SHAPES = [
  /(?<![\d+])(?:\+?1[\s.\-]?)?\(?\d{3}\)?[\s.\-]?\d{3}[\s.\-]?\d{4}(?!\d)/g,
  /\+\d[\d \t().\-]{6,20}\d(?!\d)/g,
  /(?<!\d)(?:\+ ?)?\d(?: \d){9,14}(?! ?\d)/g,
];

/** The phone numbers written in a piece of page text, each once, as plainNumber gives them. */
export function numbersIn(text: string): string[] {
  const out = new Set<string>();
  for (const shape of NUMBER_SHAPES) {
    for (const m of text.matchAll(shape)) {
      const d = plainNumber(m[0]);
      if (d.length >= 10 && d.length <= 15) out.add(d);
    }
  }
  return [...out];
}

/** Page text with every digit hidden, for the log: how a caller was written, not who it was. */
export function shapeOf(text: string): string {
  return text.replace(/\d/g, "#").replace(/\s+/g, " ").trim().slice(0, 240);
}

/**
 * Does a ringing call's panel name this number, and only this number, as the caller? Anything else is a no: another
 * number, two numbers, or no number at all (a withheld one, or a contact shown by name only).
 */
export function ringIsFrom(text: string, number: string): boolean {
  const want = plainNumber(number);
  if (want.length < 10) return false;
  const got = numbersIn(text);
  return got.length === 1 && got[0] === want;
}

/**
 * Is this number among the ones a ringing panel names? Looser than ringIsFrom, for a call that rings in while
 * Argus is on another call (the panel may then show that call's number too): nothing is picked up on the strength
 * of it, Argus only rings the user back afterwards.
 */
export function ringNames(text: string, number: string): boolean {
  const want = plainNumber(number);
  return want.length >= 10 && numbersIn(text).includes(want);
}

/** What watch() tells its owner. */
export interface WatchHandlers {
  /** A call is ringing in and no call is up: once per ring. */
  ring(ring: RingState): void;
  /** A call is ringing in while Argus is on a call (it can't be picked up): once per ring. */
  busyRing?(ring: RingState): void;
  /**
   * Whether calls can be seen at all. A problem (the window won't open, Google Voice is signed out) is told once it
   * has lasted WATCH_PROBLEM_MS, and null once it's over.
   */
  state?(problem: string | null): void;
  /** The count of unread text messages went up (to `unread`). Never while a call is up: it's told once that's over. */
  texts?(unread: number): void;
}

/** Texts are never read or sent while a call is up (nothing but the call touches the window then). */
export const TEXTS_ON_A_CALL = "Argus is on a call.";

/** How long the window must have been unusable before watch() says so (a restart or a page load isn't a problem). */
export const WATCH_PROBLEM_MS = 90_000;
export const WATCH_NO_WINDOW = "Argus's Google Voice page won't open.";
const NOT_SIGNED_IN = "Argus isn't signed in to Google Voice.";
export const WATCH_SIGNED_OUT = "Argus isn't signed in to Google Voice. Open Argus Settings → Calls for me → Sign in to Google Voice.";

export interface PageCallState {
  endButton: boolean;
  endLabel: string;
  livePcs: number;
  pcStates: string[];
  listening: boolean;
  micMissing: boolean;
  /** The call screen's status line ("Calling…", "Elapsed time 12 seconds 00:12", "Call ended …"). */
  status?: string;
  ended?: boolean;
  answered?: boolean;
  /** Loudest level Argus's microphone (the cable) reached in the call, 0–1, and audio bytes sent. */
  micPeak?: number;
  bytesSent?: number;
}

/**
 * Line state from what the page shows. While Argus has seen the end-call control during this call, that
 * control is the truth; before it ever shows up, live WebRTC connections count as "on a call".
 */
export function lineFrom(s: PageCallState | null, sawEnd: boolean): "active" | "idle" | "unknown" {
  if (!s) return "unknown";
  if (s.ended) return "idle"; // "Call ended" shows a few seconds before the end button goes away
  if (s.endButton) return "active";
  if (!sawEnd && s.livePcs > 0) return "active";
  return "idle";
}

export interface GvStatusInfo {
  browser: string | null;
  running: boolean;
  signedIn: boolean | null;
  account?: string;
  checkedAt?: number;
  /** Google Voice runs inside the app, not in a browser window. */
  inApp?: boolean;
  /** It runs in a browser window and can move into the app (one sign-in there). */
  canMoveIn?: boolean;
  /** The app's sign-in window is open. */
  signingIn?: boolean;
  signInProblem?: string;
}

interface Remembered {
  signedIn: boolean;
  account?: string;
  at: number;
  /** "app" once the owner has signed in inside the app; from then on that's where calls happen. */
  home?: "app";
  /** The Google account's index there (voice.google.com/u/<index>/): not 0 when another account was signed in first. */
  index?: number;
}

/** How long the app's sign-in window is waited on (it stays open after that; pressing the button again goes on). */
const SIGN_IN_MS = 30 * 60_000;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Reloads in a row for a page that comes back without Argus's audio hooks, then one every HOOK_RETRY_MS. */
const HOOK_TRIES = 3;
const HOOK_RETRY_MS = 10 * 60_000;
/** A spare tab that wouldn't close is tried again after this. */
const TIDY_RETRY_MS = 5 * 60_000;

/** Work on the window that hasn't finished after this no longer keeps the watcher off the page (it has hung). */
export const OP_STUCK_MS = 3 * 60_000;

/** A tab texts.ts opened on one conversation (by its address): never Argus's main Google Voice tab. */
export function isTextsTab(url: string): boolean {
  return url.startsWith(GV_ORIGIN) && /[?&]itemId=/.test(url);
}

/** A Google Voice tab that can be Argus's main one. */
function isMainGvTab(url: string): boolean {
  return url.startsWith(GV_ORIGIN) && !isTextsTab(url);
}

export class GoogleVoiceWeb {
  private conn: { browser: Browser; ctx: BrowserContext; port: number } | null = null;
  private connecting: Promise<{ browser: Browser; ctx: BrowserContext; port: number }> | null = null;
  private page: Page | null = null;
  /** Far-end audio from the page while a call is up. */
  private sink: ((pcm: Int16Array) => void) | null = null;
  private onGone: ((why: string) => void) | null = null;
  private sawEnd = false;
  private lastState: PageCallState | null = null;
  private reported = false;
  /** Work on the window under way (placing or answering a call, a sign-in check, a text): the watcher keeps off it. */
  private ops = 0;
  private opStarted = 0;
  /** The watcher's help for the page (reload, reconnect, a fresh tab) while it runs: other work waits for it. */
  private helping: Promise<void> | null = null;
  private disposed = false;
  /** watch() loops running. */
  private watching = 0;

  /** Once per call: what the call sent (proof Argus's voice went out) for the log. */
  private report(s: PageCallState | null): void {
    if (this.reported || !s) return;
    this.reported = true;
    this.log.info("Google Voice call finished", { micPeak: Number((s.micPeak ?? 0).toFixed(3)), bytesSent: s.bytesSent ?? 0, status: s.status ?? "" });
  }

  constructor(
    private log: Logger,
    /** Where Argus remembers whether the profile was signed in (its data dir). */
    private stateFile: string,
    private account = 0,
    profileDir = gvProfileDir(),
    /** The app's own webviews, when there is a desktop app to hold them. */
    private app: AppHome | null = null,
  ) {
    this.window = browserHome(profileDir);
    const r = this.remembered();
    if (app && r?.home === "app") {
      this.inApp = true;
      if (Number.isInteger(r.index)) this.account = r.index!;
    }
  }

  private readonly window: GvHome;
  private inApp = false;
  private signingIn: Promise<void> | null = null;
  /** Why the last sign-in inside the app didn't take. */
  private signInProblem: string | null = null;

  /** Where the page is now. */
  private get home(): GvHome {
    return this.inApp && this.app ? this.app : this.window;
  }

  // ───────────── connection ─────────────

  private async connect(start: boolean): Promise<{ browser: Browser; ctx: BrowserContext; port: number } | null> {
    // After dispose (core shutting down) nothing connects again, and nothing starts the browser.
    if (this.disposed) return null;
    if (this.conn?.browser.isConnected()) return this.conn;
    if (!start && !(await this.home.live())) return null;
    this.connecting ??= this.open().finally(() => (this.connecting = null));
    return this.connecting;
  }

  private async open(): Promise<{ browser: Browser; ctx: BrowserContext; port: number }> {
    const home = this.home;
    const at = this.account;
    const { port, started } = await home.start(callsUrl(this.account));
    if (started) this.log.info(home.kind === "app" ? "opened Google Voice inside the app" : "started the Google Voice browser", home.kind === "app" ? {} : { browser: home.name() });
    const { chromium } = await import("playwright-core");
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`, { timeout: 20_000 });
    // The line moved (moveIn) while this was connecting: this is the old place.
    if (home !== this.home || at !== this.account) {
      await browser.close().catch(() => {});
      throw new Error("Google Voice was just moved. Try again.");
    }
    const ctx = browser.contexts()[0];
    if (!ctx) {
      await browser.close().catch(() => {});
      throw new Error("Google Voice has no page open.");
    }
    await ctx.grantPermissions(["microphone"], { origin: GV_ORIGIN });
    await ctx.exposeBinding(BINDING, (_src, b64: unknown) => {
      if (typeof b64 !== "string" || !this.sink) return;
      const buf = Buffer.from(b64, "base64");
      const pcm = new Int16Array(buf.byteLength >> 1);
      Buffer.from(pcm.buffer).set(buf.subarray(0, pcm.length * 2));
      this.sink(pcm);
    });
    await ctx.addInitScript(INPAGE_SCRIPT);
    if (this.disposed) {
      await browser.close().catch(() => {});
      throw new Error("Argus is shutting down.");
    }
    browser.on("disconnected", () => {
      if (this.conn?.browser !== browser) return;
      this.conn = null;
      this.page = null;
      this.log.info("Google Voice browser disconnected");
      this.onGone?.("The Google Voice page closed.");
    });
    this.conn = { browser, ctx, port };
    return this.conn;
  }

  /** Argus's Google Voice tab (a voice.google.com tab if there is one, else the first tab, else a new one). */
  private async gvPage(start: boolean): Promise<Page | null> {
    const c = await this.connect(start);
    if (!c) return null;
    if (this.page && !this.page.isClosed()) return this.page;
    const pages = c.ctx.pages();
    // Never a texts tab (texts.ts opens and closes its own on a conversation).
    this.page = pages.find((p) => isMainGvTab(p.url())) ?? pages.find((p) => !isTextsTab(p.url())) ?? (await this.home.newPage(c.ctx, callsUrl(this.account)));
    this.page.on("close", () => {
      if (this.page?.isClosed()) this.page = null;
    });
    return this.page;
  }

  /**
   * A call is up, or something is using the window (placing or answering a call, a sign-in check, a text): the
   * watcher doesn't reload, reconnect or replace the page then. Work that has hung for OP_STUCK_MS no longer counts,
   * so one stuck step can't keep the page from ever getting help.
   */
  busy(): boolean {
    return !!this.sink || (this.ops > 0 && Date.now() - this.opStarted < OP_STUCK_MS);
  }

  /** Run `fn` as work on the window: after any help under way, and with the watcher kept off the page meanwhile. */
  private async using<T>(fn: () => Promise<T>): Promise<T> {
    this.ops++;
    this.opStarted = Date.now();
    try {
      if (this.helping) await this.helping;
      return await fn();
    } finally {
      this.ops--;
      // Without a watcher (Answer when I call off) nothing else tidies the window: drop spare tabs once the work is
      // done. With one, its looks do it, and only when nothing has rung lately.
      const page = this.page;
      if (!this.ops && !this.watching && page) void this.closeSpareTabs(page).catch(() => {});
    }
  }

  /** Close the connection (the browser window stays open). Nothing connects again after this. */
  async dispose(): Promise<void> {
    this.disposed = true;
    const c = this.conn;
    this.conn = null;
    this.page = null;
    await c?.browser.close().catch(() => {});
  }

  // ───────────── sign-in ─────────────

  private remember(r: Remembered): void {
    if (this.inApp) r = { ...r, home: "app", index: this.account };
    try {
      fs.mkdirSync(path.dirname(this.stateFile), { recursive: true });
      fs.writeFileSync(this.stateFile, JSON.stringify(r));
    } catch {}
  }

  private remembered(): Remembered | null {
    try {
      return JSON.parse(fs.readFileSync(this.stateFile, "utf8")) as Remembered;
    } catch {
      return null;
    }
  }

  /** Load the calls page and see whether Google Voice is signed in there. */
  private async checkSignedIn(page: Page): Promise<Remembered> {
    if (!isSignedInUrl(page.url(), this.account) || !/\/calls/.test(page.url()))
      await page.goto(callsUrl(this.account), { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
    let ok = false;
    const until = Date.now() + 15_000;
    while (Date.now() < until) {
      if (!isSignedInUrl(page.url(), this.account) && Date.now() > until - 12_000) break;
      if (await page.getByPlaceholder("Enter a name or number").first().isVisible().catch(() => false)) {
        ok = true;
        break;
      }
      await sleep(400);
    }
    let account: string | undefined;
    if (ok) {
      const label = await page
        .locator('[aria-label^="Google Account"]')
        .first()
        .getAttribute("aria-label", { timeout: 2000 })
        .catch(() => null);
      account = label?.match(/\(([^)]+@[^)]+)\)/)?.[1];
    }
    const r: Remembered = { signedIn: ok, account, at: Date.now() };
    this.remember(r);
    return r;
  }

  /** What Settings shows. Checks the page only if Argus's Google Voice page is already open. */
  async status(): Promise<GvStatusInfo> {
    const home = this.home;
    const name = home.name();
    const signingIn = !!this.signingIn;
    // The app's line is closed while the owner signs in there: nothing to look at.
    const port = signingIn && this.inApp ? null : await home.live();
    let r = this.remembered();
    // Never navigate the page while a call is up.
    if (name && port && !this.sink) {
      try {
        r = (await this.using(async () => {
          const page = this.sink ? null : await this.gvPage(false);
          return page ? this.checkSignedIn(page) : null;
        })) ?? r;
      } catch (e) {
        this.log.debug("Google Voice status check failed", { err: String(e) });
      }
    }
    return this.info(!!port, r);
  }

  private info(running: boolean, r: Remembered | null): GvStatusInfo {
    const canHold = !this.inApp && !!this.app?.available();
    return {
      // The app can hold it, so a missing Brave or Chrome isn't a problem.
      browser: this.window.name() && !this.inApp ? this.window.name() : this.inApp || canHold ? "Argus" : null,
      running,
      signedIn: r ? r.signedIn : null,
      account: r?.account,
      checkedAt: r?.at,
      ...(this.inApp ? { inApp: true } : {}),
      ...(canHold ? { canMoveIn: true } : {}),
      ...(this.signingIn ? { signingIn: true } : {}),
      ...(this.signInProblem ? { signInProblem: this.signInProblem } : {}),
    };
  }

  /**
   * Settings → "Sign in to Google Voice" / "Open Google Voice". Signed in inside the app: its page is shown. Else, with
   * the app there to hold it, the app's sign-in window opens and this returns at once (`signingIn`): the owner signs in
   * by hand, with nothing of Argus's attached to that page, and the line moves there once Google Voice is signed in.
   * Calls go on working where they were meanwhile. Without the app: the browser window, as before.
   */
  async openForSignIn(): Promise<GvStatusInfo> {
    const app = this.app;
    if (this.signingIn && app) {
      await app.front();
      return this.info(true, this.remembered());
    }
    if (app && !this.inApp && app.available()) {
      await this.startSignIn(app);
      return this.info(true, this.remembered());
    }
    if (this.sink) throw new Error("Argus is on a call. Try again when it's over.");
    const r = await this.using(async () => {
      const page = await this.gvPage(true);
      if (!page) throw new Error(WATCH_NO_WINDOW);
      // Looked at before it's shown: signed out, the app's sign-in window opens instead.
      if (this.inApp) return this.checkSignedIn(page);
      await this.home.show(page);
      if (!page.url().startsWith(GV_ORIGIN)) await page.goto(callsUrl(this.account), { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
      return this.checkSignedIn(page);
    });
    if (this.inApp && app) {
      if (r.signedIn) await app.front();
      else await this.startSignIn(app);
    }
    return this.info(true, r);
  }

  /** Open the app's sign-in window and wait for it in the background. */
  private async startSignIn(app: AppHome): Promise<void> {
    // Signing in again inside the app closes the line's page first: the connection to it goes before that.
    if (this.inApp) {
      if (this.busy()) throw new Error("Argus is using Google Voice. Try again in a moment.");
      await this.letGo();
    }
    this.signInProblem = null;
    await app.signIn(signInUrl());
    this.log.info("opened Google Voice's sign-in inside the app");
    this.signingIn = this.waitSignIn(app)
      .catch((e) => this.log.warn("signing in to Google Voice inside the app failed", { err: e instanceof Error ? e.message : String(e) }))
      .finally(() => (this.signingIn = null));
  }

  private async waitSignIn(app: AppHome): Promise<void> {
    const until = Date.now() + SIGN_IN_MS;
    while (!this.disposed && Date.now() < until) {
      await sleep(1500);
      const s = await app.state().catch(() => null);
      if (!s || s.signin === "open") continue;
      if (s.signin === "done") return this.moveIn(app, s.account ?? 0);
      this.log.info("the Google Voice sign-in window was closed before signing in");
      return;
    }
  }

  /** The owner signed in inside the app: check Google Voice really is there, then move the line and close the browser window. */
  private async moveIn(app: AppHome, index: number): Promise<void> {
    while (this.busy() && !this.disposed) await sleep(1000);
    if (this.disposed) return;
    const before = { inApp: this.inApp, account: this.account, remembered: this.remembered() };
    let ok = false;
    this.ops++;
    this.opStarted = Date.now();
    try {
      // Where the line is changes first, so anything connecting meanwhile goes to the new place (open() checks).
      this.inApp = true;
      this.account = index;
      await this.letGo();
      const page = await this.gvPage(true);
      ok = !!page && (await this.checkSignedIn(page)).signedIn;
    } finally {
      if (!ok && !before.inApp) {
        // Not this time: back to the window that works.
        this.inApp = false;
        this.account = before.account;
        await this.letGo();
        if (before.remembered) this.remember(before.remembered);
        await app.quit().catch(() => {});
      }
      this.ops--;
    }
    if (!ok) {
      this.signInProblem = "Google Voice didn't come up for that Google account. Sign in with the account that has your Google Voice number.";
      this.log.warn("Google Voice isn't set up for the account signed in inside the app", { index });
      return;
    }
    this.log.info("Google Voice runs inside the app now", { index });
    if (!before.inApp) await this.window.quit().catch((e) => this.log.warn("the old Google Voice window didn't close", { err: e instanceof Error ? e.message : String(e) }));
  }

  /** Drop the connection to the page (the page stays). Nothing must be using it. */
  private async letGo(): Promise<void> {
    const c = this.conn;
    this.conn = null;
    this.page = null;
    await withTimeout(c?.browser.close() ?? Promise.resolve(), 10_000).catch(() => {});
  }

  /** Before a call: the page is open (started if needed) and signed in. Returns a readable problem or null. */
  async ready(): Promise<string | null> {
    if (!this.home.name()) return "Google Voice isn't set up on this PC yet. Open Argus Settings → Calls for me → Sign in to Google Voice, then try again.";
    try {
      const r = await this.using(async () => {
        const page = await this.gvPage(true);
        return page ? this.checkSignedIn(page) : null;
      });
      if (!r) return WATCH_NO_WINDOW;
      if (!r.signedIn) return `${NOT_SIGNED_IN} Open Argus Settings → Calls for me → Sign in to Google Voice, sign in once, then try again.`;
      return null;
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  // ───────────── the call ─────────────

  private async callState(page: Page): Promise<PageCallState | null> {
    return page.evaluate(() => (globalThis as unknown as { __jarvisCall?: () => PageCallState }).__jarvisCall?.() ?? null).catch(() => null);
  }

  private async waitCall(page: Page, ms: number): Promise<PageCallState | null> {
    const until = Date.now() + ms;
    while (Date.now() < until) {
      const s = await this.callState(page);
      if (s?.micMissing) throw new Error("Google Voice couldn't use VB-CABLE as its microphone (CABLE Output wasn't found). Is VB-Audio Virtual Cable installed?");
      if (s && (s.endButton || s.livePcs > 0)) return s;
      await sleep(250);
    }
    return null;
  }

  /**
   * Start feeding the other person's audio (16 kHz mono) to `onFar`, silence included, and report the window
   * going away to `onLost`. Returns a stop function.
   */
  listen(onFar: (pcm: Int16Array) => void, onLost: (why: string) => void): () => void {
    const t0 = Date.now();
    let fed = 0;
    let lastReal = 0;
    this.sink = (pcm) => {
      lastReal = Date.now();
      fed += pcm.length;
      onFar(pcm);
    };
    this.onGone = onLost;
    // Before the call connects (and if the page stalls), keep the clock running with silence.
    const timer = setInterval(() => {
      if (Date.now() - lastReal < 300) return;
      const due = Math.floor(((Date.now() - t0) * CALL_SR) / 1000);
      const gap = due - fed;
      if (gap < 320) return;
      const n = Math.min(gap, CALL_SR); // never more than a second at once
      fed += n;
      onFar(new Int16Array(n));
    }, 100);
    return () => {
      clearInterval(timer);
      this.sink = null;
      this.onGone = null;
    };
  }

  /** Place the call. Resolves once Google Voice shows a call in progress. */
  dial(number: string): Promise<void> {
    return this.using(() => this.dialNow(number));
  }

  private async dialNow(number: string): Promise<void> {
    const page = await this.gvPage(true);
    if (!page) throw new Error(WATCH_NO_WINDOW);
    this.sawEnd = false;
    this.lastState = null;
    this.reported = false;
    await page.goto(dialUrl(number, this.account), { waitUntil: "domcontentloaded", timeout: 30_000 });
    if (!isSignedInUrl(page.url(), this.account)) throw new Error("Argus isn't signed in to Google Voice. Open Argus Settings → Calls for me → Sign in to Google Voice.");
    // The link opens Google Voice's own "Call (415) 555-0123?" dialog; it never dials by itself.
    const confirm = page.locator('[gv-test-id="dialog-confirm-button"]').first();
    const shown = await confirm.waitFor({ state: "visible", timeout: 12_000 }).then(
      () => true,
      () => false,
    );
    if (shown) {
      const text = await confirm.evaluate((e) => ((e.closest('[role=dialog],mat-dialog-container,.cdk-overlay-pane') ?? e) as { innerText?: string }).innerText ?? "").catch(() => "");
      if (!labelMatchesNumber(text, number)) {
        await page.locator('[gv-test-id="dialog-cancel-button"]').first().click({ timeout: 3000 }).catch(() => {});
        throw new Error(`Google Voice asked to call a different number ("${text.split(/\r?\n/)[0]?.trim()}"), so Argus didn't place the call.`);
      }
      await confirm.click({ timeout: 10_000 });
    } else {
      // No dialog: type the number and press Call once the button names exactly that number.
      const box = page.getByPlaceholder("Enter a name or number").first();
      await box.click({ timeout: 10_000 });
      await box.fill(number);
      const btn = page.locator('[gv-test-id="new-call-button"]').first();
      let label = "";
      const until = Date.now() + 8000;
      while (Date.now() < until) {
        label = (await btn.getAttribute("aria-label").catch(() => null)) ?? "";
        if (labelMatchesNumber(label, number)) break;
        await sleep(250);
      }
      if (!labelMatchesNumber(label, number)) throw new Error(`Google Voice offered to call a different number ("${label.trim()}"), so Argus didn't place the call.`);
      await btn.click({ timeout: 10_000 });
    }
    const s = await this.waitCall(page, 15_000);
    if (!s) throw new Error("Google Voice didn't start the call.");
    if (s.endButton) this.sawEnd = true;
    this.log.info("Google Voice call started", { end: s.endLabel, pcs: s.pcStates.join(",") });
  }

  /** Google Voice showed the call as picked up ("Elapsed time …") at the last lineStatus(). */
  answered(): boolean {
    return !!this.lastState?.answered;
  }

  async lineStatus(): Promise<"active" | "idle" | "unknown"> {
    const page = this.page && !this.page.isClosed() ? this.page : null;
    if (!page || !this.conn) return "unknown";
    const s = await this.callState(page);
    if (s?.endButton) this.sawEnd = true;
    if (s) this.lastState = s;
    const line = lineFrom(s, this.sawEnd);
    if (line === "idle") this.report(this.lastState);
    return line;
  }

  /** Phone-menu keys out of band on the live call (RFC 4733). False when the call doesn't offer it. */
  async dtmf(keys: string): Promise<boolean> {
    const page = this.page && !this.page.isClosed() ? this.page : null;
    if (!page || !this.conn) return false;
    const ok = await page.evaluate((k) => (globalThis as unknown as { __jarvisDtmf?: (k: string) => boolean }).__jarvisDtmf?.(k) ?? false, keys).catch(() => false);
    this.log.info("Google Voice keys", { keys: keys.length, outOfBand: ok });
    return ok;
  }

  // ───────────── calls coming in ─────────────

  private async ring(page: Page): Promise<RingState | null> {
    return page.evaluate(RING_JS).then(
      (r) => r as RingState,
      () => null,
    );
  }

  /**
   * Watch Argus's Google Voice window for a call ringing in (Settings → Calls for me → Answer when I call) and tell
   * `on.ring` once per ring. This keeps the window open: it's started when it isn't running and looked at every two
   * seconds. While a call is up only the ringing panel is read (`on.busyRing`). `on.state` hears when calls can't be
   * seen at all (the window won't open, Google Voice signed out) and when they can again. Returns the stop function.
   */
  watch(on: WatchHandlers): () => void {
    let stopped = false;
    let ringing = false;
    let failures = 0;
    let notBefore = 0;
    let hooked: Page | null = null;
    let hookFor: Page | null = null;
    let hookTries = 0;
    let lastHookTry = 0;
    let nextTidy = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    // A problem is told once it has lasted, and "fine again" only after one was told.
    let badSince = 0;
    let told: string | null = null;
    let nextVisit = 0;
    let unread = 0;
    // Each look has a number: one that hung and was given up on must not act when it finally comes back.
    let current = 0;
    const minder = new PageMinder();
    const startedAt = Date.now();
    const health = (problem: string | null): void => {
      if (!problem) {
        badSince = 0;
        if (told) {
          told = null;
          on.state?.(null);
        }
        return;
      }
      badSince ||= Date.now();
      if (told !== problem && Date.now() - badSince >= WATCH_PROBLEM_MS) {
        told = problem;
        on.state?.(problem);
      }
    };
    /** Load the calls page again. False when it wasn't tried (something is using the window). */
    const reload = async (page: Page): Promise<boolean> => {
      // Never while a call is being placed or answered, or is up, or a text is being read or sent: checked here, at
      // the last moment, since a look's earlier awaits may have let one start.
      if (stopped || this.busy()) return false;
      // Inside a look: done well before the look itself would count as hung.
      await withTimeout(page.goto(callsUrl(this.account), { waitUntil: "domcontentloaded", timeout: 20_000 }), 22_000).catch(() => {});
      return true;
    };
    const look = async (n: number): Promise<LookOutcome> => {
      const live = () => !stopped && n === current;
      if (this.sink) {
        // On a call: nothing is touched, but a call ringing in meanwhile is noticed (to ring the user back).
        const page = this.page;
        if (!on.busyRing || !page || page.isClosed()) return "skip";
        const r = await this.ring(page);
        if (!r || !this.sink || !live()) return "skip";
        if (r.ringing && !ringing) on.busyRing(r);
        ringing = r.ringing;
        return "skip";
      }
      // The app's page is closed while the owner signs in there again.
      if (this.signingIn && this.inApp) return "skip";
      if (Date.now() < notBefore) {
        if (failures) health(WATCH_NO_WINDOW);
        return "skip";
      }
      let page: Page | null;
      try {
        page = await this.gvPage(true);
        if (failures) this.log.info("watching for calls: the Google Voice window is open again", { after: failures });
        failures = 0;
      } catch (e) {
        // No browser, or it wouldn't start: try again later, less and less often.
        failures++;
        notBefore = Date.now() + Math.min(10 * 60_000, 15_000 * 2 ** Math.min(failures, 6));
        if (failures === 1 || failures % 10 === 0) this.log.warn("can't watch for calls: the Google Voice window didn't open", { tries: failures, err: e instanceof Error ? e.message : String(e) });
        health(WATCH_NO_WINDOW);
        return "skip";
      }
      if (!page || !live() || this.sink) return "skip";
      const r = await this.ring(page);
      if (!live() || this.sink) return "skip";
      if (r?.ringing) {
        health(null);
        if (ringing) return "ringing";
        ringing = true;
        this.log.info("a call is ringing in Google Voice");
        on.ring(r);
        return "ringing";
      }
      ringing = false;
      // A sign-in or landing page never rings. Google signs a profile out now and then; nothing else would say so.
      if (!isSignedInUrl(page.url(), this.account)) {
        health(WATCH_SIGNED_OUT);
        // The tab may only have wandered off (or the user has just signed in again): try the calls page now and then.
        if (Date.now() >= nextVisit) {
          nextVisit = Date.now() + 5 * 60_000;
          if (told !== WATCH_SIGNED_OUT) this.log.info("watching for calls: the Google Voice tab isn't on a signed-in page; going back to the calls page");
          await reload(page);
        }
        return "skip";
      }
      // The page didn't answer (a crashed or loading tab), or Google Voice's app isn't on it.
      if (!r || r.app === false) return "blank";
      if (minder.badFor() === 0) health(null);
      if (on.texts) {
        const label = (await page.evaluate(MESSAGES_LABEL_JS).catch(() => null)) as string | null;
        if (!live()) return "ok";
        if (label !== null) {
          const n = unreadIn(label);
          if (n > unread) on.texts(n);
          unread = n;
        }
      }
      // Argus keeps one Google Voice tab: a second one (Brave restoring its last session beside the tab Argus
      // started it with, or a tab left from a replace) rings too, and costs a renderer of its own (~250 MB).
      if (!ringing && minder.ringQuiet() && Date.now() >= nextTidy) {
        if (!(await this.closeSpareTabs(page))) nextTidy = Date.now() + TIDY_RETRY_MS;
        if (!live() || this.sink) return "skip";
      }
      // A page that loaded before Argus connected has no audio hooks, and a call answered on it would be silent:
      // load it again while nothing is ringing, and look again afterwards. Until 2026-12-08 the page was marked
      // hooked as soon as the reload was asked for; at every start the texts check (3 s in) was using the window, so
      // the reload was skipped and calls answered in the next six hours (until the refresh) would have been silent.
      if (hooked !== page) {
        const has = await page.evaluate(HOOKED_JS).catch(() => null);
        if (has === null || !live()) return "ok";
        if (hookFor !== page) {
          hookFor = page;
          hookTries = 0;
        }
        if (has) {
          hooked = page;
          if (hookTries > 1) this.log.info("the Google Voice page has its audio hooks", { loads: hookTries });
          return "ok";
        }
        if (hookTries >= HOOK_TRIES && Date.now() - lastHookTry < HOOK_RETRY_MS) return "ok";
        // Something is using the window (a text being read): the next look tries again.
        if (this.busy()) return "ok";
        if (hookTries) this.log.warn("the Google Voice page still has no audio hooks after a reload: loading it again", { loads: hookTries + 1 });
        else this.log.info("reloading the Google Voice page so a call can be answered on it");
        if (!(await reload(page))) return "ok";
        hookTries++;
        lastHookTry = Date.now();
        minder.loaded();
        return "ok";
      }
      if (minder.refreshDue() && !this.busy()) {
        // The page's JavaScript heap before the refresh, for the log: how much a page open for hours grows.
        const heap = (await withTimeout(page.evaluate(HEAP_JS), 5000).catch(() => null)) as number | null;
        if (!live() || this.busy()) return "ok";
        const c = minder.loaded();
        this.log.info("watching for calls: refreshing the Google Voice page (it's been open a while)", { hours: Math.round((Date.now() - startedAt) / 3600_000), ...c, ...(typeof heap === "number" ? { heapMB: heap } : {}) });
        await reload(page);
      }
      return "ok";
    };
    /** The page needs help: reload it, connect to the browser again, or put a fresh tab in its place. */
    const help = async (what: Help, why: LookOutcome): Promise<void> => {
      if (this.busy()) return;
      const forS = Math.round(minder.badFor() / 1000);
      this.log.warn("watching for calls: the Google Voice page isn't answering", { why, forS, doing: what });
      hooked = null;
      if (what === "reconnect") return this.dropConnection();
      const page = this.page && !this.page.isClosed() ? this.page : null;
      if (what === "reload" && page) return void (await reload(page));
      await this.replacePage(page);
    };
    const loop = (): void => {
      if (stopped) return;
      const n = ++current;
      let hung: ReturnType<typeof setTimeout> | null = null;
      const gaveUp = new Promise<LookOutcome>((r) => {
        hung = setTimeout(() => r("stalled"), LOOK_TIMEOUT_MS);
        hung.unref?.();
      });
      void Promise.race([
        look(n).catch((e) => {
          this.log.debug("watching for calls failed", { err: String(e) });
          return "skip" as const;
        }),
        gaveUp,
      ])
        .then(async (o) => {
          if (hung) clearTimeout(hung);
          // A call, or other work on the window: what the page looked like meanwhile isn't the page's fault.
          if (stopped || this.busy()) return;
          const what = minder.saw(o);
          if (o === "blank" || o === "stalled") health(WATCH_NOT_ANSWERING);
          if (!what) return;
          const h = withTimeout(help(what, o), LOOK_TIMEOUT_MS).catch((e) => this.log.warn("watching for calls: helping the page failed", { err: e instanceof Error ? e.message : String(e) }));
          this.helping = h;
          await h;
          if (this.helping === h) this.helping = null;
        })
        .finally(() => {
          if (stopped) return;
          timer = setTimeout(loop, 2000);
          timer.unref?.();
        });
    };
    this.watching++;
    loop();
    return () => {
      if (!stopped) this.watching--;
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }

  /** Let go of the browser connection (the window stays); the next look connects again. Never during a call. */
  private async dropConnection(): Promise<void> {
    if (!this.busy()) await this.letGo();
  }

  /**
   * Close every Google Voice tab but `keep` (Argus's own, which the watcher has just read as working): a restored
   * or left-over calls tab, or a texts tab nothing is using. Only while nothing uses the window (no call, no work:
   * stricter than busy(), which lets go of work that has hung, since that work may still hold its texts tab), and
   * re-checked before each close. Tabs on other sites are left alone (the user may be signing in there). Returns
   * false when a tab wouldn't close.
   */
  private async closeSpareTabs(keep: Page): Promise<boolean> {
    const free = () => !this.disposed && !this.sink && this.ops === 0 && this.page === keep && !keep.isClosed();
    const c = this.conn;
    if (!c || !free()) return true;
    const spare = c.ctx.pages().filter((p) => p !== keep && !p.isClosed() && p.url().startsWith(GV_ORIGIN));
    let closed = 0;
    for (const p of spare) {
      if (!free()) break;
      const ok = await withTimeout(this.home.closePage(p), 10_000).then(
        () => true,
        () => false,
      );
      if (!ok) {
        this.log.warn("an extra Google Voice tab wouldn't close", { closed });
        return false;
      }
      closed++;
    }
    if (closed) this.log.info("closed extra Google Voice tabs", { closed, kept: 1 });
    return true;
  }

  /** Does this tab show Google Voice's app (read like a watcher's look, but never waited on long)? */
  private async showsApp(p: Page): Promise<boolean> {
    if (p.isClosed() || !isSignedInUrl(p.url(), this.account) || isTextsTab(p.url())) return false;
    const r = (await withTimeout(p.evaluate(RING_JS), 5000).catch(() => null)) as RingState | null;
    return r?.app === true;
  }

  /** Close Argus's Google Voice tab (if it's still there) and open the calls page in a new one. Never during a call. */
  private async replacePage(old: Page | null): Promise<void> {
    // Each await below may let a call or a text start, which then has the window (and this.page) to itself.
    if (this.busy()) return;
    this.page = null;
    if (old) {
      const gone = await withTimeout(this.home.closePage(old), 10_000).then(
        () => true,
        () => false,
      );
      // The app's page can't say which it is when it has hung: start its whole line again.
      if (!gone && this.inApp && !this.busy()) {
        await this.letGo();
        await this.home.quit().catch(() => {});
      }
    }
    const c = await this.connect(true);
    if (!c || this.busy()) return;
    // A calls tab that works already (the browser was started just now with one, or another tab was open): use it
    // rather than open one more; the watcher closes the rest once nothing is using the window.
    for (const p of c.ctx.pages()) {
      if (p === old || !isMainGvTab(p.url()) || !(await this.showsApp(p))) continue;
      if (this.busy() || this.page) return;
      this.page = p;
      p.on("close", () => {
        if (this.page?.isClosed()) this.page = null;
      });
      return;
    }
    if (this.busy() || this.page) return;
    // Old tabs that wouldn't close: use one of them rather than opening tab after tab (never a texts tab).
    const stuck = c.ctx.pages().filter((p) => isMainGvTab(p.url()));
    if (stuck.length >= 3) {
      this.page = stuck[stuck.length - 1]!;
      return;
    }
    const page = await this.home.newPage(c.ctx, callsUrl(this.account));
    if (this.busy() || this.page) {
      await this.home.closePage(page).catch(() => {});
      return;
    }
    this.page = page;
    page.on("close", () => {
      if (this.page?.isClosed()) this.page = null;
    });
  }

  // ───────────── texts ─────────────

  private textPage(): TextPage {
    const home = this.home;
    return {
      origin: GV_ORIGIN,
      account: this.account,
      numbersIn,
      plain: plainNumber,
      ...(home.kind === "app" ? { tabs: { open: (ctx: BrowserContext, url: string) => home.newPage(ctx, url), close: (p: Page) => home.closePage(p) } } : {}),
    };
  }

  /** The last messages of the text conversation with `number` (+E.164), in a tab of its own. Marks it read. */
  async readTexts(number: string): Promise<TextLine[]> {
    if (this.sink) throw new Error(TEXTS_ON_A_CALL);
    return this.using(async () => {
      const c = await this.connect(true);
      if (!c) throw new Error(WATCH_NO_WINDOW);
      return readThread(c.ctx, this.textPage(), number);
    });
  }

  /** Send one text to `number` (+E.164) from Argus's Google Voice number, in a tab of its own. */
  async sendText(number: string, text: string): Promise<void> {
    if (this.sink) throw new Error(TEXTS_ON_A_CALL);
    await this.using(async () => {
      const c = await this.connect(true);
      if (!c) throw new Error(WATCH_NO_WINDOW);
      await sendText(c.ctx, this.textPage(), number, text);
    });
    this.log.info("sent a text from Google Voice", { chars: text.length });
  }

  /**
   * Pick up the call that's ringing in, if `number` is still the one caller its panel names. Resolves once Google
   * Voice shows the call up; throws (and presses nothing) when the ring is gone or the caller isn't that number.
   */
  answer(number: string): Promise<void> {
    return this.using(() => this.answerNow(number));
  }

  private async answerNow(number: string): Promise<void> {
    const page = this.page && !this.page.isClosed() ? this.page : null;
    if (!page || !this.conn) throw new Error("Argus's Google Voice page closed.");
    this.sawEnd = false;
    this.lastState = null;
    this.reported = false;
    const ring = await this.ring(page);
    if (!ring?.ringing) throw new Error(RING_GONE);
    if (!ringIsFrom(ring.text, number)) throw new Error("the call ringing by then wasn't from your number.");
    this.log.info("answering the call ringing in Google Voice");
    // A minimised window isn't drawn, and a click sent through the browser never lands on it: press the button
    // inside the page then.
    const pressed = await page
      .locator(PICKUP)
      .first()
      .click({ timeout: 2500 })
      .then(
        () => true,
        () => false,
      );
    if (!pressed) {
      this.log.info("the Answer button couldn't be clicked from outside the page: pressing it inside");
      if (!(await page.evaluate(PRESS_PICKUP_JS).catch(() => false))) throw new Error(RING_GONE);
    }
    const until = Date.now() + 12_000;
    while (Date.now() < until) {
      const [r, s] = [await this.ring(page), await this.callState(page)];
      if (s?.micMissing) throw new Error("Google Voice couldn't use VB-CABLE as its microphone (CABLE Output wasn't found). Is VB-Audio Virtual Cable installed?");
      if (r && !r.ringing && s) {
        if (s.endButton || s.livePcs > 0) {
          if (s.endButton) this.sawEnd = true;
          this.log.info("Google Voice call answered", { end: s.endLabel, pcs: s.pcStates.join(","), status: s.status ?? "" });
          return;
        }
        throw new Error(RING_GONE); // they hung up as Argus answered
      }
      await sleep(250);
    }
    // Answer was pressed but no call showed: never leave them on a line nobody is on.
    await this.hangup().catch(() => {});
    throw new Error("Google Voice didn't connect the call.");
  }

  /** Hang up: the end-call control, or reload the page (which drops the call) if that doesn't work. */
  async hangup(): Promise<void> {
    const page = this.page && !this.page.isClosed() ? this.page : null;
    if (!page) return;
    const s = await this.callState(page);
    this.report(s ?? this.lastState);
    if (s && (s.ended || (!s.endButton && (s.livePcs === 0 || this.sawEnd)))) return; // no call showing
    if (s?.endButton) {
      await page.locator('[data-jarvis-end="1"]').first().click({ timeout: 5000 }).catch(() => {});
      const until = Date.now() + 5000;
      while (Date.now() < until) {
        await sleep(250);
        const now = await this.callState(page);
        if (now && (now.ended || (!now.endButton && now.livePcs === 0))) return;
        if (now && !now.endButton && this.sawEnd) return;
      }
    }
    this.log.warn("Google Voice end-call button didn't end the call; reloading the page");
    await page.goto(callsUrl(this.account), { waitUntil: "domcontentloaded", timeout: 20_000 });
  }
}
