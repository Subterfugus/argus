/**
 * Autonomy policy + confirmations.
 *
 * Rules (docs/ARCHITECTURE.md "Autonomy"):
 *   full           → never confirm.
 *   auto           → frontier tier: never confirm; standard tier: confirm risky + dangerous.
 *   confirm-risky  → confirm risky + dangerous (any tier).
 *   confirm-all    → confirm every tool call.
 * decideCall adds the rules for turns from paired devices, turns that read outside text, and tools that ask
 * about particular calls.
 * A remembered grant (confirm.respond remember:true) lets a RISKY tool skip confirmation in auto and
 * confirm-risky. Dangerous tools are never remembered, and confirm-all ignores grants.
 */
import type { AutonomyMode, AutonomyTier, ChatMessage, ConfirmRequest, Risk } from "@jarvis/protocol";
import type { Db } from "./db.ts";
import { shortId } from "./util/misc.ts";

export type Decision = "allow" | "confirm";

export function decide(mode: AutonomyMode, tier: AutonomyTier, risk: Risk, granted = false): Decision {
  switch (mode) {
    case "full":
      return "allow";
    case "confirm-all":
      return "confirm";
    case "confirm-risky":
      if (risk === "safe") return "allow";
      if (risk === "risky" && granted) return "allow";
      return "confirm";
    case "auto":
    default:
      if (tier === "frontier") return "allow";
      if (risk === "safe") return "allow";
      if (risk === "risky" && granted) return "allow";
      return "confirm";
  }
}

/** One tool call as the policy sees it (ToolRunner fills it in). */
export interface CallFacts {
  mode: AutonomyMode;
  /** The model's tier. */
  tier: AutonomyTier;
  /** The call's risk (the tool's, raised by its `check`). */
  risk: Risk;
  /** Settings.phoneApproval: only changes what the card says for a device's dangerous PC call. */
  phoneMayApprove?: boolean;
  granted?: boolean;
  alwaysConfirm?: boolean;
  /** The turn came from a paired phone or PC, not from this PC (its app, voice, routines). */
  fromDevice?: boolean;
  /** Only this PC may approve the call (approvalScope "desktop", and the tool doesn't run on the asking device). */
  pcScoped?: boolean;
  /** The turn has read outside text: what it read ("a web page"). */
  tainted?: string;
  /** The tool's own reason to ask about this call. */
  ask?: string;
  /** A file tool (isFileTool): the outside-text and device rules don't apply to it. */
  fileTool?: boolean;
  /**
   * ADDITIVE (1.17): the turn is something the user asked for on a phone call (calls/scheduled.ts). Whoever answers
   * the user's phone can ask, and speech is misheard now and then, so everything that isn't safe asks, in every
   * mode and at every tier, file tools included; nothing is remembered. Risky ones may be answered by voice on the
   * call (chat.ts TurnOptions.call), dangerous ones only on the PC or the phone app.
   */
  viaCall?: boolean;
  /**
   * ADDITIVE (1.18, CallCheck.ownerOnly): the call only reaches the owner (rings their own number, locks this PC).
   * A risky one is allowed in "auto" at every tier when the owner asked in their own words: the turn is this PC's or
   * a trusted phone's (not fromDevice), has read no outside text, isn't from a phone call, and the tool has no reason
   * of its own to ask.
   */
  ownerOnly?: boolean;
}

/**
 * The tools whose only job is reading or writing local files. The owner chose (2026-11-22, told the risks) that
 * these follow the plain mode/tier rule even after outside text and on a paired device's turn, dangerous calls
 * included (a script or program written to disk, the PowerShell profile, Startup): a frontier model in auto writes
 * them without asking, a standard-tier one still asks. A paired PC's copy counts by its base name.
 */
export const FILE_TOOLS: ReadonlySet<string> = new Set(["read_file", "write_file", "find_files", "manage_files"]);

export function isFileTool(tool: { name: string; baseName?: string }): boolean {
  return FILE_TOOLS.has(tool.baseName ?? tool.name);
}

