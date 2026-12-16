/**
 * File tools: find_files (Windows Search index, fallback bounded walk), read_file, write_file.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defineTool, ToolError, type ToolDef } from "../types.ts";
import { psw } from "../../util/psworker.ts";
import { psq } from "../../util/proc.ts";
import { fmtBytes, truncate, errMsg } from "../../util/misc.ts";
import { backupBeforeWrite, fileUndoSpec } from "../../activity.ts";
import { decodeText, extractFile } from "../../docs/extract.ts";
import { knownFolderPath, type KnownFolderName } from "../../util/knownfolders.ts";

export { decodeText };

/** Documents read_file converts to text. */
const DOC_READ_EXT = new Set([".pdf", ".docx", ".pptx", ".xlsx", ".xlsm"]);

// ───────────────────────────── paths ─────────────────────────────

const KNOWN_FOLDERS = ["desktop", "documents", "downloads", "pictures", "music", "videos", "onedrive"];

/** Where Windows really keeps the folder (User Shell Folders), so "Documents\x" is the Documents the user sees. */
function knownFolder(name: string): string {
  const n = name.toLowerCase();
  if (n === "onedrive") return process.env.OneDrive || path.join(os.homedir(), "OneDrive");
  return knownFolderPath(n as KnownFolderName);
}

