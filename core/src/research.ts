/**
 * Research reports: a written report saved as Markdown in the user's research folder (Settings.research.dir, else
 * Documents\Argus\Research), sources cited inline as [1], [2] with the numbered list at the end. Errands write one
 * when asked for a report or a comparison; a live chat saves one with save_report. Reports open from the chat (the
 * card's link, or open_report), and only files inside the research folder are ever opened this way.
 *
 * Compare mode: the comparison's markdown table becomes a show_table widget (same builder), with its sources.
 */
import fs from "node:fs";
import path from "node:path";
import type { CardVisual, Settings, TableVisual } from "@jarvis/protocol";
import { defineTool, ToolError, type ToolDef } from "./tools/types.ts";
import { tableVisual } from "./tools/data/visuals.ts";
import { documentsAppDir } from "./util/appdirs.ts";
import { truncate } from "./util/misc.ts";
import { knownFolderPath } from "./util/knownfolders.ts";

/** Documents\Argus\Research, in the Documents folder Windows really uses (OneDrive's when it was moved there). */
export function defaultResearchDir(docs = knownFolderPath("documents")): string {
  return path.join(documentsAppDir(docs), "Research");
}

export function researchDir(s: Settings): string {
  const d = s.research?.dir?.trim();
  return d && path.isAbsolute(d) && !d.startsWith("\\\\") ? d : defaultResearchDir();
}

/** "Best 27-inch monitors under $300!" → "best-27-inch-monitors-under-300". */
export function slug(title: string): string {
  return (
    title
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[̀-ͯ]/g, "")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60)
      .replace(/-+$/, "") || "report"
  );
}

export interface SavedReport {
  path: string;
  name: string;
}

/** Write a report (never overwrites: "-2", "-3"… when the name is taken). */
export function saveReport(dir: string, o: { title: string; markdown: string; task?: string; model?: string; now?: number }): SavedReport {
  const now = new Date(o.now ?? Date.now());
  const day = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")}`;
  fs.mkdirSync(dir, { recursive: true });
  const base = `${day} ${slug(o.title)}`;
  let name = `${base}.md`;
  for (let i = 2; fs.existsSync(path.join(dir, name)); i++) name = `${base}-${i}.md`;
  const body = o.markdown.trim().replace(/^#\s+.*\n+/, "");
  const head = [`# ${o.title.replace(/\s+/g, " ").trim()}`, "", `_Researched by Argus on ${now.toDateString()}${o.model ? ` with ${o.model}` : ""}._`, ...(o.task ? ["", `> ${o.task.replace(/\s+/g, " ").trim()}`] : []), ""].join("\n");
  const file = path.join(dir, name);
  fs.writeFileSync(file, `${head}\n${body}\n`, "utf8");
  return { path: file, name };
}

/** True when `file` is a .md inside `dir` (after resolving `..` and case). */
export function insideDir(dir: string, file: string): boolean {
  const d = path.resolve(dir).toLowerCase();
  const f = path.resolve(file).toLowerCase();
  return f.startsWith(d + path.sep) && f.endsWith(".md");
}

export const REPORT_LINK = "jarvis-report:";
export const reportLink = (file: string) => `${REPORT_LINK}${encodeURIComponent(file)}`;

export function reportCard(r: SavedReport, dir: string): CardVisual {
  return { kind: "card", title: "Research report", subtitle: r.name, body: `Saved in ${dir}`, links: [{ label: "Open the report", url: reportLink(r.path) }] };
}

/** The newest reports first (name + path), optionally those whose name has all of `q`'s words. */
export function listReports(dir: string, q = ""): SavedReport[] {
  let names: string[];
  try {
    names = fs.readdirSync(dir).filter((n) => n.toLowerCase().endsWith(".md"));
  } catch {
    return [];
  }
  const words = q.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length > 2 && !["report", "research", "the", "open", "latest", "last"].includes(w));
  const withTime = names.map((n) => {
    let t = 0;
    try {
      t = fs.statSync(path.join(dir, n)).mtimeMs;
    } catch {}
    return { n, t };
  });
  return withTime
    .filter((x) => words.every((w) => x.n.toLowerCase().includes(w)))
    .sort((a, b) => b.t - a.t)
    .map((x) => ({ name: x.n, path: path.join(dir, x.n) }));
}

// ───────────── compare tables ─────────────

const cells = (line: string) =>
  line
    .trim()
    .replace(/^\|/, "")
    .replace(/\|$/, "")
    .split("|")
    .map((c) => c.trim().replace(/\*\*|__/g, "").replace(/\[([^\]]+)\]\((?:[^)]+)\)/g, "$1"));

