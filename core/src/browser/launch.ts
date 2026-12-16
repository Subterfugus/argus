/**
 * Argus's Chrome (1.14): a Chromium-based browser (Google Chrome first) on Argus's OWN profile folder,
 * %LOCALAPPDATA%\Argus Chrome ("Jarvis Chrome" on a PC that had it before 1.20), always with a local debugging port (Chrome DevTools Protocol) on 127.0.0.1. The owner
 * browses in it day to day and signs in to sites there; Argus attaches to it to see the tabs and work in them.
 *
 * Where: outside %LOCALAPPDATA%\Argus, which is the NSIS install folder (an uninstall may clean it). Before 1.14 the
 * profile was %LOCALAPPDATA%\Jarvis\agent-browser; `migrateAgentProfile` renames it once, only while no browser runs
 * on it (if it can't, the old folder stays in use and the move is tried again at the next start).
 *
 * Attach, don't duplicate: a browser already running on the profile with its port (DevToolsActivePort) is used as it
 * is. Opened without the port (chrome.exe started by hand on this folder without the flags), Argus can't see it and a
 * second launch would only open a window in that process, so `ensureAgentBrowser` says to close it and open it from
 * Argus's shortcut (`shortcutArguments`: the same flags), which always runs it with the port.
 *
 * Not the user's everyday Chrome profile (Chrome 136+ refuses remote debugging there anyway) and not Google Voice's
 * (the install folder's voice-browser, calls/gvweb/browser.ts): a separate --user-data-dir is a separate browser
 * process. Shown on screen; headless only for tests and JARVIS_BROWSER_HEADLESS=1.
 */
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { livePort } from "../calls/gvweb/browser.ts";
import { localAppData, namedDir } from "../util/appdirs.ts";

export interface AgentBrowserInfo {
  name: string;
  exe: string;
}

/** Argus's Chrome profile since 1.14, outside the install folder. */
export function chromeProfileDir(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = fs.existsSync): string {
  return namedDir(localAppData(env), " Chrome", exists);
}

/** Where the profile was before 1.14 (inside the NSIS install folder). */
export function legacyProfileDir(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(localAppData(env), "Jarvis", "agent-browser");
}

/**
 * The profile in use: the new folder once it exists; the old one while it couldn't be moved yet; else the new one
 * (created on first launch).
 */
export function agentProfileDir(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = fs.existsSync): string {
  const now = chromeProfileDir(env, exists);
  if (exists(now)) return now;
  const old = legacyProfileDir(env);
  return exists(old) ? old : now;
}

/**
 * A browser is running on this profile. Chrome on Windows holds `lockfile` in the profile folder open with
 * delete-on-close while it runs, so the file is there exactly while a browser has the folder (also one started
 * without the debugging port).
 */
export function profileInUse(profileDir: string, exists: (p: string) => boolean = fs.existsSync): boolean {
  return exists(path.join(profileDir, "lockfile"));
}

export type MigrateResult = { moved: true; to: string } | { moved: false; why: "nothing to move" | "already moved" | "in use" | "failed"; error?: string };

/**
 * Move the pre-1.14 profile (%LOCALAPPDATA%\Jarvis\agent-browser) to %LOCALAPPDATA%\Argus Chrome, once. Only while
 * no browser runs on it; a failure leaves it where it is (agentProfileDir keeps using it) for the next start.
 */
export function migrateAgentProfile(
  env: NodeJS.ProcessEnv = process.env,
  io: { exists(p: string): boolean; rename(a: string, b: string): void } = { exists: fs.existsSync, rename: fs.renameSync },
): MigrateResult {
  const old = legacyProfileDir(env);
  const now = chromeProfileDir(env, io.exists);
  if (!io.exists(old)) return { moved: false, why: "nothing to move" };
  if (io.exists(now)) return { moved: false, why: "already moved" };
  if (profileInUse(old, io.exists)) return { moved: false, why: "in use" };
  try {
    io.rename(old, now);
    return { moved: true, to: now };
  } catch (e) {
    return { moved: false, why: "failed", error: e instanceof Error ? e.message : String(e) };
  }
}

/** Browsers Argus's Chrome can be, preferred first. Edge ships with Windows, so there is nearly always one. */
export function agentBrowserCandidates(env: NodeJS.ProcessEnv = process.env): AgentBrowserInfo[] {
  const pf = env.ProgramFiles || "C:\\Program Files";
  const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const local = localAppData(env);
  const out: AgentBrowserInfo[] = [];
  if (env.JARVIS_BROWSER) out.push({ name: path.basename(env.JARVIS_BROWSER, ".exe"), exe: env.JARVIS_BROWSER });
  for (const base of [pf, pf86, local]) out.push({ name: "Google Chrome", exe: path.join(base, "Google", "Chrome", "Application", "chrome.exe") });
  for (const base of [pf86, pf]) out.push({ name: "Microsoft Edge", exe: path.join(base, "Microsoft", "Edge", "Application", "msedge.exe") });
  for (const base of [pf, pf86, local]) out.push({ name: "Brave", exe: path.join(base, "BraveSoftware", "Brave-Browser", "Application", "brave.exe") });
  out.push({ name: "Chromium", exe: path.join(local, "Chromium", "Application", "chrome.exe") });
  return out;
}