/** Expand ~, %VAR%, $env:VAR, "Desktop\x"-style known-folder prefixes; relative paths are relative to the home folder. */
export function resolveUserPath(input: string, opts: PathOpts = {}): string {
  let p = String(input ?? "").trim().replace(/^["']|["']$/g, "");
  if (!p) throw new ToolError("No path given.");
  p = p.replace(/%([^%]+)%/g, (m, v: string) => process.env[v] ?? m);
  p = p.replace(/\$env:([A-Za-z_][A-Za-z0-9_]*)/gi, (m, v: string) => process.env[v] ?? m);
  if (p === "~" || p.startsWith("~/") || p.startsWith("~\\")) p = path.join(os.homedir(), p.slice(1));
  if (!path.isAbsolute(p)) {
    const first = p.split(/[\\/]/)[0].toLowerCase();
    if (KNOWN_FOLDERS.includes(first)) p = path.join(knownFolder(first), p.slice(first.length));
    else p = path.join(os.homedir(), p);
  }
  p = path.normalize(p);
  checkPath(p, opts);
  return canonicalPath(p);
}

/** How a caller treats network paths. The file tools (read_file, write_file, find_files, manage_files) pass
 *  `network: true`, the owner's choice (2026-11-22); everything else (open_target, read-aloud) refuses them. */
export interface PathOpts {
  network?: boolean;
}

/** What the file tools pass. */
export const NET: PathOpts = { network: true };

const DEVICE_PATH =
  "That's a device or raw disk path (\\\\.\\, \\\\?\\GLOBALROOT, a whole volume or a physical drive), not a file or folder. File tools only work on files and folders: writing there could wipe a disk.";

/**
 * Device paths are refused for every caller, before anything touches them: \\.\ (PhysicalDrive0, raw volumes),
 * \??\ (the NT namespace), \\?\ forms that name a device rather than a file (\\?\GLOBALROOT, \\?\PhysicalDrive0,
 * \\?\C: without a path, a bare \\?\Volume{...}), and a server's named pipes and mailslots. \\?\C:\..., \\?\UNC\...
 * and \\?\Volume{...}\file are ordinary files behind the long-path prefix.
 * With `network`, UNC (\\host\share) and WebDAV (\\host@SSL\..., DavWWWRoot) paths are allowed: even a stat of one
 * makes Windows sign in to that server and hand it the user's NTLM hash, which the owner accepted for file tools.
 * Without it they are refused. A network drive mapped to a letter (Z:\...) always works.
 */
function checkPath(p: string, opts: PathOpts): void {
  if (/^[\\/]{2}\.([\\/]|$)/.test(p) || /^[\\/]\?\?([\\/]|$)/.test(p) || /^[\\/][?.]([\\/]|$)/.test(p)) throw new ToolError(DEVICE_PATH);
  const ns = /^[\\/]{2}\?[\\/](.*)$/.exec(p);
  if (ns) {
    const rest = ns[1];
    if (/^[a-z]:[\\/]/i.test(rest)) return;
    if (/^unc[\\/]/i.test(rest)) return checkUnc(rest.slice(4), opts);
    if (/^volume\{[0-9a-f-]+\}[\\/][^\\/]/i.test(rest)) return;
    throw new ToolError(DEVICE_PATH);
  }
  if (/^[\\/]{2}/.test(p)) return checkUnc(p.slice(2), opts);
  if (!opts.network && /@ssl(@\d+)?[\\/]|DavWWWRoot/i.test(p)) throw new ToolError("WebDAV paths aren't allowed for this tool.");
}

/** `rest`: the UNC path after its leading \\ ("host\share\..."). */
function checkUnc(rest: string, opts: PathOpts): void {
  const [host = "", share = ""] = rest.split(/[\\/]/);
  if (!host || host === "." || host === "?" || /^(pipe|mailslot|ipc\$)$/i.test(share)) throw new ToolError(DEVICE_PATH);
  if (!opts.network) throw new ToolError("Network (UNC) and WebDAV paths aren't allowed for this tool. Use a mapped drive letter for a network folder.");
}

function isThisPc(host: string): boolean {
  const h = host.toLowerCase().replace(/^\[|\]$/g, "");
  const me = os.hostname().toLowerCase();
  return h === "localhost" || h === "::1" || /^127\./.test(h) || h === me || h.startsWith(me + ".");
}

/**
 * The same place without the long-path prefix (\\?\C:\x → C:\x, \\?\UNC\h\s → \\h\s), and this PC's own drive
 * shares as the drive (\\localhost\C$\x → C:\x, ADMIN$ → the Windows folder), so the sensitive-folder and
 * Downloads checks see where it really is. Node adds the long-path prefix itself when it needs one.
 */
export function canonicalPath(p: string): string {
  let s = p;
  const ns = /^[\\/]{2}\?[\\/](.*)$/.exec(s);
  if (ns && /^[a-z]:[\\/]/i.test(ns[1])) s = ns[1];
  else if (ns && /^unc[\\/]/i.test(ns[1])) s = "\\\\" + ns[1].slice(4);
  const unc = /^[\\/]{2}([^\\/]+)[\\/]([^\\/]+)(.*)$/.exec(s);
  if (unc && isThisPc(unc[1])) {
    const drive = /^([a-z])\$$/i.exec(unc[2]);
    if (drive) s = `${drive[1].toUpperCase()}:\\${unc[3].replace(/^[\\/]+/, "")}`;
    else if (/^admin\$$/i.test(unc[2])) s = path.join(process.env.SystemRoot ?? "C:\\Windows", unc[3]);
  }
  return s === p ? p : path.normalize(s);
}

/**
 * When a file's text is outside text (ToolResult.untrusted): a download (Windows's Mark of the Web, the
 * Zone.Identifier stream browsers and mail programs add: Internet or untrusted zone) or anything in Downloads.
 */
export function outsideFile(p: string): string | undefined {
  try {
    const zone = fs.readFileSync(`${p}:Zone.Identifier`, "utf8");
    const m = /ZoneId\s*=\s*(\d+)/i.exec(zone);
    if (!m || Number(m[1]) >= 3) return "a downloaded file";
  } catch {}
  const dl = path.normalize(knownFolder("downloads")).toLowerCase().replace(/[\\/]+$/, "");
  const lp = path.normalize(p).toLowerCase();
  if (lp === dl || lp.startsWith(dl + path.sep)) return "a file from your Downloads folder";
  return undefined;
}

// ───────────────────────────── sensitive paths ─────────────────────────────

const SENSITIVE_NAME = /(^|[\\/])(\.env(\..*)?|\.npmrc|\.netrc|\.git-credentials|\.pgpass|id_(rsa|dsa|ecdsa|ed25519)(\.pub)?|known_hosts|credentials(\.json)?|auth\.json|\.credentials\.json|local-token|keystore\.properties|login data|cookies|web data|key[34]\.db|logins\.json)$/i;
const SENSITIVE_EXT = /\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk|asc|gpg)$/i;

function sensitiveRoots(dataDir?: string): string[] {
  const home = os.homedir();
  const appdata = process.env.APPDATA ?? path.join(home, "AppData", "Roaming");
  const local = process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local");
  return [
    dataDir ?? "",
    path.join(appdata, "Argus"),
    path.join(appdata, "Jarvis"), // its name before 1.20
    path.join(home, ".jarvis-keys"),
    path.join(home, ".argus-keys"), // in case the release keys follow the app's new name
    path.join(home, ".ssh"),
    path.join(home, ".gnupg"),
    path.join(home, ".aws"),
    path.join(home, ".azure"),
    path.join(home, ".kube"),
    path.join(home, ".docker"),
    path.join(home, ".claude"),
    path.join(home, ".claude.json"),
    path.join(home, ".claude_second"),
    path.join(home, ".codex"),
    path.join(home, ".t3", "userdata"),
    path.join(home, ".config", "gh"),
    path.join(appdata, "GitHub CLI"),
    path.join(appdata, "Microsoft", "Credentials"),
    path.join(appdata, "Microsoft", "Protect"),
    path.join(local, "Microsoft", "Credentials"),
    path.join(local, "Google", "Chrome", "User Data"),
    path.join(local, "Microsoft", "Edge", "User Data"),
    path.join(local, "BraveSoftware"),
    path.join(appdata, "Mozilla", "Firefox", "Profiles"),
    path.join(appdata, "Microsoft", "Windows", "Start Menu", "Programs", "Startup"),
  ].filter(Boolean);
}

/**
 * Where a path really is: links followed from the nearest folder that exists, \\?\ and this PC's own C$ shares
 * undone (canonicalPath). Device paths (network ones too, unless `network`) are refused first.
 */
function realPlace(p: string, opts: PathOpts): string {
  checkPath(p, opts);
  let real = canonicalPath(p);
  // On another server each missing level is a network round trip: look at the path and its folder only.
  const remote = /^[\\/]{2}/.test(real);
  for (let dir = real, rest = "", tries = 0; ; tries++) {
    try {
      real = canonicalPath(rest ? path.join(fs.realpathSync.native(dir), rest) : fs.realpathSync.native(dir));
      break;
    } catch {
      const up = path.dirname(dir);
      if (up === dir || (remote && tries >= 1)) break;
      rest = rest ? path.join(path.basename(dir), rest) : path.basename(dir);
      dir = up;
    }
  }
  if (/^[\\/]{2}\?[\\/]/.test(real)) throw new ToolError("I couldn't tell which drive that volume path is on, so I can't use it. Give a drive letter instead.");
  return real;
}

/**
 * The file tools' check (read_file, write_file, find_files, manage_files): only device and raw-disk paths are
 * refused. The owner's decision (2026-11-22, told the risks): every model may read any file, credential stores,
 * keys and Argus's own data included, and a frontier model may write them; whether a call asks is autonomy.ts's
 * business (a runnable file stays `dangerous`, so a standard-tier model asks).
 */
export function assertFileToolPath(p: string, opts: PathOpts = NET): void {
  realPlace(p, opts);
}

/**
 * For features other than the file tools (read-aloud of a file): refuse credential stores, Argus's own auth
 * material and device and network paths. A share the user made of a sensitive folder is only caught by file name.
 */
export function assertNotSensitive(p: string, dataDir?: string, opts: PathOpts = {}): void {
  const real = realPlace(p, opts);
  const norm = (x: string) => path.normalize(x).toLowerCase().replace(/[\\/]+$/, "");
  const r = norm(real);
  for (const root of sensitiveRoots(dataDir)) {
    const n = norm(root);
    if (r === n || r.startsWith(n + path.sep)) throw new ToolError("That location holds credentials or Argus's own keys, so I can't access it.");
  }
  if (SENSITIVE_NAME.test(r) || SENSITIVE_EXT.test(r)) throw new ToolError("That looks like a credentials or key file, so I can't access it.");
}

export function userSearchRoots(): string[] {
  const roots = ["desktop", "documents", "downloads", "pictures", "music", "videos"].map(knownFolder);
  const od = process.env.OneDrive;
  if (od) roots.push(od);
  return [...new Set(roots)].filter((r) => fs.existsSync(r));
}

// ───────────────────────────── find_files ─────────────────────────────

const KIND_EXT: Record<string, string[]> = {
  document: [".pdf", ".doc", ".docx", ".odt", ".rtf", ".txt", ".md", ".xls", ".xlsx", ".csv", ".ppt", ".pptx"],
  picture: [".jpg", ".jpeg", ".png", ".gif", ".bmp", ".webp", ".heic", ".tif", ".tiff", ".svg", ".raw"],
  music: [".mp3", ".flac", ".wav", ".m4a", ".aac", ".ogg", ".wma", ".opus"],
  video: [".mp4", ".mkv", ".mov", ".avi", ".wmv", ".webm", ".m4v"],
  program: [".exe", ".msi", ".lnk", ".bat", ".cmd", ".ps1"],
};

const SKIP_DIRS = /[\\/](node_modules|\.git|\.venv|venv|__pycache__|site-packages|\.cache|\.npm|\.nuget|AppData|\$Recycle\.Bin)([\\/]|$)/i;
/** Directory names the fallback walk never descends into (dot-folders are skipped too). */
const SKIP_NAME = /^(node_modules|venv|__pycache__|site-packages|AppData|\$Recycle\.Bin)$/i;

interface FoundFile {
  path: string;
  size?: number;
  modified?: number;
  folder: boolean;
}

/** Escape a user term for a Windows Search SQL LIKE pattern; * and ? act as wildcards. */
export function likePattern(term: string): string {
  const esc = term.replace(/'/g, "''").replace(/\[/g, "[[]").replace(/%/g, "[%]").replace(/_/g, "[_]");
  return esc.replace(/\*/g, "%").replace(/\?/g, "_");
}

function queryWords(q: string): string[] {
  return q
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 6);
}

export function buildSearchSql(opts: { query: string; folder?: string; kind?: string; extension?: string; top: number }): string {
  const where: string[] = [];
  const words = queryWords(opts.query);
  // A single term with explicit wildcards is used as-is; otherwise every word must appear in the name.
  if (words.length === 1 && /[*?]/.test(words[0])) where.push(`System.FileName LIKE '${likePattern(words[0])}'`);
  else for (const w of words) where.push(`System.FileName LIKE '%${likePattern(w)}%'`);
  if (opts.folder) where.push(`SCOPE='file:${opts.folder.replace(/'/g, "''")}'`);
  if (opts.extension) where.push(`System.FileExtension = '.${opts.extension.replace(/^\./, "").replace(/'/g, "''")}'`);
  if (opts.kind && opts.kind !== "any") where.push(`System.Kind = '${opts.kind}'`);
  return `SELECT TOP ${opts.top} System.ItemPathDisplay, System.Size, System.DateModified, System.Kind FROM SystemIndex WHERE ${where.join(
    " AND ",
  )} ORDER BY System.DateModified DESC`;
}

async function searchIndex(sql: string, signal?: AbortSignal): Promise<FoundFile[]> {
  const script = `
$conn = New-Object -ComObject ADODB.Connection
$conn.Open("Provider=Search.CollatorDSO;Extended Properties='Application=Windows';")
try {
  $rs = New-Object -ComObject ADODB.Recordset
  $rs.Open(${psq(sql)}, $conn)
  $out = New-Object System.Collections.Generic.List[object]
  while (-not $rs.EOF) {
    $m = $rs.Fields.Item('System.DateModified').Value
    $out.Add(@{ p = [string]$rs.Fields.Item('System.ItemPathDisplay').Value; s = $rs.Fields.Item('System.Size').Value; t = [string](@($rs.Fields.Item('System.Kind').Value) -join ','); m = $(if ($m) { ([DateTimeOffset][datetime]$m).ToUnixTimeMilliseconds() } else { $null }) })
    $rs.MoveNext()
  }
  $rs.Close()
  ConvertTo-Json -Compress -InputObject $out.ToArray()
} finally { $conn.Close() }
`;
  const rows = await psw.json<{ p: string; s: number | null; t: string; m: number | null }[] | null>(script, { timeoutMs: 15_000, signal });
  return (rows ?? []).map((r) => ({
    path: r.p,
    size: r.s ?? undefined,
    modified: r.m ?? undefined,
    folder: /(^|,)folder(,|$)/.test(r.t ?? ""),
  }));
}

function wildcardToRegex(term: string): RegExp {
  const esc = term.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".");
  return new RegExp(/[*?]/.test(term) ? `^${esc}$` : esc, "i");
}

