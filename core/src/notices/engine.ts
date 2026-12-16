/**
 * The notice engine: Argus speaking up first. Sources make candidate notices (leave-time from the calendar,
 * a digest of the phone's messages, missed calls and deliveries); one policy (policy.ts) decides deliver now /
 * hold / drop; delivery goes where the user is (this PC, voice only here; or the phone when away). Every
 * notice given or held is logged in Activity with a one-line why.
 *
 * ADDITIVE (proactive): with a `judge` (src/proactive/judge.ts) each non-urgent candidate is scored for
 * importance and urgency, and focus states (a call, a meeting now, typing fast in an editor) plus an hourly
 * interruption budget decide on top of the fixed policy, which stays the floor (src/proactive/interrupt.ts).
 * `raise()` is the one entry point for any other source; held notices come out at the next good moment and are
 * listed with why for "anything I missed?". Without a judge everything works exactly as before.
 */
import type { LatLon, PcBusy, PhoneNoticeIn, Settings } from "@jarvis/protocol";
import type { Logger } from "../util/log.ts";
import { errMsg } from "../util/misc.ts";
import type { UpcomingEvents } from "./calendar.ts";
import { leaveCandidates, leaveText, LOOKAHEAD_MS, metersBetween, planLeave, type LeaveStage } from "./leave.ts";
import { cleanPhoneNotice, digestText, groupItems, replyNote, toPhoneItem, type DigestGroup, type PhoneItem } from "./phone.ts";
import { busyReason, decide, HOLD_MAX_MS, newPolicyState, noteDelivered, type Decision, type Facts, type Notice, type NoticeSource, type PolicyState } from "./policy.ts";
import { rulesScore, type Judge, type Score } from "../proactive/judge.ts";
import { editorName, focusReason, judgeDecide, TYPING_IDLE_MS, type Budget, type JudgedDecision } from "../proactive/interrupt.ts";

/** No input for this long = away from that PC. */
export const AWAY_MS = 5 * 60_000;
/** A presence report older than this is stale (the desktop reports every ~20 s). */
const PRESENCE_STALE_MS = 90_000;
/** How long after a message notice "reply …" still means that conversation. */
const REPLY_WINDOW_MS = 10 * 60_000;
/** New phone items wait this long so a burst ("texted twice") becomes one notice. */
export const SETTLE_MS = 45_000;
const TICK_MS = 60_000;
/** A phone fix older than this isn't "where the user is". */
const FIX_FRESH_MS = 10 * 60_000;
/** Ask the phone for its position at most this often. */
const FIX_EVERY_MS = 5 * 60_000;
/** Only look up the phone's position this close to an event (the longest trip we expect, plus the heads-up). */
const FIX_HORIZON_MS = 2 * 3600_000;
/** The user counts as "still here" within this distance of where they were. */
const STILL_HERE_M = 400;
/** At the destination already: no alerts. */
const ARRIVED_M = 500;

export interface RouteResult {
  durationS: number;
  /** The time includes live traffic. */
  traffic?: boolean;
}

export interface NoticeDeps {
  log: Logger;
  settings: () => Settings;
  now?: () => number;
  events: UpcomingEvents;
  geocode: (place: string, signal: AbortSignal) => Promise<LatLon | null>;
  route: (from: LatLon, to: LatLon, signal: AbortSignal) => Promise<RouteResult | null>;
  /** The phone's position (phone_location), or null (no phone, no permission, no fix). */
  phoneFix: (signal: AbortSignal) => Promise<{ lat: number; lon: number; at: number } | null>;
  quiet: () => boolean;
  /** Spoken announcements are on and the voice is ready on this PC. */
  canSpeak: () => boolean;
  /** The desktop app on this PC is connected. */
  desktopConnected: () => boolean;
  /** Ids of the phones connected now. */
  onlinePhones: () => string[];
  deliver: (n: Notice, d: Extract<Decision, { act: "deliver" }>) => void;
  record: (label: string, detail: string) => void;
  /** People's dates (birthdays, anniversaries): notices due now, and marking one given. `canText`: a phone is connected. */
  dates?: { due(now: number, canText: boolean): Notice[]; markTold(key: string, at: number): void };
  /** Persisted "already told you" keys (survive a restart). */
  store?: { load(): string | null; save(json: string): void };
  /** ADDITIVE (proactive): scores candidates; without it the fixed policy alone decides (as before). */
  judge?: Judge;
  /**
   * ADDITIVE (assistant upgrade): other features' notices that come due with time (the money ledger's bill
   * reminders and unusual charges). Polled every tick; each one is marked told at once and handed to raise(),
   * which judges it and holds it for a good moment, like any other source.
   */
  pulled?: { due(now: number): Notice[]; markTold(key: string, at: number): void }[];
  /** ADDITIVE (proactive): Argus is on a phone call for the user. */
  inCall?: () => boolean;
  /** ADDITIVE (proactive): non-urgent interruptions allowed per hour (Settings.proactive.perHour). Default 4. */
  perHour?: () => number;
  /** ADDITIVE (proactive): a PC reported presence (context reminders: "when I next sit at the PC", "when I open …"). */
  onPresenceReport?: (r: { source: string; app: string | null; atPc: boolean; cameBack: boolean }) => void;
  /** ADDITIVE (proactive): the phone saw a message or call from this person (context reminders: "when I next talk to …"). */
  onPhoneFrom?: (who: string) => void;
}

