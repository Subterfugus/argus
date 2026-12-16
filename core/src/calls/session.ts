/**
 * One phone call Argus holds itself: dial → wait for an answer → short spoken conversation toward one goal
 * → hang up → outcome. Transport-agnostic: the call's audio (CallAudio), the phone line (CallLine) and the
 * speech engines (CallVoice) are injected, so tests run whole calls against a simulated far end.
 *
 * Turn-taking works on the far-end audio clock (samples received), not wall time, so it behaves the same
 * at any feed rate: VAD (Silero) marks speech; an utterance ends after `endOfTurnMs` of extra silence; the
 * other person talking over Argus for `bargeInMs` stops Argus's speech at once (barge-in). Wall-clock
 * timers cover ringing, the hard length limit, silence prompts and polling the phone.
 *
 * Nothing here records audio: speech is transcribed and dropped; only the text transcript is kept.
 */
import type { CallInfo, CallLine } from "@jarvis/protocol";
import type { Logger } from "../util/log.ts";
import {
  acknowledges,
  askedToStop,
  callSystemPrompt,
  fallbackOutcome,
  looksLikeVoicemail,
  looksUnfinished,
  looksUnreachable,
  declinesOffer,
  MAX_FOLLOW_OFFERS,
  offersFollowUp,
  incomingGreeting,
  ownerCallPrompt,
  ownerSummaryPrompt,
  parseReply,
  saysAwake,
  saysGoodbye,
  SentenceStream,
  summaryPrompt,
  transcriptForModel,
  wrapsUp,
  type ActionResult,
  type CallAction,
  type CallBrain,
  type CallBrief,
  type CallLive,
} from "./brain.ts";
import { parseYesNo } from "../autonomy.ts";
import { dtmfTones, keysAllowed } from "./dtmf.ts";
import { classifyOnHold, HoldAudio, looksLikeHold, looksLikeMenu, parseMenu, sameRecording } from "./hold.ts";

export const CALL_SR = 16000;

/** The call's audio path (the PC side of the phone call). */
export interface CallAudio {
  /** Start bridging audio. Rejects with a readable message (nothing has been dialled yet). */
  open(): Promise<void>;
  close(): Promise<void>;
  /** Set by the session: far-end audio, PCM s16 mono 16 kHz, delivered continuously (silence included). */
  onFar: (pcm: Int16Array) => void;
  /** Set by the session: the bridge went away mid-call. */
  onLost: (why: string) => void;
  /** Queue speech for the other person. */
  play(pcm: Int16Array, sampleRate: number): void;
  /** Drop queued speech now (barge-in). */
  flush(): void;
  /** Phone-menu keys out of band (Google Voice: RFC 4733). False/absent: Argus plays the tones in-band. */
  dtmf?(keys: string): Promise<boolean>;
}

/** The phone line: dial, hang up, and whether the call is still up on the phone. */
export interface CallLineControl {
  dial(): Promise<void>;
  hangup(): Promise<void>;
  status(): Promise<"active" | "idle" | "unknown">;
  /** The line says the other side picked up (Google Voice's "Elapsed time"), as of the last status(). */
  answered?(): boolean;
}

export interface CallVad {
  push(pcm: Int16Array): void;
  close(): void;
}

export interface CallVoice {
  /** Streaming VAD over the far-end audio. `at` = far-end sample index of the change. */
  createVad(onSpeech: (speech: boolean, at: number) => void): Promise<CallVad>;
  transcribe(samples: Float32Array): Promise<string>;
  /** With onPiece the audio is handed over as it streams (the result's pcm is then empty). */
  synth(text: string, isCancelled: () => boolean, onPiece?: (pcm: Int16Array, sampleRate: number) => void): Promise<{ pcm: Int16Array; sampleRate: number } | null>;
}

export interface CallTimings {
  ringTimeoutMs: number;
  endOfTurnMs: number;
  bargeInMs: number;
  silencePromptMs: number;
  voicemailSilenceMs: number;
  voicemailMaxMs: number;
  wrapUpLeadMs: number;
  statusPollMs: number;
  maxUtteranceMs: number;
  brainTimeoutMs: number;
  /** After the last words before hanging up. */
  hangupDelayMs: number;
  /** Ignore "the phone says idle" this soon after dialling (state lags). */
  idleGraceMs: number;
  /** Their words sound cut off ("Can you tell him that"): wait this long for the rest before answering. */
  unfinishedGraceMs: number;
  /** Longest a reply waits for them to finish talking (or their speech to be transcribed). */
  replyWaitMaxMs: number;
  /** Longest hanging up (and closing the call audio) may take before the call is ended anyway. */
  hangupTimeoutMs: number;
  /** Longest wait on hold for a person (Settings.calls.maxHoldMinutes). */
  maxHoldMs: number;
  /** After pressing keys or a menu, this much silence means the call went to a hold queue. */
  menuSilenceMs: number;
  /** A menu prompt lists its options with pauses: wait this long after it before choosing. */
  menuWaitMs: number;
  /** The brain hasn't said a word this long after they finished: say a short "one moment" so the line isn't dead. */
  fillerMs: number;
  /** Their voice over Argus's for this long (far-end audio) is a real interruption, not a "mm-hmm". */
  duckMaxMs: number;
  /** Paused for their voice this long (wall) without hearing words: carry on speaking. */
  duckResumeMs: number;
}

export const DEFAULT_TIMINGS: CallTimings = {
  ringTimeoutMs: 45_000,
  endOfTurnMs: 400,
  bargeInMs: 450,
  silencePromptMs: 8_000,
  voicemailSilenceMs: 1_600,
  voicemailMaxMs: 45_000,
  wrapUpLeadMs: 20_000,
  statusPollMs: 1_500,
  maxUtteranceMs: 10_000,
  brainTimeoutMs: 20_000,
  hangupDelayMs: 1_200,
  idleGraceMs: 5_000,
  unfinishedGraceMs: 1_400,
  replyWaitMaxMs: 6_000,
  hangupTimeoutMs: 10_000,
  maxHoldMs: 60 * 60_000,
  menuSilenceMs: 12_000,
  menuWaitMs: 1_500,
  fillerMs: 2_500,
  duckMaxMs: 1_400,
  duckResumeMs: 3_000,
};

/** Said while the brain is slow to answer (pre-rendered during the warm-up, so they cost nothing then). */
const FILLERS = ["One moment.", "Just a sec."];

/** What a person says to show they're listening ("mm-hmm", "yeah", "right"): not a turn of their own. */
export function isBackchannel(text: string): boolean {
  const t = text.trim().toLowerCase().replace(/[’]/g, "'").replace(/[.!,]+/g, " ").replace(/\s+/g, " ").trim();
  if (!t || /\?$/.test(text.trim()) || t.split(" ").length > 3) return false;
  return /^(?:(?:m+h?m+|m+-?hm+|mhm|uh-?huh|h?m+|uh+|um+|ah+|oh+|yeah|yep|yes|yup|right|ok(?:ay)?|sure|alright|all right|i see|got it|cool|nice|great|sounds good|wow)\s?)+$/.test(t);
}

export interface CallSessionOptions {
  info: Pick<CallInfo, "callId" | "conversationId" | "name" | "number" | "goal">;
  brief: CallBrief;
  audio: CallAudio;
  line: CallLineControl;
  voice: CallVoice;
  brain: CallBrain;
  log: Logger;
  timings?: Partial<CallTimings>;
  onUpdate?(info: CallInfo): void;
  /** Load the voice models and the brain before dialling, so the first reply isn't slow. */
  warmUp?: () => Promise<void>;
  /** Get the user's attention: a person picked up after a hold. */
  onAttention?(message: string): void;
  /** A call to the user (brief.owner): do one SNOOZE/REMIND/LIST… action; returns what happened, for the brain and
   *  the transcript. Without it, actions are ignored. `live` is this call, for an action that takes a while (LOOK,
   *  DO) or needs their spoken yes. */
  onAction?(a: CallAction, live: CallLive): Promise<ActionResult> | ActionResult;
}

/** How long a yes/no asked aloud for an action waits for an answer. */
const ASK_WAIT_MS = 45_000;

