/**
 * Goals and habits the user tracks ("run 3x a week", "read 20 pages a day"): set by voice or chat, progress logged
 * the same way, a streak of periods in a row with the target met, a chart through the same visual show_chart draws,
 * and a check-in at a sensible time when a period is slipping (through the notice engine, judged like any notice).
 * Two tables of its own (made here, not a numbered migration).
 */
import type { GoalInfo } from "@jarvis/protocol";
import type { Db } from "../db.ts";
import { shortId, truncate } from "../util/misc.ts";
import { defineTool, ToolError, type ToolDef } from "../tools/types.ts";
import { chartVisual } from "../tools/data/visuals.ts";
import { similarity } from "./commitments.ts";

export type Period = GoalInfo["period"];

interface GoalRow {
  id: string;
  title: string;
  target: number;
  unit: string;
  period: string;
  due_at: number | null;
  created_at: number;
  archived_at: number | null;
}

/** The start (local midnight) of the period containing `t`. Weeks start on Monday. */
export function periodStart(period: Period, t: number): number {
  const d = new Date(t);
  if (period === "day") return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  if (period === "week") {
    const back = (d.getDay() + 6) % 7;
    return new Date(d.getFullYear(), d.getMonth(), d.getDate() - back).getTime();
  }
  return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
}

/** The start of the period `n` periods after the one starting at `start` (n may be negative). */
export function shiftPeriod(period: Period, start: number, n: number): number {
  const d = new Date(start);
  if (period === "day") return new Date(d.getFullYear(), d.getMonth(), d.getDate() + n).getTime();
  if (period === "week") return new Date(d.getFullYear(), d.getMonth(), d.getDate() + 7 * n).getTime();
  return new Date(d.getFullYear(), d.getMonth() + n, 1).getTime();
}

function periodLabel(period: Period, start: number): string {
  const d = new Date(start);
  if (period === "day") return d.toLocaleDateString("en-US", { weekday: "short" });
  if (period === "week") return d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
  return d.toLocaleDateString("en-US", { month: "short" });
}

/** Progress per period from the logs: [period start → amount]. */
function totals(period: Period, logs: { at: number; amount: number }[]): Map<number, number> {
  const m = new Map<number, number>();
  for (const l of logs) {
    const k = periodStart(period, l.at);
    m.set(k, (m.get(k) ?? 0) + l.amount);
  }
  return m;
}

/**
 * The streak: periods in a row with the target met, ending with this one if it's met already, else the last one
 * (this period isn't over: not meeting it yet doesn't break the streak). Never counts before the goal existed.
 */
export function streakOf(period: Period, target: number, logs: { at: number; amount: number }[], createdAt: number, now: number): { streak: number; best: number } {
  const t = totals(period, logs);
  const first = periodStart(period, createdAt);
  const cur = periodStart(period, now);
  const met = (k: number) => (t.get(k) ?? 0) >= target - 1e-9;
  let k = met(cur) ? cur : shiftPeriod(period, cur, -1);
  let streak = 0;
  while (k >= first && met(k) && streak < 2000) {
    streak++;
    k = shiftPeriod(period, k, -1);
  }
  let best = 0;
  let run = 0;
  for (let p = first, i = 0; p <= cur && i < 2000; p = shiftPeriod(period, p, 1), i++) {
    if (met(p)) best = Math.max(best, ++run);
    else if (p !== cur) run = 0;
  }
  return { streak, best: Math.max(best, streak) };
}

export class GoalStore {
  onChange: (goals: GoalInfo[]) => void = () => {};

  constructor(
    private readonly db: Db,
    private readonly clock: () => number = Date.now,
  ) {
    db.run("CREATE TABLE IF NOT EXISTS goals (id TEXT PRIMARY KEY, title TEXT NOT NULL, target REAL NOT NULL, unit TEXT NOT NULL DEFAULT '', period TEXT NOT NULL, due_at INTEGER, created_at INTEGER NOT NULL, archived_at INTEGER, checked_at INTEGER)");
    db.run("CREATE TABLE IF NOT EXISTS goal_logs (id TEXT PRIMARY KEY, goal_id TEXT NOT NULL, at INTEGER NOT NULL, amount REAL NOT NULL, note TEXT)");
    db.run("CREATE INDEX IF NOT EXISTS goal_logs_goal ON goal_logs(goal_id, at)");
  }

