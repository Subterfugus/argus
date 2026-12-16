/**
 * Calling in: the user rings Argus's Google Voice number from their own phone and Argus picks up
 * (Settings → Calls for me → Answer when I call, off by default). And texting it (Answer my texts, 1.17).
 *
 * Argus's Google Voice page rings when anyone calls that number. This watches it (GoogleVoiceWeb.watch) and
 * picks up only when the one caller the ringing call names is Settings.calls.myNumber; every other call is left
 * alone and rings on to Google's voicemail, as it would with no Argus. The call itself is a call to the user that
 * starts the other way round (ScheduledCalls.answer): the same narrow abilities, the outcome in a chat.
 *
 * There is no spoken PIN (the owner's choice, 2026-11-29). Caller ID can be faked, so whoever fakes the user's
 * number hears what a check-in call would say (calendar, reminders, to-dos) and, since 1.17, what a lookup brings
 * back (the weather, email subjects, watchers), and can set reminders, list items, follow-ups and calls to the
 * user's own number. Anything more (the PC, a message to someone) is only ever done on a call Argus itself
 * placed to the user's number, which a faked caller never receives (scheduled.ts).
 *
 * The watcher also says when it can't see calls at all (the window won't open, Google Voice signed itself out):
 * otherwise the first sign would be the user ringing and reaching voicemail. And a ring from the user while Argus
 * is on a call with someone else is returned once that call is over.
 *
 * Texts: when the window's count of unread messages goes up, the user's own conversation is opened (by its
 * address; nobody else's is touched) and whatever they sent since Argus last looked is answered by text
 * (ScheduledCalls.text). Only texts that arrive while Argus is watching: what's already there when the watching
 * starts is where it starts from, so an old message is never answered days late.
 */
import type { Settings } from "@jarvis/protocol";
import type { Logger } from "../util/log.ts";
import { ringIsFrom, ringNames, shapeOf, type RingState, type WatchHandlers } from "./gvweb/page.ts";
import { signature, unanswered, type TextLine } from "./gvweb/texts.ts";
import { checkDialable } from "./numbers.ts";

/** After the watching starts, how long before the user's conversation is first looked at. */
export const TEXTS_START_MS = 3_000;
/** On a call: look again this often, this many times (the window is left alone meanwhile). */
export const TEXTS_BUSY_MS = 15_000;
export const TEXTS_BUSY_TRIES = 160;
/** The conversation didn't open: try again after this, twice. */
export const TEXTS_RETRY_MS = 30_000;

export interface IncomingDeps {
  log: Logger;
  settings(): Settings;
  /** Watch the Google Voice page for a call ringing in; returns the stop function. */
  watch(on: WatchHandlers): () => void;
  /** Tell the user (PC and phone) that calls can't be picked up, or can again. Absent: only logged. */
  tell?(title: string, body: string, level: "warning" | "success"): void;
  /** The user rang while Argus was on a call with someone else: ring them back when it's over. */
  missedWhileBusy?(): void;
  /** The call that's up now is one with the user (then a ring that names their number isn't a second call of theirs). */
  onCallWithUser?(): boolean;
  /** Pick up and carry the call. Resolves when it's over (or couldn't start: the user is told there). */
  answer(): Promise<void>;
  /**
   * Texts (absent: this build can't answer them). `read`: the last messages of the conversation with that number.
   * `answer`: reply to what they sent (never throws; a reply that can't be sent is told there). `busy`: a call is up.
   */
  texts?: {
    read(number: string): Promise<TextLine[]>;
    answer(lines: TextLine[]): Promise<void>;
    busy?(): boolean;
  };
  /** False where the main PC answers instead (a paired laptop). Absent = here. */
  here?(): boolean;
  /** Test seam. */
  after?(ms: number, fn: () => void): void;
}

/** Argus's Google Voice number can reach the user: Calls for me on, Your number set, calls placed with Google Voice. */
function reachable(s: Settings): boolean {
  const c = s.calls;
  return !!c?.enabled && (c.via ?? "gvweb") === "gvweb" && !!c.myNumber && checkDialable(c.myNumber, { fromContacts: true }).ok;
}

/** Answer when I call is on and can work. */
export function answerMeOn(s: Settings): boolean {
  return s.calls?.answerMe === true && reachable(s);
}

/** Answer my texts is on and can work. */
export function textMeOn(s: Settings): boolean {
  return s.calls?.textMe === true && reachable(s);
}

export class IncomingCalls {
  private stop: (() => void) | null = null;
  private started = false;
  /** Why calls can't be seen right now (the user has been told), or null. */
  private trouble: string | null = null;
  /** Texts are being answered (the setting, here). */
  private textsOn = false;
  /** The user's conversation as last read (its signature): what's new is what came after. */
  private seen: string | undefined;
  /** The first look since answering was switched on hasn't happened yet: it only notes where the conversation stands. */
  private baseline = false;
  private checking = false;
  private again: "start" | "text" | null = null;
  private busyTries = 0;
  private readTries = 0;

  constructor(private d: IncomingDeps) {}

  /** Core is up: watch from now on, whenever the settings say so. */
  start(): void {
    this.started = true;
    this.sync();
  }

  private later(ms: number, fn: () => void): void {
    if (this.d.after) return this.d.after(ms, fn);
    const t = setTimeout(fn, ms);
    t.unref?.();
  }