/** Last N seconds of far-end audio, addressed by absolute sample index. */
class AbsRing {
  private buf: Float32Array;
  private total = 0;
  constructor(capacity: number) {
    this.buf = new Float32Array(capacity);
  }
  push(pcm: Int16Array): void {
    const cap = this.buf.length;
    for (let i = 0; i < pcm.length; i++) this.buf[(this.total + i) % cap] = pcm[i]! / 32768;
    this.total += pcm.length;
  }
  get end(): number {
    return this.total;
  }
  slice(from: number, to: number): Float32Array {
    const cap = this.buf.length;
    const a = Math.max(from, this.total - cap, 0);
    const b = Math.min(to, this.total);
    const out = new Float32Array(Math.max(0, b - a));
    for (let i = 0; i < out.length; i++) out[i] = this.buf[(a + i) % cap]!;
    return out;
  }
}

const ms2s = (ms: number) => Math.round((ms / 1000) * CALL_SR);
const words = (t: string) => t.split(/\s+/).filter(Boolean).length;
const FILLER_RE = /^(m+h?m+|h?m+|uh+|um+|ah+|oh+|eh+|er+)[.!?,]*$/i;

export class CallSession {
  readonly info: CallInfo;
  private readonly o: CallSessionOptions;
  private readonly t: CallTimings;
  private readonly system: string;
  private readonly brief: CallBrief;
  private readonly ring = new AbsRing(CALL_SR * 30);
  private vad: CallVad | null = null;
  private phase: "preparing" | "dialing" | "connected" | "voicemail" | "ending" | "ended" = "preparing";
  private ended = false;
  private dialled = false;
  private dialledAt = 0;
  private resolveEnd!: (i: CallInfo) => void;
  private readonly done: Promise<CallInfo>;
  // far-end speech tracking (sample indices)
  private speech = false;
  private speechStartAt = 0;
  private speechEndAt = 0;
  private uttStart = -1;
  private endpointPending = false;
  private bargedSegment = -1;
  private sttChain: Promise<void> = Promise.resolve();
  // our speech
  private turnSeq = 0;
  private brainAbort: AbortController | null = null;
  private thinking = false;
  private speakingUntil = 0;
  private speakChain: Promise<void> = Promise.resolve();
  private jarvisLine: CallLine | null = null;
  // conversation state
  private notes: string[] = [];
  /** SNOOZE/REMIND/LIST/CALL/FOLLOW actions already done on this call (actionKey). */
  private actionsDone = new Set<string>();
  /** A call to the user: how often Argus has offered to check in on something later (MAX_FOLLOW_OFFERS). */
  private followOffers = 0;
  /** The last thing Argus said was such an offer; and they've said no to one (then it never offers again). */
  private offeredLast = false;
  private followDeclined = false;
  /** Lookups and things being done whose result hasn't come back yet (the line isn't dead meanwhile). */
  private pendingActions = 0;
  /** Counts model turns (respond), so a note that arrives mid-turn knows whether a later turn has read it. */
  private respondSeq = 0;
  /** A yes/no Argus asked aloud for an action: their next words answer it, without a model turn. */
  private asking: { resolve(v: boolean | null): void; tries: number; timer: NodeJS.Timeout } | null = null;
  private readonly live: CallLive = {
    up: () => !this.ended && this.phase === "connected",
    ask: (q) => this.ask(q),
    tell: (note) => this.cameBack(note, false),
    saidYes: () => {
      // What they said before the reply that carried the action (whose words may already be a line).
      const talk = this.info.lines.filter((l) => l.who !== "note");
      const last = talk[talk.length - 1];
      const them = last?.who === "them" ? last : talk[talk.length - 2];
      return them?.who === "them" && parseYesNo(them.text) === true;
    },
  };
  private outcome: string | undefined;
  private problemNote: string | undefined;
  private declined = false;
  private silences = 0;
  private vmGreetingSeen = false;
  /** When the line first said they picked up (0 = not yet). */
  private pickedUpAt = 0;
  private timers = new Set<NodeJS.Timeout>();
  private silenceTimer: NodeJS.Timeout | null = null;
  private wrapNoted = false;
  // waiting to answer them (their words may continue)
  private replyTimer: NodeJS.Timeout | null = null;
  private replyDeadline = 0;
  private sttPending = 0;
  private rethinkSegment = -1;
  /** Why Argus's voice stopped working (the call can't go on without it). */
  private voiceError: string | null = null;
  /** Waiting on hold for a person: no model turns, no silence checks, the time limit paused. */
  private hold: { since: number; heard: string[]; audio: HoldAudio; timer: NodeJS.Timeout } | null = null;
  /** An automated line (a menu or hold queue was heard): silence means waiting, not a dead line. */
  private automated = false;
  private keysPressed = 0;
  /** The call's time limit timers (paused while on hold). */
  private limitTimers: NodeJS.Timeout[] = [];
  private heldMs = 0;
  /** Pre-rendered during the warm-up: the line said before hanging up when the voice fails mid-call. */
  private sorryAudio: { pcm: Int16Array; sampleRate: number } | null = null;
  private fillerNo = 0;
  /** Audio handed to the call, per sentence, so a pause for their voice can pick up where it stopped. */
  private queued: { sentence: number; pcm: Int16Array; sampleRate: number; end: number }[] = [];
  private sentenceNo = 0;
  /** Their voice came over Argus's: playback paused until their words are heard ("mm-hmm" → carry on). */
  private ducked: { resume: { sentence: number; pcm: Int16Array; sampleRate: number }[]; timer: NodeJS.Timeout } | null = null;

  constructor(o: CallSessionOptions) {
    this.o = o;
    this.t = { ...DEFAULT_TIMINGS, ...o.timings };
    this.info = { ...o.info, state: "preparing", startedAt: Date.now(), lines: [], maxSeconds: o.brief.maxSeconds, ...(o.brief.owner?.incoming ? { incoming: true } : {}) };
    this.brief = { ...o.brief };
    this.system = this.brief.owner ? ownerCallPrompt(this.brief) : callSystemPrompt(this.brief);
    this.done = new Promise((r) => (this.resolveEnd = r));
  }

  /** Runs the call; resolves with the final CallInfo once it has ended (never rejects). */
  async run(): Promise<CallInfo> {
    const { audio, line, voice, log } = this.o;
    audio.onFar = (pcm) => this.onFar(pcm);
    audio.onLost = (why) => {
      if (this.ended) return;
      log.warn("call audio lost", { why });
      this.failNote("The PC lost the call audio");
      void this.hangupAndFinish("error");
    };
    try {
      this.vad = await voice.createVad((s, at) => this.onVad(s, at));
      await audio.open();
    } catch (e) {
      this.failNote(`Couldn't start the call audio: ${errText(e)}`);
      await this.finish("error");
      return this.done;
    }
    if (this.ended) return this.done; // stopped while preparing
    if (this.o.warmUp) {
      await this.warm();
      if (this.ended) return this.done;
      if (this.voiceError) {
        // Nobody should pick up to silence: don't dial at all.
        this.failNote(`Argus's voice isn't working, so the call wasn't placed: ${this.voiceError}`);
        await this.finish("error");
        return this.done;
      }
    }
    this.setPhase("dialing");
    try {
      await line.dial();
      this.dialled = true;
      this.dialledAt = Date.now();
    } catch (e) {
      this.failNote(this.incoming ? `Couldn't pick up: ${errText(e)}` : `The call couldn't be placed: ${errText(e)}`);
      await this.finish("error");
      return this.done;
    }
    if (this.ended) {
      // stop() raced the dial: make sure the phone hangs up.
      await line.hangup().catch(() => {});
      return this.done;
    }
    this.after(this.t.ringTimeoutMs, () => {
      if (this.phase === "dialing") void this.hangupAndFinish("no-answer");
    });
    // A call they made is up the moment Answer was pressed: don't wait for the first status poll to say hello
    // (on the first real one, 2026-11-29, that made the hello two seconds late).
    if (this.incoming && line.answered?.()) this.onPickedUp();
    this.every(this.t.statusPollMs, () => void this.poll());
    return this.done;
  }

