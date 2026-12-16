/**
 * Where the user's own folders really are, and which files OneDrive keeps only online.
 *
 * Known folders: Windows keeps the real locations in the registry (User Shell Folders), so a Documents moved into
 * OneDrive (or onto D:) is found where it is, and a OneDrive that merely has a "Documents" folder of its own isn't
 * mistaken for it. Read once with `reg query`, cached; elsewhere (or if that fails) home\Name, then OneDrive\Name.
 *
 * Online-only files: Node can't read Windows file attributes, but stat shows them. A OneDrive placeholder reports
 * its full size with no blocks allocated (and stat doesn't download it). Small local files that fit inside the
 * file table also have no blocks, so that only counts as online-only inside a OneDrive folder.
 */
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export type KnownFolderName = "documents" | "desktop" | "downloads" | "pictures" | "music" | "videos";

const SHELL_FOLDERS_KEY = "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\User Shell Folders";

/** Registry value name → folder. */
const REG_VALUES: Record<string, KnownFolderName> = {
  personal: "documents",
  desktop: "desktop",
  "{374de290-123f-4565-9164-39c4925e467b}": "downloads",
  "my pictures": "pictures",
  "my music": "music",
  "my video": "videos",
};

const DIR_NAMES: Record<KnownFolderName, string> = { documents: "Documents", desktop: "Desktop", downloads: "Downloads", pictures: "Pictures", music: "Music", videos: "Videos" };

const expand = (s: string, env: NodeJS.ProcessEnv) =>
  s.replace(/%([^%]+)%/g, (m, k: string) => {
    const hit = Object.keys(env).find((x) => x.toLowerCase() === k.toLowerCase());
    return hit ? (env[hit] ?? m) : m;
  });

/** `reg query` output of User Shell Folders → the folders it names (absolute, variables expanded). */
export function parseShellFolders(out: string, env: NodeJS.ProcessEnv = process.env): Partial<Record<KnownFolderName, string>> {
  const res: Partial<Record<KnownFolderName, string>> = {};
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s+(.+?)\s{4}REG_(?:EXPAND_)?SZ\s{4}(.*)$/.exec(line);
    if (!m) continue;
    const name = REG_VALUES[m[1].trim().toLowerCase()];
    const p = expand(m[2].trim(), env);
    if (name && p && path.win32.isAbsolute(p) && !p.includes("%")) res[name] = path.win32.normalize(p).replace(/[\\/]+$/, "");
  }
  return res;
}

/** Without the registry: home\Name when it's there, else OneDrive\Name when that's there, else home\Name. */
export function fallbackKnownFolder(name: KnownFolderName, home = os.homedir(), exists: (p: string) => boolean = fs.existsSync, oneDrive = process.env.OneDrive): string {
  const direct = path.join(home, DIR_NAMES[name]);
  if (exists(direct)) return direct;
  if (oneDrive && exists(path.join(oneDrive, DIR_NAMES[name]))) return path.join(oneDrive, DIR_NAMES[name]);
  return direct;
}

let cache: Partial<Record<KnownFolderName, string>> | null = null;
let override: Partial<Record<KnownFolderName, string>> | null = null;

function fromRegistry(): Partial<Record<KnownFolderName, string>> {
  if (process.platform !== "win32") return {};
  try {
    const out = execFileSync("reg", ["query", SHELL_FOLDERS_KEY], { encoding: "utf8", windowsHide: true, timeout: 4000, stdio: ["ignore", "pipe", "ignore"] });
    return parseShellFolders(out);
  } catch {
    return {};
  }
}

/** The real location of a known folder (cached after the first call). */
export function knownFolderPath(name: KnownFolderName): string {
  if (override) return override[name] ?? fallbackKnownFolder(name);
  cache ??= fromRegistry();
  return cache[name] ?? fallbackKnownFolder(name);
}

/** Tests: pretend the known folders are these (null = back to the registry). */
export function setKnownFolders(map: Partial<Record<KnownFolderName, string>> | null): void {
  override = map;
  cache = null;
}

/** The OneDrive folders signed in on this PC (personal and work), from the environment OneDrive sets. */
export function oneDriveRoots(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  for (const k of ["OneDrive", "OneDriveConsumer", "OneDriveCommercial"]) {
    const v = env[k]?.trim();
    if (v && path.isAbsolute(v) && !out.some((x) => x.toLowerCase() === v.toLowerCase())) out.push(v.replace(/[\\/]+$/, ""));
  }
  return out;
}

const inside = (p: string, dir: string) => {
  const a = p.toLowerCase();
  const b = dir.toLowerCase();
  return a === b || a.startsWith(b + "\\") || a.startsWith(b + "/");
};

/**
 * True when a file is a cloud placeholder (OneDrive "online-only"): reading it would download it. Never open or
 * read such a file. `st` is from fs.stat (which doesn't download it).
 */
export function isOnlineOnly(st: { size: number; blocks?: number }, p: string, roots: string[] = oneDriveRoots()): boolean {
  if (typeof st.blocks !== "number" || st.blocks !== 0 || st.size <= 0) return false;
  if (st.size > 1024) return true;
  return roots.some((r) => inside(path.resolve(p), path.resolve(r)));
}
