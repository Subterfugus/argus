/**
 * Commitments: things the user said they'd do in passing ("I'll send Sam the doc tomorrow", "I need to renew my
 * passport") and things Argus promised ("I'll check back on that tomorrow"). Picked out by the memory-extraction
 * pass that already runs after each turn (memory/extract.ts asks for them in the same call: no extra model call),
 * filtered hard to keep false positives low, stored with a due time, and followed up through the notice engine
 * (deadlines.ts decides when). Tools list, add, complete and drop them.
 */
import type { CommitmentInfo } from "@jarvis/protocol";
import type { Db } from "../db.ts";
import { shortId, truncate } from "../util/misc.ts";
import { defineTool, ToolError, type ToolDef } from "../tools/types.ts";
import { parseWhen as parseCalendarWhen } from "../calendar/when.ts";
import { systemZone, toEpoch } from "../calendar/zone.ts";
import { dueText, nudgePlan, type MorningOf, type Stage } from "./deadlines.ts";

/** What the extraction pass hands over for one commitment (unchecked model output). */
export interface ExtractedCommitment {
  text?: unknown;
  who?: unknown;
  person?: unknown;
  due?: unknown;
  importance?: unknown;
  confidence?: unknown;
}

/** Below this the model wasn't sure enough (false positives are worse than misses here). */
export const MIN_CONFIDENCE = 0.75;
/** Open ones past due this long are closed as expired; undated ones after UNDATED_KEEP_MS. */
const EXPIRE_AFTER_MS = 14 * 86400_000;
const UNDATED_KEEP_MS = 30 * 86400_000;
const MAX_OPEN = 100;

