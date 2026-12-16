/**
 * The proactive service: the parts that make Argus speak up on its own, on top of the notice engine.
 *  - commitments (commitments.ts): taken from the extraction pass, followed up as they come due;
 *  - deadline nudges (deadlines.ts) for commitments and deadline-like calendar events;
 *  - goals and habits tracking (goals.ts) with evening check-ins;
 *  - learned habits (habits.ts): the day's usual start, and one offer to make a repeated request a routine;
 *  - context reminders (context.ts): the moment comes → the reminder goes off;
 *  - held notices: mentioned in the next reply, listed by "anything I missed?", and in the briefing (briefing.ts).
 * Everything it says goes through NoticeEngine.raise, so the judgement layer, focus states and the interruption
 * budget apply. A tick once a minute; no model calls of its own.
 */
import type { CalendarEvent, ChatMessage, CommitmentInfo, GoalInfo, HeldNoticeInfo, Settings, TimerInfo } from "@jarvis/protocol";
import type { Db } from "../db.ts";
import type { Logger } from "../util/log.ts";
import type { Hub } from "../server.ts";
import { errMsg, truncate } from "../util/misc.ts";
import { defineTool, type ToolDef } from "../tools/types.ts";
import type { NoticeEngine, NoticeInput } from "../notices/engine.ts";
import { commitmentActions, commitmentAnswer } from "../notices/actions.ts";
import type { TimerService } from "../timers.ts";
import { acceptExtracted, CommitmentStore, commitmentPlan, commitmentTool, nudgeText, parseDue, similarity } from "./commitments.ts";
import { dueStage, dueText, nudgePlan, STAGE_URGENCY, type MorningOf, type Stage } from "./deadlines.ts";
import { checkInDue, GoalStore, goalTool } from "./goals.ts";
import { askKind, HabitLog, hhmm, patternRepeat, type Pattern } from "./habits.ts";
import { appMatches, contactsPerson, personMatches } from "./context.ts";
import { setBriefingSource, type BriefingSection } from "./briefing.ts";

export interface ProactiveDeps {
  db: Db;
  log: Logger;
  settings: () => Settings;
  now?: () => number;
  notices: NoticeEngine;
  timers: TimerService;
  /** Calendar events between two times (Argus's own and linked ones). */
  events: (from: number, to: number) => Promise<CalendarEvent[]>;
  /** Post an assistant message into a chat (a routine offer right after the request). */
  postAssistant: (conversationId: string, text: string) => void;
  isBusy: (conversationId: string) => boolean;
  emitCommitments: (open: CommitmentInfo[]) => void;
  emitGoals: (goals: GoalInfo[]) => void;
  record: (label: string, detail: string) => void;
  /**
   * ADDITIVE (2026-11-24): schedule a dated Argus promise as a one-off routine at `at` that does it in the chat it
   * was promised in (core.ts). True when scheduled: the commitment then gets no "Shall I do it now?" nudges.
   */
  schedulePromise?: (c: CommitmentInfo, at: number) => boolean;
}

const ALL_STAGES: Stage[] = ["week", "2days", "morning", "2hours", "overdue"];

