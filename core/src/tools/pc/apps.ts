/**
 * App index (Start Menu shortcuts + Get-StartApps) and fuzzy matching for `open_app`.
 * The pure matching functions are exported for unit tests.
 */
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { powershell, cleanPsError } from "../../util/proc.ts";
import { shellOpenDetached } from "../../util/psworker.ts";
import type { Logger } from "../../util/log.ts";

export interface AppEntry {
  /** Display name, e.g. "Google Chrome". */
  name: string;
  /** lnk = Start Menu shortcut (launched via Start-Process); app = AppsFolder AppID (UWP/Store or AUMID). */
  kind: "lnk" | "app" | "builtin";
  /** .lnk path, AppID, or builtin target (URI / exe). */
  target: string;
}

export interface AppIndex {
  builtAt: number;
  apps: AppEntry[];
}

export interface AppMatch {
  app: AppEntry;
  score: number;
  exact: boolean;
}

// ───────────────────────────── normalization & scoring ─────────────────────────────

export function normalizeName(s: string): string {
  return s
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .replace(/[™®©]/g, "")
    .toLowerCase()
    .replace(/\+\+/g, "pp")
    .replace(/#/g, "sharp")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

/** Strip filler a voice/LLM request may carry: "the spotify app" → "spotify". */
export function cleanQuery(q: string): string {
  return normalizeName(q)
    .replace(/^(please )?(open|launch|start|run)\s+/, "")
    .replace(/^(the|my)\s+/, "")
    .replace(/\s+(app|application|program)$/, "")
    .trim();
}

function isSubsequence(q: string, s: string): { ok: boolean; span: number } {
  let i = 0;
  let first = -1;
  let last = -1;
  for (let j = 0; j < s.length && i < q.length; j++) {
    if (s[j] === q[i]) {
      if (first < 0) first = j;
      last = j;
      i++;
    }
  }
  return { ok: i === q.length, span: last - first + 1 };
}

/**
 * Score how well `query` matches app `name` (both raw). 0 = no match.
 * exact (1000) > prefix (~800) > all query words prefix name words in order (~600) > initials (~550)
 * > substring (~400) > subsequence (~100–250). Shorter names win ties.
 */
export function scoreName(query: string, name: string): number {
  const q = cleanQuery(query);
  const n = normalizeName(name);
  if (!q || !n) return 0;
  const qc = q.replace(/ /g, "");
  const nc = n.replace(/ /g, "");
  const extra = Math.max(0, nc.length - qc.length);
  const lenPenalty = Math.min(60, extra * 1.5);
  if (q === n || qc === nc) return 1000;
  if (n.startsWith(q + " ") || nc.startsWith(qc)) return 800 - lenPenalty;
  const qw = q.split(" ");
  const nw = n.split(" ");
  // every query word is a prefix of a distinct name word, in order
  let wi = 0;
  let matched = 0;
  for (const w of qw) {
    while (wi < nw.length && !nw[wi].startsWith(w)) wi++;
    if (wi >= nw.length) break;
    matched++;
    wi++;
  }
  if (matched === qw.length) return 600 - lenPenalty - (nw.length - qw.length) * 2;
  // initials: "vsc" → Visual Studio Code
  if (qc.length >= 2 && qw.length === 1) {
    const initials = nw.map((w) => w[0]).join("");
    if (initials.startsWith(qc)) return 550 - lenPenalty;
  }
  if (nc.includes(qc) && qc.length >= 3) return 400 - lenPenalty;
  if (qc.length >= 3) {
    const sub = isSubsequence(qc, nc);
    if (sub.ok) {
      const density = qc.length / sub.span; // 1 = contiguous
      return Math.round(100 + 150 * density - Math.min(40, extra));
    }
  }
  return 0;
}

/** Spoken/common names → canonical Start Menu names (normalized keys). */
export const APP_ALIASES: Record<string, string[]> = {
  chrome: ["Google Chrome"],
  "google chrome": ["Google Chrome"],
  vscode: ["Visual Studio Code"],
  "vs code": ["Visual Studio Code"],
  code: ["Visual Studio Code"],
  edge: ["Microsoft Edge"],
  firefox: ["Firefox", "Mozilla Firefox"],
  word: ["Word", "Microsoft Word"],
  excel: ["Excel", "Microsoft Excel"],
  powerpoint: ["PowerPoint", "Microsoft PowerPoint"],
  outlook: ["Outlook", "Outlook (new)", "Microsoft Outlook"],
  teams: ["Microsoft Teams", "Teams"],
  explorer: ["File Explorer"],
  "file explorer": ["File Explorer"],
  files: ["File Explorer"],
  terminal: ["Terminal", "Windows Terminal"],
  "windows terminal": ["Terminal", "Windows Terminal"],
  cmd: ["Command Prompt"],
  "command prompt": ["Command Prompt"],
  powershell: ["Windows PowerShell", "PowerShell"],
  calc: ["Calculator"],
  calculator: ["Calculator"],
  store: ["Microsoft Store"],
  "microsoft store": ["Microsoft Store"],
  photos: ["Photos"],
  camera: ["Camera"],
  "snipping tool": ["Snipping Tool"],
  paint: ["Paint"],
  notepad: ["Notepad"],
  "task manager": ["Task Manager"],
  "control panel": ["Control Panel"],
  obs: ["OBS Studio"],
};

/** Targets that don't need the index. */
export const BUILTIN_APPS: Record<string, AppEntry> = {
  settings: { name: "Settings", kind: "builtin", target: "ms-settings:" },
  "windows settings": { name: "Settings", kind: "builtin", target: "ms-settings:" },
  "task manager": { name: "Task Manager", kind: "builtin", target: "taskmgr.exe" },
  "control panel": { name: "Control Panel", kind: "builtin", target: "control.exe" },
};

/** Rank apps for a query. Aliases are tried first (as exact names). */
export function matchApps(query: string, apps: AppEntry[], limit = 5): AppMatch[] {
  const q = cleanQuery(query);
  if (!q) return [];
  const aliasNames = (APP_ALIASES[q] ?? []).map(normalizeName);
  const out: AppMatch[] = [];
  for (const app of apps) {
    const n = normalizeName(app.name);
    let score: number;
    if (aliasNames.length && aliasNames.includes(n)) score = 1100 - aliasNames.indexOf(n);
    else score = scoreName(q, app.name);
    if (score > 0) out.push({ app, score, exact: score >= 1000 });
  }
  out.sort((a, b) => b.score - a.score || a.app.name.length - b.app.name.length);
  return out.slice(0, limit);
}

export type Resolution = { kind: "launch"; app: AppEntry; alternatives: AppEntry[] } | { kind: "ambiguous"; options: AppEntry[] } | { kind: "none"; options: AppEntry[] };

/** Decide whether the best match is confident enough to launch. */
export function resolveApp(query: string, apps: AppEntry[]): Resolution {
  const q = cleanQuery(query);
  const builtin = BUILTIN_APPS[q];
  if (builtin) {
    // Prefer a real index entry for Task Manager / Control Panel if present (same behaviour, nicer name)
    return { kind: "launch", app: builtin, alternatives: [] };
  }
  const m = matchApps(q, apps, 6);
  if (m.length === 0) return { kind: "none", options: [] };
  const [top, second] = m;
  const confident =
    top.exact ||
    (top.score >= 500 && (!second || top.score - second.score >= 40)) ||
    (top.score >= 300 && !second);
  if (confident) return { kind: "launch", app: top.app, alternatives: m.slice(1, 3).map((x) => x.app) };
  if (top.score < 200) return { kind: "none", options: m.slice(0, 3).map((x) => x.app) };
  return { kind: "ambiguous", options: m.slice(0, 3).map((x) => x.app) };
}

// ───────────────────────────── index building ─────────────────────────────

const JUNK_NAME = /\b(uninstall|uninstaller|readme|read me|release notes|license|licence|documentation|help file|website|web site|manual|changelog|what'?s new|support center)\b/i;
const JUNK_TARGET = /\.(chm|txt|pdf|html?|url|rtf|md|xml|log|ini)$/i;

/** Merge raw shortcut + StartApps lists into a deduped, filtered index. */
export function mergeIndex(lnks: { n: string; p: string; t?: string }[], startApps: { n: string; id: string }[]): AppEntry[] {
  const byName = new Map<string, AppEntry>();
  for (const l of lnks) {
    if (!l?.n || !l.p) continue;
    if (JUNK_NAME.test(l.n) || (l.t && JUNK_TARGET.test(l.t))) continue;
    if (l.t && /^https?:/i.test(l.t)) continue;
    const key = normalizeName(l.n);
    if (!key || byName.has(key)) continue;
    byName.set(key, { name: l.n, kind: "lnk", target: l.p });
  }
  for (const a of startApps) {
    if (!a?.n || !a.id) continue;
    if (JUNK_NAME.test(a.n) || JUNK_TARGET.test(a.id) || /^https?:/i.test(a.id)) continue;
    const key = normalizeName(a.n);
    if (!key || byName.has(key)) continue;
    byName.set(key, { name: a.n, kind: "app", target: a.id });
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

const BUILD_SCRIPT = `
$sh = New-Object -ComObject WScript.Shell
$dirs = @([Environment]::GetFolderPath('CommonPrograms'), [Environment]::GetFolderPath('Programs'))
$lnk = New-Object System.Collections.Generic.List[object]
foreach ($d in $dirs) {
  if (-not $d -or -not (Test-Path -LiteralPath $d)) { continue }
  foreach ($f in (Get-ChildItem -LiteralPath $d -Recurse -Filter *.lnk -File -ErrorAction SilentlyContinue)) {
    $t = ''
    try { $t = $sh.CreateShortcut($f.FullName).TargetPath } catch { }
    $lnk.Add([pscustomobject]@{ n = $f.BaseName; p = $f.FullName; t = $t })
  }
}
$apps = New-Object System.Collections.Generic.List[object]
try { foreach ($a in (Get-StartApps)) { $apps.Add([pscustomobject]@{ n = $a.Name; id = $a.AppID }) } } catch { }
ConvertTo-Json -Compress -Depth 4 -InputObject ([pscustomobject]@{ lnk = $lnk.ToArray(); apps = $apps.ToArray() })
`;

const MAX_AGE_MS = 24 * 3600_000;

class AppIndexStore {
  private index: AppIndex | null = null;
  private building: Promise<AppIndex> | null = null;
  private file: string | null = null;
  private log: Logger | null = null;

  configure(dataDir: string, log?: Logger): void {
    this.file = path.join(dataDir, "cache", "apps.json");
    if (log) this.log = log;
  }

  private load(): AppIndex | null {
    if (this.index) return this.index;
    if (!this.file) return null;
    try {
      const j = JSON.parse(fs.readFileSync(this.file, "utf8")) as AppIndex;
      if (j && Array.isArray(j.apps) && typeof j.builtAt === "number") this.index = j;
    } catch {}
    return this.index;
  }

  /** Current index, building it if there is none. Triggers a background rebuild when stale. */
  async get(): Promise<AppIndex> {
    const idx = this.load();
    if (idx) {
      if (Date.now() - idx.builtAt > MAX_AGE_MS) void this.rebuild().catch(() => {});
      return idx;
    }
    return this.rebuild();
  }

  ageMs(): number {
    const idx = this.load();
    return idx ? Date.now() - idx.builtAt : Infinity;
  }

  rebuild(): Promise<AppIndex> {
    if (this.building) return this.building;
    const t0 = Date.now();
    this.building = (async () => {
      // One-shot process so the shared worker stays free for interactive calls.
      const r = await powershell(BUILD_SCRIPT, { timeoutMs: 60_000 });
      if (r.timedOut) throw new Error("Building the app index timed out");
      if (r.code !== 0) throw new Error(cleanPsError(r.stderr) || "Building the app index failed");
      const raw = JSON.parse(r.stdout.trim() || "{}") as { lnk?: unknown; apps?: unknown };
      const arr = <T,>(v: unknown): T[] => (Array.isArray(v) ? (v as T[]) : v ? [v as T] : []);
      const apps = mergeIndex(arr(raw.lnk), arr(raw.apps));
      const idx: AppIndex = { builtAt: Date.now(), apps };
      this.index = idx;
      if (this.file) {
        try {
          fs.mkdirSync(path.dirname(this.file), { recursive: true });
          fs.writeFileSync(this.file, JSON.stringify(idx));
        } catch (e) {
          this.log?.warn("could not write app index cache", { error: (e as Error).message });
        }
      }
      this.log?.info("app index built", { apps: apps.length, ms: Date.now() - t0 });
      return idx;
    })().finally(() => {
      this.building = null;
    });
    return this.building;
  }
}

export const appIndex = new AppIndexStore();

// ───────────────────────────── launching ─────────────────────────────

export async function launchApp(app: AppEntry): Promise<void> {
  if (app.kind === "app") {
    // explorer returns exit code 1 even on success; fire and forget.
    await new Promise<void>((resolve, reject) => {
      const c = spawn("explorer.exe", [`shell:AppsFolder\\${app.target}`], { windowsHide: true, detached: true, stdio: "ignore" });
      c.once("error", reject);
      c.once("spawn", () => {
        c.unref();
        resolve();
      });
    });
    return;
  }
  await shellOpenDetached(app.target);
}