  /**
   * Before dialling: speech-to-text, the voice and the brain all answer once, so nothing loads while
   * someone is on the line waiting.
   */
  private async warm(): Promise<void> {
    const { voice, log } = this.o;
    const t0 = Date.now();
    const timed = async (name: string, p: () => Promise<unknown>) => {
      const s = Date.now();
      try {
        await p();
        return `${name} ${Date.now() - s}ms`;
      } catch (e) {
        return `${name} failed (${errText(e)})`;
      }
    };
    const brainWarm = async () => {
      await this.o.warmUp?.();
      // Prime the call prompt (cached by the local model); stop at the first word.
      const ac = new AbortController();
      const t = setTimeout(() => ac.abort(), 30_000);
      try {
        await this.o.brain(this.system, "[Warm-up before the call starts. Reply with just: OK]", () => ac.abort(), ac.signal).catch(() => {});
      } finally {
        clearTimeout(t);
      }
    };
    const parts = await Promise.all([
      timed("stt", () => voice.transcribe(new Float32Array(CALL_SR / 2))),
      timed("tts", async () => {
        await voice.synth(`Hi, it's ${this.o.brief.assistantName || "Argus"}.`, () => false).catch((e) => {
          this.voiceError = errText(e);
          throw e;
        });
        // Ready before anyone picks up: the apology if the voice fails mid-call, and the "one moment" lines
        // (the voice caches them, so saying them later is instant).
        const sorry = await voice.synth(this.sorryLine(), () => false).catch(() => null);
        if (sorry?.pcm.length) this.sorryAudio = sorry;
        await Promise.all(FILLERS.map((f) => voice.synth(f, () => false).catch(() => null)));
      }),
      timed("brain", brainWarm),
    ]);
    log.info("call models warmed", { ms: Date.now() - t0, parts: parts.join(", ") });
  }

  /**
   * The line says they picked up. People say "Hello?" and wait, so greet them soon even if their hello
   * wasn't heard; if they're mid-sentence, hear it out but don't let a noisy line hold the turn open.
   */
  /** The user rang Argus and it picked up (brief.owner.incoming): "dialling" was pressing Answer. */
  private get incoming(): boolean {
    return !!this.brief.owner?.incoming;
  }

  private onPickedUp(): void {
    this.pickedUpAt = Date.now();
    this.o.log.info("picked up");
    // Someone who rang expects a hello as soon as the ringing stops; someone who was rung says theirs first.
    this.after(this.incoming ? 500 : 1_500, () => this.greetIfWaiting(false));
    this.after(4_000, () => this.greetIfWaiting(true));
  }

  private greetIfWaiting(force: boolean): void {
    if (this.ended || this.phase !== "dialing") return;
    if (this.uttStart >= 0 || this.speech) {
      if (force) this.finalizeUtterance(this.ring.end); // still "talking" after 4 s: take what's there
      return;
    }
    this.info.answeredAt = Date.now();
    this.addNote(this.incoming ? "You picked up their call" : "They picked up");
    this.setPhase("connected");
    this.startLimits();
    // They rang: the hello is the same every time, so it's said at once instead of waiting on a model turn.
    if (this.incoming) void this.cannedTurn(incomingGreeting(this.brief), null);
    else this.respond();
  }

  /**
   * The user, watching the call, adds something for Argus to do ("also ask about Sunday"). It stays in the
   * transcript as a note from them, so every later turn sees it; when nobody is talking, Argus brings it up now.
   */
  steer(text: string): boolean {
    const t = text.replace(/\s+/g, " ").trim().slice(0, 300);
    if (!t || this.ended || this.phase === "ending") return false;
    const user = this.brief.userName.trim() || "The user";
    this.addNote(`From ${user}: ${t}`);
    this.o.log.info("call: a note from the user", { chars: t.length });
    if (this.idle()) {
      this.notes.push(`${user} just sent you that note during the call. Bring it up now, naturally, in your own words.`);
      this.respond();
    }
    return true;
  }

  /** Connected, and nobody is talking, thinking or about to. */
  private idle(): boolean {
    return this.phase === "connected" && !this.hold && !this.thinking && !this.isSpeaking() && !this.speech && this.uttStart < 0 && this.sttPending === 0 && !this.replyTimer;
  }

  /** Run `fn` at the first quiet moment (dropped when the call ends first, or after `maxMs`). */
  private whenIdle(fn: () => void, maxMs = 30_000): void {
    const until = Date.now() + maxMs;
    const tick = (): void => {
      if (this.ended || this.phase === "ending" || this.phase === "ended") return;
      if (this.idle()) return fn();
      if (Date.now() > until) return;
      this.after(100, tick);
    };
    tick();
  }

  /**
   * A note that arrived on its own (a lookup's answer, how something went): it joins the transcript, and Argus
   * tells them at the first quiet moment, unless a reply that began after it has read it already.
   */
  private cameBack(note: string, wasPending: boolean): void {
    if (wasPending) this.pendingActions = Math.max(0, this.pendingActions - 1);
    if (this.ended || this.phase === "ending" || this.phase === "ended") return;
    const mark = this.respondSeq;
    if (note) this.addNote(note);
    this.whenIdle(() => {
      if (this.respondSeq !== mark || this.asking) return;
      this.notes.push("That last note has just come in. Tell them what it means for them now, in a sentence or two, in your own words.");
      this.respond();
    });
  }

  /** Ask them a yes/no aloud (for an action that needs their OK). null: unclear twice, no answer, or the call ended. */
  private ask(question: string): Promise<boolean | null> {
    if (this.ended || this.phase !== "connected" || this.hold || this.asking) return Promise.resolve(null);
    return new Promise((resolve) => {
      const timer = setTimeout(() => this.settleAsk(null), ASK_WAIT_MS);
      timer.unref?.();
      this.asking = { resolve, tries: 0, timer };
      this.whenIdle(() => {
        if (this.asking) void this.cannedTurn(question, null);
      }, ASK_WAIT_MS);
    });
  }

  private settleAsk(v: boolean | null): void {
    const q = this.asking;
    if (!q) return;
    this.asking = null;
    clearTimeout(q.timer);
    q.resolve(v);
  }

  /** Their words while a yes/no is waiting. True: it was the answer (or it's being asked again); no model turn. */
  private answered(said: string): boolean {
    const q = this.asking;
    if (!q) return false;
    const v = parseYesNo(said);
    if (v === null) {
      // Unclear twice: it stays unanswered (a card is still waiting on their phone or PC) and the model replies.
      if (q.tries++ >= 1) {
        this.settleAsk(null);
        return false;
      }
      void this.cannedTurn("Sorry, was that a yes or a no?", null);
      return true;
    }
    this.addNote(v ? "They said yes" : "They said no");
    this.settleAsk(v);
    // A no comes back at once as "not done", and Argus says so then.
    if (v) void this.cannedTurn("Okay, one moment.", null);
    return true;
  }

  /** End the call now (the user pressed End call, or Argus is shutting down). */
  stop(reason = "stopped"): Promise<CallInfo> {
    if (!this.ended) {
      this.turnSeq++;
      this.brainAbort?.abort();
      this.o.audio.flush();
      if (this.phase === "preparing") void this.finish(reason);
      else void this.hangupAndFinish(reason);
    }
    return this.done;
  }

  // ───────────── far-end audio ─────────────

