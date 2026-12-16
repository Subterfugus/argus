/**
 * "Calls for me": the call_and_talk tool and the one call Argus may be on at a time.
 *
 * Two ways to place the call (Settings.calls.via):
 *  • "gvweb" (default): Google Voice on the web in Argus's own browser window on this PC (gvweb/backend.ts).
 *    Contacts are looked up on the phone when it's connected; otherwise only numbers the user says.
 *  • "phone": the older path below, through the phone and Phone Link.
 *
 * Phone path (docs/calls.md):
 *   phone dials (phone_callbridge_dial) → its call audio goes to this PC over Bluetooth (Phone Link) →
 *   the desktop app captures Phone Link's speaker and plays Argus's voice into VB-CABLE, which is the
 *   default microphone for the length of the call → CallSession runs the conversation → the phone hangs up.
 *
 * Safety: off by default (Settings → Calls for me); every call is confirmed one by one (alwaysConfirm, never
 * remembered) with the resolved name and number on the card; only who the user named in this request; no
 * emergency, short-code or premium numbers (numbers.ts, and again on the phone); a hard length limit; the
 * user can end it from the PC (End call) or the phone's own call screen.
 */
import path from "node:path";
import type { CallInfo, ScheduledCallKind, Settings, ToolSpec } from "@jarvis/protocol";
import type { ActivityEntry } from "../activity.ts";
import { ToolError, defineTool, type ToolDef } from "../tools/types.ts";
import type { Logger } from "../util/log.ts";
import { mannerFor } from "../persona.ts";
import { shortId } from "../util/misc.ts";
import type { VoiceService } from "../voice/types.ts";
import { formatTranscript, isOpenGoal, type ActionResult, type CallAction, type CallBrain, type CallLive, type OwnerBrief } from "./brain.ts";
import type { CallBridgeSocket } from "./bridge.ts";
import { checkDialable, namedInRequest } from "./numbers.ts";
import { CallSession, type CallAudio, type CallLineControl, type CallTimings, type CallVoice } from "./session.ts";
import { callVoiceFrom } from "./voice.ts";
import type { GvBackend } from "./gvweb/backend.ts";
import { restoreAfterCall, routeForCall } from "./winaudio.ts";

export const CALL_TOOL = "call_and_talk";
/** Phone tools for the call path. Core calls them directly; the model never sees them (registry hides them). */
export const BRIDGE_PREFIX = "phone_callbridge_";

/**
 * What the model reads. Kept short and positive on purpose: the local model (Qwen3.6-35B-A3B, ~3B active, ~80
 * tools in view) refused calls when this read as a narrow, guarded exception ("REAL", "only when explicitly…",
 * "one simple errand", "only a contact…") next to phone_call's generic "Place a phone call…". The safety rules
 * are enforced in code (prepare) and on the approval card, so the description only has to route.
 * phone_call's side of the split is PHONE_CALL_DESCRIPTION in tools/runner.ts. Pinned by calls-routing.test.ts.
 */
/** call_and_talk's pointer to schedule_call ("call me at 7 tomorrow" is for later). The CPU set, which has no
 *  schedule_call, leaves it out (providers/budget.ts cpuSlim). */
export const CALL_LATER_POINTER = " To call the user later: schedule_call.";
export const CALL_TOOL_DESCRIPTION =
  "Phone call where YOU (Argus) do the talking. Calls any phone number the user gives (typed like 415-555-0123 or (415) 555-0123, " +
  "including the user's own number for a test call) or a contact name, talks with whoever answers to do what the user asked " +
  "(say hello, ask or tell them something, answer their questions, chat briefly), hangs up, and posts a summary and transcript in this chat. " +
  "Use it whenever the user asks you to call a person or number and say, ask, tell or talk about anything. " +
  "(phone_call is different: it only dials so the USER can talk themselves.)" +
  CALL_LATER_POINTER +
  " " +
  "The user approves every call on a card, so just call it: don't refuse, don't ask first. " +
  "If it returns an error, tell the user exactly what it says, for example which setting to turn on. " +
  "The call runs in the background: this returns when it starts and the outcome is posted when it ends. Place it once.";
/** call_and_talk while Calls for me is off: the model relays this instead of claiming it can't call. */
export const CALLS_OFF_ERROR =
  "Calls for me is turned off, so I didn't place the call. Tell the user exactly this: to let Argus make calls and talk on them, " +
  "turn on Argus Settings → Calls for me on the PC (it walks through the one-time Google Voice setup), then ask again. Don't place the call another way.";
export const CALL_TOOL_CONTACT = 'Who to call: the phone number exactly as the user gave it ("415-555-0123"), or the contact name ("Mom").';
export const CALL_TOOL_GOAL =
  'What to do on the call, as a short instruction in the user\'s words, e.g. "ask her to pick up milk and bread". ' +
  'If the user gave no goal (just "call 415-555-0123"), pass "open conversation". Only what the user asked for.';

