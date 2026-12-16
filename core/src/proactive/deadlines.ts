/**
 * Deadline nudges: as something comes due, nudge more often, tuned by how much it matters.
 *  - importance 4–5: a week before, 2 days before, the morning of, 2 hours before (when it has a time)
 *  - importance 3:   2 days before, the morning of, 2 hours before
 *  - importance 1–2: the morning of (or 2 hours before, when it has a time)
 *  plus one "did you…?" the morning after (commitments only).
 * "Morning" = the user's usual start of the day plus half an hour (habits.ts), 9:00 until that's known.
 * Stages already past when the deadline was set are skipped; a stage missed by more than 6 h (Argus was off) is
 * skipped too. Each nudge goes through the judgement layer like any notice. Pure functions.
 */

export type Stage = "week" | "2days" | "morning" | "2hours" | "overdue";

export interface Deadline {
  dueAt: number;
  /** "day" = some time that day (dueAt = that day's start); "time" = at dueAt. */
  kind: "time" | "day";
  importance: number;
  createdAt: number;
}

/** When the morning nudge goes out on the day containing `dayMs` (epoch ms of that morning's nudge). */
export type MorningOf = (dayMs: number) => number;

export const defaultMorning: MorningOf = (dayMs) => {
  const d = new Date(dayMs);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate(), 9, 0).getTime();
};

const DAY = 86400_000;
/** A stage this late is skipped (it's not news any more). */
export const STALE_MS = 6 * 3600_000;

const dayShift = (ms: number, days: number) => {
  const d = new Date(ms);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() + days, d.getHours(), d.getMinutes()).getTime();
};

export function nudgePlan(d: Deadline, morning: MorningOf = defaultMorning, opts: { overdue?: boolean } = {}): { stage: Stage; at: number }[] {
  const imp = Math.max(1, Math.min(5, Math.round(d.importance)));
  const out: { stage: Stage; at: number }[] = [];
  const morningOfDue = morning(d.dueAt);
  if (imp >= 4) out.push({ stage: "week", at: morning(dayShift(d.dueAt, -7)) });
  if (imp >= 3) out.push({ stage: "2days", at: morning(dayShift(d.dueAt, -2)) });
  // The morning of: only when it's due later than that (a 8:00 deadline gets the evening before… via 2days/2hours).
  const dueTime = d.kind === "time" ? d.dueAt : d.dueAt + DAY;
  if ((imp >= 3 || d.kind === "day") && morningOfDue < dueTime - 30 * 60_000) out.push({ stage: "morning", at: morningOfDue });
  if (d.kind === "time") out.push({ stage: "2hours", at: d.dueAt - 2 * 3600_000 });
  if (opts.overdue) {
    // The morning after a day's deadline; 3 h after a timed one, or the next morning when that's late at night.
    const after = d.dueAt + 3 * 3600_000;
    const h = new Date(after).getHours();
    const at = d.kind === "day" ? morning(dayShift(d.dueAt, 1)) : h >= 21 ? morning(dayShift(after, 1)) : h < 7 ? morning(after) : after;
    out.push({ stage: "overdue", at });
  }
  // Never before it was set, never two at the same moment, soonest first.
  const seen = new Set<number>();
  return out
    .filter((s) => s.at > d.createdAt && !(seen.has(s.at) || !seen.add(s.at)))
    .sort((a, b) => a.at - b.at);
}

/** The stage to nudge now: the latest one that's due and not sent, unless it's stale. `skip` = stale ones to mark. */
export function dueStage(plan: { stage: Stage; at: number }[], sent: ReadonlySet<Stage>, now: number): { stage: Stage | null; skip: Stage[] } {
  const due = plan.filter((s) => s.at <= now && !sent.has(s.stage));
  if (!due.length) return { stage: null, skip: [] };
  const last = due[due.length - 1];
  const skip = due.slice(0, -1).map((s) => s.stage);
  if (now - last.at > STALE_MS) return { stage: null, skip: [...skip, last.stage] };
  return { stage: last.stage, skip };
}

/** How urgent each stage is (for the judgement's rules). */
export const STAGE_URGENCY: Record<Stage, number> = { week: 2, "2days": 2, morning: 3, "2hours": 4, overdue: 3 };

/** "today", "tomorrow", "Friday", "on 3 Dec"; with the time for a timed one. */
export function dueText(dueAt: number, kind: "time" | "day", now: number): string {
  const d = new Date(dueAt);
  const n = new Date(now);
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime()) / DAY);
  const time = kind === "time" ? ` at ${d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" }).replace(":00", "").toLowerCase()}` : "";
  if (days === 0) return `today${time}`;
  if (days === 1) return `tomorrow${time}`;
  if (days === -1) return `yesterday${time}`;
  if (days > 1 && days < 7) return `${d.toLocaleDateString("en-US", { weekday: "long" })}${time}`;
  return `on ${d.toLocaleDateString("en-GB", { day: "numeric", month: "short" })}${time}`;
}