  private onFar(pcm: Int16Array): void {
    if (this.ended) return;
    this.ring.push(pcm);
    this.vad?.push(pcm);
    this.hold?.audio.push(pcm);
    const now = this.ring.end;
    if (this.speech && this.isSpeaking() && !this.ducked && this.bargedSegment !== this.speechStartAt && now - this.speechStartAt >= ms2s(this.t.bargeInMs) && this.phase !== "ending") {
      this.bargedSegment = this.speechStartAt;
      // Pause first: a "mm-hmm" shouldn't cost them the rest of the reply. Talking on is a real interruption.
      if (this.phase === "connected" && !this.hold) this.duck();
      else this.bargeIn();
    }
    if (this.ducked && this.speech && now - this.speechStartAt >= ms2s(this.t.duckMaxMs)) this.bargeIn();
    // They kept talking while Argus was still working out its reply (nothing said yet): drop that reply and
    // answer everything they said once they finish ("Can you tell him that" … "Denver is going to be cold").
    if (
      this.speech &&
      this.thinking &&
      !this.jarvisLine &&
      !this.isSpeaking() &&
      this.phase === "connected" &&
      this.rethinkSegment !== this.speechStartAt &&
      now - this.speechStartAt >= ms2s(this.t.bargeInMs)
    ) {
      this.rethinkSegment = this.speechStartAt;
      this.o.log.info("call: they kept talking, reply held");
      this.turnSeq++;
      this.brainAbort?.abort();
      this.thinking = false;
      this.scheduleReply(0);
    }
    if (!this.speech && this.endpointPending && now - this.speechEndAt >= ms2s(this.t.endOfTurnMs)) this.finalizeUtterance(this.speechEndAt);
    else if (this.speech && this.uttStart >= 0 && now - this.uttStart >= ms2s(this.t.maxUtteranceMs)) {
      this.finalizeUtterance(now);
      this.uttStart = now;
    }
    if (this.phase === "voicemail" && this.vmGreetingSeen && !this.speech && !this.endpointPending && this.uttStart < 0 && now - this.speechEndAt >= ms2s(this.t.voicemailSilenceMs) && !this.thinking && !this.isSpeaking()) {
      this.vmGreetingSeen = false;
      this.leaveVoicemail();
    }
  }

  private onVad(speech: boolean, at: number): void {
    if (this.ended) return;
    this.speech = speech;
    if (speech) {
      this.speechStartAt = at;
      if (this.uttStart < 0) this.uttStart = Math.max(0, at - ms2s(450));
      this.endpointPending = false;
      this.clearSilenceTimer();
    } else {
      this.speechEndAt = at;
      if (this.uttStart >= 0) this.endpointPending = true;
    }
  }

  private finalizeUtterance(endAt: number): void {
    const start = this.uttStart;
    this.uttStart = -1;
    this.endpointPending = false;
    if (start < 0 || endAt - start < ms2s(200)) {
      this.unduck();
      this.rearmIfIdle();
      return;
    }
    const samples = this.ring.slice(start, endAt + ms2s(150));
    this.sttPending++;
    this.sttChain = this.sttChain.then(async () => {
      try {
        if (this.ended) return;
        let text = "";
        try {
          const t0 = Date.now();
          text = (await this.o.voice.transcribe(samples)).trim();
          this.o.log.info("call heard", { sec: +(samples.length / CALL_SR).toFixed(1), sttMs: Date.now() - t0, words: words(text) });
        } catch (e) {
          this.o.log.warn("call stt failed", { err: errText(e) });
          this.unduck();
          return;
        }
        if (!this.ended) this.onHeard(text);
      } finally {
        this.sttPending--;
        this.rearmIfIdle();
      }
    });
  }

  // ───────────── what they said ─────────────

  private onHeard(raw: string): void {
    const text = raw.replace(/\s+/g, " ").trim();
    if (this.ducked) {
      // Argus paused for their voice: a "mm-hmm" is listening (carry on); real words interrupt.
      if (!/[a-z]/i.test(text) || isBackchannel(text)) {
        this.unduck();
        return;
      }
      this.bargeIn();
    }
    if (!/[a-z]/i.test(text)) return;
    if (this.phase === "dialing") {
      // Ringback tones and line noise sometimes transcribe as a lone "mm"; a real answer has words.
      if (FILLER_RE.test(text)) return;
      this.addLine("them", text);
      this.info.answeredAt = Date.now();
      if (looksUnreachable(text)) {
        void this.hangupAndFinish("unreachable");
        return;
      }
      const automated = looksLikeMenu(text) || looksLikeHold(text);
      if (!automated && !this.incoming && looksLikeVoicemail(text) && words(text) >= 4) {
        this.enterVoicemail();
        return;
      }
      this.setPhase("connected");
      this.startLimits();
      if (automated) {
        this.onAutomated(text);
        return;
      }
      this.respond();
      return;
    }
    if (this.phase === "ending" || this.phase === "ended") {
      this.addLine("them", text);
      return;
    }
    if (this.phase === "voicemail") {
      this.addLine("them", text);
      this.vmGreetingSeen = true;
      return;
    }
    if (this.hold) {
      this.heardOnHold(text);
      return;
    }
    if (looksLikeMenu(text) || looksLikeHold(text)) {
      this.addTheirWords(text);
      this.onAutomated(text);
      return;
    }
    // "Mm-hmm" while Argus talks is listening, not a turn.
    if (this.isSpeaking() && FILLER_RE.test(text)) return;
    const said = this.addTheirWords(text);
    this.silences = 0;
    if (this.answered(said)) return;
    // A greeting that only turns out to be voicemail on its second sentence ("Hi, this is Linda… leave a message").
    const early = this.info.answeredAt !== undefined && Date.now() - this.info.answeredAt < 30_000;
    const theirLines = this.info.lines.filter((l) => l.who === "them").length;
    if (early && theirLines <= 3 && !this.automated && !this.incoming && looksLikeVoicemail(text) && words(text) >= 5) {
      this.enterVoicemail();
      return;
    }
    if (askedToStop(text)) {
      this.declined = true;
      this.notes.push("They asked to end the call. Say a brief, polite goodbye now and end.");
    }
    // Half a sentence ("Can you tell him that"): give them a moment to finish before answering.
    this.scheduleReply(!this.declined && looksUnfinished(said) ? this.t.unfinishedGraceMs : 0);
  }

  /**
   * Their words since Argus last spoke form one turn: a follow-up chunk joins the line before it (VAD splits
   * a sentence at a pause). Returns the whole turn so far.
   */
  private addTheirWords(text: string): string {
    const last = this.info.lines[this.info.lines.length - 1];
    if (last?.who === "them") {
      last.text = `${last.text} ${text}`;
      this.emit();
      return last.text;
    }
    return this.addLine("them", text).text;
  }

  /** Answer them after `delayMs`, or later if they're still talking or their words are still being transcribed. */
  private scheduleReply(delayMs: number): void {
    if (this.ended) return;
    this.clearReplyTimer();
    if (!this.replyDeadline) this.replyDeadline = Date.now() + Math.max(delayMs, this.t.replyWaitMaxMs);
    this.replyTimer = setTimeout(() => this.replyDue(), delayMs);
    this.replyTimer.unref?.();
  }

  private replyDue(): void {
    this.replyTimer = null;
    if (this.ended || this.phase !== "connected") {
      this.replyDeadline = 0;
      return;
    }
    const busy = this.speech || this.uttStart >= 0 || this.sttPending > 0;
    if (busy && Date.now() < this.replyDeadline) {
      this.replyTimer = setTimeout(() => this.replyDue(), 120);
      this.replyTimer.unref?.();
      return;
    }
    this.replyDeadline = 0;
    this.respond();
  }

  private clearReplyTimer(): void {
    if (this.replyTimer) clearTimeout(this.replyTimer);
    this.replyTimer = null;
  }

  /** Nothing pending and nobody talking (their speech came to nothing): keep the silence check running. */
  private rearmIfIdle(): void {
    if (this.ended || this.phase !== "connected" || this.thinking || this.isSpeaking() || this.replyTimer || this.silenceTimer || this.speech || this.uttStart >= 0 || this.sttPending > 0) return;
    this.armSilenceTimer(this.turnSeq);
  }