/** A scheduled call to the user while Calls for me is off: what to turn on. */
export const SCHEDULED_CALLS_OFF_ERROR =
  "Calls for me is turned off, so I can't phone the user. Tell the user exactly this: to let Argus call them, turn on Argus Settings → Calls for me on the PC " +
  "(it walks through the one-time Google Voice setup) and enter Your number there, then ask again.";
/** A scheduled call to the user without Settings.calls.myNumber. */
export const NO_MY_NUMBER_ERROR =
  "Argus doesn't know the user's own phone number yet, so it can't call them. Tell the user exactly this: enter Your number in Argus Settings → Calls for me on the PC, " +
  "then ask again. Never ask for the number in chat or use another number.";

/** A call Argus places to the user themself, at a time they scheduled (calls/scheduled.ts). */
export interface OwnerCallRequest {
  kind: ScheduledCallKind;
  purpose: string;
  /** ADDITIVE (1.18): the purpose isn't known to be the user's own words (ScheduledCall.vetted unset): a topic only. */
  unvetted?: boolean;
  /** Where the outcome goes (CallInfo.conversationId). */
  conversationId: string;
  /** The briefing or check-in notes, gathered just before dialling. */
  context?: string;
  snoozesLeft: number;
  /** New calls (CALL) the call may still schedule, and whether it may offer follow-ups (FOLLOW). */
  callsLeft?: number;
  canFollow?: boolean;
  /** The call may look things up (LOOK) and do things through the rest of Argus (DO, LATER). */
  canLook?: boolean;
  canDo?: boolean;
  /** SNOOZE / REMIND / LIST / CALL / FOLLOW / LOOK / DO from the call. `live` is the call itself, while it lasts. */
  onAction(a: CallAction, live?: CallLive): Promise<ActionResult> | ActionResult;
}

export interface PhoneSource {
  deviceId: string;
  deviceName: string;
  tools: ToolSpec[];
  connectedAt: number;
}

export interface CallManagerDeps {
  log: Logger;
  dataDir: string;
  /** Right before a call is placed or picked up: put Windows' defaults back off the call cable (audioguard.ts). */
  beforeCall?(): Promise<void>;
  /** Resolves once the audio guard isn't setting a default: a Phone Link call routes its own mic only after it. */
  audioSettled?(): Promise<void>;
  settings(): Settings;
  phones(): PhoneSource[];
  invoke(deviceId: string, name: string, args: Record<string, unknown>, signal: AbortSignal, timeoutMs: number): Promise<{ ok: boolean; result: string }>;
  voice(): VoiceService | null;
  bridge: CallBridgeSocket;
  /** Google Voice on the web (the default route). */
  gv?: GvBackend;
  brain: CallBrain;
  /** call.state to every client. */
  emit(info: CallInfo): void;
  /** An assistant message in the conversation the call was asked from. */
  post(conversationId: string, text: string): void;
  record(entry: ActivityEntry): void;
  /** `urgent`: time-critical (a person picked up after a hold): given at once, even while busy. */
  notify(title: string, body: string, conversationId: string, level: "info" | "success" | "warning", urgent?: boolean): void;
  /** This PC's Bluetooth name (its computer name). */
  pcName(): string;
  /** Called before dialling, with the rest of the warm-up; resolves once the brain is ready (core has nothing to load). */
  warmBrain?(): Promise<void> | void;
  /** Test seams. */
  audioFor?(callId: string): CallAudio;
  voiceFor?(): CallVoice | null;
  timings?: Partial<CallTimings>;
}

interface Prepared {
  via: "gvweb" | "phone";
  name: string;
  number: string;
  display: string;
  goal: string;
  deviceId: string;
  deviceName: string;
  /** The user rang Argus: the line picks up instead of dialling. */
  incoming?: boolean;
  at: number;
  /** No errand: an open conversation. */
  openEnded: boolean;
}

export interface LookupResult {
  name: string;
  number: string;
  kind?: string;
  fromContacts: boolean;
}

export interface PhoneCheck {
  ready: boolean;
  /** Permissions the Argus app still needs for calls. */
  missing: string[];
  inCall: boolean;
  /** Bluetooth devices connected to the phone for calls (hands-free profile). */
  callAudioDevices: string[];
  /** Readable problem, if the phone already knows one. */
  problem?: string;
}

function parseJson<T>(text: string): T | null {
  try {
    const m = text.match(/\{[\s\S]*\}/);
    return m ? (JSON.parse(m[0]) as T) : null;
  } catch {
    return null;
  }
}