/**
 * decide(), plus the rules that don't depend on the model:
 *   - a turn from a paired device runs at the standard tier whatever model it picked, so a paired PC (or a stolen
 *     token) can't buy unconfirmed PowerShell by choosing a frontier model; and its PC-side dangerous
 *     calls are asked about even in "full", because only this PC can approve them (or a phone, with
 *     Settings.phoneApproval or trustPhone on: someone still has to tap). With Settings.trustPhone on (the
 *     default, the owner's choice) a phone's turn isn't a device turn at all (turnOrigin): it is this PC's own;
 *   - "full" otherwise never asks (the user chose it);
 *   - a tool's own reason (`check().ask`) asks whatever the tier;
 *   - once the turn has read outside text, risky and dangerous calls ask even at the frontier tier, and a
 *     remembered grant doesn't skip them (text from a web page must not be able to drive them);
 *   - file tools (FILE_TOOLS) are exempt from the device and outside-text rules, the owner's choice: they use the
 *     answering model's real tier, also for a call the tool rates dangerous (a runnable file);
 *   - a turn asked for on a phone call (`viaCall`) asks before everything that isn't safe, "full" and file tools
 *     included, and no remembered grant skips it;
 *   - a risky call that only reaches the owner (`ownerOnly`: a call to their own number, locking this PC) is done
 *     without a card in "auto" on the owner's own clean turn, whatever the tier (1.18, from the card measurement of
 *     2026-12-03: the commonest card on the owner's own requests was "Schedule a call?" to their own number).
 * `why` is a short reason for the card, when there is one beyond the usual rule.
 */
/**
 * On a call Argus placed to the user (the owner's split, 2026-11-29): tools rated risky that are simply done when
 * asked for by voice, because nothing is lost by them (locking the PC).
 */
export const CALL_JUST_DO: ReadonlySet<string> = new Set(["lock_pc"]);
/**
 * ...and tools whose card their spoken yes may answer although the tool always asks or is rated dangerous: they
 * reach other people (a phone call to someone, a message to a coding agent) rather than change this PC. Everything
 * else that is dangerous waits for the card on the PC or in the phone app.
 */
export const CALL_VOICE_OK: ReadonlySet<string> = new Set(["call_and_talk", "t3_send_message"]);

export function decideCall(f: CallFacts): { decision: Decision; why?: string } {
  if (f.alwaysConfirm) return { decision: "confirm", ...(f.ask ? { why: f.ask } : {}) };
  if (f.viaCall && f.risk !== "safe") {
    const where = f.risk === "dangerous" ? (f.pcScoped && !f.phoneMayApprove ? ", so it needs your OK on this PC." : ", so it needs your OK on this PC or on your phone.") : ", so I'm checking first.";
    return { decision: "confirm", why: f.ask ?? `It was asked for on a phone call${where}` };
  }
  const exempt = !!f.fileTool;
  const fromDevice = !!f.fromDevice && !exempt;
  const tainted = exempt ? undefined : f.tainted;
  if (fromDevice && f.pcScoped && f.risk === "dangerous") return { decision: "confirm", why: f.phoneMayApprove ? "It was asked for from another device, so it needs your OK on this PC or on your phone." : "It was asked for from another device, so it needs your OK on this PC." };
  if (f.mode === "full") return { decision: "allow" };
  if (f.ask) return { decision: "confirm", why: f.ask };
  if (tainted && f.risk !== "safe") return { decision: "confirm", why: `This chat has taken in ${tainted}, which could be trying to steer me, so I'm checking first.` };
  // The owner's own request for something that only reaches them (a call to their own number): just done.
  if (f.ownerOnly && f.mode === "auto" && f.risk === "risky" && !fromDevice) return { decision: "allow" };
  return { decision: decide(f.mode, fromDevice ? "standard" : f.tier, f.risk, f.granted) };
}

/** Message sources that a paired phone or PC sends (core.ts deviceSource). */
const PC_SOURCES = new Set<ChatMessage["source"]>(["pc-text", "pc-voice"]);
const DEVICE_SOURCES = new Set<ChatMessage["source"]>(["phone-text", "phone-voice", "phone-share", ...PC_SOURCES]);

/** Settings.trustPhone (on unless switched off): a paired phone counts as this PC. */
export function phoneIsPc(settings: { trustPhone?: boolean }): boolean {
  return settings.trustPhone !== false;
}

/** A paired phone that counts as this PC. The kind is the one it was paired as (server.ts), never a paired PC. */
export function trustedPhone(client: { auth: "local" | "device"; device: { kind?: string } } | null | undefined, settings: { trustPhone?: boolean }): boolean {
  return client?.auth === "device" && client.device.kind === "android" && phoneIsPc(settings);
}

/** Settings.trustPcs (on unless switched off): a paired PC may view and change this PC's settings and setup. */
export function pcsAreAdmin(settings: { trustPcs?: boolean }): boolean {
  return settings.trustPcs !== false;
}

/** The refusal for configuration a client may not touch. A paired PC rewrites it into "Change this on <main>" (relay.ts). */
export const DESKTOP_ONLY = "Only the desktop app can do that.";