/** The first GitHub-style markdown table in `md`, as columns and rows. */
export function parseMarkdownTable(md: string): { columns: string[]; rows: string[][] } | null {
  const lines = md.split("\n");
  for (let i = 0; i + 1 < lines.length; i++) {
    if (!/^\s*\|?.*\|.*$/.test(lines[i]!) || !/^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(lines[i + 1]!)) continue;
    const columns = cells(lines[i]!);
    const rows: string[][] = [];
    for (let j = i + 2; j < lines.length && /\|/.test(lines[j]!); j++) {
      const r = cells(lines[j]!);
      rows.push(columns.map((_, k) => r[k] ?? ""));
    }
    if (columns.length >= 2 && rows.length) return { columns, rows };
  }
  return null;
}

/** The sources listed after "Sources:" ("1. Title — https://…" or bare links). */
export function parseSources(md: string): { n: number; label: string; url: string }[] {
  const at = md.search(/^\s*#*\s*\**sources:?\**\s*$/im);
  const tail = at >= 0 ? md.slice(at) : md;
  const out: { n: number; label: string; url: string }[] = [];
  for (const line of tail.split("\n")) {
    const u = /(https?:\/\/[^\s)>\]]+)/.exec(line);
    if (!u) continue;
    const num = /^\s*(?:\[(\d+)\]|(\d+)[.)])/.exec(line);
    const md = /\[([^\]]+)\]\(https?:/.exec(line);
    const label = (md?.[1] ?? line.replace(u[1]!, "").replace(/^\s*(?:\[\d+\]|\d+[.)]|[-*])\s*/, "").replace(/[\s—–:-]+$/, "").trim()) || new URL(u[1]!).hostname;
    out.push({ n: num ? Number(num[1] ?? num[2]) : out.length + 1, label: truncate(label, 80), url: u[1]! });
  }
  return out.slice(0, 12);
}

/** A comparison's table for the chat, through show_table's builder, with the sources in its caption. */
export function compareTable(md: string, title?: string): TableVisual | null {
  const t = parseMarkdownTable(md);
  if (!t) return null;
  const src = parseSources(md);
  const caption = src.length ? `Sources: ${src.map((s) => `[${s.n}] ${hostOf(s.url)}`).join(", ")}` : undefined;
  try {
    return tableVisual({ ...(title ? { title } : {}), ...(caption ? { caption } : {}), columns: t.columns.slice(0, 8), rows: t.rows.slice(0, 50).map((r) => r.slice(0, 8)) });
  } catch {
    return null;
  }
}

function hostOf(u: string): string {
  try {
    return new URL(u).hostname.replace(/^www\./, "");
  } catch {
    return u;
  }
}

// ───────────── tools ─────────────

export interface ResearchToolDeps {
  settings: () => Settings;
  open: (file: string, signal: AbortSignal) => Promise<void>;
}

export function researchTools(d: ResearchToolDeps): ToolDef[] {
  const save = defineTool<{ title: string; markdown: string }>({
    name: "save_report",
    description:
      "Save a written research report the user asked for (\"write it up\", \"make me a report\") as a Markdown file in their research folder, to open later. Write the full report: headings, specifics, sources cited inline as [1], [2], and a \"Sources:\" list of numbered links at the end.",
    parameters: {
      type: "object",
      properties: {
        title: { type: "string" },
        markdown: { type: "string", description: "The whole report in Markdown" },
      },
      required: ["title", "markdown"],
    },
    risk: "safe",
    label: () => "Saving the report",
    async run(a) {
      const md = String(a.markdown ?? "").trim();
      if (md.length < 80) throw new ToolError("That's too short for a report; write the full report first.");
      const dir = researchDir(d.settings());
      const r = saveReport(dir, { title: String(a.title || "Research"), markdown: md });
      const table = compareTable(md, String(a.title || ""));
      return { text: `Saved as ${r.path}. Tell the user it's saved and can be opened from the card (or "open the report").`, visual: table ?? reportCard(r, dir), summary: `Saved report ${r.name}` };
    },
  });
  const open = defineTool<{ name?: string }>({
    name: "open_report",
    description: "Open a saved research report (the newest, or the one whose name matches). Lists them when several match.",
    parameters: { type: "object", properties: { name: { type: "string", description: "Words from its name; omit for the newest" } } },
    risk: "safe",
    label: () => "Opening the report",
    async run(a, ctx) {
      const dir = researchDir(d.settings());
      const found = listReports(dir, a.name ?? "");
      if (!found.length) throw new ToolError(a.name ? `No report in ${dir} matches "${a.name}".` : `There are no reports in ${dir} yet.`);
      const pick = found[0]!;
      await d.open(pick.path, ctx.signal);
      const others = found.slice(1, 6).map((r) => r.name);
      return { text: `Opened ${pick.name}.${others.length ? ` Other matches: ${others.join("; ")}.` : ""}`, summary: `Opened ${pick.name}` };
    },
  });
  return [save, open] as ToolDef[];
}