  /**
   * May the call end after this turn? Only when they've wrapped up (code, not just the prompt): never on
   * Argus's opening turn, never before they've spoken since Argus last did, and then only after their own
   * goodbye/thanks ("that's all") — or, on a call to the user, their acknowledgement ("got it", "I'm up"). Voicemail, "stop calling",
   * the time limit and the user's End call are handled elsewhere and always end.
   */
  private mayEnd(): boolean {
    if (this.declined || this.wrapNoted || this.phase === "voicemail") return true;
    const lines = this.info.lines;
    let lastJarvis = -1;
    for (let i = 0; i < lines.length; i++) if (lines[i]!.who === "jarvis") lastJarvis = i;
    if (lastJarvis < 0) return false;
    const theirs = lines
      .slice(lastJarvis + 1)
      .filter((l) => l.who === "them")
      .map((l) => l.text)
      .join(" ");
    if (!theirs) return false;
    // A call to the user ends once they've got it ("got it", "I'm up"). A call to anyone else waits for their own
    // goodbye or thanks: a plain "okay" to the errand isn't the end (in simulated calls Argus hung up on
    // messages the callee still wanted passed on).
    // A wake-up call waits for "I'm up" (or a goodbye): a sleepy "okay" isn't enough.
    if (this.brief.owner?.kind === "wake") return saysAwake(theirs);
    // They rang Argus: "okay" answers what Argus just said, it doesn't end their call. Their goodbye does.
    if (this.incoming) return wrapsUp(theirs);
    if (this.brief.owner) return acknowledges(theirs) || saysAwake(theirs);
    return wrapsUp(theirs);
  }

  private enterVoicemail(): void {
    this.turnSeq++;
    this.brainAbort?.abort();
    this.dropDuck();
    this.o.audio.flush();
    this.speakingUntil = 0;
    this.thinking = false;
    this.setPhase("voicemail");
    this.addNote("Reached voicemail");
    this.vmGreetingSeen = true;
    this.after(this.t.voicemailMaxMs, () => {
      if (this.phase === "voicemail" && !this.thinking && !this.isSpeaking()) void this.hangupAndFinish("voicemail");
    });
  }

  private leaveVoicemail(): void {
    this.notes.push(`You reached ${this.o.brief.calleeName}'s voicemail and the greeting has finished. Leave your short message now if the goal makes sense as a message, then end. Otherwise reply with only the END line.`);
    this.respond({ forceEnd: "voicemail" });
  }

  // ───────────── phone menus and hold ─────────────

  /** A menu or a hold recording was heard (it's already in the transcript). */
  private onAutomated(text: string): void {
    this.automated = true;
    this.clearSilenceTimer();
    if (looksLikeHold(text) && !looksLikeMenu(text)) {
      this.enterHold("a hold recording");
      return;
    }
    const opts = parseMenu(text);
    this.notes.push(
      `This is an automated phone menu${opts.length ? ` (options heard: ${opts.map((o) => `${o.key} = ${o.label}`).join("; ")})` : ""}. Choose with a KEYS: line, or say what it asks for.`,
    );
    // Menus list their options with pauses in between: choose once it has finished.
    this.scheduleReply(this.t.menuWaitMs);
  }

  private enterHold(why: string): void {
    if (this.hold || this.ended || this.phase === "ending") return;
    this.turnSeq++;
    this.brainAbort?.abort();
    this.dropDuck();
    this.thinking = false;
    this.clearSilenceTimer();
    this.clearReplyTimer();
    this.replyDeadline = 0;
    this.automated = true;
    for (const t of this.limitTimers) clearTimeout(t);
    this.limitTimers = [];
    const since = Date.now();
    const timer = setInterval(() => {
      if (!this.hold || this.ended) return;
      const sound = this.hold.audio.mostly();
      if (sound && sound !== this.info.holdSound) {
        this.info.holdSound = sound;
        this.emit();
      }
      if (Date.now() - this.hold.since >= this.t.maxHoldMs) {
        this.o.log.info("call: hold limit reached");
        this.addNote(`Nobody picked up after ${Math.round(this.t.maxHoldMs / 60_000)} minutes on hold`);
        void this.hangupAndFinish("hold-timeout");
      }
    }, Math.min(5_000, Math.max(50, this.t.maxHoldMs / 4)));
    timer.unref?.();
    this.timers.add(timer);
    this.hold = { since, heard: this.info.lines.filter((l) => l.who === "them").slice(-3).map((l) => l.text), audio: new HoldAudio(), timer };
    this.info.onHoldSince = since;
    this.o.log.info("call: on hold", { why });
    this.addNote("On hold, waiting for a person");
  }

  /** While on hold: a person picking up ends the wait; recordings and music don't. */
  private heardOnHold(text: string): void {
    const h = this.hold!;
    const kind = classifyOnHold(text, h.heard);
    if (kind !== "human") {
      if (!h.heard.some((x) => sameRecording(text, x))) {
        h.heard.push(text);
        if (h.heard.length > 30) h.heard.shift();
        if (kind === "recording") this.addLine("them", text);
      }
      return;
    }
    const waited = Date.now() - h.since;
    this.leaveHold();
    const mins = Math.max(1, Math.round(waited / 60_000));
    this.addLine("them", text);
    this.addNote(`A person picked up after ${mins} minute${mins === 1 ? "" : "s"} on hold`);
    this.o.log.info("call: a person picked up", { waitedS: Math.round(waited / 1000) });
    try {
      this.o.onAttention?.(`A person picked up for your call to ${this.o.brief.calleeName} after ${mins} minute${mins === 1 ? "" : "s"} on hold.`);
    } catch {}
    this.notes.push(`A person just picked up after the hold. Greet them, say you're ${this.brief.assistantName || "Argus"} calling for ${this.brief.userName || "the user"}, and carry on with the goal.`);
    this.startLimits();
    this.scheduleReply(0);
  }

  private leaveHold(): void {
    const h = this.hold;
    if (!h) return;
    clearInterval(h.timer);
    this.timers.delete(h.timer);
    this.heldMs += Date.now() - h.since;
    this.hold = null;
    this.info.onHoldSince = undefined;
    this.info.holdSound = undefined;
    this.emit();
  }

  /** Press phone-menu keys: out of band when the line can, else as tones in the call audio. */
  private async pressKeys(keys: string, seq: number): Promise<void> {
    const ok = keysAllowed(keys, this.o.brief.goal);
    if (!ok.ok) {
      this.o.log.info("call: keys refused", { len: keys.length });
      this.addNote(`Didn't press ${keys.length} keys: ${ok.why}`);
      this.notes.push(`Not pressed: ${ok.why} Choose a menu option, ask for a person, or end the call.`);
      return;
    }
    if (this.keysPressed + keys.length > 60) {
      this.addNote("Too many keys pressed on this call; not pressing more");
      return;
    }
    this.keysPressed += keys.length;
    this.automated = true;
    let outOfBand = false;
    try {
      outOfBand = (await this.o.audio.dtmf?.(keys)) === true;
    } catch (e) {
      this.o.log.warn("call: out-of-band keys failed", { err: errText(e) });
    }
    if (seq !== this.turnSeq || this.ended) return;
    if (!outOfBand) {
      const tones = dtmfTones(keys, 24000);
      this.o.audio.play(tones, 24000);
      this.speakingUntil = Math.max(Date.now(), this.speakingUntil) + (tones.length / 24000) * 1000;
    }
    this.addNote(`Pressed ${keys.split("").join(" ")}`);
    this.o.log.info("call: pressed keys", { len: keys.length, outOfBand });
  }

  // ───────────── what Argus says ─────────────

