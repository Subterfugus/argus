/**
 * The briefing's sections, from anywhere in core. A feature that has something to say in the morning registers a
 * section once (`registerBriefingSection`); the briefing gathers every section in parallel, each bounded in time,
 * drops the empty ones and orders the rest by priority. Sections only gather: the default model turns their lines
 * into the spoken briefing, and the written one (widgets with links) comes from `visual` or, without one, from the
 * lines themselves.
 *
 * The contract other branches build against is the minimal shape: `{ id, title, lines, priority }`. The optional
 * fields are for sections that want their own widget or say what they hold.
 */
import type { Visual } from "@jarvis/protocol";

export interface BriefingSectionResult {
  id: string;
  title: string;
  /** Plain sentences for the model (data, not prose to read out verbatim). Links may be included. */
  lines: string[];
  /** 0–100, higher is said earlier. Rough guide: 90 needs the user now, 70 today's plans, 50 news and changes, 20 background. */
  priority: number;
  /** The written version's widget. Without one the lines are shown as a plain card. */
  visual?: Visual;
  /** The widget's label in the chat ("Today"); defaults to the title. */
  label?: string;
  /** How the model may refer to the widget ("today's calendar"); defaults to the title, lower case. */
  about?: string;
}

export interface BriefingSection {
  id: string;
  title: string;
  gather: () => Promise<BriefingSectionResult | null>;
}

const sections = new Map<string, BriefingSection>();

/** Add a section (or replace the one with the same id). Returns a function that removes it. */
export function registerBriefingSection(s: BriefingSection): () => void {
  sections.set(s.id, s);
  return () => {
    if (sections.get(s.id) === s) sections.delete(s.id);
  };
}

export function briefingSections(): BriefingSection[] {
  return [...sections.values()];
}

/** Tests: start from nothing. */
export function clearBriefingSections(): void {
  sections.clear();
}

/** Plain text only, bounded: a section's lines may carry outside text (mail subjects, web pages). */
function clean(r: BriefingSectionResult, fallbackId: string, fallbackTitle: string): BriefingSectionResult | null {
  const lines = (Array.isArray(r.lines) ? r.lines : [])
    .filter((l): l is string => typeof l === "string")
    .map((l) => l.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, " ").trim())
    .filter(Boolean)
    .slice(0, 40)
    .map((l) => (l.length > 1500 ? `${l.slice(0, 1499)}…` : l));
  if (!lines.length && !r.visual) return null;
  const p = Number(r.priority);
  return {
    ...r,
    id: typeof r.id === "string" && r.id ? r.id : fallbackId,
    title: typeof r.title === "string" && r.title ? r.title : fallbackTitle,
    lines,
    priority: Number.isFinite(p) ? Math.max(0, Math.min(100, p)) : 40,
  };
}

async function bounded<T>(p: Promise<T>, ms: number): Promise<T | null> {
  let t: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([p, new Promise<null>((r) => (t = setTimeout(() => r(null), ms)))]);
  } finally {
    if (t) clearTimeout(t);
  }
}

/**
 * Every section, in parallel, at most `timeoutMs` each; failures and empty sections are left out. Sorted by
 * priority (stable for equal priorities: registration order).
 */
export async function gatherSections(
  list: BriefingSection[] = briefingSections(),
  opts: { timeoutMs?: number; onError?: (id: string, err: unknown) => void } = {},
): Promise<BriefingSectionResult[]> {
  const ms = opts.timeoutMs ?? 12_000;
  const out = await Promise.all(
    list.map(async (s, i) => {
      try {
        const r = await bounded(s.gather(), ms);
        const c = r ? clean(r, s.id, s.title) : null;
        return c ? { c, i } : null;
      } catch (e) {
        opts.onError?.(s.id, e);
        return null;
      }
    }),
  );
  return out
    .filter((x): x is { c: BriefingSectionResult; i: number } => !!x)
    .sort((a, b) => b.c.priority - a.c.priority || a.i - b.i)
    .map((x) => x.c);
}
