/**
 * Study cards due, for the briefing and for a once-a-day reminder.
 *
 * Integration hook: `briefingSection()` returns the briefing's study section, or null when nothing is due.
 * `priority` is 0–100, higher = more important; study is a low 20 (a nudge, never news).
 * Core calls `setStudyStore()` once at start.
 */
import type { DeckStore } from "./decks.ts";

let store: DeckStore | null = null;

export function setStudyStore(s: DeckStore | null): void {
  store = s;
}

export interface BriefingSection {
  id: string;
  title: string;
  lines: string[];
  priority: number;
}

/** Lines about the due cards: "Spanish verbs: 12 cards due". */
export function dueLines(due: { name: string; due: number }[]): string[] {
  const top = [...due].sort((a, b) => b.due - a.due);
  const lines = top.slice(0, 4).map((d) => `${d.name}: ${d.due} card${d.due === 1 ? "" : "s"} due`);
  if (top.length > 4) lines.push(`and ${top.length - 4} more deck${top.length - 4 === 1 ? "" : "s"}`);
  return lines;
}

export async function briefingSection(): Promise<BriefingSection | null> {
  if (!store) return null;
  let due: ReturnType<DeckStore["dueSummary"]>;
  try {
    due = store.dueSummary();
  } catch {
    return null;
  }
  if (!due.total) return null;
  return { id: "study", title: `Study: ${due.total} card${due.total === 1 ? "" : "s"} due`, lines: dueLines(due.decks), priority: due.total >= 20 ? 30 : 20 };
}

/**
 * The daily due-cards reminder: at most once a day, after 17:00 local, when at least `min` cards are due and the
 * user hasn't studied today. Returns the notice text or null. `lastSent` = the day key it last went out.
 */
export function dueReminder(s: DeckStore, now: Date, lastSent: string | undefined, min = 5): { day: string; title: string; body: string } | null {
  const day = `${now.getFullYear()}-${now.getMonth() + 1}-${now.getDate()}`;
  if (lastSent === day || now.getHours() < 17) return null;
  const due = s.dueSummary();
  if (due.total < min) return null;
  const start = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  if (s.decks().some((d) => (d.lastStudiedAt ?? 0) >= start)) return null;
  return { day, title: `${due.total} study cards due`, body: `${dueLines(due.decks).join(", ")}. Say "let's study" when you have ten minutes.` };
}