/** ADDITIVE (proactive): what any source hands NoticeEngine.raise. */
export interface NoticeInput {
  /** Dedupe key; default from the source and text. */
  key?: string;
  source: NoticeSource;
  title: string;
  body: string;
  /** Spoken form; default the body. */
  speech?: string;
  /** Time-critical: given at once, even while busy (shown, not spoken), never judged down. */
  urgent?: boolean;
  /** The source's own rating, 1–5. */
  importance?: number;
  urgency?: number;
  expiresAt?: number;
  conversationId?: string;
  level?: Notice["level"];
  /** ADDITIVE (2026-11-24): see Notice.actions / ref / answer. */
  actions?: Notice["actions"];
  ref?: string;
  answer?: string;
  /** ADDITIVE (2026-12-03): with `urgent`, sent to the phone too even when the user seems to be at the PC. */
  phoneToo?: boolean;
}

/** Given notices the next turns hear about (so "tell it yes" or "done" answers one), for this long. */
export const ANSWER_WINDOW_MS = 30 * 60_000;

/** A notice that is waiting: why, since when, and how it was scored. `later` = not worth interrupting for at all. */
export interface HeldNotice {
  notice: Notice;
  why: string;
  at: number;
  score: Score;
  later?: boolean;
}

/** Held this long at most (then it's only listed for "anything I missed?" and the briefing, for a day). */
const HELD_MAX_MS = 6 * 3600_000;
const MISSED_KEEP_MS = 24 * 3600_000;

interface PresenceReport {
  at: number;
  idleMs: number;
  busy: PcBusy | null;
  /** ADDITIVE: the app in front (process name), when the PC reports it. */
  app?: string | null;
  /** The input before this report was also recent (typing steadily). */
  steady?: boolean;
}

interface LeaveState {
  dest?: LatLon | null;
  geocodedAt?: number;
  travelS?: number;
  traffic?: boolean;
  routedAt?: number;
  routedFrom?: LatLon;
  /** Where the user was when the heads-up went out (to tell whether they've left). */
  headsUpFrom?: LatLon;
  sent: Set<LeaveStage>;
}

interface InboxItem extends PhoneItem {
  receivedAt: number;
}

/** "While you were in a game" from a hold's why. */
function heldContext(why: string): string | null {
  if (/away from the PC/.test(why)) return "While you were away";
  if (/^quiet hours/.test(why)) return "During quiet hours";
  if (/Do Not Disturb/.test(why)) return "While Do Not Disturb was on";
  if (/^enough interruptions/.test(why)) return "Held for you";
  const m = /^you're (.+)$/.exec(why);
  return m ? `While you were ${m[1]}` : null;
}

export class NoticeEngine {
  private readonly presence = new Map<string, PresenceReport>();
  private readonly dnd = new Map<string, boolean>();
  private readonly leave = new Map<string, LeaveState>();
  private inbox: InboxItem[] = [];
  /** Phone items already told (signature → when). */
  private told = new Map<string, number>();
  /** Groups already logged as held in this hold spell. */
  private heldLogged = new Set<string>();
  private holdCtx: string | null = null;
  /** The message groups in the last digest given, so a "reply …" right after it reaches that conversation. */
  private announced: { at: number; groups: DigestGroup[] } | null = null;
  private readonly policy: PolicyState = newPolicyState();
  private timer: NodeJS.Timeout | null = null;
  private settleTimer: NodeJS.Timeout | null = null;
  private checking = false;
  private lastFix: { lat: number; lon: number; at: number; askedAt: number } | null = null;
  private noHomeLogged = false;
  private readonly abort = new AbortController();
  /** Notices from raise() waiting for a good moment (and "later" ones kept for the briefing). */
  private held: HeldNotice[] = [];
  /** Held ones that ran out of time, kept a day for "anything I missed?". */
  private missed: HeldNotice[] = [];
  private readonly budget: Budget = { perHour: 4, given: [] };
  /** The last notices given (judge context). */
  private recentGiven: { at: number; text: string }[] = [];
  /** ADDITIVE (2026-11-24): the last notices given in full (with ref/answer), for recentAnswerable(). */
  private givenFull: { at: number; notice: Notice }[] = [];
  /** The meeting on the calendar now (refreshed each tick). */
  private meeting: { title: string; end: number } | null = null;
  /** Digests being scored by the model: key → since when. */
  private judging = new Map<string, number>();