const STOP = new Set("a an the to and or of for my your our i i'll ill will need have has got gotta must should going about it this that on in at by with me him her them up".split(" "));
const words = (s: string) => new Set(s.toLowerCase().replace(/[^a-z0-9' ]+/g, " ").split(/\s+/).filter((w) => w && !STOP.has(w)));

/** Word overlap of two phrases (0–1), stop words ignored. */
export function similarity(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  if (!x.size || !y.size) return 0;
  let both = 0;
  for (const w of x) if (y.has(w)) both++;
  return both / (x.size + y.size - both);
}

/** A due time from the model ("2026-11-23", "2026-11-23T15:00") or the user ("tomorrow", "friday 3pm"). */
export function parseDue(v: unknown, now: number, zone = systemZone()): { dueAt: number; kind: "time" | "day" } | null {
  if (typeof v !== "string" || !v.trim() || /^(null|none|unknown|n\/a)$/i.test(v.trim())) return null;
  const s = v.trim();
  let out: { dueAt: number; kind: "time" | "day" } | null = null;
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{2}):(\d{2}))?/.exec(s);
  if (iso) {
    const [y, m, d] = [Number(iso[1]), Number(iso[2]), Number(iso[3])];
    if (iso[4] !== undefined) out = { dueAt: toEpoch({ y, m, d, hh: Number(iso[4]), mm: Number(iso[5]) }, zone), kind: "time" };
    else out = { dueAt: toEpoch({ y, m, d, hh: 0, mm: 0 }, zone), kind: "day" };
  } else {
    const p = parseCalendarWhen(s.toLowerCase(), now, zone);
    if (p.repeat || p.range || (!p.date && !p.time)) return null;
    const base = p.date ?? (() => {
      const d = new Date(now);
      return { y: d.getFullYear(), m: d.getMonth() + 1, d: d.getDate() };
    })();
    out = p.time ? { dueAt: toEpoch({ ...base, ...p.time }, zone), kind: "time" } : { dueAt: toEpoch({ ...base, hh: 0, mm: 0 }, zone), kind: "day" };
  }
  if (!Number.isFinite(out.dueAt)) return null;
  const todayStart = new Date(new Date(now).getFullYear(), new Date(now).getMonth(), new Date(now).getDate()).getTime();
  // Past (before today), or absurdly far: not a usable due time.
  if (out.dueAt < todayStart || out.dueAt > now + 2 * 366 * 86400_000) return null;
  return out;
}

export interface AcceptContext {
  now: number;
  /** Open commitments' texts (duplicates are skipped). */
  open: string[];
  /** Pending reminders' labels (a reminder already covers it). */
  reminders: string[];
}

/** One extracted commitment, checked: null when it's not clearly one (or already known). */
export function acceptExtracted(c: ExtractedCommitment, ctx: AcceptContext): Omit<CommitmentInfo, "id" | "status" | "createdAt" | "origin"> | null {
  const conf = Number(c.confidence);
  if (!Number.isFinite(conf) || conf < MIN_CONFIDENCE) return null;
  let text = typeof c.text === "string" ? c.text.replace(/\s+/g, " ").trim() : "";
  // "I'll send Sam the doc" → "send Sam the doc".
  text = text.replace(/^(?:i(?:'ll| will| need to| have to| must| should| gotta| am going to|'m going to)|to|you(?:'ll| will)|(?:argus|jarvis) will|(?:the )?user (?:will|needs to))\s+/i, "").replace(/[.!]+$/, "");
  if (text.length < 6 || text.length > 160 || /\?$/.test(text)) return null;
  if (text.split(" ").length < 2) return null;
  // Things that aren't commitments: feelings, wishes, past events.
  if (/^(?:feel|think|wish|hope|maybe|probably|was|were|did|had)\b/i.test(text)) return null;
  const who = c.who === "jarvis" || c.who === "assistant" ? "jarvis" : "user";
  if (ctx.open.some((o) => similarity(o, text) >= 0.6)) return null;
  // A reminder or routine already covers it (one the user set, or a check Argus scheduled for its own promise).
  if (ctx.reminders.some((r) => similarity(r, text) >= 0.5)) return null;
  const due = parseDue(c.due, ctx.now);
  const imp = Number(c.importance);
  const person = typeof c.person === "string" && c.person.trim() && !/^(null|none|me|myself|user)$/i.test(c.person.trim()) ? c.person.trim().slice(0, 60) : undefined;
  return {
    text: text.charAt(0).toLowerCase() + text.slice(1),
    who,
    ...(person ? { person } : {}),
    ...(due ? { dueAt: due.dueAt, dueKind: due.kind } : {}),
    importance: Number.isFinite(imp) ? Math.max(1, Math.min(5, Math.round(imp))) : 3,
  };
}

interface Row {
  id: string;
  text: string;
  who: string;
  person: string | null;
  due_at: number | null;
  due_kind: string | null;
  importance: number;
  status: string;
  created_at: number;
  done_at: number | null;
  conversation_id: string | null;
  origin: string;
  stages: string | null;
}

const fromRow = (r: Row): CommitmentInfo => ({
  id: r.id,
  text: r.text,
  who: r.who === "jarvis" ? "jarvis" : "user",
  ...(r.person ? { person: r.person } : {}),
  ...(r.due_at != null ? { dueAt: Number(r.due_at), dueKind: r.due_kind === "time" ? "time" : "day" } : {}),
  importance: Number(r.importance),
  status: (["open", "done", "dropped", "expired"].includes(r.status) ? r.status : "open") as CommitmentInfo["status"],
  createdAt: Number(r.created_at),
  ...(r.done_at != null ? { doneAt: Number(r.done_at) } : {}),
  ...(r.conversation_id ? { conversationId: r.conversation_id } : {}),
  origin: r.origin === "tool" ? "tool" : "auto",
});

export class CommitmentStore {
  onChange: (open: CommitmentInfo[]) => void = () => {};

  constructor(
    private readonly db: Db,
    private readonly clock: () => number = Date.now,
  ) {
    // Its own table, made here (not a numbered migration), so it merges cleanly with other changes.
    db.run(
      "CREATE TABLE IF NOT EXISTS commitments (id TEXT PRIMARY KEY, text TEXT NOT NULL, who TEXT NOT NULL, person TEXT, due_at INTEGER, due_kind TEXT, importance INTEGER NOT NULL DEFAULT 3, status TEXT NOT NULL DEFAULT 'open', created_at INTEGER NOT NULL, done_at INTEGER, conversation_id TEXT, origin TEXT NOT NULL DEFAULT 'auto', stages TEXT)",
    );
  }

  add(c: Omit<CommitmentInfo, "id" | "status" | "createdAt">): CommitmentInfo {
    const now = this.clock();
    const id = shortId("cm_");
    this.db.run(
      "INSERT INTO commitments(id, text, who, person, due_at, due_kind, importance, status, created_at, conversation_id, origin) VALUES(?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?)",
      id,
      truncate(c.text, 160),
      c.who,
      c.person ?? null,
      c.dueAt ?? null,
      c.dueAt !== undefined ? (c.dueKind ?? "day") : null,
      Math.max(1, Math.min(5, Math.round(c.importance))),
      now,
      c.conversationId ?? null,
      c.origin,
    );
    // Never an unbounded pile: the oldest open ones beyond the cap are closed as expired.
    const extra = this.db.all<{ id: string }>("SELECT id FROM commitments WHERE status = 'open' ORDER BY created_at DESC LIMIT -1 OFFSET ?", MAX_OPEN);
    for (const e of extra) this.db.run("UPDATE commitments SET status = 'expired', done_at = ? WHERE id = ?", now, e.id);
    this.changed();
    return this.get(id)!;
  }

  get(id: string): CommitmentInfo | undefined {
    const r = this.db.get<Row>("SELECT * FROM commitments WHERE id = ?", id);
    return r ? fromRow(r) : undefined;
  }

  /** Open ones, soonest due first (undated last). */
  open(): CommitmentInfo[] {
    return this.db.all<Row>("SELECT * FROM commitments WHERE status = 'open' ORDER BY due_at IS NULL, due_at ASC, created_at ASC").map(fromRow);
  }

  /** Open ones, then those closed in the last 30 days. */
  list(all = false): CommitmentInfo[] {
    if (!all) return this.open();
    const closed = this.db.all<Row>("SELECT * FROM commitments WHERE status != 'open' AND done_at > ? ORDER BY done_at DESC LIMIT 50", this.clock() - 30 * 86400_000).map(fromRow);
    return [...this.open(), ...closed];
  }

  setStatus(id: string, status: "open" | "done" | "dropped" | "expired"): CommitmentInfo {
    const ok = this.db.run("UPDATE commitments SET status = ?, done_at = ? WHERE id = ?", status, status === "open" ? null : this.clock(), id).changes > 0;
    if (!ok) throw new Error("There's no such commitment.");
    this.changed();
    return this.get(id)!;
  }

  /** Open ones a tool's `target` (id or words of it) means, best first. */
  find(target: string): CommitmentInfo[] {
    const q = target.trim();
    const open = this.open();
    const exact = open.filter((c) => c.id === q);
    if (exact.length) return exact;
    const lq = q.toLowerCase();
    const hits = open.filter((c) => c.text.toLowerCase().includes(lq) || (c.person && c.person.toLowerCase() === lq));
    if (hits.length) return hits;
    return open
      .map((c) => ({ c, s: similarity(c.text, q) }))
      .filter((x) => x.s >= 0.34)
      .sort((a, b) => b.s - a.s)
      .map((x) => x.c);
  }

  stages(id: string): Set<Stage> {
    const r = this.db.get<{ stages: string | null }>("SELECT stages FROM commitments WHERE id = ?", id);
    try {
      return new Set((JSON.parse(r?.stages ?? "[]") as Stage[]).filter((s) => typeof s === "string"));
    } catch {
      return new Set();
    }
  }

  markStages(id: string, add: Stage[]): void {
    const s = this.stages(id);
    for (const a of add) s.add(a);
    this.db.run("UPDATE commitments SET stages = ? WHERE id = ?", JSON.stringify([...s]), id);
  }

  /** Close what's long past due (or undated and old). Returns how many. */
  expire(): number {
    const now = this.clock();
    const n =
      this.db.run("UPDATE commitments SET status = 'expired', done_at = ? WHERE status = 'open' AND due_at IS NOT NULL AND due_at < ?", now, now - EXPIRE_AFTER_MS).changes +
      this.db.run("UPDATE commitments SET status = 'expired', done_at = ? WHERE status = 'open' AND due_at IS NULL AND created_at < ?", now, now - UNDATED_KEEP_MS).changes;
    if (n) this.changed();
    return n;
  }

  private changed(): void {
    try {
      this.onChange(this.open());
    } catch {}
  }
}

/** The nudge plan for a commitment: deadline stages plus "did you…?" after; undated: one check-in after 3 days. */
export function commitmentPlan(c: CommitmentInfo, morning: MorningOf): { stage: Stage; at: number }[] {
  if (c.dueAt === undefined) {
    const d = new Date(c.createdAt);
    return [{ stage: "overdue", at: morning(new Date(d.getFullYear(), d.getMonth(), d.getDate() + 3).getTime()) }];
  }
  return nudgePlan({ dueAt: c.dueAt, kind: c.dueKind ?? "day", importance: c.importance, createdAt: c.createdAt }, morning, { overdue: c.who === "user" });
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The nudge for one stage: title + body ("You said you'd send Sam the doc today. Done?"). */
export function nudgeText(c: CommitmentInfo, stage: Stage, now: number): { title: string; body: string } {
  const title = cap(truncate(c.text, 80));
  if (c.who === "jarvis") {
    const when = c.dueAt !== undefined ? ` ${dueText(c.dueAt, c.dueKind ?? "day", now)}` : "";
    return { title: "Something I said I'd do", body: `I said I'd ${c.text}${when}. Shall I do it now?` };
  }
  if (c.dueAt === undefined) return { title, body: `You mentioned you need to ${c.text}. Still on your list?` };
  const due = dueText(c.dueAt, c.dueKind ?? "day", now);
  switch (stage) {
    case "week":
      return { title, body: `You said you'd ${c.text} ${due}. That's a week away.` };
    case "2days":
      return { title, body: `You said you'd ${c.text} ${due}.` };
    case "morning":
      return { title, body: `You said you'd ${c.text} ${due}. Done?` };
    case "2hours":
      return { title, body: `${cap(c.text)}: due ${due}.` };
    case "overdue":
      return { title, body: `Did you ${c.text}? It was due ${due}.` };
  }
}

/**
 * One tool for them (list, add, done, drop). Safe: it only touches Argus's own list. One tool with an action keeps
 * the prompt small (like `list`).
 */
export function commitmentTool(store: CommitmentStore): ToolDef {
  const describe = (c: CommitmentInfo, now = Date.now()) =>
    `${c.who === "jarvis" ? "Argus: " : ""}${c.text}${c.dueAt !== undefined ? ` (due ${dueText(c.dueAt, c.dueKind ?? "day", now)})` : ""}, id ${c.id}`;
  return defineTool({
    name: "commitments",
    description: "What the user said they'd do (and Argus promised). action list; add (text, due like 'friday 3pm'); done / drop (target = id or words).",
    parameters: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["list", "add", "done", "drop"] },
        text: { type: "string" },
        due: { type: "string" },
        target: { type: "string" },
      },
      required: ["action"],
    },
    risk: "safe",
    label: (a) => (a.action === "add" ? `Noting: ${a.text ?? ""}` : a.action === "list" ? "Checking your commitments" : "Updating a commitment"),
    async run(a: { action: string; text?: string; due?: string; target?: string }, ctx) {
      if (a.action === "list") {
        const open = store.open();
        return { text: open.length ? open.map((c) => describe(c)).join("\n") : "No open commitments.", noActivity: true };
      }
      if (a.action === "add") {
        const text = (a.text ?? "").trim().replace(/^(?:i(?:'ll| will| need to| have to)|to)\s+/i, "");
        if (text.length < 3) throw new ToolError("Say what to track (text).");
        const due = a.due?.trim() ? parseDue(a.due, Date.now()) : null;
        if (a.due?.trim() && !due) throw new ToolError(`Couldn't understand the due date "${a.due}". Try "friday", "tomorrow 3pm" or "2026-12-01".`);
        const c = store.add({ text, who: "user", ...(due ? { dueAt: due.dueAt, dueKind: due.kind } : {}), importance: 3, conversationId: ctx.conversationId, origin: "tool" });
        return { text: `Noted: ${describe(c)}. I'll follow up as it comes due.`, summary: `Noted a commitment: ${c.text}` };
      }
      if (a.action !== "done" && a.action !== "drop") throw new ToolError('action must be "list", "add", "done" or "drop".');
      const target = (a.target ?? a.text ?? "").trim();
      if (!target) throw new ToolError("Say which one (target).");
      const hits = store.find(target);
      if (!hits.length) throw new ToolError(`No open commitment matches "${target}". action list shows them.`);
      if (hits.length > 1 && hits[0].text.toLowerCase() !== target.toLowerCase() && similarity(hits[0].text, target) < 0.6) return `Several match: ${hits.slice(0, 5).map((c) => describe(c)).join("; ")}. Which one?`;
      const c = store.setStatus(hits[0].id, a.action === "done" ? "done" : "dropped");
      return a.action === "done" ? { text: `Done: ${c.text}.`, summary: `Marked done: ${c.text}` } : { text: `Dropped: ${c.text}.`, summary: `Dropped: ${c.text}` };
    },
  });
}
