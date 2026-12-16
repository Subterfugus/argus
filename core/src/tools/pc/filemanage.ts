/**
 * File management: manage_files (move, copy, rename, make a folder, delete to the Recycle Bin, and organize: sort a
 * folder's loose files into subfolders by type or date, previewed before anything moves). One tool, to keep the
 * local model's prompt small.
 *
 * Never permanent: "delete" only ever sends to the Recycle Bin, and is refused on drives that have none
 * (removable and network drives, where Windows would delete for good). Nothing is overwritten: a name that's
 * taken gets " (2)". The same path rules as the other file tools apply (no device or raw-disk paths;
 * any other file or folder, credential ones included); Windows's own folders and whole drives are refused for moves and deletes. Putting a file where
 * Windows runs it by itself (a PowerShell profile) is dangerous, like write_file.
 */
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { defineTool, ToolError, type ToolDef, type ToolResult } from "../types.ts";
import { psw } from "../../util/psworker.ts";
import { psq } from "../../util/proc.ts";
import { errMsg, fmtBytes } from "../../util/misc.ts";
import { assertFileToolPath, NET, resolveUserPath, runnableTarget } from "./files.ts";

/** A path Windows runs by itself (a PowerShell profile, Startup): runnableTarget minus "any runnable file type",
 *  since moving an existing installer between folders creates nothing new to run. */
function runsByItself(p: string): boolean {
  return runnableTarget(p) && /[\\/](start menu[\\/]programs[\\/]startup|(windows)?powershell[\\/][^\\/]*profile\.ps1$)/i.test(p);
}

/** Seams for tests: sending to the Recycle Bin, and the drive type of a path. */
export const fileManageDeps = {
  recycle: async (p: string, isDir: boolean): Promise<void> => {
    await psw.run(
      `Add-Type -AssemblyName Microsoft.VisualBasic
[Microsoft.VisualBasic.FileIO.FileSystem]::${isDir ? "DeleteDirectory" : "DeleteFile"}(${psq(p)}, [Microsoft.VisualBasic.FileIO.UIOption]::OnlyErrorDialogs, [Microsoft.VisualBasic.FileIO.RecycleOption]::SendToRecycleBin)`,
      { timeoutMs: 60_000 },
    );
  },
  driveType: async (p: string): Promise<string> => (await psw.run(`[string]([System.IO.DriveInfo]::new(${psq(path.parse(p).root)}).DriveType)`, { timeoutMs: 10_000 })).trim(),
  now: () => Date.now(),
};

const norm = (x: string) => path.normalize(x).toLowerCase().replace(/[\\/]+$/, "");
const under = (p: string, root: string) => {
  const a = norm(p);
  const b = norm(root);
  return a === b || a.startsWith(b + path.sep);
};