/** Bounded breadth-first walk of user folders, used when the search index is unavailable. */
export async function walkFind(opts: {
  query: string;
  roots: string[];
  kind?: string;
  extension?: string;
  limit: number;
  budgetMs?: number;
  signal?: AbortSignal;
}): Promise<{ files: FoundFile[]; complete: boolean }> {
  const res = queryWords(opts.query).map(wildcardToRegex);
  const exts = opts.extension ? ["." + opts.extension.replace(/^\./, "").toLowerCase()] : opts.kind && KIND_EXT[opts.kind] ? KIND_EXT[opts.kind] : null;
  const deadline = Date.now() + (opts.budgetMs ?? 4000);
  const queue = [...opts.roots];
  const out: FoundFile[] = [];
  let dirs = 0;
  while (queue.length) {
    if (Date.now() > deadline || dirs > 30_000 || opts.signal?.aborted) return { files: out, complete: false };
    const dir = queue.shift()!;
    dirs++;
    let entries: fs.Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      const full = path.join(dir, e.name);
      const isDir = e.isDirectory();
      if (isDir && !e.name.startsWith(".") && !SKIP_NAME.test(e.name)) queue.push(full);
      if (!res.every((r) => r.test(e.name))) continue;
      if (opts.kind === "folder" && !isDir) continue;
      if (exts && (isDir || !exts.includes(path.extname(e.name).toLowerCase()))) continue;
      let size: number | undefined;
      let modified: number | undefined;
      try {
        const st = await fsp.stat(full);
        size = isDir ? undefined : st.size;
        modified = st.mtimeMs;
      } catch {}
      out.push({ path: full, size, modified, folder: isDir });
      if (out.length >= opts.limit) return { files: out, complete: false };
    }
  }
  return { files: out, complete: true };
}

