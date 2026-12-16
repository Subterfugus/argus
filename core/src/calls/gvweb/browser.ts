/**
 * The browser Argus places Google Voice calls in: a Chromium-based browser (Brave first) started on Argus's
 * OWN profile folder, %LOCALAPPDATA%\Argus\voice-browser, with a local debugging port so Argus can drive it.
 *
 * Why a separate profile: Chrome 136+ (and Brave) refuse remote debugging on the user's default profile, and a
 * second launch on a profile that's already open only opens a window in that process (ignoring the port). The
 * user signs in to Google Voice once in this window; the sign-in stays in the profile.
 *
 * Safety: the browser is always started with --mute-audio, so nothing it plays can reach the PC's speakers or
 * headphones (Argus hears the call from inside the page, see page.ts). If a window on this profile is open
 * without the debugging port (opened by hand), Argus closes that one process gracefully (WM_CLOSE, like
 * clicking X) and starts it again. It never touches other Brave/Chrome windows or profiles.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { localAppData } from "../../util/appdirs.ts";
import { powershellJson, run } from "../../util/proc.ts";

export interface BrowserInfo {
  name: string;
  exe: string;
}

/**
 * Argus's Google Voice browser profile. Before 1.20 it was in %LOCALAPPDATA%\Jarvis\voice-browser (the old install
 * folder, which the new installer leaves this in); a PC that has it there goes on using it, with its sign-in.
 */
export function gvProfileDir(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = fs.existsSync): string {
  const old = path.join(localAppData(env), "Jarvis", "voice-browser");
  return exists(old) ? old : path.join(localAppData(env), "Argus", "voice-browser");
}

/** Chromium-based browsers Argus knows how to drive, in the order it prefers them. */
export function browserCandidates(env: NodeJS.ProcessEnv = process.env): BrowserInfo[] {
  const pf = env.ProgramFiles || "C:\\Program Files";
  const pf86 = env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const local = env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const out: BrowserInfo[] = [];
  for (const base of [pf, pf86, local]) out.push({ name: "Brave", exe: path.join(base, "BraveSoftware", "Brave-Browser", "Application", "brave.exe") });
  for (const base of [pf, pf86, local]) out.push({ name: "Google Chrome", exe: path.join(base, "Google", "Chrome", "Application", "chrome.exe") });
  out.push({ name: "Chromium", exe: path.join(local, "Chromium", "Application", "chrome.exe") });
  return out;
}

export function findBrowser(exists: (p: string) => boolean = fs.existsSync): BrowserInfo | null {
  return browserCandidates().find((b) => exists(b.exe)) ?? null;
}

/** The browser's own arguments for Argus's profile (everything except the start URL). */
export function launchArgs(profileDir: string): string[] {
  return [
    `--user-data-dir=${profileDir}`,
    "--remote-debugging-port=0", // the browser picks a free port and writes it to DevToolsActivePort
    "--remote-debugging-address=127.0.0.1",
    "--mute-audio", // hard rule: nothing from this browser is ever audible
    "--autoplay-policy=no-user-gesture-required", // Argus's in-page listener must run without a click
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    "--disable-renderer-backgrounding",
    "--disable-backgrounding-occluded-windows",
    // Memory (measured 2026-12-08 on a throwaway Brave): no spare renderer kept warm for a next site this window
    // never visits (~30 MB, one process), and no back-forward cache, which kept old documents after navigations
    // (dial() and the reloads navigate this tab; nobody presses Back here): 30-100 MB after six same-site pages.
    // Neither touches sandboxing, site isolation, audio or what sites see.
    "--disable-features=SpareRendererForSitePerProcess,BackForwardCache",
  ];
}

/** Does a command line belong to the browser process (not a helper) running on this profile folder? */
export function isProfileMain(cmd: string, profileDir: string): boolean {
  if (/\s--type=/.test(cmd)) return false;
  const m = cmd.match(/--user-data-dir=(?:"([^"]+)"|(\S+))/i);
  if (!m) return false;
  const dir = (m[1] ?? m[2] ?? "").replace(/[\\/]+$/, "");
  return path.resolve(dir).toLowerCase() === path.resolve(profileDir).toLowerCase();
}

/** Port in DevToolsActivePort, if the browser on this profile is running with one and answers on it. */
export async function livePort(profileDir: string): Promise<number | null> {
  let port: number;
  try {
    port = Number(fs.readFileSync(path.join(profileDir, "DevToolsActivePort"), "utf8").split(/\r?\n/)[0]);
  } catch {
    return null;
  }
  if (!Number.isInteger(port) || port <= 0) return null;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    return r.ok ? port : null;
  } catch {
    return null;
  }
}

/** Browser processes (not helpers) running on this profile. */
async function profilePids(exeName: string, profileDir: string): Promise<number[]> {
  const rows = await powershellJson<{ ProcessId: number; CommandLine: string | null }[] | { ProcessId: number; CommandLine: string | null } | null>(
    `@(Get-CimInstance Win32_Process -Filter "Name='${exeName.replace(/'/g, "")}'" | Select-Object ProcessId,CommandLine) | ConvertTo-Json -Compress`,
    { timeoutMs: 20_000 },
  );
  const list = Array.isArray(rows) ? rows : rows ? [rows] : [];
  return list.filter((r) => r.CommandLine && isProfileMain(r.CommandLine, profileDir)).map((r) => r.ProcessId);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Close the window on this profile, gracefully (like clicking X), and wait for it. Throws when it won't close. */
export async function closeBrowser(profileDir: string, browser = findBrowser()): Promise<void> {
  if (!browser) return;
  const exeName = path.basename(browser.exe);
  let pids = await profilePids(exeName, profileDir);
  for (const pid of pids) await run("taskkill.exe", ["/PID", String(pid)], { timeoutMs: 10_000 }).catch(() => {});
  const until = Date.now() + 15_000;
  while (pids.length && Date.now() < until) {
    await sleep(500);
    pids = await profilePids(exeName, profileDir);
  }
  if (pids.length) throw new Error(`The Google Voice ${browser.name} window is still open. Close it, then try again.`);
}

export interface Launched {
  browser: BrowserInfo;
  port: number;
  /** True when Argus started (or restarted) the browser just now. */
  started: boolean;
}

/**
 * A browser on Argus's profile with the debugging port, started if needed. Throws a readable error when no
 * supported browser is installed or a window on the profile won't close.
 */
export async function ensureBrowser(startUrl: string, profileDir = gvProfileDir()): Promise<Launched> {
  const browser = findBrowser();
  if (!browser) throw new Error("No supported browser found on this PC. Install Brave (or Google Chrome), then try again.");
  const existing = await livePort(profileDir);
  if (existing) return { browser, port: existing, started: false };

  // Open on the profile but without the port (opened by hand): close just that process, gracefully.
  await closeBrowser(profileDir, browser);

  fs.mkdirSync(profileDir, { recursive: true });
  try {
    fs.unlinkSync(path.join(profileDir, "DevToolsActivePort"));
  } catch {}
  const child = spawn(browser.exe, [...launchArgs(profileDir), startUrl], { detached: true, stdio: "ignore", windowsHide: false });
  child.on("error", () => {});
  child.unref();
  const until = Date.now() + 25_000;
  while (Date.now() < until) {
    await sleep(300);
    const port = await livePort(profileDir);
    if (port) return { browser, port, started: true };
  }
  throw new Error(`${browser.name} didn't start for Google Voice. Try again, or open it from Argus Settings → Calls for me.`);
}