/** Places a move, rename or delete must never touch: a whole drive, the home folder itself, Windows and programs. */
export function assertMovable(p: string): void {
  const n = norm(p);
  if (norm(path.parse(p).root) === n) throw new ToolError("That's a whole drive; I won't move or delete it.");
  if (n === norm(os.homedir())) throw new ToolError("That's your home folder; I won't move or delete it.");
  const sys = [process.env.SystemRoot || "C:\\Windows", process.env.ProgramFiles || "C:\\Program Files", process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", process.env.ProgramData || "C:\\ProgramData"];
  for (const r of sys) if (under(p, r)) throw new ToolError(`${p} is in ${r}, which belongs to Windows or installed programs; I won't move or delete things there.`);
  const top = ["desktop", "documents", "downloads", "pictures", "music", "videos"].map((k) => path.join(os.homedir(), k[0]!.toUpperCase() + k.slice(1)));
  if (top.some((t) => norm(t) === n)) throw new ToolError(`${p} is one of your main folders; I won't move or delete it (I can move what's inside).`);
}

/** A free name next to `p`: "a.txt" → "a (2).txt". */
export function freeName(p: string, exists: (x: string) => boolean = fs.existsSync): string {
  if (!exists(p)) return p;
  const ext = path.extname(p);
  const base = p.slice(0, p.length - ext.length);
  for (let i = 2; i < 1000; i++) {
    const c = `${base} (${i})${ext}`;
    if (!exists(c)) return c;
  }
  throw new ToolError(`Too many files named like ${path.basename(p)} already.`);
}

/** Where a move/copy lands: inside `to` when it is an existing folder (or ends with a slash), else at `to`. */
export function destinationFor(src: string, to: string): string {
  let isDir = /[\\/]$/.test(to);
  try {
    isDir ||= fs.statSync(to).isDirectory();
  } catch {}
  return isDir ? path.join(to, path.basename(src)) : to;
}

type Action = "move" | "copy" | "rename" | "make_folder" | "delete" | "organize";
interface ManageArgs extends Record<string, unknown> {
  action: Action;
  path: string;
  to?: string;
  by?: OrganizeBy;
  apply?: boolean;
}

function resolveBoth(a: ManageArgs, dataDir?: string): { src: string; dest?: string } {
  const src = resolveUserPath(a.path, NET);
  assertFileToolPath(src);
  if (a.action === "make_folder" || a.action === "delete" || a.action === "organize") return { src };
  const raw = String(a.to ?? "").trim();
  if (!raw) throw new ToolError(`${a.action} needs "to" (${a.action === "rename" ? "the new name" : "where to"}).`);
  let dest: string;
  if (a.action === "rename") {
    if (/[\\/]/.test(raw)) throw new ToolError('For rename, "to" is just the new name; use move to put it somewhere else.');
    if (/[<>:"|?*]/.test(raw)) throw new ToolError(`"${raw}" has characters Windows doesn't allow in names.`);
    dest = path.join(path.dirname(src), raw);
  } else dest = destinationFor(src, resolveUserPath(raw, NET));
  assertFileToolPath(dest);
  return { src, dest };
}

export const manageFilesTool = defineTool<ManageArgs>({
  name: "manage_files",
  description:
    "Move, copy, rename (to = new name), make_folder, delete (to the Recycle Bin only), or organize a folder's loose files into subfolders by type, month or year. Never overwrites. organize: call without apply to preview, show the user, then apply=true.",
  parameters: {
    type: "object",
    properties: {
      action: { type: "string", enum: ["move", "copy", "rename", "make_folder", "delete", "organize"] },
      path: { type: "string" },
      to: { type: "string", description: "A folder, a full path, or the new name" },
      by: { type: "string", enum: ["type", "month", "year"] },
      apply: { type: "boolean" },
    },
    required: ["action", "path"],
  },
  // Reading a folder for an organize preview changes nothing; everything else is risky (check).
  risk: "safe",
  check(a) {
    if (a.action === "organize") return a.apply ? { risk: "risky" as const } : undefined;
    try {
      const { dest } = resolveBoth(a);
      // Somewhere Windows runs things from by itself (the PowerShell profile, Startup).
      if (dest && a.action !== "make_folder" && runsByItself(dest)) return { risk: "dangerous" as const };
    } catch {}
    return { risk: "risky" as const };
  },
  label: (a) => {
    const n = path.basename(String(a.path ?? ""));
    if (a.action === "organize") return `${a.apply ? "Sorting" : "Planning how to sort"} ${n}`;
    const verb = { move: "Moving", copy: "Copying", rename: "Renaming", make_folder: "Making folder", delete: "Recycling" }[a.action] ?? "Managing";
    return `${verb} ${n}`;
  },
  // The card: for organize, the whole plan (what moves where).
  async prepare(a, ctx) {
    if (a.action === "organize") {
      const { dir, plan, bytes } = await organizePlan(a.path, a.by ?? "type", ctx.dataDir);
      return { title: `Sort ${path.basename(dir)} by ${a.by ?? "type"}?`, detail: describePlan(dir, plan, bytes) };
    }
    let src = String(a.path);
    let dest = a.to ? String(a.to) : "";
    try {
      const r = resolveBoth(a);
      src = r.src;
      dest = r.dest ?? "";
    } catch {}
    const verb = { move: "Move", copy: "Copy", rename: "Rename", make_folder: "Make folder", delete: "Move to the Recycle Bin" }[a.action];
    return { title: `${verb}: ${path.basename(src)}?`, detail: dest ? `${src}
→ ${dest}` : src };
  },
  timeoutMs: 120_000,
  async run(a, ctx) {
    if (a.action === "organize") return organize(a.path, a.by ?? "type", !!a.apply, ctx);
    const { src, dest } = resolveBoth(a, ctx.dataDir);
    if (a.action === "make_folder") {
      if (fs.existsSync(src)) return fs.statSync(src).isDirectory() ? `${src} already exists.` : `${src} is a file, not a folder.`;
      await fsp.mkdir(src, { recursive: true });
      return { text: `Made the folder ${src}.`, summary: `Made folder ${src}` };
    }
    let st: fs.Stats;
    try {
      st = await fsp.stat(src);
    } catch {
      throw new ToolError(`${src} doesn't exist.`);
    }
    if (a.action === "delete") {
      assertMovable(src);
      const type = await fileManageDeps.driveType(src).catch(() => "Unknown");
      if (type !== "Fixed") throw new ToolError(`${path.parse(src).root} is a ${type.toLowerCase()} drive, which has no Recycle Bin (Windows would delete it for good), so I won't.`);
      try {
        await fileManageDeps.recycle(src, st.isDirectory());
      } catch (e) {
        throw new ToolError(`Couldn't move ${src} to the Recycle Bin: ${errMsg(e).slice(0, 200)}`);
      }
      return { text: `Moved ${src} to the Recycle Bin${st.isDirectory() ? " (with everything in it)" : ""}. It can be restored from there.`, summary: `Recycled ${src}` };
    }
    if (a.action !== "copy") assertMovable(src);
    const target = freeName(dest!);
    if (norm(target) === norm(src)) return `${src} is already there.`;
    if (st.isDirectory() && under(target, src)) throw new ToolError("Can't put a folder inside itself.");
    await fsp.mkdir(path.dirname(target), { recursive: true });
    try {
      if (a.action === "copy") await fsp.cp(src, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
      else {
        try {
          await fsp.rename(src, target);
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== "EXDEV") throw e;
          // Another drive: copy, then remove the original only once the copy is complete.
          await fsp.cp(src, target, { recursive: true, errorOnExist: true, force: false, preserveTimestamps: true });
          await fsp.rm(src, { recursive: true });
        }
      }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === "EBUSY" || code === "EPERM") throw new ToolError(`${path.basename(src)} is in use or protected (${code}); close it and try again.`);
      throw new ToolError(`Couldn't ${a.action} ${src}: ${errMsg(e).slice(0, 200)}`);
    }
    const renamed = path.basename(target) !== path.basename(dest!) ? ` (named ${path.basename(target)}, as ${path.basename(dest!)} was taken)` : "";
    const verb = a.action === "copy" ? "Copied" : a.action === "rename" ? "Renamed" : "Moved";
    return { text: `${verb} ${src} → ${target}${renamed}.`, summary: `${verb} ${path.basename(src)} to ${target}` };
  },
});

// ───────────── organize ─────────────

export type OrganizeBy = "type" | "month" | "year";

const TYPES: [string, string[]][] = [
  ["Images", ["jpg", "jpeg", "png", "gif", "webp", "bmp", "tif", "tiff", "heic", "heif", "svg", "ico", "raw", "cr2", "nef", "arw", "psd", "avif"]],
  ["Videos", ["mp4", "mkv", "mov", "avi", "wmv", "webm", "m4v", "flv", "mpg", "mpeg", "3gp"]],
  ["Music", ["mp3", "wav", "flac", "aac", "m4a", "ogg", "opus", "wma", "aiff", "mid", "midi"]],
  ["Documents", ["pdf", "doc", "docx", "odt", "rtf", "txt", "md", "xls", "xlsx", "xlsm", "ods", "csv", "ppt", "pptx", "odp", "epub", "pages", "numbers", "key", "tex"]],
  ["Archives", ["zip", "rar", "7z", "tar", "gz", "tgz", "bz2", "xz", "iso", "img", "cab", "zst"]],
  ["Installers", ["exe", "msi", "msix", "msixbundle", "appx", "appxbundle", "appinstaller", "apk", "dmg"]],
  ["Code", ["js", "ts", "py", "java", "c", "cpp", "h", "cs", "go", "rs", "rb", "php", "html", "css", "json", "xml", "yaml", "yml", "sh", "ps1", "bat", "cmd", "sql", "ipynb"]],
  ["Fonts", ["ttf", "otf", "woff", "woff2"]],
];
const TYPE_OF = new Map<string, string>(TYPES.flatMap(([folder, exts]) => exts.map((e) => [e, folder] as [string, string])));
const SKIP_NAME = /^(desktop\.ini|thumbs\.db|\..*)$/i;
const PARTIAL = /\.(crdownload|part|partial|download|tmp|opdownload)$/i;
/** A file changed this recently may still be downloading. */
const SETTLE_MS = 2 * 60_000;
export const ORGANIZE_MAX = 2000;

export interface PlanFile {
  name: string;
  size: number;
  mtimeMs: number;
}
export interface PlanMove {
  name: string;
  folder: string;
}

/** The subfolder a file goes to under a rule. */
export function bucketFor(f: PlanFile, by: OrganizeBy): string {
  if (by === "type") return TYPE_OF.get(path.extname(f.name).slice(1).toLowerCase()) ?? "Other";
  const d = new Date(f.mtimeMs);
  return by === "year" ? String(d.getFullYear()) : `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
}

/** Which files move where (top-level files only; folders, hidden files and downloads in progress stay). */
export function planOrganize(files: PlanFile[], by: OrganizeBy, now: number): { moves: PlanMove[]; skipped: number } {
  const moves: PlanMove[] = [];
  let skipped = 0;
  for (const f of files) {
    if (SKIP_NAME.test(f.name) || PARTIAL.test(f.name) || now - f.mtimeMs < SETTLE_MS) {
      skipped++;
      continue;
    }
    moves.push({ name: f.name, folder: bucketFor(f, by) });
  }
  return { moves: moves.slice(0, ORGANIZE_MAX), skipped: skipped + Math.max(0, moves.length - ORGANIZE_MAX) };
}

export function describePlan(dir: string, plan: { moves: PlanMove[]; skipped: number }, totalBytes: number): string {
  if (!plan.moves.length) return `Nothing to sort in ${dir}${plan.skipped ? ` (${plan.skipped} file${plan.skipped === 1 ? "" : "s"} left alone: hidden, still downloading or just changed)` : ""}.`;
  const by = new Map<string, string[]>();
  for (const m of plan.moves) by.set(m.folder, [...(by.get(m.folder) ?? []), m.name]);
  const groups = [...by.entries()].sort((a, b) => b[1].length - a[1].length);
  const lines = groups.map(([folder, names]) => `${folder}\\ (${names.length}): ${names.slice(0, 4).join(", ")}${names.length > 4 ? ", …" : ""}`);
  return `${plan.moves.length} file${plan.moves.length === 1 ? "" : "s"} (${fmtBytes(totalBytes)}) into ${groups.length} folder${groups.length === 1 ? "" : "s"} in ${dir}:\n${lines.join("\n")}${plan.skipped ? `\n(${plan.skipped} left alone: hidden, still downloading or just changed.)` : ""}`;
}

async function readTop(dir: string): Promise<PlanFile[]> {
  const out: PlanFile[] = [];
  let ents: fs.Dirent[];
  try {
    ents = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    throw new ToolError(`Can't read the folder ${dir}.`);
  }
  for (const e of ents) {
    if (!e.isFile()) continue;
    try {
      const st = await fsp.stat(path.join(dir, e.name));
      out.push({ name: e.name, size: st.size, mtimeMs: st.mtimeMs });
    } catch {}
  }
  return out;
}

async function organizePlan(folder: string, by: OrganizeBy, dataDir?: string): Promise<{ dir: string; plan: { moves: PlanMove[]; skipped: number }; bytes: number }> {
  const dir = resolveUserPath(folder, NET);
  assertFileToolPath(dir);
  let st: fs.Stats;
  try {
    st = await fsp.stat(dir);
  } catch {
    throw new ToolError(`${dir} doesn't exist.`);
  }
  if (!st.isDirectory()) throw new ToolError(`${dir} is a file, not a folder.`);
  const sys = [process.env.SystemRoot || "C:\Windows", process.env.ProgramFiles || "C:\Program Files", process.env["ProgramFiles(x86)"] || "C:\Program Files (x86)", process.env.ProgramData || "C:\ProgramData"];
  if (sys.some((r) => under(dir, r)) || norm(path.parse(dir).root) === norm(dir)) throw new ToolError(`I won't rearrange ${dir}.`);
  const files = await readTop(dir);
  const plan = planOrganize(files, by, fileManageDeps.now());
  const moving = new Set(plan.moves.map((m) => m.name));
  return { dir, plan, bytes: files.filter((f) => moving.has(f.name)).reduce((s, f) => s + f.size, 0) };
}

/** organize: the preview, or (apply) the moves, recomputed now so they match what's in the folder. */
async function organize(folder: string, by: OrganizeBy, apply: boolean, ctx: { dataDir: string; signal: AbortSignal }): Promise<string | ToolResult> {
  const { dir, plan, bytes } = await organizePlan(folder, by, ctx.dataDir);
  if (!apply) return `Preview (nothing moved yet):
${describePlan(dir, plan, bytes)}

Show the user this plan and ask before calling again with apply=true.`;
  let moved = 0;
  const failed: string[] = [];
  for (const m of plan.moves) {
    if (ctx.signal.aborted) break;
    try {
      await fsp.mkdir(path.join(dir, m.folder), { recursive: true });
      await fsp.rename(path.join(dir, m.name), freeName(path.join(dir, m.folder, m.name)));
      moved++;
    } catch (e) {
      failed.push(`${m.name} (${(e as NodeJS.ErrnoException).code ?? errMsg(e)})`);
    }
  }
  const folders = new Set(plan.moves.map((m) => m.folder)).size;
  return {
    text: `Sorted ${dir} by ${by}: moved ${moved} file${moved === 1 ? "" : "s"} into ${folders} folder${folders === 1 ? "" : "s"}.${failed.length ? ` Couldn't move ${failed.length}: ${failed.slice(0, 5).join(", ")}${failed.length > 5 ? ", …" : ""}.` : ""}${ctx.signal.aborted ? " Stopped early." : ""}`,
    summary: `Sorted ${path.basename(dir)} by ${by} (${moved} files)`,
  };
}

export const fileManageTools: ToolDef[] = [manageFilesTool] as ToolDef[];