  constructor(private readonly d: NoticeDeps) {
    try {
      const raw = d.store?.load();
      if (raw) for (const [k, t] of Object.entries(JSON.parse(raw) as Record<string, number>)) if (typeof t === "number") this.policy.sent.set(k, t);
    } catch {}
  }

  private now(): number {
    return this.d.now ? this.d.now() : Date.now();
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.settleTimer) clearTimeout(this.settleTimer);
    this.timer = this.settleTimer = null;
    this.abort.abort();
  }

  async tick(): Promise<void> {
    try {
      await this.refreshMeeting();
    } catch (e) {
      this.d.log.debug("meeting check failed", { err: errMsg(e) });
    }
    try {
      await this.checkLeave();
    } catch (e) {
      this.d.log.warn("leave-time check failed", { err: errMsg(e) });
    }
    try {
      this.checkDates();
    } catch (e) {
      this.d.log.warn("dates check failed", { err: errMsg(e) });
    }
    this.pullSources();
    this.flush();
    this.goodMoment();
  }

  // ───────────── presence ─────────────

  /** `source` = "local" (this PC's desktop app) or a paired PC's device id. `app` (ADDITIVE) = the app in front. */
  onPresence(source: string, idleMs: number, busy: PcBusy | null, app?: string | null): void {
    const now = this.now();
    const before = this.facts(now);
    const focusBefore = this.focus(now);
    const prev = this.presence.get(source);
    const idle = Math.max(0, idleMs);
    const steady = !!prev && now - prev.at < 60_000 && prev.idleMs < TYPING_IDLE_MS && idle < TYPING_IDLE_MS;
    this.presence.set(source, { at: now, idleMs: idle, busy, ...(app !== undefined ? { app } : {}), steady });
    const after = this.facts(now);
    const focusAfter = this.focus(now);
    try {
      this.d.onPresenceReport?.({ source, app: app ?? null, atPc: after.atPc, cameBack: after.atPc && !before.atPc });
    } catch (e) {
      this.d.log.warn("presence hook failed", { err: errMsg(e) });
    }
    // Back at the PC, or out of the game (or the meeting, the call, the typing): give what was held.
    if ((after.atPc && !before.atPc) || (before.busy && !after.busy) || (focusBefore && !focusAfter)) {
      this.flush();
      this.goodMoment();
    }
  }

  /** ADDITIVE: why the user is focused beyond the policy's reasons (a call, a meeting, typing), or null. */
  focus(now = this.now()): string | null {
    if (!this.d.judge) return null;
    const local = this.presence.get("local");
    const fresh = !!local && now - local.at < PRESENCE_STALE_MS;
    const typing = fresh && local.steady ? editorName(local.app) : null;
    const meeting = this.meeting && now < this.meeting.end ? this.meeting.title : null;
    return focusReason({ inCall: this.d.inCall?.() ?? false, meeting, typing });
  }

  /** ADDITIVE: the meeting on the calendar right now, if any (title and end). */
  meetingNow(now = this.now()): { title: string; end: number } | null {
    return this.meeting && now < this.meeting.end ? this.meeting : null;
  }

  private async refreshMeeting(now = this.now()): Promise<void> {
    if (!this.d.judge) return;
    const evs = await this.d.events(now - 8 * 3600_000, now + 60_000);
    const cur = evs
      .filter((e) => !e.allDay && !e.due && e.end !== undefined && e.start <= now && now < e.end && e.end - e.start <= 6 * 3600_000)
      .sort((a, b) => a.end! - b.end!)[0];
    const was = this.meeting;
    this.meeting = cur ? { title: cur.title.slice(0, 80), end: cur.end! } : null;
    if (was && !this.meeting) this.goodMoment();
  }

  /** One line for the judge: what the user is doing now. */
  situation(now = this.now()): string {
    const f = this.facts(now);
    const parts: string[] = [];
    if (f.quiet) parts.push("in quiet hours");
    const focus = this.focus(now);
    if (f.busy) parts.push(f.busy);
    if (focus) parts.push(focus);
    parts.push(f.atPc ? "at the PC" : f.phoneOnline ? "away from the PC, phone connected" : "away from the PC");
    if (f.phoneDnd) parts.push("phone on Do Not Disturb");
    return parts.join(", ");
  }

  /**
   * ADDITIVE (2026-11-24): notices given in the last 30 minutes that the user may answer in words, newest first
   * (at most `max`): the ones with an `answer` hint or buttons. A notice acted on (forget()) drops out.
   */
  recentAnswerable(now = this.now(), max = 3): { at: number; notice: Notice }[] {
    this.givenFull = this.givenFull.filter((g) => now - g.at < ANSWER_WINDOW_MS);
    return this.givenFull.filter((g) => g.notice.answer || g.notice.actions?.length).reverse().slice(0, max);
  }

  /** ADDITIVE (2026-11-24): a notice was acted on (a toast button): stop offering it to the next turns. */
  forget(key: string): void {
    this.givenFull = this.givenFull.filter((g) => g.notice.key !== key);
  }

  /** The last few notices given, for the judge ("14:02 Mom texted twice"). */
  recent(): string[] {
    return this.recentGiven.map((r) => `${new Date(r.at).toTimeString().slice(0, 5)} ${r.text}`);
  }

  facts(now = this.now()): Facts {
    const s = this.d.settings();
    let atThisPc = false;
    let atPc = false;
    let busy: string | null = null;
    const local = this.presence.get("local");
    if (this.d.desktopConnected()) {
      if (!local) atThisPc = true; // a desktop app that doesn't report presence: assume the user is there
      else if (now - local.at < PRESENCE_STALE_MS && local.idleMs + (now - local.at) < AWAY_MS) atThisPc = true;
    }
    atPc = atThisPc;
    if (atThisPc && local) busy = busyReason(local.busy);
    for (const [src, p] of this.presence) {
      if (src === "local" || now - p.at >= PRESENCE_STALE_MS || p.idleMs + (now - p.at) >= AWAY_MS) continue;
      atPc = true;
      busy ??= busyReason(p.busy);
    }
    const phones = new Set(this.d.onlinePhones());
    const phoneDnd = [...this.dnd].some(([id, on]) => on && phones.has(id));
    return { now, quiet: this.d.quiet(), busy, atPc, atThisPc, phoneOnline: phones.size > 0, phoneDnd, canSpeak: this.d.canSpeak() && !s.gamingMode };
  }

  // ───────────── delivery ─────────────

  /** The policy's decision, and with a judge the judgement on top (`score` default: what the judge knows now). */
  private decideFor(n: Notice, f: Facts, score?: Score): JudgedDecision {
    const base = decide(n, f, this.policy);
    const j = this.d.judge;
    if (!j) return base;
    this.budget.perHour = Math.max(0, Math.round(this.d.perHour?.() ?? 4));
    return judgeDecide(n, score ?? j.peek(n), f, this.focus(f.now), this.budget, base);
  }

  /** Run one notice through the policy. Returns the decision (the caller keeps held ones). */
  private offer(n: Notice, f: Facts, score?: Score): JudgedDecision {
    const d = this.decideFor(n, f, score);
    if (d.act === "deliver") {
      this.d.deliver(n, d);
      noteDelivered(n, f.now, this.policy);
      if (!n.urgent) this.budget.given = [...this.budget.given.filter((t) => f.now - t < 3600_000), f.now];
      this.recentGiven = [...this.recentGiven, { at: f.now, text: n.body.length > 80 ? `${n.body.slice(0, 79)}…` : n.body }].slice(-8);
      this.givenFull = [...this.givenFull.filter((g) => g.notice.key !== n.key), { at: f.now, notice: n }].slice(-10);
      this.saveSent();
      const where = d.to === "phone" ? "Sent to your phone" : d.to === "both" ? "Shown on the PC and sent to your phone" : d.speak ? "Said and shown on the PC" : "Shown on the PC";
      this.d.record(n.body.length > 160 ? `${n.body.slice(0, 159)}…` : n.body, `${where}: ${d.why}.`);
      this.d.log.info("notice given", { source: n.source, to: d.to, speak: d.speak });
    } else if (d.act === "drop") {
      this.d.log.info("notice dropped", { source: n.source, why: d.why });
    }
    return d;
  }

  /**
   * Something the phone already showed (a place reminder going off): also given at the PC, spoken per the policy,
   * but only while the user is at the PC; never sent to the phone again. Returns true when it was given.
   */
  offerAtPc(n: Notice): boolean {
    const f = this.facts();
    if (!f.atPc) return false;
    // With no phone in the facts an urgent notice for someone at the PC goes to the PC only.
    return this.offer(n, { ...f, phoneOnline: false }).act === "deliver";
  }

  private saveSent(): void {
    try {
      this.d.store?.save(JSON.stringify(Object.fromEntries(this.policy.sent)));
    } catch {}
  }

  // ───────────── phone notifications ─────────────

  // ───────────── any source (ADDITIVE, proactive) ─────────────

  /**
   * The entry point for any source (errands, commitments, deadlines, goals, mail, watchers, the system monitor,
   * coding agents finishing…). Urgent notices go through the policy at once; the rest are scored (batched with
   * others, up to ~20 s) and then given, held for a good moment, or kept for later. Never throws.
   */
  async raise(input: NoticeInput): Promise<JudgedDecision> {
    // A kind the user switched off (Speaking up → Also tell me about): neither given nor held, urgent or not.
    if ((this.d.settings().notices?.quiet as string[] | undefined)?.includes(input.source)) return { act: "drop", why: "switched off in Settings → Speaking up" };
    const now = this.now();
    const n: Notice = {
      key: input.key ?? `${input.source}:${hash(`${input.title}|${input.body}`)}`,
      source: input.source,
      title: input.title.slice(0, 120),
      body: input.body.slice(0, 600),
      speech: (input.speech ?? input.body).slice(0, 300),
      urgent: !!input.urgent,
      createdAt: now,
      ...(input.expiresAt !== undefined ? { expiresAt: input.expiresAt } : {}),
      ...(input.conversationId ? { conversationId: input.conversationId } : {}),
      ...(input.level ? { level: input.level } : {}),
      ...(input.importance !== undefined ? { importance: input.importance } : {}),
      ...(input.urgency !== undefined ? { urgency: input.urgency } : {}),
      ...(input.actions?.length ? { actions: input.actions.slice(0, 3) } : {}),
      ...(input.ref ? { ref: input.ref } : {}),
      ...(input.answer ? { answer: input.answer } : {}),
      ...(input.phoneToo ? { phoneToo: true } : {}),
    };
    const already = this.held.find((h) => h.notice.key === n.key);
    if (already) return { act: "hold", why: already.why, ...(already.later ? { later: true } : {}) };
    let score: Score;
    try {
      score = this.d.judge ? await this.d.judge.request(n) : rulesScore(n);
    } catch {
      score = rulesScore(n);
    }
    const f = this.facts();
    const d = this.offer(n, f, score);
    if (d.act === "hold") this.keep(n, d, score, f.now);
    return d;
  }

  private keep(n: Notice, d: { why: string; later?: boolean }, score: Score, now: number): void {
    if (this.held.some((h) => h.notice.key === n.key)) return;
    this.held.push({ notice: n, why: d.why, at: now, score, ...(d.later ? { later: true } : {}) });
    if (this.held.length > 60) this.retire(this.held.shift()!);
    const label = n.title === n.body || !n.body ? n.title : `${n.title}: ${n.body}`;
    this.d.record(
      `${d.later ? "Kept for later" : "Held"}: ${label.length > 150 ? `${label.slice(0, 149)}…` : label}`,
      d.later ? `Not worth interrupting for (${score.why}). It's in your briefing and in "anything I missed?".` : `Held: ${d.why}. You'll get it when you're free.`,
    );
  }

  private retire(h: HeldNotice): void {
    this.missed = [...this.missed, h].slice(-40);
  }

  /**
   * A good moment (focus ended, back at the PC, DND off, the minute tick): give what's waiting. Two or more at once
   * go out as one notice. Expired ones move to the missed list.
   */
  goodMoment(now = this.now()): void {
    if (!this.held.length) return;
    const keep: HeldNotice[] = [];
    for (const h of this.held) {
      const n = h.notice;
      if (h.later) {
        if (now - h.at < MISSED_KEEP_MS) keep.push(h);
      } else if ((n.expiresAt !== undefined && now >= n.expiresAt) || now - h.at > HELD_MAX_MS) this.retire(h);
      else keep.push(h);
    }
    this.held = keep;
    const f = this.facts(now);
    const ready: { h: HeldNotice; d: Extract<Decision, { act: "deliver" }> }[] = [];
    for (const h of this.held) {
      if (h.later) continue;
      const d = this.decideFor(h.notice, f, h.score);
      if (d.act === "deliver") ready.push({ h, d });
      else if (d.act === "drop") h.later = true;
      else h.why = d.why;
    }
    if (!ready.length) return;
    const ctx = heldContext(ready[0].h.why) ?? (f.atPc ? null : "While you were away");
    let n: Notice;
    let score: Score;
    if (ready.length === 1) {
      const one = ready[0].h.notice;
      score = ready[0].h.score;
      n = ctx ? { ...one, speech: `${ctx}: ${one.speech.charAt(0).toLowerCase()}${one.speech.slice(1)}` } : one;
    } else {
      const top = ready.reduce((a, b) => (b.h.score.importance > a.h.score.importance ? b : a));
      score = top.h.score;
      const items = ready.map((r) => (r.h.notice.title && r.h.notice.title !== r.h.notice.body ? `${r.h.notice.title}: ${r.h.notice.body}` : r.h.notice.body));
      n = {
        key: `held:${hash(ready.map((r) => r.h.notice.key).join(","))}`,
        source: top.h.notice.source,
        title: ctx ?? "While you were busy",
        body: items.map((t) => (/[.!?]$/.test(t) ? t : `${t}.`)).join(" "),
        speech: `${ctx ?? "While you were busy"}: ${ready.length} things. ${ready.map((r) => r.h.notice.title).join("; ")}.`,
        urgent: false,
        createdAt: now,
      };
    }
    const d = this.offer(n, f, score);
    if (d.act === "deliver" || d.act === "drop") {
      const done = new Set(ready.map((r) => r.h.notice.key));
      for (const r of ready) this.policy.sent.set(r.h.notice.key, now);
      this.held = this.held.filter((h) => !done.has(h.notice.key));
      this.saveSent();
    }
  }

  /** ADDITIVE: what's waiting or was missed, oldest first, with why (for "anything I missed?" and the briefing). */
  heldNotices(now = this.now()): HeldNotice[] {
    const out = [...this.missed.filter((m) => now - m.at < MISSED_KEEP_MS), ...this.held];
    // The phone digest's own inbox (held while busy) counts too.
    if (this.inbox.length) {
      const { body } = digestText(groupItems(this.inbox));
      out.push({
        notice: { key: "digest:inbox", source: "digest", title: "On your phone", body, speech: body, urgent: false, createdAt: now },
        why: this.holdCtx ? this.holdCtx.replace(/^While /, "while ") : "held while you were busy",
        at: Math.min(...this.inbox.map((i) => i.receivedAt)),
        score: rulesScore({ source: "digest", urgent: false }),
      });
    }
    return out.sort((a, b) => a.at - b.at);
  }

  /**
   * ADDITIVE: hand what's waiting to the user some other way (a reply, the briefing, "anything I missed?"): marks it
   * told so it isn't given again. Returns what was taken.
   */
  takeHeld(now = this.now(), opts: { waitingOnly?: boolean } = {}): HeldNotice[] {
    const all = this.heldNotices(now);
    // waitingOnly: what's waiting to be given now (not the "later" ones, not the missed ones).
    const out = opts.waitingOnly ? all.filter((h) => (h.notice.key === "digest:inbox" || this.held.includes(h)) && !h.later) : all;
    for (const h of out) this.policy.sent.set(h.notice.key, now);
    if (out.some((h) => h.notice.key === "digest:inbox")) {
      for (const i of this.inbox) this.told.set(i.sig, now);
      this.inbox = [];
      this.holdCtx = null;
      this.heldLogged.clear();
    }
    const taken = new Set(out);
    this.held = this.held.filter((h) => !taken.has(h));
    if (!opts.waitingOnly) this.missed = [];
    this.saveSent();
    return out;
  }

  /**
   * ADDITIVE (1.12): the user saw these on the desktop's list and dismissed them: told, so they aren't given,
   * said in a reply or the briefing, or listed by "anything I missed?" again. Unknown keys are ignored.
   */
  dismissHeld(keys: string[], now = this.now()): number {
    const want = new Set(keys);
    const out = this.heldNotices(now).filter((h) => want.has(h.notice.key));
    if (!out.length) return 0;
    for (const h of out) this.policy.sent.set(h.notice.key, now);
    if (want.has("digest:inbox")) {
      for (const i of this.inbox) this.told.set(i.sig, now);
      this.inbox = [];
      this.holdCtx = null;
      this.heldLogged.clear();
    }
    this.held = this.held.filter((h) => !want.has(h.notice.key));
    this.missed = this.missed.filter((h) => !want.has(h.notice.key));
    this.saveSent();
    return out.length;
  }

  /** The phone pushed notifications / dismissals / its Do Not Disturb state. Returns how many were taken. */
  onPhone(deviceId: string, p: { items?: unknown; removed?: unknown; dnd?: unknown }): number {
    const now = this.now();
    let wasDnd = false;
    if (typeof p.dnd === "boolean") {
      wasDnd = this.dnd.get(deviceId) === true;
      this.dnd.set(deviceId, p.dnd);
    }
    if (Array.isArray(p.removed) && p.removed.length) {
      const gone = new Set(p.removed.filter((k): k is string => typeof k === "string"));
      this.inbox = this.inbox.filter((i) => !gone.has(i.key));
    }
    const s = this.d.settings().notices;
    let accepted = 0;
    if (s && Array.isArray(p.items)) {
      for (const raw of p.items.slice(0, 50)) {
        const n: PhoneNoticeIn | null = cleanPhoneNotice(raw, now);
        if (!n || now - n.postedAt > HOLD_MAX_MS) continue;
        if (this.d.onPhoneFrom && n.title && now - n.postedAt < 10 * 60_000) {
          try {
            this.d.onPhoneFrom(n.title);
          } catch {}
        }
        const it = toPhoneItem(n, s);
        if (!it || this.told.has(it.sig) || this.inbox.some((x) => x.sig === it.sig)) continue;
        this.inbox.push({ ...it, receivedAt: now });
        accepted++;
      }
      if (this.inbox.length > 200) this.inbox = this.inbox.slice(-200);
    }
    if (accepted) this.settleSoon();
    else if (wasDnd && p.dnd === false) {
      this.flush();
      this.goodMoment();
    }
    return accepted;
  }

  private settleSoon(): void {
    if (this.settleTimer) return;
    this.settleTimer = setTimeout(() => {
      this.settleTimer = null;
      this.flush();
    }, SETTLE_MS + 1000);
    this.settleTimer.unref?.();
  }

  /** Give (or keep holding) the phone digest. */
  flush(now = this.now()): void {
    for (const [sig, t] of this.told) if (now - t > HOLD_MAX_MS) this.told.delete(sig);
    const stale = this.inbox.filter((i) => now - i.postedAt >= HOLD_MAX_MS);
    if (stale.length && this.d.judge) {
      const { body } = digestText(groupItems(stale));
      this.retire({ notice: { key: `digest:missed:${hash(stale.map((i) => i.sig).join(","))}`, source: "digest", title: "On your phone", body, speech: body, urgent: false, createdAt: now }, why: "held too long", at: now, score: rulesScore({ source: "digest", urgent: false }) });
    }
    this.inbox = this.inbox.filter((i) => now - i.postedAt < HOLD_MAX_MS);
    if (!this.inbox.length) {
      this.holdCtx = null;
      this.heldLogged.clear();
      return;
    }
    const s = this.d.settings().notices;
    if (s) {
      // A source turned off (or a name muted) since these arrived.
      this.inbox = this.inbox.filter((i) => (i.kind === "delivery" ? s.deliveries : s.digest) && !s.muted.includes(i.who.toLowerCase()) && !s.muted.includes(i.app.toLowerCase()));
      if (!this.inbox.length) return;
    }
    const f = this.facts(now);
    const groups = groupItems(this.inbox);
    const { body, speech } = digestText(groups);
    const sigs = this.inbox.map((i) => i.sig).sort();
    const allDeliveries = groups.every((g) => g.kind === "delivery");
    const ctx = this.holdCtx;
    const n: Notice = {
      key: `digest:${hash(sigs.join(","))}`,
      source: allDeliveries ? "delivery" : "digest",
      title: ctx ?? (allDeliveries ? (groups.length === 1 ? "Package delivered" : "Packages delivered") : "On your phone"),
      body,
      speech: ctx ? `${ctx}: ${speech.charAt(0).toLowerCase()}${speech.slice(1)}` : speech,
      urgent: false,
      createdAt: now,
    };
    if (allDeliveries && !ctx) n.body = groups.length === 1 ? `${groups[0].app}: your package was delivered.` : body;
    // Settle a fresh burst first (unless it's been waiting already).
    const newest = Math.max(...this.inbox.map((i) => i.receivedAt));
    // With a judge: let the model score this digest first (it waits at most 90 s for that).
    const j = this.d.judge;
    if (j && !j.known(n) && j.mayAsk()) {
      const since = this.judging.get(n.key);
      if (since === undefined) {
        this.judging.set(n.key, now);
        void j.request(n).finally(() => this.flush());
        return;
      }
      if (now - since < 90_000) return;
    }
    for (const [k, t] of this.judging) if (now - t > 10 * 60_000) this.judging.delete(k);
    const d = this.decideFor(n, f);
    if (d.act === "deliver" && !ctx && now - newest < SETTLE_MS) {
      this.settleSoon();
      return;
    }
    if (d.act === "hold") {
      this.holdCtx ??= heldContext(d.why);
      for (const g of groups) {
        const gk = `${g.kind}|${g.who.toLowerCase()}|${g.pkg}`;
        if (this.heldLogged.has(gk)) continue;
        this.heldLogged.add(gk);
        this.d.record(`Held: ${digestText([{ ...g, count: 1 }]).body.replace(/\.$/, "")}`, `Held: ${d.why}. You'll get it when you're free.`);
      }
      return;
    }
    const out = this.offer(n, f);
    if (out.act === "deliver") this.announced = { at: now, groups: groups.filter((g) => g.kind === "message") };
    if (out.act !== "hold") {
      for (const sig of sigs) this.told.set(sig, now);
      this.inbox = [];
      this.holdCtx = null;
      this.heldLogged.clear();
    }
  }

  // ───────────── pulled sources (ADDITIVE) ─────────────

  /** Notices other features have ready now, each through raise() once. */
  pullSources(now = this.now()): void {
    for (const src of this.d.pulled ?? []) {
      let due: Notice[];
      try {
        due = src.due(now);
      } catch (e) {
        this.d.log.warn("notice source failed", { err: errMsg(e) });
        continue;
      }
      for (const n of due) {
        src.markTold(n.key, now);
        void this.raise({
          key: n.key,
          source: n.source,
          title: n.title,
          body: n.body,
          speech: n.speech,
          urgent: n.urgent,
          ...(n.expiresAt !== undefined ? { expiresAt: n.expiresAt } : {}),
          ...(n.importance !== undefined ? { importance: n.importance } : {}),
          ...(n.urgency !== undefined ? { urgency: n.urgency } : {}),
          ...(n.level ? { level: n.level } : {}),
          ...(n.conversationId ? { conversationId: n.conversationId } : {}),
        });
      }
    }
  }

  // ───────────── people's dates ─────────────

  /** Birthdays and anniversaries: given once each; a held one is offered again next tick until it expires. */
  checkDates(now = this.now()): void {
    if (!this.d.dates) return;
    const due = this.d.dates.due(now, this.facts(now).phoneOnline);
    for (const n of due) {
      const d = this.offer(n, this.facts(now));
      if (d.act !== "hold") this.d.dates.markTold(n.key, now);
    }
  }

  /** A context line for chat turns soon after a message notice: who "reply …" / "tell her …" means. */
  replyContext(now = this.now()): string | null {
    const a = this.announced;
    if (!a || now - a.at > REPLY_WINDOW_MS) return null;
    return replyNote(a.groups);
  }

  // ───────────── leave-time ─────────────

  private home(): LatLon | null {
    const loc = this.d.settings().location;
    return loc ? { lat: loc.lat, lon: loc.lon } : null;
  }

  /** The phone's position if fresh (asked at most every 5 min). */
  private async freshFix(now: number): Promise<LatLon | null> {
    const lf = this.lastFix;
    if (lf && now - lf.askedAt < FIX_EVERY_MS) return now - lf.at < FIX_FRESH_MS ? lf : null;
    const fix = await this.d.phoneFix(AbortSignal.any([this.abort.signal, AbortSignal.timeout(25_000)])).catch(() => null);
    this.lastFix = fix ? { ...fix, askedAt: now } : { lat: 0, lon: 0, at: 0, askedAt: now };
    return fix && now - fix.at < FIX_FRESH_MS ? fix : null;
  }

  async checkLeave(): Promise<void> {
    const s = this.d.settings();
    if (!s.notices?.leaveTime || this.checking) return;
    this.checking = true;
    try {
      const now = this.now();
      const events = leaveCandidates(await this.d.events(now, now + LOOKAHEAD_MS), now);
      const ids = new Set(events.map((e) => e.id));
      for (const id of this.leave.keys()) if (!ids.has(id)) this.leave.delete(id);
      for (const e of events) {
        const st = this.leave.get(e.id) ?? { sent: new Set<LeaveStage>() };
        this.leave.set(e.id, st);
        for (const stage of ["heads-up", "leave-now"] as const) if (this.policy.sent.has(`leave:${e.id}:${stage}`)) st.sent.add(stage);
        if (st.sent.has("leave-now")) continue;
        const signal = AbortSignal.any([this.abort.signal, AbortSignal.timeout(30_000)]);
        if (st.dest === undefined || (st.dest === null && now - (st.geocodedAt ?? 0) > 30 * 60_000)) {
          st.dest = await this.d.geocode(e.location!, signal).catch(() => null);
          st.geocodedAt = now;
          if (!st.dest) this.d.log.info("leave-time: place not found", { event: e.id });
        }
        if (!st.dest) continue;
        const f = this.facts(now);
        const home = this.home();
        // Where the user is: at the PC = home; away = the phone's fresh position, else home.
        const fix = !f.atPc && e.start - now <= FIX_HORIZON_MS ? await this.freshFix(now) : null;
        const from = f.atPc ? (home ?? null) : (fix ?? home);
        if (!from) {
          if (!this.noHomeLogged) this.d.log.info("leave-time: no home location and no phone position");
          this.noHomeLogged = true;
          continue;
        }
        if (fix && metersBetween(fix, st.dest) < ARRIVED_M) {
          st.sent.add("heads-up").add("leave-now"); // already there
          continue;
        }
        const untilStart = e.start - now;
        const every = untilStart > 90 * 60_000 ? 30 * 60_000 : untilStart > 40 * 60_000 ? 10 * 60_000 : 5 * 60_000;
        const moved = st.routedFrom ? metersBetween(st.routedFrom, from) > 1000 : true;
        if (st.travelS === undefined || !st.routedAt || now - st.routedAt >= every || moved) {
          const r = await this.d.route(from, st.dest, signal).catch(() => null);
          if (r && Number.isFinite(r.durationS)) {
            st.travelS = r.durationS;
            st.traffic = r.traffic;
            st.routedAt = now;
            st.routedFrom = from;
          }
        }
        if (st.travelS === undefined) continue;
        // Evidence they haven't set off: at the PC, or the phone hasn't moved since the heads-up.
        const ref = st.headsUpFrom ?? home;
        const stillHere = f.atPc || (!!fix && !!ref && metersBetween(fix, ref) < STILL_HERE_M);
        const plan = planLeave(e.start, st.travelS, now, st.sent, stillHere);
        if (!plan.due) continue;
        const text = leaveText(plan.due, e.title, e.start, st.travelS, now, { traffic: st.traffic });
        const n: Notice = { key: `leave:${e.id}:${plan.due}`, source: "leave", ...text, urgent: true, createdAt: now, expiresAt: e.start };
        const d = this.offer(n, f);
        if (d.act === "deliver" || d.act === "drop") {
          st.sent.add(plan.due);
          if (plan.due === "heads-up") st.headsUpFrom = from;
        }
      }
    } finally {
      this.checking = false;
    }
  }
}

function hash(s: string): string {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}