  /** Start or stop watching to match the settings (whenever they change). Nothing before start() or after dispose(). */
  sync(): void {
    const s = this.d.settings();
    const here = this.started && (this.d.here?.() ?? true);
    const texts = here && !!this.d.texts && textMeOn(s);
    const want = here && (answerMeOn(s) || texts);
    if (want && !this.stop) {
      this.stop = this.d.watch({
        ring: (ring) => this.rang(ring),
        busyRing: (ring) => this.busyRang(ring),
        state: (problem) => this.state(problem),
        ...(this.d.texts ? { texts: () => void this.checkTexts("text") } : {}),
      });
      this.d.log.info("watching Google Voice for the user's calls and texts", { calls: answerMeOn(s), texts });
    } else if (!want && this.stop) {
      this.stop();
      this.stop = null;
      this.trouble = null;
      this.d.log.info("stopped watching Google Voice");
    }
    if (texts && !this.textsOn) {
      // Where the conversation stands now is where answering starts from.
      this.seen = undefined;
      this.baseline = true;
      this.later(TEXTS_START_MS, () => void this.checkTexts("start"));
    }
    this.textsOn = texts;
  }

  watching(): boolean {
    return !!this.stop;
  }

  /** Why Argus can't pick up right now, when the watcher knows of a reason. */
  problem(): string | null {
    return this.trouble;
  }

  /** The watcher can't see calls (told once it has lasted a while), or can again. */
  private state(problem: string | null): void {
    if (problem === this.trouble) return;
    const was = this.trouble;
    this.trouble = problem;
    const s = this.d.settings();
    const [calls, texts] = [answerMeOn(s), this.textsOn];
    if (problem) {
      this.d.log.warn("can't pick up calls or see texts", { why: problem });
      const title = calls ? "I can't pick up your calls" : "I can't see your texts";
      const until = calls ? `a call to me goes to voicemail${texts ? " and a text goes unanswered" : ""}` : "a text to me goes unanswered";
      this.d.tell?.(title, `${problem} Until that's sorted, ${until}.`, "warning");
    } else if (was) {
      this.d.log.info("can pick up calls and see texts again");
      this.d.tell?.(calls || !texts ? "I can pick up your calls again" : "I can see your texts again", "Argus's Google Voice page is working again.", "success");
    }
  }

  /** A call rang in while Argus was on a call. If it names the user's number (and that call isn't with them), it's returned later. */
  private busyRang(ring: RingState): void {
    const s = this.d.settings();
    if (!answerMeOn(s) || this.d.onCallWithUser?.()) return;
    if (!ringNames(ring.text, s.calls!.myNumber!)) return;
    this.d.log.info("the user is ringing while a call is up: ringing back afterwards");
    this.d.missedWhileBusy?.();
  }

  private rang(ring: RingState): void {
    const s = this.d.settings();
    if (!answerMeOn(s)) return;
    if (!ringIsFrom(ring.text, s.calls!.myNumber!)) {
      // How the caller was written, digits hidden: enough to see why a call of the user's own wasn't taken.
      this.d.log.info("a call is ringing from another number: left to ring", { shown: shapeOf(ring.text) });
      return;
    }
    this.d.log.info("the user is ringing: picking up");
    void this.d.answer().catch((e) => this.d.log.warn("couldn't pick up the user's call", { err: e instanceof Error ? e.message : String(e) }));
  }

  /** Look at the user's conversation (one look at a time; a text that arrives meanwhile gets a look of its own). */
  private async checkTexts(why: "start" | "text"): Promise<void> {
    if (this.checking) {
      if (why === "text" || !this.again) this.again = why;
      return;
    }
    this.checking = true;
    try {
      for (let next: "start" | "text" | null = why; next && this.textsOn; next = this.again) {
        this.again = null;
        await this.checkOnce(next);
      }
    } finally {
      this.checking = false;
    }
  }

  private async checkOnce(why: "start" | "text"): Promise<void> {
    const tx = this.d.texts;
    const s = this.d.settings();
    if (!tx || !textMeOn(s)) return;
    if (tx.busy?.()) {
      // On a call: the window is left alone until it's over.
      if (this.busyTries++ < TEXTS_BUSY_TRIES) this.later(TEXTS_BUSY_MS, () => void this.checkTexts(why));
      return;
    }
    this.busyTries = 0;
    let lines: TextLine[];
    try {
      lines = await tx.read(s.calls!.myNumber!);
      this.readTries = 0;
    } catch (e) {
      this.d.log.warn("couldn't read the user's texts", { err: e instanceof Error ? e.message : String(e) });
      if (this.readTries++ < 2) this.later(TEXTS_RETRY_MS, () => void this.checkTexts(why));
      // Never read where it stood: the next text is answered all the same (with whatever was unanswered before it).
      else this.baseline = false;
      return;
    }
    const sig = signature(lines);
    const first = this.baseline;
    this.baseline = false;
    if (sig === this.seen) return;
    this.seen = sig;
    const asks = unanswered(lines);
    if (!asks.length) return;
    if (first) {
      this.d.log.info("texts: starting from here (what was sent before now isn't answered)");
      return;
    }
    this.d.log.info("the user texted: answering", { texts: asks.length });
    await tx.answer(lines).catch((e) => this.d.log.warn("couldn't answer the user's text", { err: e instanceof Error ? e.message : String(e) }));
  }

  dispose(): void {
    this.started = false;
    this.textsOn = false;
    this.stop?.();
    this.stop = null;
  }
}
