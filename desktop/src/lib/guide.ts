/**
 * The guide (core's guide.get): loaded once, kept in localStorage so it opens at once and can be read while core is
 * down, and refreshed when core has a newer one. `request` is how other places (the palette, a `guide:` link) ask the
 * Guide page for a chapter.
 */
import { create } from "zustand";
import type { Guide, GuideChapter } from "@jarvis/protocol";
import { rpc } from "./store";

const KEY = "jarvis.guide";

function stored(): Guide | null {
  try {
    const g = JSON.parse(localStorage.getItem(KEY) ?? "null") as Guide | null;
    return g && typeof g.rev === "string" && Array.isArray(g.chapters) ? g : null;
  } catch {
    return null;
  }
}

export const useGuide = create<{
  guide: Guide | null;
  /** Why it couldn't be loaded (shown only when there's no saved copy either). */
  error: string | null;
  request: { chapter: string; heading?: string; n: number } | null;
  load: () => Promise<void>;
  /** Ask the Guide page for a chapter (and a heading in it). */
  open: (chapter: string, heading?: string) => void;
}>((set, get) => ({
  guide: stored(),
  error: null,
  request: null,
  load: async () => {
    try {
      const r = await rpc("guide.get", get().guide ? { rev: get().guide!.rev } : {});
      if ("chapters" in r) {
        set({ guide: r, error: null });
        try {
          localStorage.setItem(KEY, JSON.stringify(r));
        } catch {
          /* a full or blocked store: it loads again next time */
        }
      } else set({ error: null });
    } catch (e) {
      set({ error: e instanceof Error ? e.message : String(e) });
    }
  },
  open: (chapter, heading) => set({ request: { chapter, ...(heading ? { heading } : {}), n: (get().request?.n ?? 0) + 1 } }),
}));

/** A heading's anchor: "Reminders that call you" → "reminders-that-call-you". */
export const slug = (s: string): string =>
  s
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");

export interface GuideHit {
  chapter: GuideChapter;
  /** Headings in the chapter whose section matched (none = the title, summary or opening did). */
  headings: string[];
  score: number;
}

const words = (s: string): string[] => s.toLowerCase().split(/[^a-z0-9']+/).filter((w) => w.length > 1);

/** Chapters matching every word typed, best first, each with the headings where the words are. */
export function searchGuide(g: Guide, query: string): GuideHit[] {
  const q = words(query);
  if (!q.length) return [];
  const hits: GuideHit[] = [];
  for (const chapter of g.chapters) {
    const head = `${chapter.title} ${chapter.summary}`.toLowerCase();
    const sections: { heading: string; text: string }[] = [];
    let heading = "";
    let buf: string[] = [];
    const flush = () => {
      if (buf.length || heading) sections.push({ heading, text: `${heading}\n${buf.join("\n")}`.toLowerCase() });
      buf = [];
    };
    for (const line of chapter.markdown.split("\n")) {
      const h = /^#{2,3}\s+(.+)$/.exec(line);
      if (h) {
        flush();
        heading = h[1]!.trim();
      } else buf.push(line);
    }
    flush();
    const inHead = q.filter((w) => head.includes(w)).length;
    // Every word in the title and summary, or together in one section: words scattered over a chapter aren't a hit.
    if (inHead < q.length && !sections.some((s) => q.every((w) => s.text.includes(w) || head.includes(w)))) continue;
    const matched = sections.filter((s) => s.heading && q.every((w) => s.text.includes(w)));
    const inHeading = matched.filter((s) => q.some((w) => s.heading.toLowerCase().includes(w)));
    // A chapter or heading with all the words outranks many passing references in a long chapter.
    const containsAll = (s: string) => q.every((w) => s.toLowerCase().includes(w));
    const complete = inHeading.filter((s) => containsAll(s.heading));
    const headings = complete.length ? complete : inHeading.length ? inHeading : matched;
    const score = (containsAll(chapter.title) ? 12 : complete.length ? 8 : 0)
      + inHead * 4 + Math.min(inHeading.length, 2) * 2 + Math.min(matched.length, 3);
    hits.push({ chapter, headings: headings.slice(0, 3).map((s) => s.heading), score });
  }
  return hits.sort((a, b) => b.score - a.score);
}