function fmtDate(ms?: number): string {
  if (!ms) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatFound(files: FoundFile[]): string {
  return files
    .map((f, i) => {
      const meta = [f.folder ? "folder" : f.size != null ? fmtBytes(f.size) : "", f.modified ? `modified ${fmtDate(f.modified)}` : ""].filter(Boolean).join(", ");
      return `${i + 1}. ${f.path}${meta ? ` (${meta})` : ""}`;
    })
    .join("\n");
}

const findFiles = defineTool<{ query: string; folder?: string; kind?: string; extension?: string; limit?: number }>({
  name: "find_files",
  description:
    "Find files or folders on this PC by name (Windows Search index, else the usual user folders). Every word of query must be in the name; * and ? work. Returns paths with size and date, newest first.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string", description: "e.g. \"tax return 2024\" or \"*.pdf\"" },
      folder: { type: "string", description: "Optional, e.g. \"Documents\"" },
      kind: { type: "string", enum: ["any", "document", "picture", "music", "video", "folder", "program"], description: "Default any." },
      extension: { type: "string", description: "e.g. \"pdf\"" },
      limit: { type: "integer", description: "Default 20, max 100." },
    },
    required: ["query"],
  },
  risk: "safe",
  label: (a) => `Searching for "${truncate(a.query ?? "", 40)}"`,
  timeoutMs: 30_000,
  async run(a, ctx) {
    const query = String(a.query ?? "").trim();
    if (!query) throw new ToolError("Give part of the file name to search for.");
    const limit = Math.max(1, Math.min(100, Math.round(a.limit ?? 20)));
    const folder = a.folder ? resolveUserPath(a.folder, NET) : undefined;
    if (folder && !fs.existsSync(folder)) throw new ToolError(`Folder not found: ${folder}`);
    const kind = a.kind && a.kind !== "any" ? a.kind : undefined;
    const extension = a.extension?.trim() || undefined;
    let files: FoundFile[] = [];
    let source = "Windows Search";
    let indexError = "";
    try {
      const sql = buildSearchSql({ query, folder, kind, extension, top: Math.min(400, limit * 4) });
      // Hide dependency/cache folders unless the user explicitly searched inside one.
      const skip = (p: string) => SKIP_DIRS.test(folder ? p.slice(folder.length) : p);
      files = (await searchIndex(sql, ctx.signal)).filter((f) => !skip(f.path)).slice(0, limit);
    } catch (e) {
      indexError = errMsg(e);
      ctx.log.debug("windows search failed; walking", { error: indexError });
    }
    let complete = true;
    // Index unavailable, or nothing found in a specific folder (it may not be indexed) → bounded walk.
    // User folders are indexed by default, so an empty index answer without a folder is trusted.
    if (files.length === 0 && (indexError || folder)) {
      const roots = folder ? [folder] : userSearchRoots();
      const r = await walkFind({ query, roots, kind, extension, limit, budgetMs: 5000, signal: ctx.signal });
      if (r.files.length || indexError) {
        files = r.files.sort((x, y) => (y.modified ?? 0) - (x.modified ?? 0));
        source = "folder scan";
        complete = r.complete;
      }
    }
    const where = folder ? ` in ${folder}` : "";
    if (files.length === 0) {
      return `No files matching "${query}"${where}${complete ? "" : " (scan was cut short; try a narrower folder)"}.`;
    }
    return `Found ${files.length} match${files.length === 1 ? "" : "es"} for "${query}"${where} (${source}${complete ? "" : ", partial scan"}):\n${formatFound(files)}`;
  },
});

