/**
 * Where Argus's Google Voice page lives.
 *
 *  - In the app (1.19.2, desktop/src-tauri/src/phone.rs): webviews of Argus's own, muted and out of sight, on their
 *    own profile (%LOCALAPPDATA%\Argus Phone). The desktop makes and closes them, asked over the built-in browser's
 *    relay ("phone..." ops): WebView2 can't do either over the DevTools protocol.
 *  - In a browser window (browser.ts): Brave or Chrome on %LOCALAPPDATA%\Argus\voice-browser, how it was before.
 *    Still used until the owner has signed in inside the app, and when there's no desktop app to hold a webview.
 *
 * page.ts drives either the same way, over the debugging port.
 */
import fs from "node:fs";
import path from "node:path";
import type { BrowserContext, Page } from "playwright-core";
import type { AppBrowserOp } from "@jarvis/protocol";
import { localAppData, namedDir } from "../../util/appdirs.ts";
import { closeBrowser, ensureBrowser, findBrowser, gvProfileDir, livePort } from "./browser.ts";

export interface GvHome {
  readonly kind: "app" | "browser";
  /** What it's called in Settings and the log; null when there is none (no Brave or Chrome installed). */
  name(): string | null;
  /** Its DevTools port when it's running. */
  live(): Promise<number | null>;
  /** Running (started if needed) with a page on `url`. */
  start(url: string): Promise<{ port: number; started: boolean }>;
  newPage(ctx: BrowserContext, url: string): Promise<Page>;
  closePage(page: Page): Promise<void>;
  /** Put the page where the owner can see it. */
  show(page: Page): Promise<void>;
  /** Close it altogether (never during a call). */
  quit(): Promise<void>;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export function browserHome(profileDir = gvProfileDir()): GvHome {
  return {
    kind: "browser",
    name: () => findBrowser()?.name ?? null,
    live: () => livePort(profileDir),
    start: async (url) => {
      const { port, started } = await ensureBrowser(url, profileDir);
      return { port, started };
    },
    newPage: async (ctx, url) => {
      const page = await ctx.newPage();
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => {});
      return page;
    },
    closePage: (page) => page.close({ runBeforeUnload: false }),
    show: (page) => page.bringToFront().catch(() => {}),
    quit: () => closeBrowser(profileDir),
  };
}

/** %LOCALAPPDATA%\Argus Phone, or "Jarvis Phone" on a PC that had it before 1.20 (phone.rs `profile_dir`, the same rule);
 *  WebView2 keeps its Chromium profile, port file included, in EBWebView. */
export function phoneProfileDir(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = fs.existsSync): string {
  return path.join(namedDir(localAppData(env), " Phone", exists), "EBWebView");
}

export interface PhoneState {
  signin: "open" | "done" | null;
  account: number | null;
}

/** The desktop's side of it: InAppBrowser's relay, and whether a desktop app is there at all. */
export interface PhoneRelay {
  available(): boolean;
  phone(op: AppBrowserOp): Promise<string | null>;
}

export interface AppHome extends GvHome {
  available(): boolean;
  /** Open Google's sign-in in a window of the app's, with no debugging port (the owner signs in by hand). */
  signIn(url: string): Promise<void>;
  state(): Promise<PhoneState>;
  /** The sign-in window in front, when it's open behind something. */
  front(): Promise<void>;
}

export function appHome(relay: PhoneRelay, o: { live?: () => Promise<number | null>; startMs?: number } = {}): AppHome {
  const live = o.live ?? (() => livePort(phoneProfileDir()));
  const startMs = o.startMs ?? 15_000;
  const wait = async (ms: number): Promise<number | null> => {
    const until = Date.now() + ms;
    for (;;) {
      const port = await live();
      if (port) return port;
      if (Date.now() >= until) return null;
      await sleep(250);
    }
  };
  return {
    kind: "app",
    name: () => "Argus",
    available: () => relay.available(),
    live,
    start: async (url) => {
      const port = await live();
      if (port) return { port, started: false };
      await relay.phone({ op: "phoneOpen", url });
      let now = await wait(startMs);
      if (!now) {
        // The desktop still lists a page whose process died: start clean once.
        await relay.phone({ op: "phoneQuit" });
        await relay.phone({ op: "phoneOpen", url });
        now = await wait(startMs);
      }
      if (!now) throw new Error("Argus's Google Voice page didn't start. Restart Argus, then try again.");
      return { port: now, started: true };
    },
    newPage: async (ctx, url) => {
      const id = await relay.phone({ op: "phoneTab", url });
      if (!id) throw new Error("Argus couldn't open a Google Voice page.");
      const until = Date.now() + 10_000;
      while (Date.now() < until) {
        for (const p of ctx.pages()) if (!p.isClosed() && (await tabId(p)) === id) return p;
        await sleep(150);
      }
      await relay.phone({ op: "phoneClose", tab: id }).catch(() => {});
      throw new Error("Argus opened a Google Voice page but can't reach it.");
    },
    closePage: async (page) => {
      const id = await tabId(page);
      // A page that doesn't answer can't say which it is.
      if (!id) throw new Error("The Google Voice page isn't answering.");
      await relay.phone({ op: "phoneClose", tab: id });
    },
    show: async () => void (await relay.phone({ op: "phoneShow" })),
    quit: async () => void (await relay.phone({ op: "phoneQuit" })),
    signIn: async (url) => void (await relay.phone({ op: "phoneSignIn", url })),
    front: async () => void (await relay.phone({ op: "phoneShow" })),
    state: async () => {
      try {
        const s = JSON.parse((await relay.phone({ op: "phoneState" })) ?? "{}") as Partial<PhoneState>;
        return { signin: s.signin === "open" || s.signin === "done" ? s.signin : null, account: Number.isInteger(s.account) ? (s.account as number) : null };
      } catch {
        return { signin: null, account: null };
      }
    },
  };
}

/** The desktop's id for a page ("p3"), which every phone webview defines before its page's own scripts. */
async function tabId(page: Page): Promise<string | null> {
  const id = await Promise.race([page.evaluate("window.__jarvisTab").catch(() => null), sleep(3000).then(() => null)]);
  return typeof id === "string" ? id : null;
}