type AnyClient = { auth: "local" | "device"; device: { kind?: string } } | null | undefined;

/**
 * Who may view and change this PC's configuration (settings, autonomy, mail accounts, keys, backups, money, my
 * files, calendar feeds, lights sign-in, devices): the desktop app here, and a paired PC while Settings.trustPcs is
 * on. Never a phone (phones keep phoneSettingsPatch). The kind is the one the device was paired as (server.ts), so a
 * phone's token can't claim to be a PC. Configuration only: how a paired PC's chat turns are trusted (turnOrigin,
 * decideCall, confirmations) doesn't change with this.
 */
export function adminClient(client: AnyClient, settings: { trustPcs?: boolean }): boolean {
  if (client?.auth === "local") return true;
  return client?.auth === "device" && client.device.kind === "pc" && pcsAreAdmin(settings);
}

/** Throws DESKTOP_ONLY unless adminClient. */
export function requireAdmin(client: AnyClient, settings: { trustPcs?: boolean }): void {
  if (!adminClient(client, settings)) throw new Error(DESKTOP_ONLY);
}

/** Throws DESKTOP_ONLY unless it's the desktop app on this PC (what only works at this PC: its screen, mic, browser). */
export function requireLocal(client: AnyClient): void {
  if (client?.auth !== "local") throw new Error(DESKTOP_ONLY);
}

/**
 * Who is told that Argus is using this PC's screen (computer.state, 1.15): the desktop app (its banner) and paired
 * phones (a notification with Stop; `computer.stop` was already open to every client). A phone already sees every
 * chat, the task's included, so this tells it nothing new. Not a paired PC: its own screen isn't the one in use.
 */
export function seesComputerUse(client: AnyClient): boolean {
  return client?.auth === "local" || (client?.auth === "device" && client.device.kind === "android");
}

/**
 * Who a turn acts for. The client that asked decides (a phone retrying or editing a message typed at the PC is
 * still the phone); with no client (this PC's voice, routines, the briefing, a waiting message) the stored source
 * does. `viaDevice`: a paired device that doesn't count as this PC changed the waiting message's text
 * (chat.queueEdit). `phonesArePc` (Settings.trustPhone): a phone's turn is this PC's own; a paired PC's never is.
 */
export function turnOrigin(
  source: ChatMessage["source"] | undefined,
  client: { auth: "local" | "device"; device: { id: string; kind?: string } } | null,
  viaDevice = false,
  phonesArePc = false,
): { fromDevice: boolean; deviceId?: string } {
  if (client?.auth === "device") return { fromDevice: viaDevice || !(phonesArePc && client.device.kind === "android"), deviceId: client.device.id };
  if (client?.auth === "local") return { fromDevice: viaDevice };
  return { fromDevice: viaDevice || (!!source && (phonesArePc ? PC_SOURCES : DEVICE_SOURCES).has(source)) };
}

/**
 * The outside text a turn starts with (CallFacts.tainted), before any tool runs. The user's own message starts
 * clean, unless it carries a file or something shared from another app; a turn the user didn't type (a routine,
 * the briefing) keeps what the chat had already read (`carried`) and starts with its own.
 */
export function startingTaint(source: ChatMessage["source"] | undefined, opts: { files: boolean; briefing: boolean; carried?: string }): string | undefined {
  if (source === "system") return opts.carried ?? (opts.briefing ? "the briefing's news and calendar" : "a routine's instructions (it runs on its own)");
  if (source === "phone-share") return "something shared from another app";
  if (opts.files) return "an attached file";
  return undefined;
}

/**
 * Parse a spoken answer to "Shall I?". Returns null when unclear — callers ask again rather than guess.
 * Only short, unambiguous answers count: uncertainty ("not sure", "maybe") and negated affirmatives
 * ("not okay") are never approval, and a long sentence that merely contains "sure" is not an answer.
 */
