/**
 * Argus's Chrome from the desktop app (Settings → Argus's Chrome, Ctrl+K, the tray): its status, opening it, and
 * Start menu / desktop shortcuts that launch Chrome on Argus's profile with the debugging port, so a window the
 * owner opens is always one Argus can see. Nothing here uses Playwright: plain HTTP to the browser's DevTools port.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ChromeStatus } from "@jarvis/protocol";
import { livePort } from "../calls/gvweb/browser.ts";
import { knownFolderPath } from "../util/knownfolders.ts";
import { powershell, psq } from "../util/proc.ts";
import { agentProfileDir, chromeProfileDir, ensureAgentBrowser, findAgentBrowser, legacyProfileDir, listTabsHttp, migrateAgentProfile, profileInUse, shortcutArguments } from "./launch.ts";

export const SHORTCUT_NAME = "Argus's Chrome.lnk";

export function shortcutPaths(env: NodeJS.ProcessEnv = process.env): { startMenu: string; desktop: string } {
  const roaming = env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
  return {
    startMenu: path.join(roaming, "Microsoft", "Windows", "Start Menu", "Programs", SHORTCUT_NAME),
    desktop: path.join(knownFolderPath("desktop"), SHORTCUT_NAME),
  };
}

export async function chromeStatus(): Promise<ChromeStatus> {
  const profileDir = agentProfileDir();
  const browser = findAgentBrowser();
  const port = await livePort(profileDir);
  const tabs = port ? ((await listTabsHttp(port)) ?? []).length : 0;
  const links = shortcutPaths();
  return {
    browser: browser?.name ?? null,
    profileDir,
    running: !!port || profileInUse(profileDir),
    visible: !!port,
    tabs,
    shortcuts: { startMenu: fs.existsSync(links.startMenu), desktop: fs.existsSync(links.desktop) },
    oldLocation: profileDir === legacyProfileDir() && profileDir !== chromeProfileDir(),
  };
}

/**
 * Show Argus's Chrome: started when it isn't running; else its most recent tab is brought forward (DevTools
 * /json/activate). With a url, that page opens in a new tab.
 */
export async function openChrome(url?: string): Promise<{ started: boolean }> {
  const target = url && /^https?:\/\//i.test(url) ? url : undefined;
  const r = await ensureAgentBrowser({ headless: process.env.JARVIS_BROWSER_HEADLESS === "1", ...(target ? { startUrl: target } : {}) });
  if (r.started) return { started: true };
  const base = `http://127.0.0.1:${r.port}`;
  if (target) {
    // Chrome 111+ wants PUT for /json/new.
    await fetch(`${base}/json/new?${encodeURI(target)}`, { method: "PUT", signal: AbortSignal.timeout(3000) }).catch(() => {});
  }
  const tabs = await listTabsHttp(r.port);
  const first = tabs?.[0];
  if (first) await fetch(`${base}/json/activate/${encodeURIComponent(first.id)}`, { signal: AbortSignal.timeout(3000) }).catch(() => {});
  return { started: false };
}

/** Start menu and desktop shortcuts that open Chrome as Argus's Chrome (only when the owner clicks for them). */
export async function createChromeShortcuts(links: { startMenu: string; desktop: string } = shortcutPaths()): Promise<ChromeStatus> {
  const browser = findAgentBrowser();
  if (!browser) throw new Error("No Chromium-based browser found (Chrome, Edge or Brave).");
  // The shortcuts point at the profile's new home, so the old one (inside the install folder) moves first.
  const m = migrateAgentProfile();
  if (!m.moved && (m.why === "in use" || m.why === "failed")) throw new Error("Close Argus's Chrome first, so its profile can move out of the app's folder, then add the shortcuts again.");
  const profileDir = chromeProfileDir();
  const one = (lnk: string) =>
    `$s = $sh.CreateShortcut(${psq(lnk)}); $s.TargetPath = ${psq(browser.exe)}; $s.Arguments = ${psq(shortcutArguments(profileDir))}; ` +
    `$s.WorkingDirectory = ${psq(path.dirname(browser.exe))}; $s.IconLocation = ${psq(`${browser.exe},0`)}; ` +
    `$s.Description = ${psq("Argus's Chrome: your browser that Argus can see and work in")}; $s.Save()`;
  const script = [`$sh = New-Object -ComObject WScript.Shell`, `New-Item -ItemType Directory -Force -Path ${psq(path.dirname(links.startMenu))} | Out-Null`, one(links.startMenu), one(links.desktop)].join("\n");
  const r = await powershell(script, { timeoutMs: 20_000 });
  if (r.code !== 0) throw new Error(`Couldn't make the shortcuts: ${r.stderr.trim().split("\n")[0] || `PowerShell exited with ${r.code}`}`);
  return chromeStatus();
}