  private rows(): GoalRow[] {
    return this.db.all<GoalRow>("SELECT * FROM goals WHERE archived_at IS NULL ORDER BY created_at ASC");
  }

  private logs(id: string): { at: number; amount: number }[] {
    return this.db.all<{ at: number; amount: number }>("SELECT at, amount FROM goal_logs WHERE goal_id = ? ORDER BY at ASC", id).map((l) => ({ at: Number(l.at), amount: Number(l.amount) }));
  }

  private info(r: GoalRow, now = this.clock()): GoalInfo {
    const period = (["day", "week", "month"].includes(r.period) ? r.period : "day") as Period;
    const logs = this.logs(r.id);
    const t = totals(period, logs);
    const cur = periodStart(period, now);
    const { streak, best } = streakOf(period, Number(r.target), logs, Number(r.created_at), now);
    const history: GoalInfo["history"] = [];
    for (let i = 7; i >= 0; i--) {
      const k = shiftPeriod(period, cur, -i);
      history.push({ label: periodLabel(period, k), amount: Math.round((t.get(k) ?? 0) * 100) / 100 });
    }
    return {
      id: r.id,
      title: r.title,
      target: Number(r.target),
      unit: r.unit,
      period,
      ...(r.due_at != null ? { dueAt: Number(r.due_at) } : {}),
      createdAt: Number(r.created_at),
      progress: Math.round((t.get(cur) ?? 0) * 100) / 100,
      streak,
      best,
      history,
      ...(logs.length ? { lastLoggedAt: logs[logs.length - 1].at } : {}),
    };
  }

  list(now = this.clock()): GoalInfo[] {
    return this.rows().map((r) => this.info(r, now));
  }

  get(id: string): GoalInfo | undefined {
    const r = this.db.get<GoalRow>("SELECT * FROM goals WHERE id = ? AND archived_at IS NULL", id);
    return r ? this.info(r) : undefined;
  }

  /** A new goal; one with (nearly) the same title is changed instead. */
  set(g: { title: string; target: number; unit?: string; period: Period; dueAt?: number }): { goal: GoalInfo; updated: boolean } {
    const title = truncate(g.title.trim(), 80);
    if (!title) throw new Error("Give the goal a name.");
    if (!Number.isFinite(g.target) || g.target <= 0 || g.target > 100_000) throw new Error("The target must be a positive number.");
    const unit = truncate((g.unit ?? "").trim().toLowerCase(), 24);
    const same = this.rows().find((r) => r.title.toLowerCase() === title.toLowerCase() || similarity(r.title, title) >= 0.75);
    if (same) {
      this.db.run("UPDATE goals SET target = ?, unit = ?, period = ?, due_at = ? WHERE id = ?", g.target, unit, g.period, g.dueAt ?? null, same.id);
      this.changed();
      return { goal: this.get(same.id)!, updated: true };
    }
    if (this.rows().length >= 30) throw new Error("That's 30 goals already: remove one first.");
    const id = shortId("goal_");
    this.db.run("INSERT INTO goals(id, title, target, unit, period, due_at, created_at) VALUES(?, ?, ?, ?, ?, ?, ?)", id, title, g.target, unit, g.period, g.dueAt ?? null, this.clock());
    this.changed();
    return { goal: this.get(id)!, updated: false };
  }

  log(id: string, amount = 1, at = this.clock(), note?: string): GoalInfo {
    if (!this.get(id)) throw new Error("There's no such goal.");
    if (!Number.isFinite(amount) || amount === 0 || Math.abs(amount) > 100_000) throw new Error("Log a non-zero amount.");
    this.db.run("INSERT INTO goal_logs(id, goal_id, at, amount, note) VALUES(?, ?, ?, ?, ?)", shortId("gl_"), id, Math.round(at), amount, note ? truncate(note, 200) : null);
    this.changed();
    return this.get(id)!;
  }