  private respond(opts: { forceEnd?: string; retried?: boolean } = {}): void {
    if (this.ended || this.phase === "ending") return;
    const seq = ++this.turnSeq;
    this.respondSeq++;
    this.brainAbort?.abort();
    this.dropDuck();
    this.clearSilenceTimer();
    this.clearReplyTimer();
    this.replyDeadline = 0;
    const mayEnd = !!opts.forceEnd || this.mayEnd();
    /** Goodbyes (and anything after them) wait for the whole reply when the call may not end yet. */
    const held: string[] = [];
    let spoke = false;
    const ac = new AbortController();
    this.brainAbort = ac;
    this.thinking = true;
    this.jarvisLine = null;
    // The owner's rule: not "want me to remind you…" over and over on one call.
    if (this.offeredLast) {
      this.offeredLast = false;
      const lines = this.info.lines;
      const from = lines.findLastIndex((l) => l.who === "jarvis");
      if (declinesOffer(lines.slice(from + 1).filter((l) => l.who === "them").map((l) => l.text).join(" "))) this.followDeclined = true;
    }
    if (this.followDeclined) this.notes.push("They said no to a check-in: don't offer check-ins or reminders again on this call. If they ask for one themselves, do it.");
    else if (this.followOffers >= MAX_FOLLOW_OFFERS) this.notes.push("You've already offered to check in on things on this call: don't offer that again. If they ask for one themselves, do it.");
    const prompt = transcriptForModel(this.info.lines, this.notes);
    this.notes = [];
    const stream = new SentenceStream();
    let full = "";
    const timer = setTimeout(() => ac.abort(), this.t.brainTimeoutMs);
    let first = true;
    const say = (sentence: string) => {
      if (!mayEnd && (held.length || saysGoodbye(sentence))) {
        held.push(sentence);
        return;
      }
      spoke = true;
      // The first words of a reply decide how quick Argus feels: speak a leading clause ("Hi Mom,") on its own.
      const parts = first ? splitLead(sentence) : [sentence];
      first = false;
      for (const p of parts) this.speak(p, seq);
    };
    const asked = Date.now();
    // A slow brain leaves dead air: after a moment, a short "one moment" (not on the greeting, a voicemail or a goodbye).
    const filler =
      !opts.forceEnd && this.phase === "connected" && this.info.lines.some((l) => l.who === "jarvis")
        ? setTimeout(() => {
            if (seq !== this.turnSeq || this.ended || full || this.isSpeaking() || this.speech || this.hold || this.phase !== "connected") return;
            this.o.log.info("call brain slow: filler");
            this.speak(FILLERS[this.fillerNo++ % FILLERS.length]!, seq);
          }, this.t.fillerMs)
        : null;
    filler?.unref?.();
    const onDelta = (d: string) => {
      if (seq !== this.turnSeq) return;
      if (filler) clearTimeout(filler);
      if (!full) this.o.log.info("call brain first words", { ms: Date.now() - asked });
      full += d;
      for (const s of stream.push(d)) say(s);
    };
    void this.o
      .brain(this.system, prompt, onDelta, ac.signal)
      .then(
        (text) => ({ text: text || full, err: null as unknown }),
        (err) => ({ text: full, err }),
      )
      .then(async ({ text, err }) => {
        clearTimeout(timer);
        if (filler) clearTimeout(filler);
        if (seq !== this.turnSeq || this.ended) return;
        if (err && !full) {
          this.o.log.warn("call brain failed", { err: errText(err) });
          this.thinking = false;
          this.failNote("Argus couldn't think of a reply in time");
          const userName = this.o.brief.userName || "they";
          this.speak(`Sorry, I'm having trouble on my end. I'll let ${userName === "they" ? "them" : userName} know. Bye for now.`, seq);
          await this.speechDone(seq);
          if (seq === this.turnSeq) await this.hangupAndFinish("error");
          return;
        }
        for (const s of stream.finish()) say(s);
        const r = parseReply(text || full);
        this.thinking = false;
        const acted = r.actions?.length ? await this.runActions(r.actions) : { n: 0, snoozed: false, pending: 0 };
        if (this.o.brief.owner?.canFollow && offersFollowUp(r.say)) {
          this.followOffers++;
          this.offeredLast = true;
        }
        if (seq !== this.turnSeq || this.ended) return;
        if ((r.keys || r.hold) && !opts.forceEnd && !r.end) {
          await this.speechDone(seq);
          if (seq !== this.turnSeq || this.ended) return;
          if (r.keys) await this.pressKeys(r.keys, seq);
          if (seq !== this.turnSeq || this.ended) return;
          if (r.hold) this.enterHold("the brain said to wait");
          else this.armSilenceTimer(seq);
          return;
        }
        // A call-back that was just set up ends the call when the reply says goodbye.
        const end = !!opts.forceEnd || this.declined || ((mayEnd || acted.snoozed) && (r.end || saysGoodbye(r.say)));
        if (end) {
          if (r.outcome) this.outcome = r.outcome;
          for (const h of held) this.speak(h, seq);
          if (held.length) spoke = true;
        } else if (r.end || held.length) {
          this.o.log.info("call: ending too early, kept listening", { modelEnd: r.end, droppedGoodbye: held.length > 0 });
        }
        await this.speechDone(seq);
        if (seq !== this.turnSeq || this.ended) return;
        if (end) {
          // Argus's goodbye is said out loud: if the last words didn't sign off, add one first.
          if (this.phase !== "voicemail" && spoke && !saysGoodbye(r.say)) {
            this.speak("Bye for now!", seq);
            await this.speechDone(seq);
            if (seq !== this.turnSeq || this.ended) return;
          }
          // A moment for the goodbye to reach them before the line drops.
          await sleep(this.t.hangupDelayMs);
          if (seq !== this.turnSeq || this.ended) return;
          await this.hangupAndFinish(opts.forceEnd ?? (this.declined ? "declined" : this.wrapNoted ? "time-limit" : "done"));
          return;
        }
        if (!spoke && acted.pending) {
          // Only a LOOK or DO line: something to fill the wait, and the result brings the next turn.
          this.speak("One moment.", seq);
          await this.speechDone(seq);
          if (seq !== this.turnSeq || this.ended) return;
        } else if (!spoke && !opts.retried) {
          // The whole reply was a goodbye they hadn't earned (or only actions): ask again for an actual answer.
          if (!acted.n) this.notes.push(`Don't end the call yet: ${this.brief.calleeName} hasn't wrapped up. Reply to what they just said and keep the conversation going.`);
          this.respond({ retried: true });
          return;
        }
        this.armSilenceTimer(seq);
      });
  }

  /** A call to the user: its SNOOZE/REMIND/LIST… lines, each noted in the transcript and told to the brain. */
  private async runActions(actions: CallAction[]): Promise<{ n: number; snoozed: boolean; pending: number }> {
    const out = { n: 0, snoozed: false, pending: 0 };
    if (!this.o.onAction) return out;
    for (const a of actions.slice(0, 5)) {
      // The same action twice on one call (the model repeating itself) is done once.
      const key = actionKey(a);
      if (this.actionsDone.has(key)) {
        this.o.log.info("call: repeated action skipped", { kind: a.kind });
        continue;
      }
      let r: ActionResult;
      try {
        r = await this.o.onAction(a, this.live);
      } catch (e) {
        r = { note: `Couldn't do that: ${errText(e)}`, ok: false };
      }
      this.o.log.info("call: action", { kind: a.kind, ok: r.ok, ...(r.later ? { waiting: true } : {}) });
      if (r.ok) this.actionsDone.add(key);
      out.n++;
      if (r.later) {
        // A lookup, or something being done: the call goes on, and how it went arrives as its own note.
        if (r.note) this.addNote(r.note);
        this.pendingActions++;
        out.pending++;
        void r.later
          .then(
            (x) => x,
            (e) => ({ note: `Couldn't do that: ${errText(e)}`, ok: false }),
          )
          .then((x) => this.cameBack(x.note, true));
        continue;
      }
      // In the transcript the model reads every turn, so it knows what has already happened on this call.
      this.addNote(`${r.ok ? "Done" : "Not done"}: ${r.note}`);
      if ((a.kind === "snooze" || r.end) && r.ok) out.snoozed = true;
    }
    return out;
  }

  private speak(sentence: string, seq: number): void {
    const text = sentence.trim();
    if (!text) return;
    this.speakChain = this.speakChain.then(async () => {
      if (seq !== this.turnSeq || this.ended) return;
      // Don't start talking over them: give a half-finished sentence of theirs a moment.
      if (!this.jarvisLine) await this.waitQuiet(1500, seq);
      if (seq !== this.turnSeq || this.ended) return;
      const stale = () => seq !== this.turnSeq || this.ended;
      let played = 0;
      const sentence = ++this.sentenceNo;
      // Audio plays as it streams in, so they hear the start of the sentence while the rest is made.
      const play = (pcm: Int16Array, sampleRate: number) => {
        if (stale() || !pcm.length) return;
        played += pcm.length;
        // Paused for their voice: kept for when Argus carries on.
        if (this.ducked) this.ducked.resume.push({ sentence, pcm, sampleRate });
        else this.playPcm(pcm, sampleRate, sentence);
      };
      try {
        const audio = await this.o.voice.synth(text, stale, play);
        if (audio) play(audio.pcm, audio.sampleRate);
      } catch (e) {
        this.o.log.warn("call tts failed", { err: errText(e) });
        if (!stale()) this.voiceFailed(errText(e));
        return;
      }
      if (!played || stale()) return;
      if (!this.jarvisLine) {
        this.jarvisLine = this.addLine("jarvis", text);
      } else {
        this.jarvisLine.text = `${this.jarvisLine.text} ${text}`;
        this.emit();
      }
    });
  }

