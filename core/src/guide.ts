/**
 * The guide: the user's manual for Argus, shown in the desktop app and the phone app, and what Argus itself reads
 * when asked how something works (the `app_guide` tool).
 *
 * The chapters are Markdown files in `docs/guide/` (the one place to edit them), named `NN-id.md` with a small header:
 *
 *   ---
 *   title: Talking to Argus
 *   group: Start here
 *   summary: One line shown under the title in the list.
 *   ---
 *
 * In the packaged app they sit beside core.mjs in `assets/guide` (core/scripts/bundle.mjs copies them). Links inside
 * a chapter: `guide:<id>` opens another chapter, `settings:<section>` opens that Settings section on the PC.
 *
 * Kept current by rule (CLAUDE.md), by `core/test/guide.test.ts` (every Settings name and link in it must exist) and
 * by `npm run release:check` (the "What's new" chapter must have the version being released).
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Guide, GuideChapter } from "@jarvis/protocol";
import { defineTool, type ToolDef } from "./tools/types.ts";
import { truncate } from "./util/misc.ts";

/** Where the chapters are: next to the bundle, else the repo's docs/guide (a dev or test core). */
export function guideDir(): string | null {
  const here = import.meta.dirname;
  for (const dir of [path.join(here, "assets", "guide"), path.resolve(here, "..", "..", "docs", "guide")]) {
    try {
      if (fs.readdirSync(dir).some((f) => f.endsWith(".md"))) return dir;
    } catch {}
  }
  return null;
}

/** One chapter file → its header fields and body. */
export function parseChapter(file: string, raw: string): GuideChapter | null {
  const text = raw.replace(/\r\n/g, "\n").replace(/^﻿/, "");
  const m = /^---\n([\s\S]*?)\n---\n?/.exec(text);
  if (!m) return null;
  const head: Record<string, string> = {};
  for (const line of m[1].split("\n")) {
    const kv = /^([a-z]+):\s*(.+)$/i.exec(line.trim());
    if (kv) head[kv[1].toLowerCase()] = kv[2].trim();
  }
  const id = path.basename(file, ".md").replace(/^\d+-/, "");
  if (!head.title || !head.group || !id) return null;
  return { id, title: head.title, group: head.group, summary: head.summary ?? "", markdown: text.slice(m[0].length).trim() };
}

export function loadGuide(dir: string | null = guideDir()): Guide {
  const chapters: GuideChapter[] = [];
  if (dir) {
    for (const f of fs.readdirSync(dir).filter((x) => x.endsWith(".md")).sort()) {
      const c = parseChapter(f, fs.readFileSync(path.join(dir, f), "utf8"));
      if (c) chapters.push(c);
    }
  }
  const rev = createHash("sha256").update(JSON.stringify(chapters)).digest("hex").slice(0, 16);
  return { rev, chapters };
}

let cached: Guide | null = null;
/** The guide, read once per core (the files don't change while the app runs). */
export function guide(): Guide {
  return (cached ??= loadGuide());
}

// ───────────── finding the part that answers a question ─────────────

export interface GuideSection {
  chapter: GuideChapter;
  /** The heading it sits under ("" for a chapter's opening). */
  heading: string;
  text: string;
}

/** Chapters cut at their ## and ### headings. */
export function sectionsOf(g: Guide): GuideSection[] {
  const out: GuideSection[] = [];
  for (const chapter of g.chapters) {
    let heading = "";
    let lines: string[] = [];
    const flush = () => {
      const text = lines.join("\n").trim();
      if (text) out.push({ chapter, heading, text });
      lines = [];
    };
    for (const line of chapter.markdown.split("\n")) {
      const h = /^#{2,3}\s+(.+)$/.exec(line);
      if (h) {
        flush();
        heading = h[1].trim();
      } else lines.push(line);
    }
    flush();
  }
  return out;
}

const STOP = new Set("a an and are as at be but by can do does for from has have how i if in is it its argus jarvis me my of on or so that the there this to use was what when where which who why will with you your".split(" "));
const words = (s: string): string[] =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9+' -]/g, " ")
    .split(/[\s-]+/)
    .map((w) => w.replace(/'s$|s$/, ""))
    .filter((w) => w.length > 1 && !STOP.has(w));

/** The sections that best match a question, best first (words in a title or heading count for more). */
export function searchGuide(g: Guide, query: string, max = 3): GuideSection[] {
  const q = [...new Set(words(query))];
  if (!q.length) return [];
  const scored = sectionsOf(g).map((s) => {
    const title = new Set(words(`${s.chapter.title} ${s.heading}`));
    const summary = new Set(words(s.chapter.summary));
    const body = words(s.text);
    const bodySet = new Set(body);
    let score = 0;
    let hit = 0;
    for (const w of q) {
      const n = (title.has(w) ? 4 : 0) + (summary.has(w) ? 1.5 : 0) + (bodySet.has(w) ? 1 + Math.min(2, body.filter((b) => b === w).length / 3) : 0);
      if (n) hit++;
      score += n;
    }
    // A section that covers most of the question beats one that repeats a single word of it.
    return { s, score: score * (hit / q.length) };
  });
  return scored
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .map((x) => x.s);
}

/** Links a model can't open become their words; the rest stays as written. */
const plainLinks = (md: string): string => md.replace(/\[([^\]]+)\]\((?:guide|settings):[^)]*\)/g, "$1");

/**
 * "How do I…" about Argus itself: the model reads the guide instead of guessing at its own menus. Cloud models only
 * (the local prompts have no room; they say "it's in the Guide").
 */
export function guideTool(get: () => Guide = guide): ToolDef {
  return defineTool<{ question: string }>({
    name: "app_guide",
    description:
      "Argus's own user guide (Argus was called Jarvis before 1.20: memories and older chats that say Jarvis mean this app). Use it before answering how to do, set up, change or find something in Argus (the PC app, the phone app, calls, voice, settings), or what a feature does: answer from what it returns, naming the menu path it gives.",
    parameters: { type: "object", properties: { question: { type: "string", description: "What the user wants to know, in a few words" } }, required: ["question"] },
    risk: "safe",
    label: () => "Reading the guide",
    async run(a) {
      const g = get();
      const hits = searchGuide(g, String(a.question ?? ""), 3);
      if (!hits.length) return { text: `Nothing in the guide matches that. Its chapters: ${g.chapters.map((c) => c.title).join("; ")}. Say you're not sure rather than guess; the Guide page in the app has all of it.`, summary: "Guide: no match" };
      const text = hits.map((h) => `## ${h.chapter.title}${h.heading ? ` → ${h.heading}` : ""}\n${truncate(plainLinks(h.text), 2400)}`).join("\n\n");
      return { text: `From the guide (the app's Guide page has the rest):\n\n${text}`, summary: `Guide: ${truncate(hits[0].chapter.title, 40)}` };
    },
  }) as ToolDef;
}