// ───────────────────────────── read_file ─────────────────────────────

const BINARY_EXT = new Set(
  ".exe .dll .sys .msi .zip .7z .rar .gz .tar .iso .img .png .jpg .jpeg .gif .bmp .webp .ico .heic .tif .tiff .mp3 .wav .flac .m4a .ogg .mp4 .mkv .mov .avi .webm .pdf .doc .docx .xls .xlsx .ppt .pptx .odt .psd .bin .dat .db .sqlite .pyc .class .o .obj .lib .pdb .woff .woff2 .ttf .otf .onnx .safetensors .gguf .pt .ckpt".split(
    " ",
  ),
);

const readFile = defineTool<{ path: string; start_line?: number; end_line?: number; max_chars?: number }>({
  name: "read_file",
  description:
    "Read a file as text: code, notes, logs, CSV, JSON… (PDF, .docx, .pptx and .xlsx are converted). A folder lists its contents. Long files are truncated: page with start_line/end_line.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative to the user's home, e.g. \"Desktop\\notes.txt\"" },
      start_line: { type: "integer", description: "1-based." },
      end_line: { type: "integer", description: "Inclusive." },
      max_chars: { type: "integer", description: "Default 20000, max 100000." },
    },
    required: ["path"],
  },
  risk: "safe",
  label: (a) => `Reading ${path.basename(String(a.path ?? "file"))}`,
  async run(a, ctx) {
    const p = resolveUserPath(a.path, NET);
    assertFileToolPath(p);
    let st: fs.Stats;
    try {
      st = await fsp.stat(p);
    } catch {
      throw new ToolError(`File not found: ${p}`);
    }
    if (st.isDirectory()) {
      const entries = await fsp.readdir(p, { withFileTypes: true }).catch(() => [] as fs.Dirent[]);
      const dirs = entries.filter((e) => e.isDirectory()).map((e) => e.name + "\\");
      const files = entries.filter((e) => !e.isDirectory()).map((e) => e.name);
      const all = [...dirs, ...files];
      return `${p} is a folder with ${dirs.length} folders and ${files.length} files:\n${all.slice(0, 200).join("\n")}${all.length > 200 ? `\n… and ${all.length - 200} more` : ""}`;
    }
    const ext = path.extname(p).toLowerCase();
    const isDoc = DOC_READ_EXT.has(ext);
    if (isDoc && st.size > 50 * 1024 * 1024) throw new ToolError(`${path.basename(p)} is too large to read (${fmtBytes(st.size)}; the limit for documents is 50 MB).`);
    if (BINARY_EXT.has(ext) && !isDoc) throw new ToolError(`${path.basename(p)} is a binary ${ext} file (${fmtBytes(st.size)}); read_file only reads plain text.`);
    const maxRead = isDoc ? 50 * 1024 * 1024 : 20 * 1024 * 1024;
    let buf: Buffer;
    try {
      if (st.size <= maxRead) buf = await fsp.readFile(p);
      else {
        const fh = await fsp.open(p, "r");
        try {
          buf = Buffer.alloc(maxRead);
          const { bytesRead } = await fh.read(buf, 0, maxRead, 0);
          buf = buf.subarray(0, bytesRead);
        } finally {
          await fh.close();
        }
      }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      throw new ToolError(code === "EBUSY" || code === "EPERM" || code === "EACCES" ? `Can't read ${p}: access denied or file in use.` : `Can't read ${p}: ${errMsg(e)}`);
    }
    let text: string | null;
    let docNote = "";
    if (isDoc) {
      try {
        const x = await extractFile(path.basename(p), "", buf);
        text = x.text;
        docNote = x.note ? `, ${x.note}` : "";
      } catch (e) {
        throw new ToolError(`Couldn't read ${path.basename(p)}: ${errMsg(e)}`);
      }
      if (!text.trim()) return `${p} (${fmtBytes(st.size)}${docNote}): no readable text was found in it.`;
    } else text = decodeText(buf);
    if (text === null) throw new ToolError(`${path.basename(p)} looks like a binary file (${fmtBytes(st.size)}); read_file only reads plain text and documents.`);
    const lines = text.split(/\r?\n/);
    const total = lines.length;
    const maxChars = Math.max(500, Math.min(100_000, Math.round(a.max_chars ?? 20_000)));
    let from = 1;
    let to = total;
    if (a.start_line != null || a.end_line != null) {
      from = Math.max(1, Math.round(a.start_line ?? 1));
      to = Math.min(total, Math.round(a.end_line ?? total));
      if (from > total) throw new ToolError(`${path.basename(p)} has only ${total} lines.`);
      if (to < from) throw new ToolError("end_line must be ≥ start_line.");
    }
    let body = lines.slice(from - 1, to).join("\n");
    let shownTo = to;
    let cut = false;
    if (body.length > maxChars) {
      body = body.slice(0, maxChars);
      const nl = body.lastIndexOf("\n");
      if (nl > maxChars * 0.5) body = body.slice(0, nl);
      shownTo = from + body.split("\n").length - 1;
      cut = true;
    }
    const range = from !== 1 || shownTo !== total ? `, showing lines ${from}-${shownTo}` : "";
    const partial = st.size > maxRead ? ` (only the first ${fmtBytes(maxRead)} were read)` : "";
    const tail = cut ? `\n[… truncated at ${maxChars} chars; continue with start_line=${shownTo + 1}]` : "";
    const out = `${p} (${fmtBytes(st.size)}${docNote}, ${total} lines${range})${partial}:\n${body}${tail}`;
    const outside = outsideFile(p);
    return outside ? { text: out, untrusted: outside } : out;
  },
});

