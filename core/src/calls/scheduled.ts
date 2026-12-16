/**
 * Scheduled calls to the user: "call me at 6:30 tomorrow to wake me up", "call me every weekday at 7:45 with my
 * briefing", "call me in 20 minutes". Argus phones the user's OWN number (Settings.calls.myNumber, set only in
 * the PC's Settings), talks with them about that purpose, and posts the outcome in the chat (docs/calls.md →
 * "Calls to you").
 *
 * Storage: a routine with TimerInfo.call (timers.ts), so repeats, pause, skip, update, cancel and missed runs all
 * come from the timer service. Approval happens when the call is scheduled (`schedule_call` is risky, so autonomy
 * may show a card with the number, the time and the purpose); when it comes due it dials with no card, and only
 * ever myNumber: the model never supplies a number.
 *
 * When it comes due (core's onTimerFired → fire):
 *  - More than LATE_LIMIT_MS late (Argus was off, the PC slept): not placed; the user is told (a wake-up call
 *    three hours late is pointless). A repeating call carries on at its next run.
 *  - Can't call now (Calls off, no number, already on a call, voice allowance, Google Voice or the phone not ready):
 *    tried again up to PREDIAL_RETRIES times, RETRY_MS apart, then the user is told why.
 *  - Quiet hours and focus don't hold it back: the user asked for this call at this time.
 *  - Nobody answers, voicemail, or they picked up and said nothing: a wake-up call rings again after RING_AGAIN_MS
 *    (TimerInfo.call.retries, default 1), then the user is told. Other kinds leave a short voicemail (the prompt says
 *    so) and aren't retried.
 *  - On the call the brain may set up only a call-back (SNOOZE, ≤ 60 min, one per call, 3 per scheduled run),
 *    another call at its own time and about its own thing (CALL, 2 per call; a SNOOZE of more than an hour becomes
 *    one), a reminder (REMIND, 3 per call), a list item (LIST, 10 per call) or a follow-up on something the user
 *    said they'd do (FOLLOW, 4 per call). Anything else is written to the chat.
 */
import type { CallInfo, ScheduledCall, ScheduledCallKind, Settings } from "@jarvis/protocol";
import type { ActivityEntry } from "../activity.ts";
import { DEFAULT_LIST, displayName, type ListStore } from "../lists.ts";
import { mannerFor } from "../persona.ts";
import { describeRepeat } from "../recurrence.ts";
import { firstDue, fmtClock, fmtWhen, parseRepeatArg, parseWhen, REPEAT_HELP, type FireInfo, type TimerRow, type TimerService } from "../timers.ts";
import { defineTool, ToolError, type ToolDef } from "../tools/types.ts";
import type { Logger } from "../util/log.ts";
import { shortId, truncate } from "../util/misc.ts";
import { formatTranscript, ownerKindWord, ownerTextPrompt, parseReply, textsForModel, type ActionResult, type CallAction, type CallLive } from "./brain.ts";
import { unanswered, type TextLine } from "./gvweb/texts.ts";
import { NO_MY_NUMBER_ERROR, quoteLines, SCHEDULED_CALLS_OFF_ERROR, type OwnerCallRequest } from "./manager.ts";
import { checkDialable } from "./numbers.ts";
import { sleepWarning, WAKE_LEAD_MS, type SleepInfo, type WakeTimers } from "./waketimer.ts";

export const SCHEDULE_CALL_TOOL = "schedule_call";

/** A call found due later than this (Argus was off, the PC slept) isn't placed: the user is told instead. */
export const LATE_LIMIT_MS = 15 * 60_000;
/** Can't call right now: try again this many more times, this far apart, then tell the user. */
export const PREDIAL_RETRIES = 2;
export const RETRY_MS = 4 * 60_000;
/** A wake-up call nobody answered rings again after this long (TimerInfo.call.retries times, default 1). */
export const RING_AGAIN_MS = 5 * 60_000;
export const MAX_SNOOZE_MIN = 60;
/** Call-backs per scheduled run ("call me back in 10" three times, then no more). */
export const MAX_SNOOZES = 3;
export const MAX_REMINDERS_PER_CALL = 3;
/** New calls one call may schedule ("call me tomorrow at 9 about the dentist"). */
export const MAX_CALLS_PER_CALL = 2;
/** How far ahead a call may schedule another one. Further than that is set in the app, where there's a card. */
export const MAX_CALL_AHEAD_MS = 60 * 86400_000;
export const MAX_FOLLOWS_PER_CALL = 4;
export const MAX_LIST_ITEMS_PER_CALL = 10;
/** A missed wake-up call this late or less still gets a backup alarm on the phone; later than that it would only annoy. */
export const BACKUP_ALARM_LATE_MS = 60 * 60_000;
/** Lookups (LOOK) and things done (DO, LATER) on one call. */
/** Settings → Calls for me → On a call with you: what a call may do beyond its own lines (absent = everything). */
export function callLevel(s: Settings): "basic" | "look" | "all" {
  const v = s.calls?.onCall;
  return v === "basic" || v === "look" ? v : "all";
}

export const MAX_LOOKS_PER_CALL = 8;
export const MAX_DOS_PER_CALL = 6;
/** A lookup that hasn't answered by now is given up (someone is waiting on the line). */
export const LOOK_MAX_MS = 40_000;
/** On the line, how long Argus waits for something it's doing before saying it's still at it (it carries on). */
export const DO_WAIT_MS = 75_000;
/** They rang and asked for something Argus only does once it has rung them back: how soon after that call ends. */
export const RING_BACK_MS = 8_000;
/** They rang while Argus was on another call: how often it looks whether that call is over, and for how long. */
const BUSY_POLL_MS = 5_000;
const BUSY_WAIT_MS = 45 * 60_000;
/** Activity's tool name for a call the user made to Argus (calls/incoming.ts). */
export const CALL_IN_TOOL = "call_in";
export const TEXT_IN_TOOL = "text_in";
/** A reply to a text: at most this many model turns (a lookup or an action each takes one more), this long in all. */
export const TEXT_TURNS = 3;
export const TEXT_MAX_MS = 100_000;
export const TEXT_MAX_CHARS = 600;
/** Texts answered in an hour, at most: a phone that answers by itself mustn't get a conversation going. */
export const MAX_TEXTS_PER_HOUR = 20;
/** A reply waits this long for a call to end before it's given up on. */
const TEXT_SEND_WAIT_MS = 20 * 60_000;
/** For the model, after a call was set: kept out of the "Done on the call" list the user reads. */
const SAY_BACK = " Say that time back to them.";
/** The "purpose" of such a call: there isn't one until they say it. Shown on the call banner. */
export const CALL_IN_PURPOSE = "You rang; whatever you need.";
/** What a call-back asked for on such a call is for, in their words (the next call's purpose). */
export const CALL_BACK_PURPOSE = "call me back (I asked when I rang you)";
export const TEXT_CALL_PURPOSE = "call me (I asked by text)";

/**
 * What the model reads. Short and positive, like call_and_talk's: the safety rules (own number only, Settings) are
 * in code and on the card. "now" stays call_and_talk's; "later / at a time / every day" is this one.
 */
export const SCHEDULE_CALL_DESCRIPTION =
  "Schedule a phone call from you (Argus) to the user at a later time or on a repeat, to their own number saved in Settings: " +
  'a wake-up call ("call me at 6:30 tomorrow to wake me up"), their briefing ("call me every weekday at 7:45 with my briefing"), a reminder ' +
  '("call me at 3 to remind me to leave for the dentist"), a check-in ("call me Sunday evening to check in on my week"), or anything they want a call about ("call me in 20 minutes"). ' +
  "At that time you call them, talk it through, and post the outcome in the chat. For a call right now, or to anyone else, use call_and_talk. " +
  "If it returns an error, tell the user exactly what it says. list_timers, update_timer and cancel_timer show and change scheduled calls.";