  /**
   * The voice can't speak (monthly cap reached, key rejected, no network). Without it the other person
   * only hears dead air, so hang up now and say why, rather than waiting out the silence checks.
   */
  private voiceFailed(why: string): void {
    if (this.ended || this.voiceError) return;
    this.voiceError = why;
    this.turnSeq++;
    this.brainAbort?.abort();
    this.thinking = false;
    this.dropDuck();
    this.clearSilenceTimer();
    this.clearReplyTimer();
    this.failNote(`Argus's voice stopped working: ${why}`);
    void (async () => {
      // The apology made during the warm-up, so they hear why the line goes quiet instead of a hang-up mid-sentence.
      const sorry = this.sorryAudio;
      if (sorry && this.phase === "connected" && this.dialled) {
        this.o.audio.flush();
        this.o.audio.play(sorry.pcm, sorry.sampleRate);
        this.addLine("jarvis", this.sorryLine());
        const ms = (sorry.pcm.length / sorry.sampleRate) * 1000;
        this.speakingUntil = Date.now() + ms;
        await sleep(ms + this.t.hangupDelayMs);
      }
      await this.hangupAndFinish("error");
    })();
  }

  /** What Argus says before hanging up when its voice stops working mid-call. */
  private sorryLine(): string {
    const user = this.brief.userName.trim();
    if (this.brief.owner) return "Sorry, I'm having a technical problem on my end, so I have to hang up. Bye for now.";
    return `Sorry, I'm having a technical problem on my end, so I have to hang up. I'll let ${user || "them"} know. Bye for now.`;
  }

  /** Resolves when everything queued for this turn has been played (or the turn was superseded). */
  private async speechDone(seq: number): Promise<void> {
    await this.speakChain;
    while (seq === this.turnSeq && !this.ended && this.isSpeaking()) await sleep(Math.min(200, Math.max(20, this.speakingUntil - Date.now())));
  }

  /** Argus has the floor: audio is playing, or paused for a moment while they make a sound. */
  private isSpeaking(): boolean {
    return !!this.ducked || Date.now() < this.speakingUntil;
  }

  private playPcm(pcm: Int16Array, sampleRate: number, sentence: number): void {
    const now = Date.now();
    const end = Math.max(now, this.speakingUntil) + (pcm.length / sampleRate) * 1000;
    this.o.audio.play(pcm, sampleRate);
    this.speakingUntil = end;
    this.queued = this.queued.filter((q) => q.end > now - 20_000);
    this.queued.push({ sentence, pcm, sampleRate, end });
  }

  /**
   * Their voice over Argus's: stop the audio now but keep it, and decide once their words are heard. A
   * "mm-hmm" or "yeah" carries on from the start of the sentence they talked over; anything else is a barge-in.
   */
  private duck(): void {
    if (this.ducked) return;
    const now = Date.now();
    const cur = this.queued.find((q) => q.end > now)?.sentence;
    const resume = cur === undefined ? [] : this.queued.filter((q) => q.sentence >= cur).map(({ sentence, pcm, sampleRate }) => ({ sentence, pcm, sampleRate }));
    this.o.log.info("call: paused for their voice");
    this.o.audio.flush();
    this.speakingUntil = 0;
    this.queued = [];
    const timer = setTimeout(() => this.duckTimeout(), this.t.duckResumeMs);
    timer.unref?.();
    this.ducked = { resume, timer };
  }

  private duckTimeout(): void {
    const d = this.ducked;
    if (!d || this.ended) return;
    // Still talking or being transcribed: wait for their words.
    if (this.speech || this.uttStart >= 0 || this.sttPending > 0) {
      d.timer = setTimeout(() => this.duckTimeout(), 250);
      d.timer.unref?.();
      return;
    }
    this.unduck();
  }

  /** It was only a "mm-hmm": carry on where Argus was. */
  private unduck(): void {
    const d = this.ducked;
    if (!d) return;
    clearTimeout(d.timer);
    this.ducked = null;
    if (this.ended) return;
    this.o.log.info("call: carried on after a backchannel");
    for (const q of d.resume) this.playPcm(q.pcm, q.sampleRate, q.sentence);
  }

  /** Forget a pause (a real interruption, a new turn, the call ending). */
  private dropDuck(): void {
    if (!this.ducked) return;
    clearTimeout(this.ducked.timer);
    this.ducked = null;
  }

  private async waitQuiet(maxMs: number, seq: number): Promise<void> {
    const until = Date.now() + maxMs;
    while (this.speech && Date.now() < until && seq === this.turnSeq && !this.ended) await sleep(50);
  }

  private bargeIn(): void {
    this.o.log.info("call barge-in");
    this.turnSeq++;
    this.brainAbort?.abort();
    this.thinking = false;
    this.dropDuck();
    this.o.audio.flush();
    this.speakingUntil = 0;
    this.queued = [];
    if (this.jarvisLine) {
      this.jarvisLine.text = `${this.jarvisLine.text} —`;
      this.emit();
    }
    this.jarvisLine = null;
  }

  private armSilenceTimer(seq: number): void {
    this.clearSilenceTimer();
    if (this.hold) return;
    this.silenceTimer = setTimeout(() => {
      this.silenceTimer = null;
      if (seq !== this.turnSeq || this.ended || this.speech || this.uttStart >= 0 || this.sttPending > 0 || this.replyTimer || this.phase !== "connected" || this.hold) return;
      // Argus is the one they're waiting for (a lookup, something being done): the quiet isn't a dead line.
      if (this.pendingActions > 0) return this.armSilenceTimer(seq);
      // A phone menu that went quiet after a choice: the call is waiting in a queue.
      if (this.automated) {
        this.enterHold("silence after the menu");
        return;
      }
      this.silences++;
      // A dead line still ends: one check-in, then a goodbye.
      if (this.silences === 1) void this.cannedTurn("Are you still there?", null);
      else void this.cannedTurn("I'll let you go for now. Bye!", "no-response");
    }, this.automated ? this.t.menuSilenceMs : this.t.silencePromptMs);
    this.silenceTimer.unref?.();
  }

  /** Fixed words from Argus (no model), then keep listening — or hang up with `endReason`. */
  private async cannedTurn(text: string, endReason: string | null): Promise<void> {
    if (this.ended || this.phase === "ending") return;
    const seq = ++this.turnSeq;
    this.brainAbort?.abort();
    this.thinking = false;
    this.dropDuck();
    this.jarvisLine = null;
    this.speak(text, seq);
    await this.speechDone(seq);
    if (seq !== this.turnSeq || this.ended) return;
    if (endReason) {
      await sleep(this.t.hangupDelayMs);
      if (seq !== this.turnSeq || this.ended) return;
      await this.hangupAndFinish(endReason);
      return;
    }
    this.armSilenceTimer(seq);
  }

  private clearSilenceTimer(): void {
    if (this.silenceTimer) clearTimeout(this.silenceTimer);
    this.silenceTimer = null;
  }

  // ───────────── limits, polling, ending ─────────────

  /** The time limit counts talking time: a wait on hold doesn't use it up (it restarts after the hold). */
  private startLimits(): void {
    for (const t of this.limitTimers) clearTimeout(t);
    this.limitTimers = [];
    const max = this.o.brief.maxSeconds * 1000;
    this.limitTimers.push(this.after(Math.max(0, max - this.t.wrapUpLeadMs), () => {
      if (this.phase !== "connected" || this.wrapNoted) return;
      this.wrapNoted = true;
      this.notes.push("Time is nearly up. Wrap up now in one short sentence and end.");
      if (!this.thinking && !this.isSpeaking() && !this.speech && this.uttStart < 0) this.respond();
    }));
    this.limitTimers.push(this.after(max, () => void this.timeLimit()));
  }