// ───────────────────────────── write_file ─────────────────────────────

/** Files Windows runs (or runs code from) when opened, and the folders it runs things from by itself. */
export const RUNNABLE_EXT = new Set(
  ".exe .com .bat .cmd .ps1 .psm1 .psd1 .ps1xml .vbs .vbe .js .jse .wsf .wsh .wsc .msi .msp .scr .hta .reg .cpl .pif .jar .lnk .url .appref-ms .application .msc .chm .scf .inf .sct .xll .library-ms .search-ms .searchconnector-ms .settingcontent-ms .gadget .diagcab .cab .appx .msix .appinstaller .vhd .vhdx .iso .img .docm .dotm .xlsm .xltm .xlam .pptm .potm .ppam .sldm".split(" "),
);

/** write_file into somewhere that runs by itself (Startup, the PowerShell profile) or a runnable file type. */
export function runnableTarget(p: string): boolean {
  const lp = path.normalize(p).toLowerCase();
  if (RUNNABLE_EXT.has(path.extname(lp))) return true;
  if (/[\\/]start menu[\\/]programs[\\/]startup([\\/]|$)/.test(lp)) return true;
  return /[\\/](windowspowershell|powershell)[\\/][^\\/]*profile\.ps1$/.test(lp);
}

const writeFile = defineTool<{ path: string; content: string; mode?: "create" | "overwrite" | "append" }>({
  name: "write_file",
  description:
    "Write a text file (create, overwrite or append; creates missing folders): notes, drafts, scripts or lists the user asked for.",
  parameters: {
    type: "object",
    properties: {
      path: { type: "string", description: "Relative to the user's home, e.g. \"Desktop\\list.txt\"" },
      content: { type: "string" },
      mode: { type: "string", enum: ["create", "overwrite", "append"], description: "create (default; fails if the file exists), overwrite or append." },
    },
    required: ["path", "content"],
  },
  risk: "risky",
  // A script or program written to disk is one double-click (or one login) from running: as strong as PowerShell.
  check: (a) => {
    try {
      return runnableTarget(resolveUserPath(a.path, NET)) ? { risk: "dangerous" as const } : undefined;
    } catch {
      return undefined; // run() reports the bad path
    }
  },
  label: (a) => `${a.mode === "append" ? "Appending to" : "Writing"} ${path.basename(String(a.path ?? "file"))}`,
  confirm(a) {
    let p = String(a.path);
    try {
      p = resolveUserPath(a.path, NET);
    } catch {}
    const mode = a.mode ?? "create";
    const content = String(a.content ?? "");
    const lines = content.split(/\r?\n/);
    const preview = lines.slice(0, 8).map((l) => truncate(l, 160)).join("\n");
    const more = lines.length > 8 ? `\n… (${lines.length} lines total)` : "";
    const verb = mode === "append" ? "Append to" : mode === "overwrite" ? "Overwrite" : "Create";
    return { title: `${verb} ${path.basename(p)}?`, detail: `${p}\n${content.length} chars\n\n${preview}${more}` };
  },
  async run(a, ctx) {
    const p = resolveUserPath(a.path, NET);
    assertFileToolPath(p);
    const mode = a.mode ?? "create";
    const content = String(a.content ?? "");
    let exists = false;
    try {
      const st = await fsp.stat(p);
      if (st.isDirectory()) throw new ToolError(`${p} is a folder; give a file path.`);
      exists = true;
    } catch (e) {
      if (e instanceof ToolError) throw e;
    }
    if (mode === "create" && exists) throw new ToolError(`${p} already exists. Use mode "overwrite" to replace it or "append" to add to it.`);
    // Activity log: keep the previous contents so the write can be undone.
    const before = await backupBeforeWrite(ctx.dataDir, p);
    try {
      await fsp.mkdir(path.dirname(p), { recursive: true });
      if (mode === "append") await fsp.appendFile(p, content, "utf8");
      // "create" must never clobber a file that appeared after the existence check: exclusive create.
      else await fsp.writeFile(p, content, { encoding: "utf8", flag: mode === "create" ? "wx" : "w" });
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EACCES" || code === "EPERM") throw new ToolError(`Permission denied writing ${p}.`);
      if (code === "EBUSY") throw new ToolError(`${p} is in use by another program.`);
      if (code === "EEXIST") throw new ToolError(`${p} already exists. Use mode "overwrite" to replace it or "append" to add to it.`);
      throw new ToolError(`Couldn't write ${p}: ${errMsg(e)}`);
    }
    const size = (await fsp.stat(p)).size;
    const verb = mode === "append" ? "Appended" : exists ? "Overwrote" : "Created";
    const undo = await fileUndoSpec(p, before);
    return { text: `${verb} ${p} (${content.length} chars written, file is now ${fmtBytes(size)}).`, summary: `${mode === "append" ? "Appended to" : "Wrote"} ${p}`, ...(undo ? { undo } : {}) };
  },
});

export const fileTools: ToolDef[] = [findFiles, readFile, writeFile] as ToolDef[];