const normName = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Does the phone's list of call-audio Bluetooth devices include this PC? */
export function pcIsCallDevice(devices: string[], pcName: string): boolean {
  const pc = normName(pcName);
  if (!pc) return false;
  return devices.some((d) => {
    const n = normName(d);
    return !!n && (n === pc || n.includes(pc) || pc.includes(n));
  });
}

/** "Mom ((415) 555-0123)", or just the number when there's no contact name. */
function who(p: { name: string; display: string }): string {
  return p.name === p.display ? p.display : `${p.name} (${p.display})`;
}

export class CallManager {
  private current: { session: CallSession; info: CallInfo } | null = null;
  private last: CallInfo | null = null;
  private prepared = new Map<string, Prepared>();

  constructor(private d: CallManagerDeps) {}

  /** At startup: put the microphone back if Argus was closed in the middle of a call. */
  async recover(): Promise<void> {
    if (await restoreAfterCall(this.d.dataDir)) this.d.log.info("restored the default microphone after an interrupted call");
  }

  active(): boolean {
    return !!this.current;
  }

  /** beforeCall, never more than 5 s and never throwing: a call goes ahead (or fails with its own reason) either way. */
  private async fixAudio(): Promise<void> {
    if (!this.d.beforeCall || this.current) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.d.beforeCall().catch(() => {}), new Promise<void>((r) => (t = setTimeout(r, 5_000)))]);
    clearTimeout(t);
  }

  /** audioSettled, at most 10 s (a set's own PowerShell gives up after 30 s; the call doesn't wait that long). */
  private async settledAudio(): Promise<void> {
    if (!this.d.audioSettled) return;
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([this.d.audioSettled().catch(() => {}), new Promise<void>((r) => (t = setTimeout(r, 10_000)))]);
    clearTimeout(t);
  }

  info(): CallInfo | null {
    return this.current ? this.current.session.info : null;
  }

  /** call.end (PC or phone) — or Argus shutting down. */
  async end(callId?: string, reason = "stopped"): Promise<boolean> {
    const c = this.current;
    if (!c || (callId && c.info.callId !== callId)) return false;
    await c.session.stop(reason);
    return true;
  }

  /** call.note: the user adds something for the call brain while the call runs ("also ask about Sunday"). */
  note(text: string, callId?: string): boolean {
    const c = this.current;
    if (!c || (callId && c.info.callId !== callId)) return false;
    return c.session.steer(text);
  }

  private phoneWithBridge(): PhoneSource | null {
    const list = this.d.phones().filter((p) => p.tools.some((t) => t.name === `${BRIDGE_PREFIX}dial`));
    list.sort((a, b) => b.connectedAt - a.connectedAt);
    return list[0] ?? null;
  }

  private async phoneCall(p: PhoneSource, op: string, args: Record<string, unknown>, signal: AbortSignal, timeoutMs = 15_000): Promise<string> {
    const r = await this.d.invoke(p.deviceId, `${BRIDGE_PREFIX}${op}`, args, signal, timeoutMs);
    if (!r.ok) throw new ToolError(r.result || `${p.deviceName} couldn't do that.`);
    return r.result;
  }

  tool(): ToolDef {
    return defineTool<{ contact: string; goal: string }>({
      name: CALL_TOOL,
      description: CALL_TOOL_DESCRIPTION,
      parameters: {
        type: "object",
        properties: {
          contact: { type: "string", description: CALL_TOOL_CONTACT },
          goal: { type: "string", description: CALL_TOOL_GOAL },
        },
        required: ["contact", "goal"],
      },
      risk: "dangerous",
      alwaysConfirm: true,
      timeoutMs: 60_000,
      label: (a) => `Calling ${a.contact}`,
      prepare: async (a, ctx) => {
        const s = this.d.settings();
        if (!s.calls?.enabled)
          throw new ToolError(CALLS_OFF_ERROR);
        if (this.current) throw new ToolError(`Argus is already on a call with ${this.current.info.name}. Wait for it to finish.`);
        // No goal ("call 415…", "call me") is an open conversation, never "say hi and hang up".
        const goal = String(a.goal ?? "").replace(/\s+/g, " ").trim() || "open conversation";
        if (goal.length > 400) throw new ToolError("That goal is too long for a short call. Keep it to one simple errand.");
        const contact = a.contact.trim();
        if (ctx.userText !== undefined && !namedInRequest(ctx.userText, contact))
          throw new ToolError(`The user didn't name "${contact}" in this request. Only call someone the user named just now; ask them who to call.`);
        const phone = this.phoneWithBridge();
        if ((s.calls.via ?? "gvweb") === "gvweb") return this.prepareGv(contact, goal, phone, ctx);
        if (!phone) {
          const any = this.d.phones().length > 0;
          throw new ToolError(
            any
              ? "The phone's Argus app is too old for calls Argus talks on. Update it from the PC (the update card on the phone's home screen), then try again."
              : "Your phone isn't connected to Argus right now, so I can't place the call.",
          );
        }
        this.checkVoice();
        if (!this.d.bridge.connected() && !this.d.audioFor) throw new ToolError("The Argus desktop app isn't running its audio, so it can't carry a call. Open Argus on the PC.");
        // Exactly who: the phone resolves the name against its contacts.
        const raw = await this.phoneCall(phone, "lookup", { contact }, ctx.signal);
        const hit = parseJson<LookupResult>(raw);
        if (!hit?.number) throw new ToolError(raw || `I couldn't find ${contact} in the phone's contacts.`);
        const num = checkDialable(hit.number, { fromContacts: !!hit.fromContacts });
        if (!num.ok) throw new ToolError(num.reason);
        // Is the call audio going to come to this PC?
        const notReady = await this.phoneRouteProblem(phone, ctx.signal);
        if (notReady) throw new ToolError(notReady);
        const p = this.prepareCall("phone", hit, num, goal, phone.deviceId, phone.deviceName);
        this.prepare(ctx.callId, p);
        return this.card(p, hit.kind);
      },
      run: async (_a, ctx) => {
        const p = this.prepared.get(ctx.callId);
        this.prepared.delete(ctx.callId);
        // Drop stale preparations (declined cards).
        for (const [k, v] of this.prepared) if (Date.now() - v.at > 10 * 60_000) this.prepared.delete(k);
        if (!p) throw new ToolError("The call wasn't prepared. Try again.");
        if (this.current) throw new ToolError(`Argus is already on a call with ${this.current.info.name}.`);
        this.start(p, ctx.conversationId);
        return {
          text:
            `Calling ${who(p)} now from ${p.deviceName}. The call runs on its own; its outcome and transcript will be posted in this chat when it ends. ` +
            "Tell the user briefly that you're calling, and nothing else — don't call again or use phone_call.",
          summary: `Started a call to ${p.name}`,
        };
      },
    });
  }

  /** The phone route: will the call's audio come to this PC? A readable problem, or null when it's ready. */
  private async phoneRouteProblem(phone: PhoneSource, signal: AbortSignal): Promise<string | null> {
    const check = parseJson<PhoneCheck>(await this.phoneCall(phone, "check", {}, signal));
    if (!check) return "The phone didn't say whether it's ready for calls.";
    if (check.missing.length) return `On the phone, Argus needs these permissions for calls: ${check.missing.join(", ")}. Open Argus on the phone → Settings → Permissions.`;
    if (check.inCall) return "The phone is already on a call.";
    if (check.problem) return check.problem;
    const pc = this.d.pcName();
    if (!pcIsCallDevice(check.callAudioDevices, pc)) {
      const others = check.callAudioDevices.filter((n) => n.trim());
      return others.length
        ? `The phone's call audio would go to ${others.join(", ")}, not to this PC (${pc}). Disconnect ${others.length > 1 ? "those" : "it"} on the phone, make sure Phone Link calling is connected, then try again.`
        : `The phone isn't connected to this PC (${pc}) for calls over Bluetooth. Set up calling in Phone Link on the PC first (see Settings → Calls for me), then try again.`;
    }
    return null;
  }

  /**
   * Why a scheduled call to the user can't be placed right now, or null when it can: Calls for me on, Your number
   * set, not already on a call, the voice able to carry the call, the desktop audio up, and the route (Google Voice
   * in the browser, or the phone + Phone Link) ready. Checked when the call comes due and again right before it dials.
   */
  async ownerCallProblem(kind: ScheduledCallKind = "custom", signal: AbortSignal = AbortSignal.timeout(30_000)): Promise<string | null> {
    const s = this.d.settings();
    if (!s.calls?.enabled) return "Calls for me is turned off (Settings → Calls for me).";
    const num = checkDialable(s.calls.myNumber ?? "", { fromContacts: true });
    if (!s.calls.myNumber || !num.ok) return "Your number isn't set (Settings → Calls for me → Your number).";
    if (this.current) return `Argus was already on a call with ${this.current.info.name}.`;
    if (!this.d.voiceFor) {
      const problem = callVoiceProblem(this.d.voice(), ownerMinutes(s, kind));
      if (problem) return problem;
    }
    if (!this.d.bridge.connected() && !this.d.audioFor) return "The Argus desktop app wasn't running its audio, so it couldn't carry a call.";
    await this.fixAudio();
    try {
      if ((s.calls.via ?? "gvweb") === "gvweb") {
        if (!this.d.gv) return "Google Voice calling isn't available in this build of Argus.";
        return await this.d.gv.ready();
      }
      const phone = this.phoneWithBridge();
      if (!phone) return this.d.phones().length ? "The phone's Argus app is too old for calls Argus talks on." : "Your phone wasn't connected to Argus.";
      return await this.phoneRouteProblem(phone, signal);
    } catch (e) {
      return e instanceof Error ? e.message : String(e);
    }
  }

  /**
   * Phone the user's own number (Settings.calls.myNumber) for a call they scheduled: no card (it was approved when
   * it was scheduled), and never any other number. Throws a readable Error when it can't start (nothing dialled);
   * otherwise resolves with the finished call. The caller posts the outcome.
   */
  async placeOwnerCall(req: OwnerCallRequest): Promise<CallInfo> {
    const problem = await this.ownerCallProblem(req.kind);
    if (problem) throw new Error(problem);
    const s = this.d.settings();
    const num = checkDialable(s.calls!.myNumber!, { fromContacts: true });
    if (!num.ok) throw new Error(num.reason);
    const via = (s.calls!.via ?? "gvweb") === "gvweb" ? "gvweb" : "phone";
    const phone = via === "phone" ? this.phoneWithBridge() : null;
    const name = s.persona.userName.trim() || "You";
    const p: Prepared = {
      via,
      name,
      number: num.dial,
      display: num.display,
      goal: req.purpose,
      deviceId: phone?.deviceId ?? "",
      deviceName: phone?.deviceName ?? "Google Voice on this PC",
      at: Date.now(),
      openEnded: req.kind === "checkin",
    };
    return new Promise<CallInfo>((resolve) => {
      this.start(p, req.conversationId, { owner: ownerBrief(req), onAction: req.onAction, maxSeconds: ownerMinutes(s, req.kind) * 60, done: resolve });
    });
  }

  /**
   * Why Argus can't pick up a call the user is making to it right now, or null when it can. Google Voice itself
   * isn't checked (its page is the thing that's ringing), and nothing here touches that page.
   */
  incomingProblem(): string | null {
    const s = this.d.settings();
    if (!s.calls?.enabled) return "Calls for me is turned off (Settings → Calls for me).";
    const num = checkDialable(s.calls.myNumber ?? "", { fromContacts: true });
    if (!s.calls.myNumber || !num.ok) return "Your number isn't set (Settings → Calls for me → Your number).";
    if (this.current) return `Argus was already on a call with ${this.current.info.name}.`;
    if (!this.d.gv) return "Google Voice calling isn't available in this build of Argus.";
    if (!this.d.voiceFor) {
      const problem = callVoiceProblem(this.d.voice(), incomingMinutes(s));
      if (problem) return problem;
    }
    if (!this.d.bridge.connected() && !this.d.audioFor) return "The Argus desktop app wasn't running its audio, so it couldn't carry a call.";
    return null;
  }

  /**
   * Pick up a call the user is making to Argus's Google Voice number (calls/incoming.ts saw it ring and matched the
   * caller to Settings.calls.myNumber; the line checks the caller again as it presses Answer). No card: ringing the
   * number from their own phone is the ask. Throws a readable Error when it can't start (the call rings on to
   * voicemail); otherwise resolves with the finished call. The caller posts the outcome.
   */
  async answerOwnerCall(req: OwnerCallRequest): Promise<CallInfo> {
    const problem = this.incomingProblem();
    if (problem) throw new Error(problem);
    await this.fixAudio();
    const s = this.d.settings();
    const num = checkDialable(s.calls!.myNumber!, { fromContacts: true });
    if (!num.ok) throw new Error(num.reason);
    const p: Prepared = {
      via: "gvweb",
      name: s.persona.userName.trim() || "You",
      number: num.dial,
      display: num.display,
      goal: req.purpose,
      deviceId: "",
      deviceName: "Google Voice on this PC",
      at: Date.now(),
      openEnded: true,
      incoming: true,
    };
    return new Promise<CallInfo>((resolve) => {
      this.start(p, req.conversationId, { owner: { ...ownerBrief(req), incoming: true }, onAction: req.onAction, maxSeconds: incomingMinutes(s) * 60, done: resolve });
    });
  }

  /** Can Argus's voice carry a whole call? Throws the real reason when it can't. */
  private checkVoice(): void {
    if (this.d.voiceFor) return;
    const problem = callVoiceProblem(this.d.voice(), this.d.settings().calls?.maxMinutes ?? 3);
    if (problem) throw new ToolError(problem);
  }

  /** Google Voice on the web: who exactly (the phone's contacts when connected), and is the browser ready? */
  private async prepareGv(contact: string, goal: string, phone: PhoneSource | null, ctx: { callId: string; signal: AbortSignal }) {
    const gv = this.d.gv;
    if (!gv) throw new ToolError("Google Voice calling isn't available in this build of Argus.");
    this.checkVoice();
    if (!this.d.bridge.connected() && !this.d.audioFor) throw new ToolError("The Argus desktop app isn't running its audio, so it can't carry a call. Open Argus on the PC.");
    let hit: LookupResult | null = null;
    const typed = contact.replace(/\D/g, "").length >= 7;
    if (phone) {
      // The phone names a saved number ("Mom"); a typed number still works if the phone can't help.
      let raw = "";
      try {
        raw = await this.phoneCall(phone, "lookup", { contact }, ctx.signal);
      } catch (e) {
        if (!typed) throw e;
      }
      hit = parseJson<LookupResult>(raw);
      if (!hit?.number && typed) hit = { name: contact, number: contact, fromContacts: false };
      if (!hit?.number) throw new ToolError(raw || `I couldn't find ${contact} in the phone's contacts.`);
    } else if (/\d{3}/.test(contact)) {
      hit = { name: contact, number: contact, fromContacts: false };
    } else {
      throw new ToolError(`Your phone isn't connected to Argus, so I can't look up ${contact} in your contacts. Ask the user for the number, or to connect the phone.`);
    }
    const num = checkDialable(hit.number, { fromContacts: !!hit.fromContacts });
    if (!num.ok) throw new ToolError(num.reason);
    await this.fixAudio();
    const problem = await gv.ready();
    if (problem) throw new ToolError(problem);
    const p = this.prepareCall("gvweb", hit, num, goal, "", "Google Voice on this PC");
    this.prepare(ctx.callId, p);
    return this.card(p, hit.kind);
  }

  /** Keep a call's details for its card; cards that were never answered are dropped after 10 minutes. */
  private prepare(callId: string, p: Prepared): void {
    for (const [k, v] of this.prepared) if (Date.now() - v.at > 10 * 60_000) this.prepared.delete(k);
    this.prepared.set(callId, p);
  }

  /** Who exactly. Whoever answers is a third party to Argus, even on the user's own number. */
  private prepareCall(via: Prepared["via"], hit: LookupResult, num: { dial: string; display: string }, goal: string, deviceId: string, deviceName: string): Prepared {
    const name = hit.fromContacts && hit.name && hit.name !== hit.number ? hit.name : num.display;
    return { via, name, number: num.dial, display: num.display, goal, deviceId, deviceName, at: Date.now(), openEnded: isOpenGoal(goal) };
  }

  /** The approval card. */
  private card(p: Prepared, kind?: string): { title: string; detail: string } {
    const s = this.d.settings();
    const me = s.persona.name || "Argus";
    const user = s.persona.userName || "you";
    const mins = s.calls!.maxMinutes;
    const limit = `after ${mins} minute${mins === 1 ? "" : "s"}`;
    return {
      title: p.name === p.display ? `Call ${p.display}?` : `Call ${p.name} at ${p.display}?`,
      detail:
        `${me} will call ${p.name === p.display ? p.display : `${p.name} (${p.display}${kind ? `, ${kind}` : ""})`} from ${p.deviceName} and ` +
        (p.openEnded ? `have a friendly conversation for ${user}.\n\n` : `talk with them to:\n${p.goal}\n\n`) +
        `It opens with "Hi, it's ${me} calling for ${user}", answers honestly if asked whether it's an AI, ` +
        `and hangs up once they've wrapped up, if they decline, or ${limit}. You can end it any time.`,
    };
  }

  private start(p: Prepared, conversationId: string, owner?: { owner: OwnerBrief; onAction: OwnerCallRequest["onAction"]; maxSeconds: number; done(info: CallInfo): void }): void {
    // Checked again here: the callers wait (the audio guard, Google Voice getting ready) after their own check, and a
    // call that started meanwhile must stop this one, not be replaced by it.
    if (this.current) throw new Error(`Argus was already on a call with ${this.current.info.name}.`);
    const s = this.d.settings();
    const callId = shortId("call_");
    const log = this.d.log.child(callId);
    const phone = this.d.phones().find((x) => x.deviceId === p.deviceId);
    const gv = p.via === "gvweb" ? this.d.gv : undefined;
    const line: CallLineControl = gv ? (p.incoming ? gv.answerLine(p.number) : gv.line(p.number)) : {
      dial: async () => {
        if (!phone) throw new Error("The phone disconnected.");
        await this.phoneCall(phone, "dial", { number: p.number }, AbortSignal.timeout(20_000), 20_000);
      },
      hangup: async () => {
        if (!phone) throw new Error("The phone disconnected.");
        await this.phoneCall(phone, "hangup", {}, AbortSignal.timeout(10_000), 10_000);
      },
      status: async () => {
        if (!phone) return "unknown";
        const r = await this.d.invoke(phone.deviceId, `${BRIDGE_PREFIX}status`, {}, AbortSignal.timeout(5000), 5000);
        if (!r.ok) return "unknown";
        const st = parseJson<{ state?: string }>(r.result)?.state;
        return st === "idle" ? "idle" : st === "offhook" || st === "ringing" ? "active" : "unknown";
      },
    };
    const voice = this.d.voiceFor ? this.d.voiceFor() : (() => {
      const eng = this.d.voice()?.callEngines();
      return eng ? callVoiceFrom(eng, log.child("vad"), path.join(this.d.dataDir, "voice", "call"), () => voiceDown(this.d.voice())) : null;
    })();
    const audio = this.d.audioFor
      ? this.d.audioFor(callId)
      : gv
        ? gv.audio(callId)
        : this.d.bridge.open(
            callId,
            async () => {
              // A guard switch already under way when the call began lands before the call's own routing, never after.
              await this.settledAudio();
              return routeForCall(this.d.dataDir);
            },
            async () => void (await restoreAfterCall(this.d.dataDir)),
          );
    const session = new CallSession({
      info: { callId, conversationId, name: p.name, number: p.display, goal: p.goal },
      brief: {
        assistantName: s.persona.name || "Argus",
        userName: s.persona.userName,
        ...(owner ? { manner: mannerFor(s.persona) } : {}),
        calleeName: p.name,
        goal: p.goal,
        maxSeconds: owner ? Math.round(owner.maxSeconds) : Math.round((s.calls?.maxMinutes ?? 3) * 60),
        openEnded: p.openEnded,
        ...(owner ? { owner: owner.owner } : {}),
      },
      ...(owner ? { onAction: owner.onAction } : {}),
      audio,
      line,
      voice: voice ?? failingVoice(),
      brain: this.d.brain,
      log,
      timings: { maxHoldMs: Math.round((s.calls?.maxHoldMinutes ?? 60) * 60_000), ...this.d.timings },
      onAttention: (msg) => this.d.notify(`Call with ${p.name}`, msg, conversationId, "warning", true),
      ...(this.d.warmBrain ? { warmUp: async () => void (await this.d.warmBrain?.()) } : {}),
      onUpdate: (i) => {
        if (this.current?.info.callId === i.callId) this.current.info = i;
        this.d.emit(i);
      },
    });
    this.current = { session, info: session.info };
    log.info("call starting", { to: owner ? (p.incoming ? "the user (they rang)" : "the user (scheduled)") : callLogText(p.name), open: p.openEnded });
    void session.run().then((final) => {
      // One line per call with how it ended and why: before 2026-12-03 a call that failed before anyone spoke
      // left only "call starting" in the log (its reason reached the notice and the chat only).
      const secs = final.answeredAt && final.endedAt ? Math.round((final.endedAt - final.answeredAt) / 1000) : 0;
      // What went wrong in Argus's own words, digits hidden. Never the outcome: that is the model's summary of what
      // was said (names, what the other person told Argus), which has no place in core.log.
      const problem = session.problem;
      const how = { reason: final.endReason ?? "?", answered: !!final.answeredAt, secs, ...(problem ? { problem: callLogText(problem) } : {}) };
      if (final.endReason === "error") log.warn("call over", how);
      else log.info("call over", how);
      if (!owner) return this.finished(final, p);
      this.current = null;
      this.last = final;
      // A scheduled call to the user: its scheduler posts the outcome (calls/scheduled.ts).
      owner.done(final);
    });
  }

  private finished(info: CallInfo, p: Prepared): void {
    this.current = null;
    this.last = info;
    const s = this.d.settings();
    const me = s.persona.name || "Argus";
    const transcript = formatTranscript(info.lines, info.name, me);
    const talked = info.lines.some((l) => l.who === "them");
    const secs = info.answeredAt && info.endedAt ? Math.max(1, Math.round((info.endedAt - info.answeredAt) / 1000)) : 0;
    const len = secs ? ` (${secs >= 60 ? `${Math.floor(secs / 60)} min ${secs % 60} s` : `${secs} s`})` : "";
    const outcome = info.outcome ?? "The call ended.";
    const text = `**Call with ${info.name}${len}:** ${outcome}` + (transcript ? `\n\n**Transcript**\n\n${quoteLines(transcript)}` : "");
    try {
      this.d.post(info.conversationId, text);
    } catch (e) {
      this.d.log.warn("couldn't post the call outcome", { err: String(e) });
    }
    const ok = info.endReason === "done" || info.endReason === "voicemail" || info.endReason === "declined";
    this.d.record({
      conversationId: info.conversationId,
      tool: CALL_TOOL,
      label: `Called ${info.name}${talked ? "" : " (no conversation)"}`,
      risk: "dangerous",
      status: info.endReason === "error" ? "error" : "done",
      device: p.deviceName,
      detail: `${outcome}${transcript ? `\n\n${transcript}` : ""}`,
      longDetail: true,
    });
    this.d.notify(`Call with ${info.name}`, outcome, info.conversationId, ok ? "success" : info.endReason === "error" ? "warning" : "info");
  }

  /** The most recent finished call (for call.current right after it ends). */
  lastCall(): CallInfo | null {
    return this.last;
  }
}