  private async timeLimit(): Promise<void> {
    if (this.ended || this.phase === "ending" || this.hold) return;
    // Let the current sentence finish (a few seconds at most), then hang up.
    const until = Date.now() + 6000;
    while (this.isSpeaking() && Date.now() < until && !this.ended) await sleep(100);
    if (this.ended || this.closing()) return;
    const lastJarvis = [...this.info.lines].reverse().find((l) => l.who === "jarvis");
    if (this.phase === "connected" && !(lastJarvis && saysGoodbye(lastJarvis.text))) {
      const seq = ++this.turnSeq;
      this.brainAbort?.abort();
      this.dropDuck();
      this.thinking = false;
      this.jarvisLine = null;
      this.clearReplyTimer();
      this.clearSilenceTimer();
      this.speak("Sorry, I have to go now. Bye for now!", seq);
      await Promise.race([this.speechDone(seq), sleep(6000)]);
      await sleep(this.t.hangupDelayMs);
    }
    if (!this.ended) await this.hangupAndFinish("time-limit");
  }

  /** Read fresh (TypeScript narrows `phase` across awaits). */
  private closing(): boolean {
    return this.phase === "ending";
  }

  private async poll(): Promise<void> {
    if (this.ended || !this.dialled) return;
    const st = await this.o.line.status().catch(() => "unknown" as const);
    if (this.ended) return;
    if (st !== "idle") {
      if (!this.pickedUpAt && this.phase === "dialing" && this.o.line.answered?.()) this.onPickedUp();
      return;
    }
    if (Date.now() - this.dialledAt < this.t.idleGraceMs) return;
    if (this.phase === "ending") return; // our own hang-up; hangupAndFinish finishes it
    this.o.log.info("call ended on the phone");
    // They may have said something just before hanging up: hear it out first (it decides "hung up" vs "no answer").
    if (this.uttStart >= 0) this.finalizeUtterance(this.speech ? this.ring.end : Math.max(this.speechEndAt, this.uttStart));
    await this.sttChain;
    if (this.ended) return;
    await this.finish(this.phase === "dialing" ? "no-answer" : this.closing() ? "done" : "hung-up");
  }

  private async hangupAndFinish(reason: string): Promise<void> {
    if (this.ended || this.phase === "ending") return;
    this.setPhase("ending");
    this.turnSeq++;
    this.brainAbort?.abort();
    this.dropDuck();
    this.o.audio.flush();
    if (this.dialled) {
      try {
        // A stuck phone or browser must not keep the call open forever (and block every later call).
        await withTimeout(this.o.line.hangup(), this.t.hangupTimeoutMs, "hanging up took too long");
      } catch (e) {
        this.failNote(`Couldn't hang up from the PC (${errText(e)}). End the call on the phone.`);
      }
    }
    await this.finish(reason);
  }

  private async finish(reason: string): Promise<void> {
    if (this.ended) return;
    if (this.hold) this.leaveHold();
    this.ended = true;
    this.phase = "ended";
    this.settleAsk(null);
    this.dropDuck();
    this.clearSilenceTimer();
    this.clearReplyTimer();
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.brainAbort?.abort();
    try {
      this.vad?.close();
    } catch {}
    await withTimeout(this.o.audio.close(), this.t.hangupTimeoutMs, "closing the call audio took too long").catch((e) => this.o.log.warn("call audio didn't close", { err: errText(e) }));
    this.info.state = "ended";
    this.info.endedAt = Date.now();
    this.info.endReason = reason;
    // The user hanging up is the outcome; otherwise the model's own END line, or a short summary of the transcript.
    // A conversation: the summary (it sees the whole call and keeps who told whom what straight). Voicemail:
    // the model's own END line says what message it left.
    // A line that went quiet after a word or two: the plain fallback says it better than a summary of nothing.
    let outcome: string | undefined = reason === "voicemail" ? this.outcome : undefined;
    const theirLines = this.info.lines.filter((l) => l.who === "them").length;
    const quietLine = reason === "no-response" && theirLines <= 1;
    if (!outcome && !quietLine && reason !== "stopped" && reason !== "unreachable" && theirLines > 0) outcome = await withTimeout(this.summarize(), 20_000, "summary took too long").catch(() => undefined);
    if (!outcome && quietLine) outcome = fallbackOutcome(reason, this.o.brief.calleeName, this.info.lines);
    if (!outcome && reason !== "stopped") outcome = this.outcome;
    if (this.voiceError) {
      const said = outcome ? ` Before that: ${outcome}` : "";
      outcome = this.dialled
        ? `I had to hang up because my voice stopped working (${this.voiceError}).${said}`
        : `I didn't place the call because my voice isn't working (${this.voiceError}).`;
    }
    this.info.outcome = outcome || fallbackOutcome(reason, this.o.brief.calleeName, this.info.lines);
    this.emit();
    this.resolveEnd(this.info);
  }

  private async summarize(): Promise<string | undefined> {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 15_000);
    try {
      const me = this.brief.assistantName.trim() || "Argus";
      const transcript = this.info.lines.map((l) => (l.who === "jarvis" ? `${me}: ${l.text}` : l.who === "them" ? `Them: ${l.text}` : `[${l.text}]`)).join("\n");
      const text = await this.o.brain(this.brief.owner ? ownerSummaryPrompt(this.brief) : summaryPrompt(this.brief), transcript, () => {}, ac.signal);
      const s = parseReply(text).say.trim();
      return s ? s.slice(0, 400) : undefined;
    } finally {
      clearTimeout(timer);
    }
  }

  // ───────────── helpers ─────────────

  private setPhase(p: CallSession["phase"]): void {
    this.phase = p;
    if (p !== "ended") this.info.state = p;
    this.emit();
  }

  private addLine(who: CallLine["who"], text: string): CallLine {
    const l: CallLine = { who, text, at: Date.now() };
    this.info.lines.push(l);
    this.emit();
    return l;
  }

  private addNote(text: string): void {
    this.addLine("note", text);
  }

  /** A note that says what went wrong: also kept as the call's problem (for the log's "call over" line). */
  private failNote(text: string): void {
    this.problemNote = text;
    this.addNote(text);
  }

  /**
   * What went wrong on this call, in Argus's own words (couldn't start the audio, couldn't pick up, the voice
   * stopped…), or undefined. Unlike the outcome, never the model's summary of what was said.
   */
  get problem(): string | undefined {
    return this.problemNote;
  }

  private emit(): void {
    try {
      this.o.onUpdate?.({ ...this.info, lines: this.info.lines.map((l) => ({ ...l })) });
    } catch {}
  }

  private after(ms: number, fn: () => void): NodeJS.Timeout {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    t.unref?.();
    this.timers.add(t);
    return t;
  }

  private every(ms: number, fn: () => void): void {
    const tick = () => {
      if (this.ended) return;
      fn();
      this.after(ms, tick);
    };
    this.after(ms, tick);
  }
}

/** "Hi Mom, it's Argus calling for Casey." → ["Hi Mom,", "it's Argus calling for Casey."] (long sentences only). */
export function splitLead(sentence: string): string[] {
  const m = sentence.match(/^(\S+(?:\s+\S+){0,4}?,)\s+(\S[\s\S]*)$/);
  if (!m || words(sentence) < 7 || words(m[2]!) < 3) return [sentence];
  return [m[1]!, m[2]!];
}

function withTimeout<T>(p: Promise<T>, ms: number, why: string): Promise<T> {
  let t: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    t = setTimeout(() => reject(new Error(why)), ms);
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** Same action, same key: "snooze", "remind|5pm|dry cleaning", "list|shopping|milk" (case and spaces ignored). */
function actionKey(a: CallAction): string {
  const n = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
  switch (a.kind) {
    case "snooze":
      return "snooze";
    case "remind":
      return `remind|${n(a.when)}|${n(a.text)}`;
    case "call":
      return `call|${n(a.when)}|${n(a.purpose)}`;
    case "follow":
      // The same thing with another wording of the time is still the same follow-up.
      return `follow|${n(a.text)}`;
    case "look":
      return `look|${n(a.ask)}`;
    case "do":
      return `do|${n(a.ask)}`;
    default:
      return `list|${n(a.list)}|${n(a.item)}`;
  }
}

function errText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