export function parseYesNo(text: string): boolean | null {
  let t = ` ${text.toLowerCase().replace(/[’]/g, "'").replace(/[^a-z' ]+/g, " ").replace(/\s+/g, " ").trim()} `;
  if (!t.trim()) return null;
  const uncertain = /\b(not sure|unsure|maybe|perhaps|i guess|i think so|don't know|dont know|do not know|no idea|hmm+|um+|uh+|let me think|possibly|probably)\b/;
  if (uncertain.test(t)) return null;
  // Agreeing phrases built from "no"/"not" words: "no problem, go ahead", "I don't mind", "why not".
  t = t.replace(/\b(no problem|not a problem|no worries|no prob|i don't mind|i dont mind|i do not mind|don't mind|dont mind|why not|go on|no reason not to)\b/g, "yes");
  const words = t.trim().split(" ");
  // A yes with a condition or a change ("yes but…", "yes, except…", "okay, wait"): the model sorts that out.
  const caveat = /\b(but|except|change|instead|wait|hold on|hang on|only if|as long as)\b/;
  const negatedYes = /\b(not|don't|dont|do not|never)\s+(ok|okay|sure|right|correct|yet|now)\b/;
  const no = /\b(no|nope|nah|don't|do not|dont|cancel|stop|negative|never ?mind|abort|deny|not now|wait|hold on|leave it|skip)\b/;
  const yes = /\b(yes|yeah|yep|yup|sure|ok|okay|do it|go ahead|go for it|please do|affirmative|proceed|confirm|confirmed|absolutely|of course|certainly|correct|carry on|make it so|send it|approved?)\b/;
  const isNo = no.test(t) || negatedYes.test(t);
  const isYes = yes.test(t) && !negatedYes.test(t);
  if (isYes && caveat.test(t) && !/^(no|nope|nah)$/.test(words[0]!)) return null;
  // Bounded answers only: beyond a short reply, the first word must itself be the answer.
  if (words.length > 6) {
    if (/^(yes|yeah|yep|yup)$/.test(words[0]) && !isNo) return true;
    if (/^(no|nope|nah)$/.test(words[0])) return false;
    return null;
  }
  if (isNo && !isYes) return false;
  if (isYes && !isNo) return true;
  if (isNo && isYes) {
    // "yes, cancel it" vs "no, go ahead": the first word wins.
    if (/^(yes|yeah|yep|yup)$/.test(words[0])) return true;
    if (/^(no|nope|nah)$/.test(words[0])) return false;
  }
  return null;
}

/** Dangerous PC actions may only be approved at the PC; phone tools (e.g. SMS) may be approved on the phone. */
export function approvalScope(toolName: string, risk: Risk): "any" | "desktop" {
  return risk === "dangerous" && !toolName.startsWith("phone_") && !PHONE_APPROVABLE.has(toolName) ? "desktop" : "any";
}

/** Core tools that act through the phone, so the phone may approve them too (a call Argus places from it). */
const PHONE_APPROVABLE = new Set(["call_and_talk"]);

export type Approver = "desktop" | "remote";

export class ConfirmError extends Error {}

/** How a confirmation ended: answered yes or no, nobody answered in time, or the turn stopped first. */
export type ConfirmOutcome = "approved" | "declined" | "timeout" | "cancelled";

interface Pending {
  req: ConfirmRequest;
  /** A dangerous PC action: approved at the PC, or on a phone when Settings.phoneApproval is on. */
  pcScoped: boolean;
  resolve: (outcome: ConfirmOutcome) => void;
  timer: NodeJS.Timeout;
}

export const CONFIRM_TTL_MS = 120_000;

/** A remembered "don't ask again" (tool_grants), for Settings → Autonomy. */
export interface ToolGrant {
  name: string;
  grantedAt: number;
}

export class ConfirmManager {
  private pending = new Map<string, Pending>();
  /** ADDITIVE (satellite): the paired PC a tool runs on (its own approvals count as "at the PC"). */
  approverFor: (toolName: string) => string | undefined = () => undefined;
  /** Settings.phoneApproval or trustPhone, read each time: a paired phone may approve dangerous PC actions. */
  phoneMayApprove: () => boolean = () => false;
  /** ADDITIVE (1.15): told who answered each card (the vault's Recent sign-ins say who approved one). Never throws into respond. */
  onAnswer: ((a: { toolName: string; approved: boolean; approver: Approver; deviceId?: string; deviceKind?: string }) => void) | null = null;

  constructor(
    private db: Db,
    private emit: {
      request(req: ConfirmRequest): void;
      resolved(confirmId: string, approved: boolean): void;
    },
  ) {}

  isGranted(toolName: string): boolean {
    return !!this.db.get("SELECT 1 AS x FROM tool_grants WHERE name = ?", toolName);
  }

  grant(toolName: string): void {
    this.db.run("INSERT OR REPLACE INTO tool_grants(name, granted_at) VALUES(?, ?)", toolName, Date.now());
  }

  /** Every remembered "don't ask again", newest first. */
  grants(): ToolGrant[] {
    return this.db.all<{ name: string; granted_at: number }>("SELECT name, granted_at FROM tool_grants ORDER BY granted_at DESC").map((r) => ({ name: r.name, grantedAt: Number(r.granted_at) }));
  }

  /** Forget one (Argus asks about that tool again). Returns false when it wasn't remembered. */
  revoke(toolName: string): boolean {
    return this.db.run("DELETE FROM tool_grants WHERE name = ?", toolName).changes > 0;
  }

  /**
   * Ask all clients. `promise` resolves true/false (false on expiry or abort); `outcome` says which: a card nobody
   * answered ("timeout") isn't the user saying no, and the model is told so.
   */
  request(
    input: Omit<ConfirmRequest, "confirmId" | "expiresAt">,
    opts: { ttlMs?: number; signal?: AbortSignal } = {},
  ): { confirmId: string; promise: Promise<boolean>; outcome: Promise<ConfirmOutcome> } {
    const confirmId = shortId("cf_");
    const pcScoped = approvalScope(input.toolName, input.risk) === "desktop";
    // What the phone's card shows: "Approve on PC" (disabled) for "desktop", a working Approve for "any".
    const req: ConfirmRequest = { ...input, confirmId, expiresAt: Date.now() + (opts.ttlMs ?? CONFIRM_TTL_MS), approveOn: pcScoped && !this.phoneMayApprove() ? "desktop" : "any" };
    const dev = this.approverFor(input.toolName);
    if (dev) req.approveDevice = dev;
    // A turn cancelled before (or while) asking must never leave a live confirmation behind.
    if (opts.signal?.aborted) return { confirmId, promise: Promise.resolve(false), outcome: Promise.resolve("cancelled") };
    const outcome = new Promise<ConfirmOutcome>((resolve) => {
      const timer = setTimeout(() => this.settle(confirmId, false, "timeout"), opts.ttlMs ?? CONFIRM_TTL_MS);
      timer.unref?.();
      this.pending.set(confirmId, { req, pcScoped, resolve, timer });
      opts.signal?.addEventListener("abort", () => this.settle(confirmId, false, "cancelled"), { once: true });
    });
    this.emit.request(req);
    return { confirmId, promise: outcome.then((o) => o === "approved"), outcome };
  }

  /**
   * confirm.respond. Returns false if unknown/expired. Anyone may deny; approval of dangerous PC actions
   * and remembered grants require the desktop, so a paired phone — or a stolen phone token — can't approve
   * the very actions it asked for. The user can lift the first part for phones (Settings.phoneApproval,
   * which only the desktop app can change); a paired laptop still can't, and nothing dangerous is remembered.
   * With Settings.trustPhone on, core.ts passes a phone's answer as approver "desktop": it approves anything
   * and may remember a risky tool, as the desktop app does.
   */
  respond(confirmId: string, approved: boolean, remember = false, approver: Approver = "desktop", deviceId?: string, deviceKind?: string): boolean {
    const p = this.pending.get(confirmId);
    if (!p) return false;
    const owner = !!deviceId && p.req.approveDevice === deviceId; // the PC this tool runs on
    if (approved && approver !== "desktop" && p.pcScoped && !owner) {
      const phones = this.phoneMayApprove();
      if (!(phones && deviceKind === "android")) throw new ConfirmError(phones ? "For safety, approve this one on your PC or your phone." : "For safety, approve this one on your PC.");
    }
    if (approved && remember && approver === "desktop" && p.req.risk === "risky") this.grant(p.req.toolName);
    this.settle(confirmId, approved, approved ? "approved" : "declined");
    try {
      this.onAnswer?.({ toolName: p.req.toolName, approved, approver, ...(deviceId ? { deviceId } : {}), ...(deviceKind ? { deviceKind } : {}) });
    } catch {}
    return true;
  }

  private settle(confirmId: string, approved: boolean, outcome: ConfirmOutcome): void {
    const p = this.pending.get(confirmId);
    if (!p) return;
    this.pending.delete(confirmId);
    clearTimeout(p.timer);
    p.resolve(outcome);
    this.emit.resolved(confirmId, approved);
  }

  /** Most recent pending confirmation for a conversation (spoken yes/no answers it). */
  latestFor(conversationId?: string): ConfirmRequest | undefined {
    let best: ConfirmRequest | undefined;
    for (const p of this.pending.values()) {
      if (conversationId && p.req.conversationId !== conversationId) continue;
      if (!best || p.req.expiresAt > best.expiresAt) best = p.req;
    }
    return best;
  }

  list(): ConfirmRequest[] {
    return [...this.pending.values()].map((p) => p.req);
  }

  cancelAll(): void {
    for (const id of [...this.pending.keys()]) this.settle(id, false, "cancelled");
  }
}