export function findAgentBrowser(exists: (p: string) => boolean = fs.existsSync, env: NodeJS.ProcessEnv = process.env): AgentBrowserInfo | null {
  return agentBrowserCandidates(env).find((b) => exists(b.exe)) ?? null;
}

/** The flags every start of Argus's Chrome carries (Argus's own launches and the shortcuts alike). */
export function chromeFlags(profileDir: string): string[] {
  return [
    `--user-data-dir=${profileDir}`,
    "--remote-debugging-port=0", // the browser picks a free port and writes it to DevToolsActivePort
    "--remote-debugging-address=127.0.0.1",
    "--no-first-run",
    "--no-default-browser-check",
    // A window covered by other apps keeps drawing, so Argus can click and type in it (session.ts IN_PAGE).
    "--disable-backgrounding-occluded-windows",
  ];
}

export function agentLaunchArgs(profileDir: string, headless: boolean): string[] {
  return [
    ...chromeFlags(profileDir),
    // A throwaway test browser: no translate bar or autofill calls, a fixed size.
    ...(headless ? ["--disable-features=Translate,AutofillServerCommunication", "--window-size=1280,900", "--headless=new"] : []),
  ];
}

/** The flags as one command-line string for a Windows shortcut (the profile path quoted: it has a space). */
export function shortcutArguments(profileDir: string): string {
  return chromeFlags(profileDir)
    .map((a) => (a.startsWith("--user-data-dir=") ? `--user-data-dir="${profileDir}"` : a))
    .join(" ");
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Said when the profile is open without the debugging port (so Argus can't see it, nor start a second one). */
export const OPEN_WITHOUT_PORT =
  "Argus's Chrome is open in a way Argus can't see (it was started without Argus's shortcut). Close that Chrome window, then open it again from the Argus's Chrome shortcut, or ask me to open it.";

/**
 * How long one ask waits for a browser Argus started to open its port. A first start of headless Chrome on a busy CI
 * runner took about 40 s (2026-12-15; 7-8 s on the runs before and after). A start isn't given up when this runs
 * out: the next ask waits on the same one (`starting`).
 */
const START_WAIT_MS = 60_000;
/** A browser of ours that is still running this long after it started, with no port, is stuck rather than slow. */
const STUCK_MS = 3 * 60_000;
/** After the browser Argus started exits, how long the profile may stay free before the start counts as failed. */
const EXIT_GRACE_MS = 3_000;

/** A browser Argus started that hasn't opened its port yet. */
interface Start {
  child: ChildProcess;
  since: number;
  exitedAt?: number;
  code?: number | null;
  error?: Error;
}

/**
 * Starts in flight, by profile folder. Before (seen on CI, 2026-12-15): a start slower than the wait was reported as
 * "didn't start… close a window opened without Argus", and the next ask either said Argus's own browser had been
 * "started without Argus's shortcut" (the profile was held) or launched a second browser on the same profile.
 */
const starting = new Map<string, Start>();
const profileKey = (dir: string) => path.resolve(dir).toLowerCase();

export interface EnsureOpts {
  profileDir?: string;
  headless?: boolean;
  startUrl?: string;
  minimized?: boolean;
  /** Tests: how long this ask waits for a start (default START_WAIT_MS). */
  waitMs?: number;
  /** Tests: starts the browser (default: spawn it detached). */
  launch?: (exe: string, args: string[], o: { hide: boolean }) => ChildProcess;
}

const spawnBrowser = (exe: string, args: string[], o: { hide: boolean }): ChildProcess => spawn(exe, args, { detached: true, stdio: "ignore", windowsHide: o.hide });

/** A browser on the profile with its debugging port: attached when it's running, else started. Returns the port. */
export async function ensureAgentBrowser(opts: EnsureOpts = {}): Promise<{ port: number; browser: AgentBrowserInfo; started: boolean }> {
  const profileDir = opts.profileDir ?? agentProfileDir();
  const key = profileKey(profileDir);
  const browser = findAgentBrowser();
  if (!browser) throw new Error("No Chromium-based browser found (Chrome, Edge or Brave).");
  const existing = await livePort(profileDir);
  if (existing) {
    starting.delete(key);
    return { port: existing, browser, started: false };
  }
  // One of ours that exited (closed, or came up and was closed since) is no start to wait on any more.
  let start = starting.get(key);
  if (start && (start.exitedAt !== undefined || start.error)) {
    starting.delete(key);
    start = undefined;
  }
  // A start already under way (an earlier ask ran out of time, or two asks at once): wait on that one.
  if (start) return { port: await waitForStart(start, key, profileDir, browser, opts.waitMs ?? START_WAIT_MS), browser, started: false };
  if (profileInUse(profileDir)) {
    // Running, but no answer on a port, and not started by this Argus: just starting (give it a moment), or opened
    // without the flags.
    for (let i = 0; i < 12; i++) {
      await sleep(250);
      const port = await livePort(profileDir);
      if (port) return { port, browser, started: false };
    }
    throw new Error(OPEN_WITHOUT_PORT);
  }
  fs.mkdirSync(profileDir, { recursive: true });
  try {
    fs.unlinkSync(path.join(profileDir, "DevToolsActivePort"));
  } catch {}
  // minimized: background work (research) started it, so no window lands on the owner's screen; it's in the taskbar.
  const args = [...agentLaunchArgs(profileDir, !!opts.headless), ...(opts.minimized && !opts.headless ? ["--start-minimized"] : []), ...(opts.startUrl ? [opts.startUrl] : [])];
  const child = (opts.launch ?? spawnBrowser)(browser.exe, args, { hide: !!opts.headless });
  const s: Start = { child, since: Date.now() };
  child.on("error", (e) => (s.error = e));
  child.on("exit", (code) => {
    s.exitedAt = Date.now();
    s.code = code;
  });
  child.unref();
  starting.set(key, s);
  return { port: await waitForStart(s, key, profileDir, browser, opts.waitMs ?? START_WAIT_MS), browser, started: true };
}

/**
 * Waits for a browser Argus started to answer on its port. Ends early when it can't come up (it couldn't be run, or
 * it exited and nothing holds the profile). When the wait runs out while it is still running, the start is kept, so
 * the next ask waits on it instead of starting a second browser or blaming a window "opened without Argus".
 */
async function waitForStart(s: Start, key: string, profileDir: string, browser: AgentBrowserInfo, waitMs: number): Promise<number> {
  const until = Date.now() + waitMs;
  const drop = () => {
    if (starting.get(key) === s) starting.delete(key);
  };
  for (;;) {
    const port = await livePort(profileDir);
    if (port) {
      drop();
      return port;
    }
    if (s.error) {
      drop();
      throw new Error(`${browser.name} couldn't be started (${s.error.message}).`);
    }
    // Chrome may hand over to a process of its own (an update being swapped in): the profile stays held meanwhile.
    if (s.exitedAt !== undefined && !profileInUse(profileDir) && Date.now() - s.exitedAt >= EXIT_GRACE_MS) {
      drop();
      throw new Error(`${browser.name} closed as soon as it started (exit code ${s.code ?? "unknown"}), so Argus's Chrome isn't open. Ask again; if it keeps happening, check that ${browser.name} opens on its own.`);
    }
    if (Date.now() >= until) {
      if (s.exitedAt !== undefined) {
        // It handed the profile to a browser that has no port (opened by hand without the flags).
        drop();
        throw new Error(OPEN_WITHOUT_PORT);
      }
      if (Date.now() - s.since >= STUCK_MS) {
        drop();
        throw new Error(`${browser.name} has been starting for ${Math.round((Date.now() - s.since) / 60_000)} minutes without opening the connection Argus uses. Close Argus's Chrome and ask again.`);
      }
      throw new Error(`${browser.name} is still starting as Argus's Chrome (this PC seems busy). Ask again in a moment; it carries on starting meanwhile.`);
    }
    await sleep(250);
  }
}

// ───────────── tabs over plain HTTP (no Playwright) ─────────────

export interface TabInfo {
  /** The DevTools target id. */
  id: string;
  title: string;
  url: string;
}

/** Pages that aren't tabs the user sees (side panels, the new tab page's inner frames, DevTools). */
function isUserTab(t: { type?: string; url?: string }): boolean {
  if (t.type !== "page") return false;
  const u = String(t.url ?? "");
  return !/^(devtools|chrome-untrusted|chrome-extension):/i.test(u) && !/^chrome:\/\/[^/]*\.top-chrome\//i.test(u);
}

/**
 * The tabs of a browser on this debugging port, most recently active first (Chrome's /json/list orders targets by
 * when they were last shown). Null when nothing answers.
 */
export async function listTabsHttp(port: number, timeoutMs = 2000): Promise<TabInfo[] | null> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(timeoutMs) });
    if (!r.ok) return null;
    const list = (await r.json()) as { id?: string; type?: string; title?: string; url?: string }[];
    return list.filter(isUserTab).map((t) => ({ id: String(t.id), title: String(t.title ?? ""), url: String(t.url ?? "") }));
  } catch {
    return null;
  }
}