/** A transcript as one blockquote, a line per turn: hard line breaks, not a paragraph (and an empty ">" line) each. */
export function quoteLines(transcript: string): string {
  return transcript
    .split("\n")
    .filter((l) => l.trim())
    .map((l) => `> ${l.replace(/\\$/, "")}`)
    .join("\\\n");
}

/**
 * Characters a call may need from this month's Google allowance: Argus talking the whole time at about
 * 15 characters a second (a brisk speaking pace) for the call's full length, and never less than 3,000.
 * Real calls use far less (Argus talks half the time at most), so a call that starts never runs out.
 */
export function callCharsNeeded(maxMinutes: number): number {
  return Math.max(3_000, Math.round(maxMinutes * 60 * 15));
}

/** How long a scheduled call to the user may last: the Calls setting, and at least 5 minutes for a briefing. */
export function ownerMinutes(s: Settings, kind: ScheduledCallKind): number {
  const m = s.calls?.maxMinutes ?? 3;
  return kind === "briefing" ? Math.max(5, m) : m;
}

/** A call the user makes to Argus runs as long as they need, up to this: the "Longest call" setting is for calls
 *  Argus places, where it's Argus that has to wrap up. */
export const INCOMING_MINUTES = 10;
export function incomingMinutes(s: Settings): number {
  return Math.max(INCOMING_MINUTES, s.calls?.maxMinutes ?? 3);
}