  remove(id: string): boolean {
    const ok = this.db.run("UPDATE goals SET archived_at = ? WHERE id = ? AND archived_at IS NULL", this.clock(), id).changes > 0;
    if (ok) this.changed();
    return ok;
  }

  /** Goals a tool's `target` (id or words of the title) means, best first. */
  find(target: string): GoalInfo[] {
    const q = target.trim().toLowerCase();
    const all = this.list();
    const exact = all.filter((g) => g.id === target.trim() || g.title.toLowerCase() === q);
    if (exact.length) return exact;
    const sub = all.filter((g) => g.title.toLowerCase().includes(q) || (g.unit && q.includes(g.unit)));
    if (sub.length) return sub;
    return all
      .map((g) => ({ g, s: similarity(g.title, target) }))
      .filter((x) => x.s >= 0.25)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.g);
  }

  checkedAt(id: string): number {
    return Number(this.db.get<{ checked_at: number | null }>("SELECT checked_at FROM goals WHERE id = ?", id)?.checked_at ?? 0);
  }

  markChecked(id: string, at = this.clock()): void {
    this.db.run("UPDATE goals SET checked_at = ? WHERE id = ?", at, id);
  }

  private changed(): void {
    try {
      this.onChange(this.list());
    } catch {}
  }
}

const amt = (n: number, unit: string) => `${Math.round(n * 100) / 100}${unit ? ` ${n === 1 && unit.endsWith("s") ? unit.slice(0, -1) : unit}` : n === 1 ? " time" : " times"}`;
const per = (p: Period) => (p === "day" ? "today" : p === "week" ? "this week" : "this month");

/** "12 of 20 pages today; a 5-day streak." */
export function progressText(g: GoalInfo): string {
  const streak = g.streak > 1 ? `; a ${g.streak}-${g.period} streak` : g.streak === 1 ? `; 1 ${g.period} in a row` : "";
  return `${g.title}: ${Math.round(g.progress * 100) / 100} of ${amt(g.target, g.unit)} ${per(g.period)}${streak}.`;
}

/**
 * Should Argus check in on this goal now? Daily ones: from the evening check-in time if today's isn't met. Weekly
 * and monthly ones: from that time on a day when the rest no longer fits (or the last day). At most once a day.
 */
export function checkInDue(g: GoalInfo, now: number, lastCheck: number, eveningMs: (day: number) => number): { title: string; body: string; importance: number } | null {
  if (g.progress >= g.target) return null;
  const evening = eveningMs(now);
  if (now < evening || now - evening > 3 * 3600_000) return null;
  if (lastCheck && periodStart("day", lastCheck) === periodStart("day", now)) return null;
  if (g.lastLoggedAt && periodStart("day", g.lastLoggedAt) === periodStart("day", now) && g.period !== "day") return null;
  const left = g.target - g.progress;
  if (g.period !== "day") {
    const end = shiftPeriod(g.period, periodStart(g.period, now), 1);
    const daysLeft = Math.max(1, Math.round((end - periodStart("day", now)) / 86400_000));
    // A weekly "3 runs" with 3 to go and 3 days left is still fine until it doesn't fit.
    if (left < daysLeft && daysLeft > 1) return null;
    const by = g.period === "week" ? "by Sunday" : "by the end of the month";
    return { title: g.title, body: `${g.title}: ${amt(g.progress, g.unit)} so far, ${amt(left, g.unit)} to go ${by}.`, importance: g.streak >= 3 ? 3 : 2 };
  }
  const keep = g.streak >= 2 ? ` Your ${g.streak}-day streak is on the line.` : "";
  const sofar = g.progress > 0 ? ` ${amt(g.progress, g.unit)} so far.` : "";
  return { title: g.title, body: `${g.title} today?${sofar}${keep}`, importance: g.streak >= 5 ? 3 : 2 };
}