const TICK_MS = 60_000;
/** Words in an event's title that make it a deadline. */
const DEADLINE_WORDS = /\b(due|deadline|submit|submission|assignment|exam|final|quiz|test|renew(?:al)?|expires?|expiry|application|tax(?:es)?|filing|payment due)\b/i;
const BIG_DEADLINE = /\b(exam|final|tax(?:es)?|passport|visa|renew(?:al)?|application|deadline)\b/i;
/** A routine offer is followed up in the same chat this long. */
const OFFER_MS = 30 * 60_000;
/** Notice sources with a briefing section of their own (held ones from these are said there). */
const OWN_SECTION = new Set(["mail", "money", "watcher", "system", "study"]);
/** Words that tie a routine's prompt to a kind of request (an existing routine covers it). */
const KIND_WORDS: Record<string, RegExp> = {
  weather: /\b(weather|forecast|rain|temperature)\b/i,
  news: /\b(news|headlines)\b/i,
  calendar: /\b(calendar|schedule|agenda|what'?s on|briefing)\b/i,
  system_status: /\b(pc|computer|system|status)\b/i,
  t3_list_threads: /\b(thread|coding|agents?|t3)\b/i,
  commitments: /\b(commitments?|promises?)\b/i,
  goals: /\b(goals?|habits?|streak)\b/i,
  briefing: /\bbriefing\b/i,
  email: /\b(e-?mails?|mail|inbox)\b/i,
  stock_analysis: /\b(stocks?|shares?|market|portfolio)\b/i,
  phone_battery: /\bbattery\b/i,
};

export class ProactiveService {
  readonly commitments: CommitmentStore;
  readonly goals: GoalStore;
  readonly habits: HabitLog;
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  /** Routine offers made in a chat, to follow up on "yes" (conversation id → what was offered). */
  private offers = new Map<string, { p: Pattern; at: number }>();

  constructor(private readonly d: ProactiveDeps) {
    const clock = () => this.now();
    this.commitments = new CommitmentStore(d.db, clock);
    this.goals = new GoalStore(d.db, clock);
    this.habits = new HabitLog(d.db, clock);
    this.commitments.onChange = (open) => d.emitCommitments(open);
    this.goals.onChange = (g) => d.emitGoals(g);
    setBriefingSource(() => this.briefingSection());
  }

  private now(): number {
    return this.d.now ? this.d.now() : Date.now();
  }

  private prefs() {
    return this.d.settings().proactive ?? { judge: true, perHour: 4, commitments: true, habits: true };
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  // ───────────── timing ─────────────

  /** The morning nudge time on the day containing `dayMs`: the usual start of the day + 30 min (09:00 unknown). */
  readonly morningOf: MorningOf = (dayMs) => {
    const d = new Date(dayMs);
    const start = this.habits.usualStart(dayMs);
    const min = start === null ? 9 * 60 : Math.max(6 * 60, Math.min(11 * 60, start + 30));
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), Math.floor(min / 60), min % 60).getTime();
  };

  /** The evening check-in time: 19:30, or 2 h before quiet hours start if that's earlier (not before 17:00). */
  readonly eveningOf = (dayMs: number): number => {
    const d = new Date(dayMs);
    let min = 19 * 60 + 30;
    const q = this.d.settings().announce?.quietHours;
    if (q?.enabled) {
      const m = /^(\d{1,2}):(\d{2})$/.exec(q.start);
      if (m) {
        const qs = Number(m[1]) * 60 + Number(m[2]);
        if (qs >= 18 * 60) min = Math.max(17 * 60, Math.min(min, qs - 120));
      }
    }
    return new Date(d.getFullYear(), d.getMonth(), d.getDate(), Math.floor(min / 60), min % 60).getTime();
  };

  // ───────────── the minute tick ─────────────

  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      for (const [k, o] of this.offers) if (now - o.at > OFFER_MS) this.offers.delete(k);
      this.tickContext(now);
      if (this.prefs().commitments) this.tickCommitments(now);
      await this.tickCalendarDeadlines(now).catch((e) => this.d.log.debug("deadline check failed", { err: errMsg(e) }));
      this.tickGoals(now);
    } catch (e) {
      this.d.log.warn("proactive tick failed", { err: errMsg(e) });
    } finally {
      this.ticking = false;
    }
  }

  private raise(n: NoticeInput): void {
    void this.d.notices.raise(n).catch((e) => this.d.log.warn("notice failed", { err: errMsg(e) }));
  }

  private tickCommitments(now: number): void {
    this.commitments.expire();
    for (const c of this.commitments.open()) {
      const plan = commitmentPlan(c, this.morningOf);
      const sent = this.commitments.stages(c.id);
      const { stage, skip } = dueStage(plan, sent, now);
      if (skip.length) this.commitments.markStages(c.id, skip);
      if (!stage) continue;
      this.commitments.markStages(c.id, [stage]);
      const { title, body } = nudgeText(c, stage, now);
      this.raise({
        key: `commitment:${c.id}:${stage}`,
        source: "commitment",
        title,
        body,
        speech: body,
        importance: c.importance,
        urgency: STAGE_URGENCY[stage],
        ...(c.conversationId ? { conversationId: c.conversationId } : {}),
        expiresAt: now + 12 * 3600_000,
        ref: `commitment:${c.id}`,
        actions: commitmentActions(c),
        answer: commitmentAnswer(c),
      });
    }
  }

  private async tickCalendarDeadlines(now: number): Promise<void> {
    // Once every 10 minutes is plenty (stages are hours apart).
    if (this.deadlinesChecked && now - this.deadlinesChecked < 10 * TICK_MS) return;
    this.deadlinesChecked = now;
    const evs = await this.d.events(now, now + 8 * 86400_000);
    let sent: Record<string, Stage[]> = {};
    try {
      sent = JSON.parse(this.d.db.getMeta("proactive.deadlines") ?? "{}") as Record<string, Stage[]>;
    } catch {}
    const keep: Record<string, Stage[]> = {};
    for (const e of evs) {
      if (!e.due && !DEADLINE_WORDS.test(e.title)) continue;
      const key = `${e.id}@${e.start}`;
      const have = new Set(sent[key] ?? []);
      const importance = BIG_DEADLINE.test(e.title) ? 4 : 3;
      const kind = e.allDay ? "day" : "time";
      const plan = nudgePlan({ dueAt: e.start, kind, importance, createdAt: 0 }, this.morningOf).filter((s) => s.stage !== "2hours" || !!e.due);
      const { stage, skip } = dueStage(plan, have, now);
      for (const s of skip) have.add(s);
      if (stage) {
        have.add(stage);
        const due = dueText(e.start, kind, now);
        this.raise({
          key: `deadline:${key}:${stage}`,
          source: "deadline",
          title: truncate(e.title, 80),
          body: stage === "2hours" ? `${e.title} is due ${due}.` : `${e.title}: due ${due}.`,
          importance,
          urgency: STAGE_URGENCY[stage],
          expiresAt: e.start,
        });
      }
      keep[key] = [...have];
    }
    this.d.db.setMeta("proactive.deadlines", JSON.stringify(keep));
  }
  private deadlinesChecked = 0;

  private tickGoals(now: number): void {
    for (const g of this.goals.list(now)) {
      const due = checkInDue(g, now, this.goals.checkedAt(g.id), this.eveningOf);
      if (!due) continue;
      this.goals.markChecked(g.id, now);
      this.raise({ key: `goal:${g.id}:${new Date(now).toDateString()}`, source: "goal", title: due.title, body: due.body, importance: due.importance, urgency: 3, expiresAt: now + 4 * 3600_000 });
    }
  }

  // ───────────── context reminders ─────────────

  private contextPending(): TimerInfo[] {
    return this.d.timers.pending().filter((t) => t.context && !t.paused);
  }

  private fireContext(t: TimerInfo, why: string): void {
    if (!this.d.timers.contextFired(t.id, this.now())) return;
    this.d.log.info("context reminder fired", { id: t.id, on: t.context?.on });
    this.raise({ key: `context:${t.id}`, source: "context", title: "Reminder", body: t.label, speech: `A reminder: ${t.label}.`, urgent: true, ...(t.conversationId ? { conversationId: t.conversationId } : {}) });
    this.d.record(t.label, `Reminder given ${why}.`);
  }

  private tickContext(now: number): void {
    const away = !this.d.notices.facts(now).atPc;
    for (const t of this.contextPending()) {
      const c = t.context!;
      if (c.on === "pc" && away && !c.armed) this.d.timers.armContext(t.id);
      if (c.on === "meeting-end" && c.until !== undefined && now >= c.until) this.fireContext(t, `after ${c.name ?? "the meeting"}`);
    }
  }

  /** A PC reported presence (NoticeDeps.onPresenceReport). */
  onPresenceReport(r: { source: string; app: string | null; atPc: boolean; cameBack: boolean }): void {
    for (const t of this.contextPending()) {
      const c = t.context!;
      if (c.on === "pc") {
        if (!r.atPc && !c.armed) this.d.timers.armContext(t.id);
        else if (r.atPc && c.armed) this.fireContext(t, "when you came back to the PC");
      } else if (c.on === "app" && r.atPc && r.source === "local" && c.name && appMatches(c.name, r.app)) this.fireContext(t, `when you opened ${c.name}`);
    }
  }

  /** The phone saw a message or call from `who` (NoticeDeps.onPhoneFrom). */
  onPhoneFrom(who: string): void {
    for (const t of this.contextPending()) if (t.context!.on === "person" && t.context!.name && personMatches(t.context!.name, who)) this.fireContext(t, `when ${who} got in touch`);
  }

  // ───────────── chat hooks ─────────────

  /** Extra context for a turn (ChatEngineDeps.turnNotes): held notices, a person reminder, a routine offer's follow-up. */
  turnNotes(info?: { conversationId: string; source: ChatMessage["source"]; userText: string }): string[] {
    if (!info || info.source === "system") return [];
    const out: string[] = [];
    const now = this.now();
    // "When I next talk to Sam": the user is about to contact them through Argus.
    for (const t of this.contextPending()) {
      const c = t.context!;
      if (c.on === "person" && c.name && contactsPerson(info.userText, c.name) && this.d.timers.contextFired(t.id, now)) {
        out.push(`Reminder the user set for when they next talk to ${c.name}: "${t.label}". Mention it in one short sentence.`);
        this.d.record(t.label, `Reminder given when you got in touch with ${c.name}.`);
      }
    }
    // The user is talking to Argus: a good moment for what was held.
    const held = this.d.notices.takeHeld(now, { waitingOnly: true });
    if (held.length) {
      // An agent's own words can quote what it read and aren't marked as outside text (as in answerNote): only its
      // spoken line. Seen 2026-12-03: a phone "Lights off" got the coding agent's summary of a website change added.
      const list = held.slice(0, 5).map((h) => (h.notice.source === "agent" ? h.notice.speech : `${h.notice.title}: ${truncate(h.notice.body, 140)}`));
      out.push(`Held while the user was busy (mention briefly after answering, one sentence; skip if irrelevant to a voice reply): ${list.join(" | ")}`);
    }
    const offer = this.offers.get(info.conversationId);
    if (offer && now - offer.at < OFFER_MS) {
      this.offers.delete(info.conversationId);
      const p = offer.p;
      out.push(`Your last message offered to make "${p.what}" a routine. If the user agrees, call set_routine with label "${cap(p.what.replace(/^(the|your) /, ""))}", prompt "${p.prompt.replace(/"/g, "'")}", repeat "${patternRepeat(p)}". If not, don't offer again.`);
    }
    return out;
  }

  /** A turn finished (ChatEngineDeps.onTurnDone): learn habits, offer a routine once, person reminders after the fact. */
  onTurnDone(info: { conversationId: string; source: ChatMessage["source"]; userText: string; tools: string[]; voice: boolean }): void {
    if (info.source === "system" || !this.prefs().habits) return;
    const key = askKind(info.tools, info.userText);
    if (!key) return;
    const now = this.now();
    this.habits.asked(key, info.userText, now);
    const p = this.habits.patterns().find((x) => x.key === key && !this.habits.offered(x) && !this.coveredByRoutine(x) && this.fitsNow(x, now));
    if (!p) return;
    this.habits.markOffered(p);
    const text = `By the way, you ask for ${p.what} most ${p.days === "weekday" ? "weekdays" : p.days === "weekend" ? "weekends" : "days"} around ${hhmm(p.minutes)}. Shall I make that a routine, ${patternRepeat(p)}?`;
    this.offers.set(info.conversationId, { p, at: now });
    // After the reply has been saved (and spoken): a message of its own in the same chat.
    setTimeout(() => {
      if (!this.d.isBusy(info.conversationId)) this.d.postAssistant(info.conversationId, text);
    }, 1500).unref?.();
    this.d.log.info("routine offered", { key, days: p.days, at: hhmm(p.minutes), count: p.count });
  }

  private fitsNow(p: Pattern, now: number): boolean {
    const d = new Date(now);
    const weekend = d.getDay() === 0 || d.getDay() === 6;
    if ((p.days === "weekday" && weekend) || (p.days === "weekend" && !weekend)) return false;
    return Math.abs(d.getHours() * 60 + d.getMinutes() - p.minutes) <= 90;
  }

  private coveredByRoutine(p: Pattern): boolean {
    const words = KIND_WORDS[p.key];
    return this.d.timers.pending().some((t) => t.kind === "routine" && (similarity(t.prompt ?? t.label, p.prompt) >= 0.3 || (!!words && words.test(`${t.prompt ?? ""} ${t.label}`))));
  }

  /** The first use of the PC after a break (presence.active): maybe the day's start. */
  onPresenceActive(at = this.now()): void {
    if (this.habits.dayStarted(at)) this.d.log.info("day started", { at: new Date(at).toTimeString().slice(0, 5) });
  }

  /**
   * A follow-up the user agreed to on a phone call ("I'll send the invoice Friday" → "want me to check in?" → yes;
   * calls/scheduled.ts FOLLOW). Fewer nudges than a commitment picked out of a chat, so a call never turns into a
   * string of notices: the last one before it's due and one "did you…?" after (undated: the one check-in).
   */
  followUp(text: string, when: string, conversationId?: string): { note: string; ok: boolean } {
    const now = this.now();
    const what = text
      .replace(/\s+/g, " ")
      .trim()
      .replace(/^(?:i(?:'ll| will| need to| have to| must| should)|to|you(?:'ll| will)|that (?:you|i)(?:'ll| will)?)\s+/i, "")
      .replace(/[.!]+$/, "");
    if (what.length < 4) return { note: "Nothing was noted: say what they'll do.", ok: false };
    const due = when ? parseDue(when, now) : null;
    if (when && !due) return { note: `Couldn't tell when "${truncate(when, 40)}" is, so nothing was noted: ask them for a day or time, or note it without one.`, ok: false };
    const same = this.commitments.open().find((c) => similarity(c.text, what) >= 0.6);
    if (same) return { note: `Already on their follow-ups: ${same.text}${same.dueAt !== undefined ? ` (${dueText(same.dueAt, same.dueKind ?? "day", now)})` : ""}.`, ok: true };
    const c = this.commitments.add({ text: what.charAt(0).toLowerCase() + what.slice(1), who: "user", ...(due ? { dueAt: due.dueAt, dueKind: due.kind } : {}), importance: 3, ...(conversationId ? { conversationId } : {}), origin: "tool" });
    const plan = commitmentPlan(c, this.morningOf);
    const before = plan.filter((p) => p.stage !== "overdue");
    const keep = new Set<Stage>(["overdue", ...(before.length ? [before[before.length - 1]!.stage] : [])]);
    this.commitments.markStages(c.id, ALL_STAGES.filter((s) => !keep.has(s)));
    this.d.log.info("follow-up noted on a call", { due: c.dueAt ? new Date(c.dueAt).toISOString() : undefined });
    this.d.record(`Noted: ${c.text}`, `You said this on a call${c.dueAt !== undefined ? ` (due ${dueText(c.dueAt, c.dueKind ?? "day", now)})` : ""} and asked me to check in. "Drop that" if it isn't one.`);
    return { note: `Noted: ${c.text}${c.dueAt !== undefined ? `, ${dueText(c.dueAt, c.dueKind ?? "day", now)}` : ""}. You'll check in with them about it then.`, ok: true };
  }

  /** From the memory-extraction pass (MemoryExtractor.onCommitments). */
  onCommitments(items: unknown[], ctx: { conversationId: string; now: number }): void {
    if (!this.prefs().commitments) return;
    const open = this.commitments.open().map((c) => c.text);
    // Reminders and routines (by label and by what they'll do: a check Argus already scheduled for its own promise).
    const reminders = this.d.timers.pending().flatMap((t) => (t.prompt ? [t.label, t.prompt] : [t.label]));
    for (const raw of items) {
      if (!raw || typeof raw !== "object") continue;
      const c = acceptExtracted(raw, { now: ctx.now, open, reminders });
      if (!c) continue;
      const saved = this.commitments.add({ ...c, conversationId: ctx.conversationId, origin: "auto" });
      open.push(saved.text);
      this.d.log.info("commitment noted", { who: saved.who, due: saved.dueAt ? new Date(saved.dueAt).toISOString() : undefined });
      const at = saved.who === "jarvis" ? promiseTime(saved, ctx.now) : null;
      if (at !== null && this.d.schedulePromise?.(saved, at)) {
        this.commitments.markStages(saved.id, ALL_STAGES);
        this.d.record(`Noted: ${saved.text}`, `I said I'd do this ${dueText(at, "time", ctx.now)}, so it's scheduled then, in the same chat. "Drop that" if it isn't one.`);
        continue;
      }
      this.d.record(`Noted: ${saved.text}`, `${saved.who === "jarvis" ? "I said I'd do this" : "You said you'd do this"}${saved.dueAt ? ` (due ${dueText(saved.dueAt, saved.dueKind ?? "day", ctx.now)})` : ""}. I'll follow up; "drop that" if it isn't one.`);
    }
  }

  // ───────────── reporting ─────────────

  heldInfo(): HeldNoticeInfo[] {
    return this.d.notices.heldNotices().map((h) => ({ key: h.notice.key, source: String(h.notice.source), title: h.notice.title, body: h.notice.body, why: h.why, at: h.at, importance: h.score.importance }));
  }

  /** For the briefing (briefing.ts): commitments due, goals check-in, held notices (taken: given now). */
  async briefingSection(): Promise<BriefingSection | null> {
    const now = this.now();
    const lines: string[] = [];
    let priority = 30;
    const endOfToday = new Date(new Date(now).getFullYear(), new Date(now).getMonth(), new Date(now).getDate() + 1).getTime();
    const due = this.commitments.open().filter((c) => c.dueAt !== undefined && c.dueAt < endOfToday + 86400_000);
    for (const c of due.slice(0, 5)) {
      const when = dueText(c.dueAt!, c.dueKind ?? "day", now);
      lines.push(c.who === "jarvis" ? `I said I'd ${c.text} (${when}).` : (c.dueKind === "time" ? c.dueAt! : c.dueAt! + 86400_000) < now - 3600_000 ? `Overdue: ${c.text} (was due ${when}).` : `You said you'd ${c.text} ${when}.`);
      if (c.dueAt! < endOfToday) priority = Math.max(priority, 60);
    }
    for (const g of this.goals.list(now)) {
      if (g.progress >= g.target) continue;
      const streak = g.streak > 1 ? ` (${g.streak}-${g.period} streak)` : "";
      lines.push(`${g.title}: ${g.progress}/${g.target}${g.unit ? ` ${g.unit}` : ""} ${g.period === "day" ? "today" : `this ${g.period}`}${streak}.`);
    }
    // Taken either way (the briefing is where they come out); the ones whose source has its own briefing section
    // (mail, money, watchers, the PC, study) are said there, not twice.
    const held = this.d.notices.takeHeld(now).filter((h) => !OWN_SECTION.has(String(h.notice.source)));
    for (const h of held.slice(-6)) lines.push(`Held earlier: ${h.notice.title === h.notice.body ? h.notice.body : `${h.notice.title}: ${h.notice.body}`}`);
    if (held.some((h) => h.score.importance >= 4)) priority = Math.max(priority, 70);
    if (!lines.length) return null;
    return { id: "proactive", title: "Follow-ups", lines: lines.map((l) => truncate(l, 200)), priority };
  }

  /** Tools: commitments, goals, and "anything I missed?". */
  tools(): ToolDef[] {
    return [
      commitmentTool(this.commitments),
      goalTool(this.goals),
      defineTool({
        name: "missed_notices",
        description: "\"Anything I missed?\": the notices Argus held while the user was busy or away (and why), then marks them told.",
        parameters: { type: "object", properties: {} },
        risk: "safe",
        // They carry text other people wrote (phone messages, mail subjects).
        untrusted: "held notices",
        label: () => "Checking what you missed",
        run: async () => {
          const held = this.d.notices.takeHeld(this.now());
          if (!held.length) return { text: "Nothing was held: you haven't missed anything.", noActivity: true };
          const lines = held.map((h) => `${new Date(h.at).toTimeString().slice(0, 5)} ${h.notice.title === h.notice.body ? h.notice.body : `${h.notice.title}: ${h.notice.body}`} (held: ${h.why})`);
          return { text: lines.join("\n"), noActivity: true };
        },
      }),
    ];
  }

  /** The RPCs for the desktop's Goals and Commitments sections. */
  registerRpc(h: Hub): void {
    h.rpc("commitments.list", (p) => this.commitments.list(!!p?.all));
    h.rpc("commitments.update", (p) => {
      const st = p?.status;
      if (st !== "open" && st !== "done" && st !== "dropped") throw new Error('status must be "open", "done" or "dropped".');
      return this.commitments.setStatus(String(p?.id ?? ""), st);
    });
    h.rpc("goals.list", () => this.goals.list());
    h.rpc("goals.log", (p) => this.goals.log(String(p?.id ?? ""), typeof p?.amount === "number" ? p.amount : 1));
    h.rpc("goals.remove", (p) => {
      if (!this.goals.remove(String(p?.id ?? ""))) throw new Error("There's no such goal.");
      return { ok: true as const };
    });
    h.rpc("notices.held", () => this.heldInfo());
    h.rpc("notices.dismiss", (p) => {
      const keys = Array.isArray(p?.keys) ? p.keys.filter((k): k is string => typeof k === "string").slice(0, 100) : [];
      this.d.notices.dismissHeld(keys);
      return this.heldInfo();
    });
  }
}

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** When an Argus promise's routine runs: its time, or 9:00 on its day; null when undated, past or under 2 min away. */
export function promiseTime(c: CommitmentInfo, now: number): number | null {
  if (c.dueAt === undefined || !c.conversationId) return null;
  let at = c.dueAt;
  if (c.dueKind !== "time") {
    const d = new Date(c.dueAt);
    d.setHours(9, 0, 0, 0);
    at = d.getTime();
  }
  return at > now + 2 * 60_000 ? at : null;
}