export const SCHEDULE_CALL_PURPOSE = 'What the call is for, in the user\'s words: "wake me up", "my briefing", "remind me to leave for the dentist", "check in on my week".';
export const SCHEDULE_CALL_KIND = "wake = wake-up call; briefing = read them their briefing; reminder = say a reminder; checkin = ask how their day or week is going; custom = anything else.";

const KINDS: ScheduledCallKind[] = ["wake", "briefing", "reminder", "checkin", "custom"];
const DEFAULT_LABEL: Record<ScheduledCallKind, string> = { wake: "Wake up", briefing: "Briefing", reminder: "", checkin: "Check-in", custom: "" };

/** The routine's name: the kind's ("Wake up", "Briefing", "Check-in") or the purpose, tidied. */
export function callLabel(kind: ScheduledCallKind, purpose: string): string {
  if (DEFAULT_LABEL[kind]) return DEFAULT_LABEL[kind];
  const p = purpose
    // "remind you to…" is how a call words the purpose of the next call it sets (CALL).
    .replace(/^(please\s+)?(call (?:me|you|them)\s+(to|and|about)\s+|remind (?:me|you|them)\s+(to\s+|about\s+)?|to\s+)/i, "")
    .replace(/\s+/g, " ")
    .trim();
  const t = truncate(p || purpose, 60);
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** "Wake-up call", "Briefing call", "Call". */
const kindTitle = (k: ScheduledCallKind) => {
  const w = ownerKindWord(k);
  return w.charAt(0).toUpperCase() + w.slice(1);
};

/** The last note the call wrote about itself ("Couldn't start the call audio: …"), without its lead-in. */
export function callNote(lines: readonly { who: string; text: string }[]): string | undefined {
  return lines
    .findLast((l) => l.who === "note")
    ?.text.replace(/^(Couldn't start the call audio|The call couldn't be placed|Couldn't pick up): /, "")
    .trim();
}

/** Why a call couldn't be made, in a few plain words for a notice. Known causes get their own line. */
export function plainCallProblem(why: string): string {
  const w = why.trim();
  if (/default speaker is set to CABLE Input/i.test(w)) return "the PC's speaker was set to the call cable (CABLE Input), so the call would have looped back into itself.";
  if (/VB-Audio Virtual Cable isn't installed|CABLE Output wasn't found/i.test(w)) return "the call cable (VB-Audio Virtual Cable) is missing on the PC.";
  if (/Listen to this device/i.test(w)) return "\"Listen to this device\" is on for CABLE Output, so the call would have played on your speakers.";
  if (/desktop app (isn't|wasn't) running its audio/i.test(w)) return "the Argus desktop app wasn't running on the PC.";
  if (/isn't signed in|Not signed in to Google Voice/i.test(w)) return "Google Voice on the PC is signed out.";
  // An error text can quote a number (Google Voice offering a different one, a malformed one): this goes to a notice
  // and the phone, so a number in it becomes just "a number".
  const plain = w.replace(/\+?\d[\d\s().-]{5,}\d/g, "a number");
  return /[.!?]$/.test(plain) ? plain : `${plain}.`;
}

/** "(415) 555-2100", or null when Settings has no usable number. */
export function myNumberDisplay(s: Settings): string | null {
  const n = s.calls?.myNumber;
  if (!n) return null;
  const r = checkDialable(n, { fromContacts: true });
  return r.ok ? r.display : null;
}

/** Calls for me on and Your number set, or the error that says what to set. */
export function scheduledCallsProblem(s: Settings): string | null {
  if (!s.calls?.enabled) return SCHEDULED_CALLS_OFF_ERROR;
  if (!myNumberDisplay(s)) return NO_MY_NUMBER_ERROR;
  return null;
}

export interface ScheduledCallDeps {
  log: Logger;
  settings(): Settings;
  timers: TimerService;
  lists: Pick<ListStore, "add">;
  calls: {
    ownerCallProblem(kind: ScheduledCallKind): Promise<string | null>;
    placeOwnerCall(req: OwnerCallRequest): Promise<CallInfo>;
    /** A call the user is making to Argus (absent: this build can't pick up). */
    incomingProblem?(): string | null;
    answerOwnerCall?(req: OwnerCallRequest): Promise<CallInfo>;
    /** A call is up (any call). */
    active?(): boolean;
  };
  /**
   * The rest of Argus, for a call (1.17). Absent: a call only sets reminders and the like.
   * `level`: what Settings.calls.onCall allows. `look`: answer a question with reading tools only (`verified`: the
   * call is one Argus placed to the user's number, not one that came in). `act`: do something as a turn in the
   * call's chat, under the phone-call rules (autonomy.ts viaCall): risky steps are asked aloud on `live` while the
   * call is up, dangerous ones wait for the card; resolves with what to tell the user.
   */
  assistant?: {
    level(): "basic" | "look" | "all";
    look(ask: string, o: { verified: boolean; signal: AbortSignal }): Promise<string>;
    act(ask: string, o: { conversationId: string; voiceYes: boolean; live?: CallLive }): Promise<string>;
  };
  /** Notes for the call's prompt, gathered just before dialling: the briefing (briefing), today's calendar,
   *  reminders and lists (check-in, wake-up). undefined = nothing to add. */
  context(kind: ScheduledCallKind): Promise<string | undefined>;
  /** A conversation for this call: `preferred` when it still exists, else a new one titled `title`. */
  conversation(preferred: string | undefined, title: string): string;
  /** An assistant message in that conversation. */
  post(conversationId: string, text: string): void;
  record(entry: ActivityEntry): void;
  /** A notice about the call (source "call"): the outcome, or why it wasn't made. */
  notify(title: string, body: string, conversationId: string | undefined, level: "info" | "success" | "warning"): void;
  /**
   * A call to the user couldn't carry its message (it failed, nobody answered, voicemail): the message itself, as an
   * urgent notice that also goes to the phone. Absent: only notify's outcome is given.
   */
  deliver?(title: string, body: string, conversationId: string | undefined): void;
  /** Windows wake timers, so a sleeping PC wakes for a wake-up call (absent: never set, e.g. tests, a paired laptop). */
  wake?: WakeTimers;
  /**
   * A wake-up call couldn't be made or wasn't answered: set an alarm on a connected phone to ring at "at" (through
   * the phone tools, so it's on the calendar). Returns where it was set ("Casey's S21 at 06:42"), or null (no phone).
   */
  backupAlarm?(label: string, at: number): Promise<string | null>;
  /**
   * Follow-ups on what the user says they'll do on a call (proactive commitments). `on` = the setting; `add` notes
   * one (`when` may be empty) and says what happened. Absent: calls never offer them.
   */
  followUps?: { on(): boolean; add(text: string, when: string, conversationId: string | undefined): { note: string; ok: boolean } };
  /**
   * Answering a text the user sent to Argus's number (1.17). `brain`: one model turn (the call brain). `send`: text
   * the user's own number from Argus's. Absent: texts aren't answered.
   */
  texting?: {
    brain(system: string, prompt: string, signal: AbortSignal): Promise<string>;
    send(text: string): Promise<void>;
  };
  /** Test seams. */
  clock?(): number;
  after?(ms: number, fn: () => void): void;
}

/** One scheduled run of a call: its retries, call-backs and what was done on it. */
interface Run {
  t: TimerRow;
  call: ScheduledCall;
  /** When it was due (first try). */
  dueAt: number;
  /** Tries that couldn't dial (Calls off, already on a call…). */
  failed: number;
  /** Rings again after no answer (wake-up calls). */
  rang: number;
  /** Conversation the outcome goes to, once chosen. */
  conversationId?: string;
  /** The user rang Argus: nothing was scheduled (`t` is a stand-in that isn't in the timers table). */
  incoming?: boolean;
  /** …or texted it (then `incoming` too: a sender's number is no more certain than a caller's). */
  text?: boolean;
  /** Asked for on a call they made (DO, LATER): done on a call straight back to them, set when this one ends. */
  ringBack?: string[];
  /** Asked for with LATER on a call Argus placed: done once it has ended. `voiceYes`: they said yes to it. */
  after?: { ask: string; voiceYes: boolean }[];
  /** A lookup has brought outside text into this call: a spoken yes no longer covers a whole request. */
  readOutside?: boolean;
  /** The call's message already went to the user as a notice (it couldn't be said on a call). */
  delivered?: boolean;
}

export class ScheduledCalls {
  /** Wake tasks as last set: call id → wake time. null until the first sync has read what's there. */
  private wakeSet: Map<string, number> | null = null;
  private wakeSyncing = false;
  private wakeAgain = false;
  private sleepCache: { at: number; info: SleepInfo | null } | null = null;
  /** They rang while Argus was on another call: ring them back when it's over (one at a time). */
  private returning: { rangAt: number; until: number } | null = null;
  /** Calls with the user that are up (or being set up) right now. */
  private withUser = 0;
  /** When texts were answered in the last hour, and the chat they're kept in. */
  private textTimes: number[] = [];
  private textsHeld = false;
  private textChat: string | undefined;

  constructor(private d: ScheduledCallDeps) {}

  /** What a call may do beyond reminders and the like, as request fields. */
  private abilities(): { canLook?: true; canDo?: true } {
    const level = this.d.assistant?.level() ?? "basic";
    return { ...(level !== "basic" ? { canLook: true as const } : {}), ...(level === "all" ? { canDo: true as const } : {}) };
  }

  /**
   * The user rang while Argus was on a call with someone else (or getting one ready) and couldn't pick up: ring
   * them back once that call is over. Returning a call they made isn't a call out of the blue.
   */
  ringBackWhenFree(rangAt = this.now()): void {
    if (this.returning) return;
    this.returning = { rangAt, until: this.now() + BUSY_WAIT_MS };
    this.d.log.info("call in: missed while on a call, ringing back when it's over");
    this.later(BUSY_POLL_MS, () => this.returnCall());
  }

  /** A call with the user is up or being set up (then a ring naming their number isn't a second call of theirs). */
  onCallWithUser(): boolean {
    return this.withUser > 0;
  }

  /** The watcher saw the user ring while Argus was on a call with someone else (calls/incoming.ts). */
  missedWhileBusy(): void {
    if (this.returning || this.withUser > 0 || scheduledCallsProblem(this.d.settings())) return;
    const now = this.now();
    this.ringBackWhenFree(now);
    const body = `You rang at ${fmtClock(now, now)} while I was on another call. I'll ring you back when it's over.`;
    this.d.notify("Missed your call", body, undefined, "warning");
    this.d.record({ tool: CALL_IN_TOOL, label: "You called (not picked up)", risk: "risky", status: "error", detail: body });
  }

  private returnCall(): void {
    const r = this.returning;
    if (!r) return;
    if (this.d.calls.active?.()) {
      if (this.now() > r.until) this.returning = null;
      else this.later(BUSY_POLL_MS, () => this.returnCall());
      return;
    }
    this.returning = null;
    if (scheduledCallsProblem(this.d.settings())) return;
    const now = this.now();
    const purpose = `call me back (I rang at ${fmtClock(r.rangAt, now)} while you were on another call, and you couldn't pick up)`;
    this.d.timers.create("routine", "Returning your call", now + RING_BACK_MS, { call: { purpose, kind: "custom", vetted: true } });
    this.d.record({ tool: CALL_IN_TOOL, label: "You called while I was on a call: ringing you back", risk: "risky", status: "done", detail: `You rang at ${fmtClock(r.rangAt, now)}.` });
  }

  /**
   * Make the Windows wake tasks match the pending wake-up calls (one each, WAKE_LEAD_MS before it; none for a
   * paused or cancelled one). Called on start and whenever the timers change; cheap when nothing changed.
   */
  async syncWake(): Promise<void> {
    const w = this.d.wake;
    if (!w) return;
    if (this.wakeSyncing) {
      this.wakeAgain = true;
      return;
    }
    this.wakeSyncing = true;
    try {
      do {
        this.wakeAgain = false;
        const now = this.now();
        const want = new Map<string, number>();
        for (const t of this.d.timers.pending()) if (t.call?.kind === "wake" && !t.paused && t.dueAt - WAKE_LEAD_MS > now + 30_000) want.set(t.id, t.dueAt - WAKE_LEAD_MS);
        if (!this.wakeSet) this.wakeSet = new Map((await w.list()).map((id) => [id, 0]));
        for (const id of [...this.wakeSet.keys()]) {
          if (want.has(id)) continue;
          await w.clear(id);
          this.wakeSet.delete(id);
        }
        for (const [id, at] of want) {
          if (this.wakeSet.get(id) === at) continue;
          await w.set(id, at);
          this.wakeSet.set(id, at);
          this.d.log.info("wake timer set for a wake-up call", { id, inMin: Math.round((at - now) / 60_000) });
        }
      } while (this.wakeAgain);
    } catch (e) {
      this.d.log.warn("couldn't set the Windows wake timers", { err: e instanceof Error ? e.message : String(e) });
      this.wakeSet = null;
    } finally {
      this.wakeSyncing = false;
    }
  }

  /** schedule_call's line on whether this PC will be awake for a wake-up call at "at" ("" when there's nothing to say). */
  async sleepNote(at: number): Promise<string> {
    const w = this.d.wake;
    if (!w) return "";
    const now = this.now();
    if (!this.sleepCache || now - this.sleepCache.at > 10 * 60_000) {
      const info = await w.sleepInfo().catch(() => null);
      this.sleepCache = { at: now, info };
    }
    return sleepWarning(this.sleepCache.info, at, now, true);
  }

  /** A wake-up call that didn't happen: an alarm on the phone a minute from now, so they still wake. "" when none. */
  /**
   * The call's message, when the call couldn't say it: "I couldn't call you: … Your reminder: do your AI assignment".
   * Urgent and on the phone too (Dec 2: a reminder call failed on the PC and the only trace was a PC toast). Once per
   * run. Wake-up calls have the phone alarm instead; calls the user made have no message.
   */
  private deliverMessage(run: Run, why: string): void {
    const { t, call } = run;
    if (run.incoming || call.kind === "wake" || run.delivered || !this.d.deliver) return;
    run.delivered = true;
    const what = callLabel(call.kind === "briefing" || call.kind === "checkin" ? "custom" : call.kind, call.purpose);
    const lead = call.kind === "reminder" ? "Your reminder" : call.kind === "briefing" ? "It was your briefing call" : call.kind === "checkin" ? "It was your check-in call" : "The call was about";
    const title = call.kind === "reminder" ? `Reminder: ${t.label || what}` : `Missed call: ${t.label || what}`;
    this.d.log.info("scheduled call: message sent as a notice", { id: t.id });
    this.d.deliver(title, `${why} ${lead}: ${what}`, run.conversationId ?? t.conversationId);
  }

  private async backup(run: Run): Promise<string> {
    if (run.call.kind !== "wake" || !this.d.backupAlarm) return "";
    try {
      // The phone's clock app takes an hour and minute and rings at the next one: at least a whole minute ahead, so
      // one set at hh:mm:59 doesn't reach the phone after hh:mm+1 has begun and ring tomorrow instead.
      const where = await this.d.backupAlarm(run.t.label || "Wake up", Math.ceil((this.now() + 60_000) / 60_000) * 60_000);
      if (!where) return "";
      this.d.log.info("scheduled call: backup alarm set on the phone", { id: run.t.id });
      return ` I set an alarm on ${where} instead.`;
    } catch (e) {
      this.d.log.warn("scheduled call: backup alarm failed", { err: e instanceof Error ? e.message : String(e) });
      return "";
    }
  }

  private now(): number {
    return this.d.clock ? this.d.clock() : Date.now();
  }

  private later(ms: number, fn: () => void): void {
    if (this.d.after) return this.d.after(ms, fn);
    const h = setTimeout(fn, ms);
    h.unref?.();
  }

  /** A call routine came due (core's onTimerFired). */
  fire(t: TimerRow, info: FireInfo): void {
    if (!t.call) return;
    // A purpose the user never saw or said (no card, a reminder's text) may carry a steered model's words: the call
    // treats it like text from outside, so no spoken yes covers a whole request (doIt's voiceYes).
    const run: Run = { t, call: t.call, dueAt: t.dueAt, failed: 0, rang: 0, ...(t.call.vetted ? {} : { readOutside: true }) };
    const late = this.now() - t.dueAt;
    if (late > LATE_LIMIT_MS) {
      this.skipLate(run, info, late);
      return;
    }
    void this.attempt(run).catch((e) => this.d.log.error("scheduled call failed", { id: t.id, err: String(e) }));
  }

  private skipLate(run: Run, info: FireInfo, lateMs: number): void {
    // A wake-up call missed by less than an hour still gets the phone's alarm (told in the same notice).
    if (run.call.kind === "wake" && this.d.backupAlarm && lateMs <= BACKUP_ALARM_LATE_MS) void this.backup(run).then((alarm) => this.tellLate(run, info, lateMs, alarm));
    else this.tellLate(run, info, lateMs, "");
  }

  private tellLate(run: Run, info: FireInfo, lateMs: number, alarm: string): void {
    const { t, call } = run;
    const why = info.why === "asleep" ? "the PC was asleep" : "Argus was off";
    const next = t.repeat ? ` The next one is ${fmtClock(this.nextRun(t) ?? t.dueAt, this.now())}.` : "";
    const body = `I didn't make your ${ownerKindWord(call.kind)} for ${fmtClock(t.dueAt, this.now())}: ${why} then, and by ${Math.round(lateMs / 60_000)} minutes late it wasn't worth calling.${alarm}${next}`;
    this.d.log.info("scheduled call skipped: too late", { id: t.id, lateMin: Math.round(lateMs / 60_000), why: info.why });
    this.d.notify(`Missed: ${t.label}`, body, t.conversationId, "warning");
    this.d.record({ conversationId: t.conversationId, tool: SCHEDULE_CALL_TOOL, label: `Didn't call: ${t.label} (too late)`, risk: "risky", status: "error", detail: body });
  }

  /** The series' next run (it re-armed when this one fired). */
  private nextRun(t: TimerRow): number | undefined {
    return this.d.timers.get(t.id)?.dueAt;
  }

  private async attempt(run: Run): Promise<void> {
    const { t, call } = run;
    const problem = await this.d.calls.ownerCallProblem(call.kind).catch((e: unknown) => String(e));
    if (problem) return this.cantCall(run, problem);
    const context = call.kind === "briefing" || call.kind === "checkin" || call.kind === "wake" ? await this.d.context(call.kind).catch(() => undefined) : undefined;
    // One-off calls answer in the chat they were set from; a repeating one gets a chat per run, like routines.
    run.conversationId ??= this.d.conversation(t.repeat ? undefined : t.conversationId, `Call: ${t.label}`);
    const done: string[] = [];
    const counts: ActionCounts = { snooze: 0, remind: 0, list: 0, call: 0, follow: 0, look: 0, do: 0 };
    let info: CallInfo;
    this.withUser++;
    try {
      info = await this.d.calls.placeOwnerCall({
        kind: call.kind,
        purpose: call.purpose,
        ...(call.vetted ? {} : { unvetted: true }),
        conversationId: run.conversationId,
        ...(context ? { context } : {}),
        snoozesLeft: Math.max(0, MAX_SNOOZES - (call.snoozed ?? 0)),
        callsLeft: MAX_CALLS_PER_CALL,
        ...(this.d.followUps?.on() ? { canFollow: true } : {}),
        ...this.abilities(),
        onAction: (a, live) => this.acted(run, a, counts, done, live),
      });
    } catch (e) {
      return this.cantCall(run, e instanceof Error ? e.message : String(e));
    } finally {
      this.withUser--;
    }
    await this.finished(run, info, done);
  }

  /** One action from a call, and its place in "Done on the call" (a lookup's answer is only in the transcript). */
  private acted(run: Run, a: CallAction, counts: ActionCounts, done: string[], live?: CallLive): ActionResult {
    const r = this.action(run, a, counts, live);
    if (r.later) {
      // Only what was really done ("Done: …"), not "still working on it".
      if (a.kind === "do") void r.later.then((x) => void (x.ok && x.note.startsWith("Done: ") && done.push(x.note.slice(6))), () => {});
    } else if (r.ok) done.push((r.shown ?? r.note).replace(SAY_BACK, ""));
    return r;
  }

  /**
   * The user rang Argus's number from their own phone (calls/incoming.ts matched the caller): pick up, help, and put
   * what happened in a chat, as for a call to them. Never throws: a call that couldn't be picked up is told as a notice.
   */
  async answer(): Promise<void> {
    const now = this.now();
    const call: ScheduledCall = { purpose: CALL_IN_PURPOSE, kind: "custom" };
    const t: TimerRow = { id: shortId("in_"), kind: "routine", label: "You called", dueAt: now, createdAt: now, prompt: call.purpose, call };
    const run: Run = { t, call, dueAt: now, failed: 0, rang: 0, incoming: true };
    const missed = (why: string) => {
      const body = `You rang at ${fmtClock(now, this.now())}, but I didn't pick up: ${why}`;
      this.d.log.warn("call in: not picked up", { why });
      this.d.notify("Missed your call", body, run.conversationId, "warning");
      this.d.record({ ...(run.conversationId ? { conversationId: run.conversationId } : {}), tool: CALL_IN_TOOL, label: "You called (not picked up)", risk: "risky", status: "error", detail: body });
    };
    const calls = this.d.calls;
    if (!calls.answerOwnerCall || !calls.incomingProblem) return missed("this build of Argus can't answer calls.");
    const problem = calls.incomingProblem();
    if (problem) {
      // On a call with someone else: the one case where ringing back makes sense (nothing is broken).
      const busy = !!calls.active?.() && !scheduledCallsProblem(this.d.settings());
      if (busy) this.ringBackWhenFree(now);
      return missed(busy ? `${problem} I'll ring you back when that call is over.` : problem);
    }
    // The same notes as a check-in call: this week's calendar, reminders coming up, open to-dos.
    const context = await this.d.context("checkin").catch(() => undefined);
    run.conversationId = this.d.conversation(undefined, "You called");
    const done: string[] = [];
    const counts: ActionCounts = { snooze: 0, remind: 0, list: 0, call: 0, follow: 0, look: 0, do: 0 };
    let info: CallInfo;
    this.withUser++;
    try {
      info = await calls.answerOwnerCall({
        kind: call.kind,
        purpose: call.purpose,
        conversationId: run.conversationId,
        ...(context ? { context } : {}),
        snoozesLeft: 0,
        callsLeft: MAX_CALLS_PER_CALL,
        ...(this.d.followUps?.on() ? { canFollow: true } : {}),
        ...this.abilities(),
        onAction: (a, live) => this.acted(run, a, counts, done, live),
      });
    } catch (e) {
      return missed(e instanceof Error ? e.message : String(e));
    } finally {
      this.withUser--;
    }
    await this.finished(run, info, done);
  }

  /**
   * The user texted Argus's number (calls/incoming.ts read their conversation): work out a reply, do what a call
   * they made could do (reminders, lists, lookups, calls to them; anything stronger is a call to their number), send
   * the reply and keep it all in a chat. Never throws: a reply that couldn't be made or sent is a notice.
   */
  async text(lines: TextLine[]): Promise<void> {
    const tx = this.d.texting;
    const asks = unanswered(lines);
    if (!tx || !asks.length) return;
    const now = this.now();
    const s = this.d.settings();
    this.textTimes = this.textTimes.filter((t) => now - t < 3600_000);
    if (this.textTimes.length >= MAX_TEXTS_PER_HOUR) {
      if (!this.textsHeld) this.d.notify("I've stopped answering texts for a while", `That's ${MAX_TEXTS_PER_HOUR} texts answered in an hour, which looks like something answering by itself. I'll answer again once it's quieter.`, this.textChat, "warning");
      this.textsHeld = true;
      return;
    }
    this.textsHeld = false;
    this.textTimes.push(now);
    const call: ScheduledCall = { purpose: TEXT_CALL_PURPOSE, kind: "custom" };
    const t: TimerRow = { id: shortId("tx_"), kind: "routine", label: "You texted", dueAt: now, createdAt: now, prompt: call.purpose, call };
    const run: Run = { t, call, dueAt: now, failed: 0, rang: 0, incoming: true, text: true };
    const conversationId = (run.conversationId = this.textChat = this.d.conversation(this.textChat, "Texts"));
    const context = await this.d.context("checkin").catch(() => undefined);
    const able = this.abilities();
    const at = new Date(now);
    const system = ownerTextPrompt({
      assistantName: s.persona.name || "Argus",
      userName: s.persona.userName,
      manner: mannerFor(s.persona),
      now: `${at.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" })}, ${at.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`,
      ...(context ? { context } : {}),
      ...(scheduledCallsProblem(s) ? {} : { canCall: true }),
      ...(this.d.followUps?.on() ? { canFollow: true } : {}),
      ...able,
    });
    const done: string[] = [];
    const counts: ActionCounts = { snooze: 0, remind: 0, list: 0, call: 0, follow: 0, look: 0, do: 0 };
    const notes: string[] = [];
    const seen = new Set<string>();
    let reply = "";
    let why = "";
    const ac = new AbortController();
    const cut = setTimeout(() => ac.abort(), TEXT_MAX_MS);
    cut.unref?.();
    try {
      for (let turn = 0; turn < TEXT_TURNS; turn++) {
        const out = parseReply(await tx.brain(system, textsForModel(lines, notes), ac.signal));
        reply = out.say.trim() || reply;
        const actions = (out.actions ?? []).filter((a) => !seen.has(JSON.stringify(a)));
        if (!actions.length) break;
        for (const a of actions) {
          seen.add(JSON.stringify(a));
          const r = this.acted(run, a, counts, done);
          this.d.log.info("text: action", { kind: a.kind, ok: r.ok });
          if (!r.later) notes.push(`${r.ok ? "Done" : "Not done"}: ${r.note}`);
          else notes.push((await r.later.catch((e: unknown) => ({ note: `Couldn't do that: ${e instanceof Error ? e.message : String(e)}` }))).note);
        }
      }
    } catch (e) {
      why = ac.signal.aborted ? "it took too long." : e instanceof Error ? e.message : String(e);
    } finally {
      clearTimeout(cut);
    }
    // Whatever was done was done: say so even if the words never came.
    if (!reply && done.length) reply = truncate(`Done: ${done.join("; ")}`, 300);
    reply = truncate(reply.replace(/\s+/g, " ").trim(), TEXT_MAX_CHARS);
    let sent = false;
    if (reply) {
      try {
        // A call that started meanwhile has the window: the reply goes once it's over.
        await this.lineFree(TEXT_SEND_WAIT_MS);
        await tx.send(reply);
        sent = true;
      } catch (e) {
        why = e instanceof Error ? e.message : String(e);
      }
    }
    const theirs = quoteLines(asks.map((a) => truncate(a.replace(/\s+/g, " ").trim(), 600)).join("\n"));
    const text =
      `**You texted**\n\n${theirs}` +
      (reply ? `\n\n**${sent ? "I texted back" : "What I'd have texted back (it couldn't be sent)"}**\n\n${quoteLines(reply)}` : `\n\n**I couldn't answer:** ${why || "no reply came."}`) +
      (done.length ? `\n\n**Done**\n\n${done.map((d) => `- ${d}`).join("\n")}` : "");
    try {
      this.d.post(conversationId, text);
    } catch (e) {
      this.d.log.warn("couldn't post the text and its reply", { err: String(e) });
    }
    this.d.record({ conversationId, tool: TEXT_IN_TOOL, label: sent ? "You texted, and I texted back" : "You texted (not answered)", risk: "risky", status: sent ? "done" : "error", detail: `${asks.join("\n")}${reply ? `\n\n${reply}` : ""}${done.length ? `\n\n${done.join("\n")}` : ""}${sent ? "" : `\n\n${why}`}`, longDetail: true });
    if (!sent) {
      this.d.log.warn("text: not answered", { why });
      this.d.notify("I couldn't answer your text", reply ? `I couldn't send my reply: ${why} It was: ${truncate(reply, 300)}` : `I couldn't work out a reply: ${why || "no reply came."}`, conversationId, "warning");
    }
    this.ringBack(run, conversationId);
  }

  /** Resolves once no call is up (at once when none is); rejects when one is still up after `ms`. */
  private lineFree(ms: number): Promise<void> {
    const until = this.now() + ms;
    return new Promise((res, rej) => {
      const look = (): void => {
        if (!this.d.calls.active?.()) return res();
        if (this.now() > until) return rej(new Error("I was on a call for too long."));
        this.later(BUSY_POLL_MS, look);
      };
      look();
    });
  }

  /** Asked for on a call or in a text they made: Argus rings their number, and does it on that call. */
  private ringBack(run: Run, conversationId: string | undefined): void {
    if (!run.ringBack?.length || scheduledCallsProblem(this.d.settings())) return;
    const asks = run.ringBack.join("; ");
    const purpose = run.text
      ? `I texted you a moment ago and asked for this; you're calling so you know it's me: ${asks}`
      : `I rang you a moment ago and asked for this; you're calling back so you know it's me: ${asks}`;
    this.d.timers.create("routine", run.text ? "Calling about your text" : "Calling you back", this.now() + RING_BACK_MS, { ...(conversationId ? { conversationId } : {}), call: { purpose, kind: "custom", ...(run.readOutside ? {} : { vetted: true }) } });
  }

  /** Couldn't dial: try again a little later, then tell the user why. */
  private async cantCall(run: Run, why: string): Promise<void> {
    const { t, call } = run;
    if (run.failed < PREDIAL_RETRIES) {
      run.failed++;
      this.d.log.warn("scheduled call: can't call now, trying again", { id: t.id, try: run.failed, why });
      // Whatever stops the call now may not clear: the message goes to the phone at once, not after the retries.
      this.deliverMessage(run, `I couldn't call you: ${plainCallProblem(why)} I'll try the call again at ${fmtClock(this.now() + RETRY_MS, this.now())}.`);
      this.later(RETRY_MS, () => void this.attempt(run).catch((e) => this.d.log.error("scheduled call failed", { id: t.id, err: String(e) })));
      return;
    }
    const tries = run.failed + 1;
    const body = `I couldn't make your ${ownerKindWord(call.kind)} (${fmtClock(run.dueAt, this.now())}, tried ${tries} times): ${why}${await this.backup(run)}`;
    this.d.log.warn("scheduled call: gave up", { id: t.id, tries, why });
    this.deliverMessage(run, `I couldn't call you: ${plainCallProblem(why)}`);
    this.d.notify(`Couldn't call: ${t.label}`, body, run.conversationId ?? t.conversationId, "warning");
    this.d.record({ conversationId: run.conversationId ?? t.conversationId, tool: SCHEDULE_CALL_TOOL, label: `Couldn't call: ${t.label}`, risk: "risky", status: "error", detail: body });
  }

  private async finished(run: Run, info: CallInfo, done: string[]): Promise<void> {
    const { t, call } = run;
    const s = this.d.settings();
    const me = s.persona.name || "Argus";
    const conversationId = run.conversationId ?? info.conversationId;
    const reason = info.endReason ?? "done";
    const theyTalked = info.lines.some((l) => l.who === "them");
    // A wake-up call: nobody answered, voicemail, or they picked up and said nothing (still asleep). Ring again.
    const unanswered = reason === "no-answer" || reason === "voicemail" || (reason === "no-response" && !theyTalked) || reason === "unreachable";
    const ringAgain = call.kind === "wake" && unanswered && run.rang < (call.retries ?? 1);
    const secs = info.answeredAt && info.endedAt ? Math.max(1, Math.round((info.endedAt - info.answeredAt) / 1000)) : 0;
    const len = secs ? ` (${secs >= 60 ? `${Math.floor(secs / 60)} min ${secs % 60} s` : `${secs} s`})` : "";
    let outcome = info.outcome ?? "The call ended.";
    if (run.incoming && !info.answeredAt) {
      // Never connected: the ringing stopped while Argus got ready, or something on this PC failed.
      const note = info.lines.findLast((l) => l.who === "note")?.text.replace(/^Couldn't pick up: /, "");
      outcome = reason === "stopped" ? "You rang, and the call was ended here before I picked up." : `You rang at ${fmtClock(run.dueAt, this.now())}, but I didn't pick up${note ? `: ${note}` : "."}`;
    } else if (run.incoming && !theyTalked && reason !== "error" && reason !== "stopped") outcome = "You rang and I picked up, but I didn't hear anything before the call ended.";
    if (reason === "error" && !run.incoming) {
      // Say what went wrong, never only "ran into a problem" (the session's note has the reason).
      const n = callNote(info.lines);
      if (n && !outcome.includes(n)) outcome = info.outcome && !/ran into a problem/.test(info.outcome) ? `${info.outcome} What went wrong: ${n}` : `The call couldn't go ahead: ${n}`;
    }
    const title = run.incoming ? "You called" : kindTitle(call.kind);
    if (ringAgain) outcome += ` I'll ring again at ${fmtClock(this.now() + RING_AGAIN_MS, this.now())}.`;
    // The last ring of a wake-up call went unanswered (or the call broke): the phone's own alarm takes over.
    else if (call.kind === "wake" && (unanswered || reason === "error")) outcome += await this.backup(run);
    if (reason === "error") this.d.log.warn("scheduled call failed", { id: t.id, incoming: !!run.incoming, why: callNote(info.lines) ?? "no reason recorded" });
    // A call to them that didn't get its message across: the message goes to the phone (a wake-up call has its alarm).
    if (!run.incoming && !ringAgain && (unanswered || (reason === "error" && !theyTalked))) {
      const note = callNote(info.lines);
      const why =
        reason === "error"
          ? `I couldn't call you: ${plainCallProblem(note ?? "something on this PC failed before the call could start.")}`
          : reason === "voicemail"
            ? "I called, but it went to voicemail."
            : reason === "unreachable"
              ? "I called, but the call didn't go through."
              : "I called, but you didn't pick up.";
      this.deliverMessage(run, why);
    }
    // The notes after an action are written for the model; what's only an instruction to it isn't shown.
    const transcript = formatTranscript(info.lines, info.name, me).replaceAll(SAY_BACK, "");
    const text =
      `**${title}${len}:** ${outcome}` +
      (done.length ? `\n\n**Done on the call**\n\n${done.map((d) => `- ${d}`).join("\n")}` : "") +
      (transcript ? `\n\n**Transcript**\n\n${quoteLines(transcript)}` : "");
    try {
      this.d.post(conversationId, text);
    } catch (e) {
      this.d.log.warn("couldn't post the scheduled call's outcome", { err: String(e) });
    }
    this.d.record({
      conversationId,
      tool: run.incoming ? CALL_IN_TOOL : SCHEDULE_CALL_TOOL,
      label: run.incoming ? `You called${theyTalked ? "" : " (no conversation)"}` : `Called you: ${t.label}${theyTalked ? "" : " (no conversation)"}`,
      risk: "risky",
      status: reason === "error" ? "error" : "done",
      detail: `${outcome}${done.length ? `\n\n${done.join("\n")}` : ""}${transcript ? `\n\n${transcript}` : ""}`,
      longDetail: true,
    });
    // They hung up when they were done: that's how a call they made ends, not a failure.
    const ok = reason === "done" || reason === "declined" || (reason === "voicemail" && call.kind !== "wake") || (!!run.incoming && reason === "hung-up" && theyTalked);
    this.d.notify(run.incoming ? title : t.label === kindTitle(call.kind) ? t.label : `${kindTitle(call.kind)}: ${t.label}`, outcome, conversationId, ok ? "success" : reason === "error" || (unanswered && !ringAgain && call.kind === "wake") ? "warning" : "info");
    if (ringAgain) {
      run.rang++;
      run.failed = 0;
      this.d.log.info("scheduled call: no answer, ringing again", { id: t.id, ring: run.rang });
      this.later(RING_AGAIN_MS, () => void this.attempt(run).catch((e) => this.d.log.error("scheduled call failed", { id: t.id, err: String(e) })));
    }
    this.ringBack(run, conversationId);
    // LATER lines: done now that the line is free, one after another; each result is a notice.
    for (const job of run.after ?? []) await this.doAfter(job, conversationId);
  }

  private async doAfter(job: { ask: string; voiceYes: boolean }, conversationId: string): Promise<void> {
    const as = this.d.assistant;
    if (!as) return;
    let text: string;
    let ok = true;
    try {
      text = await as.act(job.ask, { conversationId, voiceYes: job.voiceYes });
    } catch (e) {
      ok = false;
      text = `I couldn't do it: ${e instanceof Error ? e.message : String(e)}`;
    }
    this.d.notify(`From your call: ${truncate(job.ask, 60)}`, truncate(text.trim() || "Done.", 600), conversationId, ok ? "success" : "warning");
  }

  /**
   * Another call to the user, set from a call: a one-off at `at` with its own purpose. No card (there is none on a
   * call), so it's bounded here: two per call, at most MAX_CALL_AHEAD_MS ahead, and only ever to the user's own number.
   */
  private newCall(run: Run, at: number, purpose: string, kind: ScheduledCallKind, counts: ActionCounts, vetted: boolean, label?: string): { note: string; ok: boolean } {
    const now = this.now();
    if (counts.call >= MAX_CALLS_PER_CALL) return { note: `No more calls can be set from this call (${MAX_CALLS_PER_CALL} is the most): offer a reminder, or say they can schedule it in the app.`, ok: false };
    if (at < now + 30_000) return { note: "That time has passed, so no call was set: ask them for a later time.", ok: false };
    if (at > now + MAX_CALL_AHEAD_MS) return { note: `That's more than ${Math.round(MAX_CALL_AHEAD_MS / 86400_000)} days away, so no call was set: say they can schedule it in the app, or offer a reminder.`, ok: false };
    const conversationId = run.conversationId ?? run.t.conversationId;
    const t = this.d.timers.create("routine", label ?? callLabel(kind, purpose), at, { ...(conversationId ? { conversationId } : {}), call: { purpose, kind, ...(vetted ? { vetted: true } : {}) } });
    counts.call++;
    return { note: `Call set for ${fmtWhen(t.dueAt, now)}: ${t.label}.${SAY_BACK}`, ok: true };
  }

  /** LOOK: answer a question with reading tools. The call goes on; the answer arrives as a note. */
  private look(run: Run, ask: string, counts: ActionCounts): ActionResult {
    const as = this.d.assistant;
    if (!as || as.level() === "basic") return { note: "Looking things up on a call is switched off (Settings → Calls for me): say you can't check that from a call.", ok: false };
    if (!ask) return { note: "Nothing was looked up: the line had no question.", ok: false };
    if (counts.look >= MAX_LOOKS_PER_CALL) return { note: `No more lookups on this call (${MAX_LOOKS_PER_CALL} is the most): say they can ask in the app.`, ok: false };
    counts.look++;
    const ac = new AbortController();
    const cut = setTimeout(() => ac.abort(), LOOK_MAX_MS);
    cut.unref?.();
    const later = as.look(ask, { verified: !run.incoming, signal: ac.signal }).then(
      (text) => {
        clearTimeout(cut);
        // From here on this call holds text from outside (a web page, an email).
        run.readOutside = true;
        return { note: `Found out (${ask}): ${truncate(text.replace(/\s+/g, " ").trim(), 1500) || "nothing came back."}`, ok: true };
      },
      (e: unknown) => {
        clearTimeout(cut);
        return { note: `Couldn't find out (${ask}): ${ac.signal.aborted ? "it took too long" : e instanceof Error ? e.message : String(e)}. Say you couldn't check that just now.`, ok: false };
      },
    );
    return { note: `Looking up: ${ask}`, ok: true, later };
  }

  /**
   * DO / LATER: something through the rest of Argus. On a call they made nothing is done (a caller's number can be
   * faked): it waits for the call straight back to their number. On a call Argus placed it runs as a turn in the
   * call's chat under the phone-call rules: safe steps happen, risky ones need their spoken yes (to the whole
   * request when they'd just said yes and nothing from outside has come into the call, else step by step), and
   * dangerous ones wait for the card on the PC or the phone app.
   */
  private doIt(run: Run, a: Extract<CallAction, { kind: "do" }>, counts: ActionCounts, live: CallLive | undefined): ActionResult {
    const as = this.d.assistant;
    const ask = truncate(a.ask.replace(/\s+/g, " ").trim(), 600);
    if (!as || as.level() !== "all") return { note: "Doing things on the PC or sending messages from a call is switched off (Settings → Calls for me): say you'll put it in the chat for them.", ok: false };
    if (!ask) return { note: "Nothing was done: the line didn't say what.", ok: false };
    if (counts.do >= MAX_DOS_PER_CALL) return { note: `No more of those on this call (${MAX_DOS_PER_CALL} is the most): say you'll put it in the chat for them.`, ok: false };
    const problem = scheduledCallsProblem(this.d.settings());
    counts.do++;
    if (run.incoming) {
      if (problem) return { note: `You can't ring them back to do that: ${problem}`, ok: false };
      (run.ringBack ??= []).push(ask);
      if (run.text) return { note: `You'll phone them now to do this, so it's certain it's them: ${ask}. Text that you're calling them now to do it.`, ok: true, shown: `To do on a call to you: ${ask}` };
      return { note: `You'll ring them straight back to do this, so it's certain it's them: ${ask}. Say so, say goodbye and end.`, ok: true, end: true, shown: `To do once I'd rung you back: ${ask}` };
    }
    const conversationId = run.conversationId ?? run.t.conversationId;
    if (!conversationId) return { note: "Nothing was done: this call has no chat to do it in.", ok: false };
    const voiceYes = !run.readOutside && !!live?.saidYes();
    if (a.later) {
      (run.after ??= []).push({ ask, voiceYes });
      return { note: `It'll be done once this call has ended, and they get the result as a notification: ${ask}.`, ok: true, shown: `To do after the call: ${ask}` };
    }
    const work = as.act(ask, { conversationId, voiceYes, ...(live ? { live } : {}) }).then(
      (text) => ({ note: `${ask}: ${truncate(text.replace(/\s+/g, " ").trim(), 700) || "done."}`, ok: true }),
      (e: unknown) => ({ note: `Couldn't do it (${ask}): ${e instanceof Error ? e.message : String(e)}`, ok: false }),
    );
    // The call is told how it went; if it's over by then (or the wait ran out), the user gets a notice instead.
    let told = false;
    void work.then((r) => {
      if (told && live?.up()) return live.tell(r.ok ? `Done after all: ${r.note}` : r.note);
      if (!live?.up()) this.d.notify(`From your call: ${truncate(ask, 60)}`, truncate(r.note, 600), conversationId, r.ok ? "success" : "warning");
    });
    const later = Promise.race([
      work.then((r) => ({ note: r.ok ? `Done: ${r.note}` : r.note, ok: r.ok })),
      new Promise<{ note: string; ok: boolean }>((res) => this.later(DO_WAIT_MS, () => res({ note: `Still working on it (${ask}): say so, and that they'll hear how it went.`, ok: true }))),
    ]).then((r) => {
      told = true;
      return r;
    });
    return { note: `Doing: ${ask}`, ok: true, later };
  }

  /** SNOOZE / REMIND / LIST / CALL / FOLLOW / LOOK / DO from the call: the only things a call can do. */
  private action(run: Run, a: CallAction, counts: ActionCounts, live?: CallLive): ActionResult {
    const now = this.now();
    const conversationId = run.conversationId ?? run.t.conversationId;
    if (a.kind === "look") return this.look(run, truncate(a.ask.replace(/\s+/g, " ").trim(), 300), counts);
    if (a.kind === "do") return this.doIt(run, a, counts, live);
    if (a.kind === "snooze") {
      const asked = Number.isFinite(a.minutes) ? a.minutes : 10;
      // On a call they made there's nothing to call "back about": it's a new call, whatever the wait.
      if (run.incoming) return this.newCall(run, now + Math.max(1, asked) * 60_000, run.text ? TEXT_CALL_PURPOSE : CALL_BACK_PURPOSE, "custom", counts, true, run.text ? "Call" : "Call-back");
      // "Call me back in three hours" isn't a snooze: it's the same call at that time (before 1.16 it was cut to 60
      // minutes and rang two hours early).
      if (asked > MAX_SNOOZE_MIN) return this.newCall(run, now + asked * 60_000, run.call.purpose, run.call.kind, counts, !!run.call.vetted, run.t.label);
      if (counts.snooze >= 1) return { note: "A call-back is already set from this call.", ok: false };
      const deep = run.call.snoozed ?? 0;
      if (deep >= MAX_SNOOZES) return { note: `No more call-backs: this call was already put off ${MAX_SNOOZES} times. Offer a reminder instead.`, ok: false };
      const minutes = Math.max(1, asked);
      const t = this.d.timers.create("routine", run.t.label, now + minutes * 60_000, {
        ...(conversationId ? { conversationId } : {}),
        call: { ...run.call, snoozed: deep + 1 },
      });
      counts.snooze++;
      return { note: `Call-back set for ${fmtClock(t.dueAt, now)}, in ${minutes} minute${minutes === 1 ? "" : "s"}.`, ok: true };
    }
    if (a.kind === "call") {
      const purpose = truncate(a.purpose.replace(/\s+/g, " ").trim(), 300);
      if (!purpose) return { note: "No call was set: say what it's for.", ok: false };
      const at = parseWhen(a.when, new Date(now));
      if (at === null) return { note: `Couldn't tell when "${truncate(a.when, 40)}" is, so no call was set: ask them for a time like 5pm or tomorrow at 9.`, ok: false };
      // Said on this call: theirs, unless something from outside (a lookup, an unvetted purpose) is in the call.
      return this.newCall(run, at, purpose, kindFromPurpose(purpose), counts, !run.readOutside);
    }
    if (a.kind === "follow") {
      const f = this.d.followUps;
      if (!f?.on()) return { note: "Follow-ups are switched off, so nothing was noted: offer a reminder instead.", ok: false };
      if (counts.follow >= MAX_FOLLOWS_PER_CALL) return { note: `No more follow-ups from this call (${MAX_FOLLOWS_PER_CALL} is the most).`, ok: false };
      const r = f.add(truncate(a.text.replace(/\s+/g, " ").trim(), 160), a.when.trim(), conversationId);
      if (r.ok) counts.follow++;
      return r;
    }
    if (a.kind === "remind") {
      if (counts.remind >= MAX_REMINDERS_PER_CALL) return { note: `No more reminders from this call (${MAX_REMINDERS_PER_CALL} is the most): say they can set more in the app.`, ok: false };
      const at = parseWhen(a.when, new Date(now));
      if (at === null) return { note: `Couldn't tell when "${truncate(a.when, 40)}" is, so no reminder was set: ask them for a time like 5pm or tomorrow at 9.`, ok: false };
      if (at < now - 1000) return { note: "That time has passed, so no reminder was set: ask them for a later time.", ok: false };
      const t = this.d.timers.create("reminder", truncate(a.text, 200), at, conversationId ? { conversationId } : {});
      counts.remind++;
      return { note: `Reminder set for ${fmtWhen(t.dueAt, now)}: ${t.label}.`, ok: true };
    }
    if (counts.list >= MAX_LIST_ITEMS_PER_CALL) return { note: `No more list items from this call (${MAX_LIST_ITEMS_PER_CALL} is the most).`, ok: false };
    const list = a.list.trim() || DEFAULT_LIST;
    const r = this.d.lists.add(list, [truncate(a.item, 200)], now);
    counts.list++;
    const name = displayName(r.list.name);
    if (!r.added.length && !r.reopened.length) return { note: `"${a.item}" was already on ${name}.`, ok: true };
    return { note: `Added "${a.item}" to ${name}.`, ok: true };
  }
}

type ActionCounts = { snooze: number; remind: number; list: number; call: number; follow: number; look: number; do: number };

/** What kind of call a purpose said on a call is ("wake me up" → wake); anything unclear is "custom". */
export function kindFromPurpose(purpose: string): ScheduledCallKind {
  const p = purpose.toLowerCase();
  if (/\bwake(?:[- ]?up| me| you| them)\b|\bget (?:me|you) up\b/.test(p)) return "wake";
  if (/\bbriefing\b|\bbrief (?:me|you)\b/.test(p)) return "briefing";
  if (/\bcheck(?:ing)?[- ]?in\b/.test(p)) return "checkin";
  if (/^(?:to )?remind\b|\breminder\b|\bremind (?:me|you)\b/.test(p)) return "reminder";
  return "custom";
}

type ScheduleArgs = {
  purpose: string;
  kind?: string;
  when?: string;
  repeat?: string;
  label?: string;
};

/** The first run and repeat a schedule_call asks for, or a ToolError saying what's wrong. */
function planCall(a: ScheduleArgs, now = Date.now()) {
  const purpose = String(a.purpose ?? "").replace(/\s+/g, " ").trim();
  if (!purpose) throw new ToolError("Say what the call is for (purpose), in the user's words.");
  if (purpose.length > 300) throw new ToolError("That purpose is too long for a call. Keep it to a sentence.");
  const kind = (KINDS as string[]).includes(String(a.kind)) ? (a.kind as ScheduledCallKind) : "custom";
  const repeat = parseRepeatArg(a.repeat, a.when);
  if (!a.when?.trim() && !repeat) throw new ToolError("Say when to call: a time like '6:30 tomorrow' or 'in 20 minutes', or a repeat like 'every weekday at 7:45'.");
  const at = firstDue(a.when, repeat, now);
  if (!at) throw new ToolError(`Couldn't understand the time "${a.when}". Try "6:30 tomorrow", "3pm" or "in 20 minutes". ${REPEAT_HELP}`);
  if (at < now - 1000) throw new ToolError("That time is in the past.");
  const label = a.label?.trim() ? truncate(a.label.trim(), 60) : callLabel(kind, purpose);
  return { purpose, kind, repeat, at, label };
}

/**
 * `schedule_call`: risky, but it only ever rings the owner's own number (Settings.calls.myNumber), so on the owner's
 * own clean request it's just done in "auto" (CallCheck.ownerOnly, 1.18) and the reply says when. Where autonomy
 * still asks (outside text, a paired PC's turn, a phone call, a stricter mode), the card shows number, time, repeat
 * and purpose.
 */
export function scheduleCallTool(d: { settings(): Settings; timers: TimerService; sleepNote?: (at: number) => Promise<string> }): ToolDef {
  return defineTool<ScheduleArgs>({
    name: SCHEDULE_CALL_TOOL,
    description: SCHEDULE_CALL_DESCRIPTION,
    parameters: {
      type: "object",
      properties: {
        purpose: { type: "string", description: SCHEDULE_CALL_PURPOSE },
        kind: { type: "string", enum: KINDS, description: SCHEDULE_CALL_KIND },
        when: { type: "string", description: "First or only call: '6:30 tomorrow', '3pm', 'in 20 minutes', 'Sunday 6pm' (optional with repeat)." },
        repeat: { type: "string", description: "'every weekday at 7:45', 'every Sunday at 6pm' (omit for a single call)." },
      },
      required: ["purpose", "kind"],
    },
    risk: "risky",
    check: () => ({ ownerOnly: true }),
    label: (a) => `Scheduling a call: ${truncate(String(a.purpose ?? ""), 60)}`,
    prepare: async (a) => {
      const s = d.settings();
      const problem = scheduledCallsProblem(s);
      if (problem) throw new ToolError(problem);
      const p = planCall(a);
      const me = s.persona.name || "Argus";
      const rep = p.repeat ? `, then ${describeRepeat(p.repeat)}` : "";
      return {
        title: `Schedule a ${ownerKindWord(p.kind)}?`,
        detail:
          `${me} will call you at ${myNumberDisplay(s)} ${fmtWhen(p.at)}${rep}.\n\nWhat for: ${p.purpose}\n\n` +
          `It only ever calls your own number (Settings → Calls for me), talks with you about this, and posts the outcome in the chat. ` +
          `On the call it can only set another call to you, a reminder, a list item or a follow-up on something you say you'll do. Pause or delete it any time in Settings → Calls for me.`,
      };
    },
    run: async (a, ctx) => {
      const s = d.settings();
      const problem = scheduledCallsProblem(s);
      if (problem) throw new ToolError(problem);
      const p = planCall(a);
      const t = d.timers.create("routine", p.label, p.at, { conversationId: ctx.conversationId, repeat: p.repeat, call: { purpose: p.purpose, kind: p.kind, ...(ctx.confirmed ? { vetted: true } : {}) } });
      const rep = t.repeat ? `, then ${describeRepeat(t.repeat)}` : "";
      // A wake-up call needs the PC awake: say so when it sleeps before then (it sets a Windows wake timer).
      const sleep = p.kind === "wake" && d.sleepNote ? await d.sleepNote(t.dueAt).catch(() => "") : "";
      return {
        text: `${kindTitle(p.kind)} scheduled ("${t.label}"): I'll call ${myNumberDisplay(s)} ${fmtWhen(t.dueAt)}${rep}. Tell the user briefly when you'll call.${sleep ? ` Also tell them: ${sleep}` : ""}`,
        summary: `Scheduled a call: ${t.label}`,
        undo: { kind: "timer", id: t.id },
      };
    },
  });
}