const PERIOD_WORDS: Record<string, Period> = { day: "day", daily: "day", week: "week", weekly: "week", month: "month", monthly: "month" };

/** One tool for goals and habits (set, log, progress with an optional chart, remove). Safe. */
export function goalTool(store: GoalStore): ToolDef {
  const pick = (target: string | undefined) => {
    const all = store.list();
    if (!target?.trim()) {
      if (all.length === 1) return all[0];
      throw new ToolError(all.length ? `Which goal? ${all.map((g) => g.title).join(", ")}.` : "No goals yet: action set makes one.");
    }
    const hits = store.find(target);
    if (!hits.length) throw new ToolError(`No goal matches "${target}". Goals: ${all.map((g) => g.title).join(", ") || "none"}.`);
    return hits[0];
  };
  const attempt = <T>(fn: () => T): T => {
    try {
      return fn();
    } catch (e) {
      throw new ToolError(e instanceof Error ? e.message : String(e));
    }
  };
  return defineTool({
    name: "goals",
    description: "Goals and habits. set: 'read 20 pages a day' → title Read, target 20, unit pages, per day. log: progress (amount, default 1). progress: streaks (chart true draws it). remove.",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["set", "log", "progress", "remove"] },
        title: { type: "string", description: "The goal (set) or which one" },
        target: { type: "number" },
        unit: { type: "string" },
        per: { type: "string", enum: ["day", "week", "month"] },
        amount: { type: "number" },
        chart: { type: "boolean" },
      },
      required: ["action"],
    },
    risk: "safe",
    label: (a) => (a.action === "set" ? `Setting a goal: ${a.title ?? ""}` : a.action === "log" ? "Logging progress" : a.action === "remove" ? "Removing a goal" : "Checking your goals"),
    async run(a: { action: string; title?: string; target?: number; unit?: string; per?: string; amount?: number; chart?: boolean }) {
      if (a.action === "set") {
        const period = PERIOD_WORDS[String(a.per ?? "").toLowerCase()];
        if (!period) throw new ToolError('per must be "day", "week" or "month".');
        if (!a.title?.trim() || a.target === undefined) throw new ToolError("set needs title, target and per.");
        const r = attempt(() => store.set({ title: a.title!, target: a.target!, unit: a.unit, period }));
        const g = r.goal;
        return { text: `${r.updated ? "Changed" : "Tracking"} "${g.title}": ${amt(g.target, g.unit)} a ${g.period}.`, summary: `${r.updated ? "Changed" : "Set"} a goal: ${g.title}` };
      }
      if (a.action === "log") {
        const g = pick(a.title);
        const after = attempt(() => store.log(g.id, a.amount ?? 1));
        const met = after.progress >= after.target && g.progress < g.target ? " That's the target met." : "";
        return { text: `${progressText(after)}${met}`, summary: `Logged ${a.amount ?? 1} on ${after.title}` };
      }
      if (a.action === "remove") {
        const g = pick(a.title);
        store.remove(g.id);
        return { text: `Stopped tracking "${g.title}".`, summary: `Removed a goal: ${g.title}` };
      }
      if (a.action !== "progress") throw new ToolError('action must be "set", "log", "progress" or "remove".');
      const list = a.title?.trim() ? [pick(a.title)] : store.list();
      if (!list.length) return { text: "No goals yet.", noActivity: true };
      const text = list.map(progressText).join("\n");
      if (!a.chart) return { text, noActivity: true };
      const g = list[0];
      const visual = chartVisual({ type: "bar", title: g.title, labels: g.history.map((h) => h.label), series: [{ name: g.unit || "times", values: g.history.map((h) => h.amount) }], unit: g.unit || undefined, caption: `Target ${amt(g.target, g.unit)} a ${g.period}`, zero: true });
      return { text: `${text}\nThe chart is shown in the chat.`, visual, noActivity: true };
    },
  });
}
