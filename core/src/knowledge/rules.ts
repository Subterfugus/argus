/**
 * What the file index reads: the folders the user picked, minus folders that are never worth reading
 * (node_modules, .git, build output, app data), the user's own exclude list, files that are too big, and file
 * types with no text. Pure functions, so the walker, the watcher and the tests agree.
 */
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import { knownFolderPath } from "../util/knownfolders.ts";

export interface FileIndexConfig {
  folders: string[];
  /** Folder or file names ("Archive"), path parts ("Projects\\old") or extensions ("*.csv"), case-insensitive. */
  exclude: string[];
  /** Also read code projects (folders with a .git in them, below a picked folder). Off by default. */
  includeCode?: boolean;
}

export const MAX_FOLDERS = 12;
export const MAX_EXCLUDES = 40;
/** The most files one index holds; beyond that the oldest-modified are left out of a scan. */
export const MAX_FILES = 25_000;

/** Readable document types (extract.ts) and plain-text notes. Code, logs and data dumps are left out. */
export const INDEX_EXT = new Set(".pdf .docx .pptx .xlsx .xlsm .txt .md .markdown .rtf .csv .tsv .html .htm .tex .org .rst .text .note".split(" "));

/** Pictures and scans, read with Windows' own text recognition (OCR); indexed only when that is available. */
export const IMAGE_EXT = new Set(".png .jpg .jpeg .tif .tiff .bmp .gif".split(" "));

/** Bytes: documents can be big (a scanned PDF), plain text is usually a dump past a few MB. */
export function maxBytes(ext: string): number {
  if (ext === ".pdf" || ext === ".pptx") return 40 * 1024 * 1024;
  if (ext === ".docx" || ext === ".xlsx" || ext === ".xlsm") return 20 * 1024 * 1024;
  if (ext === ".csv" || ext === ".tsv") return 2 * 1024 * 1024;
  if (IMAGE_EXT.has(ext)) return 15 * 1024 * 1024;
  return 4 * 1024 * 1024;
}

/** Folder names never descended into. */
const SKIP_DIRS = new Set(
  [
    "node_modules", ".git", ".svn", ".hg", "__pycache__", ".venv", "venv", ".tox", ".mypy_cache", ".pytest_cache",
    ".next", ".nuxt", ".cache", ".gradle", ".idea", ".vs", ".vscode", "bower_components", "vendor", "target", "dist", "build",
    "$recycle.bin", "system volume information", "appdata", "my music", "my pictures", "my videos", "onedrivetemp",
  ].map((s) => s.toLowerCase()),
);

/** Normalise a folder the user typed: absolute, no trailing separator, environment variables expanded. */
export function cleanFolder(raw: string): string | null {
  let p = String(raw ?? "").trim().replace(/^"(.*)"$/, "$1");
  if (!p) return null;
  p = p.replace(/%([A-Za-z_]+)%/g, (m, k: string) => process.env[k] ?? m);
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) p = path.join(os.homedir(), p.slice(1));
  if (!path.isAbsolute(p)) return null;
  // No network shares (UNC): the file tools refuse them too.
  if (/^\\\\|^\/\//.test(p)) return null;
  p = path.resolve(p);
  const root = path.parse(p).root;
  if (p === root) return null; // a whole drive is far too much
  return p.replace(/[\\/]+$/, "");
}

export function sanitizeConfig(v: unknown): FileIndexConfig {
  const o = (v && typeof v === "object" ? v : {}) as Partial<FileIndexConfig>;
  const folders: string[] = [];
  for (const f of Array.isArray(o.folders) ? o.folders : []) {
    const c = typeof f === "string" ? cleanFolder(f) : null;
    if (!c || folders.some((x) => x.toLowerCase() === c.toLowerCase())) continue;
    folders.push(c);
    if (folders.length >= MAX_FOLDERS) break;
  }
  // A folder inside another picked folder adds nothing.
  const kept = folders.filter((f) => !folders.some((g) => g !== f && isInside(f, g)));
  const exclude: string[] = [];
  for (const e of Array.isArray(o.exclude) ? o.exclude : []) {
    const c = typeof e === "string" ? e.trim().replace(/[\\/]+$/, "").slice(0, 200) : "";
    if (c && !exclude.some((x) => x.toLowerCase() === c.toLowerCase())) exclude.push(c);
    if (exclude.length >= MAX_EXCLUDES) break;
  }
  return { folders: kept, exclude, ...(o.includeCode === true ? { includeCode: true } : {}) };
}

/** `p` is `dir` or inside it (case-insensitive, as on Windows). */
export function isInside(p: string, dir: string): boolean {
  const a = path.resolve(p).toLowerCase();
  const b = path.resolve(dir).toLowerCase().replace(/[\\/]+$/, "");
  return a === b || a.startsWith(b + path.sep) || a.startsWith(b + "/");
}

/** One user exclude entry against a path relative to its indexed folder. */
function excludedBy(rel: string, entry: string): boolean {
  const e = entry.toLowerCase().replace(/\//g, "\\");
  const r = rel.toLowerCase().replace(/\//g, "\\");
  if (e.startsWith("*.")) return r.endsWith(e.slice(1));
  if (path.isAbsolute(entry)) return false; // absolute entries are checked by isExcludedPath
  const parts = r.split("\\");
  if (!e.includes("\\")) return parts.includes(e);
  return `\\${r}\\`.includes(`\\${e}\\`) || `\\${r}`.endsWith(`\\${e}`);
}

/** A directory name the walker never enters (hidden, tooling, app data). */
export function skipDir(name: string): boolean {
  const n = name.toLowerCase();
  return n.startsWith(".") || n.startsWith("~$") || SKIP_DIRS.has(n);
}

/** True when the file at `full` (inside indexed folder `folder`) should not be indexed, by path alone.
 *  `images`: pictures are read too (OCR is available). */
export function isExcludedPath(full: string, folder: string, exclude: string[], images = false): boolean {
  const rel = path.relative(folder, full);
  if (!rel || rel.startsWith("..")) return true;
  const parts = rel.split(/[\\/]/);
  if (parts.slice(0, -1).some(skipDir)) return true;
  const base = parts[parts.length - 1];
  if (base.startsWith("~$") || base.startsWith(".")) return true; // Office lock files, hidden files
  const ext = path.extname(base).toLowerCase();
  if (!INDEX_EXT.has(ext) && !(images && IMAGE_EXT.has(ext))) return true;
  for (const e of exclude) {
    if (path.isAbsolute(e) ? isInside(full, e) : excludedBy(rel, e)) return true;
  }
  return false;
}

/** Documents and Desktop where Windows really keeps them (in OneDrive only when they were moved there), the ones that exist. */
export function suggestedFolders(where: (name: "documents" | "desktop") => string = knownFolderPath): string[] {
  const out: string[] = [];
  for (const name of ["documents", "desktop"] as const) {
    const p = where(name);
    try {
      if (fs.statSync(p).isDirectory() && !out.some((x) => x.toLowerCase() === p.toLowerCase())) out.push(p);
    } catch {}
  }
  return out;
}