function ownerBrief(req: OwnerCallRequest): OwnerBrief {
  const now = new Date();
  return {
    kind: req.kind,
    purpose: req.purpose,
    ...(req.unvetted ? { unvetted: true } : {}),
    ...(req.context ? { context: req.context } : {}),
    now: `${now.toLocaleDateString("en-GB", { weekday: "long", day: "numeric", month: "long" })}, ${now.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}`,
    hour: now.getHours(),
    snoozesLeft: req.snoozesLeft,
    ...(req.callsLeft ? { callsLeft: req.callsLeft } : {}),
    ...(req.canFollow ? { canFollow: true } : {}),
    ...(req.canLook ? { canLook: true } : {}),
    ...(req.canDo ? { canDo: true } : {}),
  };
}

/** Why the voice can't speak at all right now, or undefined when it can. */
function voiceDown(v: VoiceService | null): string | undefined {
  if (!v) return "Argus's voice isn't running.";
  const g = v.googleStatus();
  if (!g.configured) return "No Google voice key is saved on this PC (Settings → Voice → Google voice).";
  if (g.chars >= g.cap) return g.error ?? "This month's Google voice allowance is used up.";
  return undefined;
}

/** Why Argus can't talk on a call of up to `maxMinutes`, or null when it can. */
export function callVoiceProblem(v: VoiceService | null, maxMinutes: number): string | null {
  const down = voiceDown(v);
  if (down) return `${down} So Argus can't talk on a call.`;
  const g = v!.googleStatus();
  const left = g.cap - g.chars;
  const need = callCharsNeeded(maxMinutes);
  if (left < need)
    return (
      `Only ${left.toLocaleString("en-US")} characters of this month's Google voice allowance are left, and a call of up to ${maxMinutes} minute${maxMinutes === 1 ? "" : "s"} ` +
      `may need ${need.toLocaleString("en-US")}, so I didn't place it: the voice could run out mid-call. It starts again on the 1st.`
    );
  if (g.error) return `Argus's voice isn't working: ${g.error}`;
  if (!v!.callEngines()) return "Argus's speech recognition models aren't installed on this PC yet (Settings → Voice), so it can't talk on a call.";
  return null;
}

function failingVoice(): CallVoice {
  const no = () => Promise.reject(new Error("Argus's voice models aren't loaded."));
  return { createVad: no, transcribe: no, synth: no };
}

/**
 * A call's problem for the log: digits hidden (it can name a number), anything in quotes left out (an error that
 * quotes the page, "Call Mom?", can name a contact), one line, short.
 */
export function callLogText(s: string): string {
  return s
    .replace(/"[^"\n]*"|“[^”\n]*”/g, '"…"')
    .replace(/\d/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 300);
}
