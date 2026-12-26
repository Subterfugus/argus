/**
 * Chat engine: conversations + messages persistence and the orchestration of one assistant turn
 * (persona/context, provider run, tool execution through the ToolRunner, streaming events, sentence
 * TTS for voice/wantAudio, confirmations incl. spoken yes/no, titles, memory extraction).
 */
import { matchTask, usesTaskRule, decideTask, allowedTaskModel, taskNames, taskKinds, type TaskKind, type TaskModel, type TaskMatch, type TaskDecision, type ProviderInfo, type TaskRouting } from "@jarvis/protocol";
import type { Attachment, AttachmentUpload, ChatMessage, ConversationSearchHit, ConversationSummary, ProviderId, QueuedMessage, Risk, RpcMethods, ToolCallView } from "@jarvis/protocol";
import { attachmentBlock, docKind, extractFile } from "./docs/extract.ts";
import type { Db } from "./db.ts";
import type { Logger } from "./util/log.ts";
import { errMsg, shortId, stripMarkdown, truncate } from "./util/misc.ts";
import type { Client, Hub } from "./server.ts";
import type { SettingsStore } from "./settings.ts";
import type { Provider, HistoryTurn } from "./providers/types.ts";
import type { LocalMsg } from "./providers/local.ts";
import { modelTier } from "./providers/catalog.ts";
import { searchConversations } from "./search.ts";
import { resolveTurnModel, type ResolvedModel } from "./model-choice.ts";
import type { ToolRegistry, ToolRunner, TurnToolState } from "./tools/runner.ts";
import { CALL_JUST_DO, CALL_VOICE_OK, phoneIsPc, startingTaint, turnOrigin, type ConfirmManager } from "./autonomy.ts";
import type { MemoryStore } from "./memory/store.ts";
import type { MemoryExtractor } from "./memory/extract.ts";
import { brainWhere, buildContext, buildSystemPrompt } from "./persona.ts";
import { claimedAction, claimRecheck, cloudClaimNudge, NOTHING_DONE } from "./providers/claim-guard.ts";
import type { TranscriptPlan, VoiceLatency } from "./voice/realtime.ts";
import type { SpeechOptions, SpeechStream, VoiceService } from "./voice/types.ts";
import { SentenceChunker } from "./voice/text.ts";
import type { QuickPlan } from "./quick.ts";
import type { RoutineRun } from "./routines.ts";
import { LOCKED_HISTORY_MAX, LOCKED_HISTORY_MS, LOCKED_NOTE, LOCKED_TOOLS } from "./locked.ts";
import { browserTabOf } from "./browser/inapp.ts";

type SendParams = RpcMethods["chat.send"]["params"];
type TurnResult = RpcMethods["chat.send"]["result"];
/** A chat.send request id's receipt: the turn it became, a cancel that came first, or why it never ran. */
type ClientTurn = { result: TurnResult } | { cancelled: true } | { refused: string };

export const MAX_FILES = 5;
export const MAX_FILE_BYTES = 20 * 1024 * 1024;
/** Total characters of attached-document text added to one turn. */
export const ATTACH_TEXT_BUDGET = 60_000;
const MAX_THUMB_CHARS = 200_000;
/** A tool still running this long into a spoken turn gets the voice's "on it" sound. */
const WORKING_CUE_MS = 3000;
export const BUSY_ERROR = "Argus is still answering in this chat. Stop it first, then try again.";
/** Messages that may wait in one chat's queue. */
export const MAX_QUEUED = 20;
/** Waiting messages kept across a restart are sent when core starts again if they are younger than this. */
export const QUEUE_RESUME_MS = 6 * 3600_000;
/** Messages held after a restore (QueuedMessage.held) wait this long for the owner, then are dropped. */
export const HELD_KEEP_MS = 3 * 24 * 3600_000;
/** A resend of a request core took but never answered (it stopped mid-turn). The phone knows it by the words
 *  "already has this message" (Outbox.isResentUnfinished) and counts the message as delivered: keep those words. */
export const RESENT_UNFINISHED = "Your PC already has this message, but no reply to it: Argus may have stopped partway through. Check the chat before you send it again.";
/** Request receipts kept (table chat_client_turns), newest first, besides the two days' age limit. */
const RECEIPTS_MAX = 2000;

/** A validated, converted attachment, ready to store and send. */
export interface PreparedFile {
  id: string;
  name: string;
  mime: string;
  bytes: number;
  kind: Attachment["kind"];
  thumb?: string;
  /** Documents/text: extracted text ("" = nothing readable). */
  text?: string;
  /** "PDF, 12 pages" … (kept with the text for the context block). */
  note?: string;
  /** Images the model can see (JPEG/PNG): the bytes. */
  data?: Buffer;
}

interface AttRow {
  id: string;
  message_id: string;
  name: string;
  mime: string;
  bytes: number;
  kind: Attachment["kind"];
  thumb: string | null;
  text: string | null;
  chars: number | null;
  data: Uint8Array | null;
}

const toAttachment = (r: AttRow): Attachment => {
  const a: Attachment = { id: r.id, name: r.name, mime: r.mime, bytes: Number(r.bytes), kind: r.kind };
  if (r.thumb) a.thumb = r.thumb;
  if (r.kind !== "image") a.chars = Number(r.chars ?? 0);
  return a;
};

const isModelImage = (b: Buffer) => (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) || (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47);

/**
 * Check and convert chat.send files: at most 5, 20 MB each. Images (JPEG/PNG) go to the model as
 * images; documents and text files are converted to text. Throws a readable Error for bad input.
 */
export async function prepareFiles(files: unknown): Promise<PreparedFile[]> {
  if (files === undefined || files === null) return [];
  if (!Array.isArray(files)) throw new Error("files must be a list.");
  if (files.length > MAX_FILES) throw new Error(`You can attach up to ${MAX_FILES} files to one message.`);
  const out: PreparedFile[] = [];
  for (const raw of files as Partial<AttachmentUpload>[]) {
    if (!raw || typeof raw !== "object" || typeof raw.dataBase64 !== "string") throw new Error("Each file needs its contents (dataBase64).");
    const name = String(raw.name ?? "").replace(/[\\/]/g, "_").trim().slice(0, 200) || "file";
    const mime = String(raw.mime ?? "").trim().slice(0, 120) || "application/octet-stream";
    if (raw.dataBase64.length > Math.ceil((MAX_FILE_BYTES * 4) / 3) + 8) throw new Error(`${name} is larger than 20 MB.`);
    const buf = Buffer.from(raw.dataBase64.replace(/^data:[^,]*,/, ""), "base64");
    if (buf.length > MAX_FILE_BYTES) throw new Error(`${name} is larger than 20 MB.`);
    if (!buf.length) throw new Error(`${name} is empty.`);
    const kind = docKind(name, mime);
    const f: PreparedFile = { id: shortId("at_"), name, mime, bytes: buf.length, kind: kind === "image" ? "image" : kind === "document" ? "document" : "text" };
    if (kind === "image") {
      if (typeof raw.thumb === "string" && /^data:image\/(jpeg|png);base64,[A-Za-z0-9+/=]+$/.test(raw.thumb) && raw.thumb.length <= MAX_THUMB_CHARS) f.thumb = raw.thumb;
      if (isModelImage(buf)) f.data = buf;
      else f.note = "image format the model can't view; send JPEG or PNG";
    } else {
      try {
        const x = await extractFile(name, mime, buf);
        f.text = x.text;
        if (x.note) f.note = x.note;
      } catch (e) {
        f.text = "";
        f.note = errMsg(e);
      }
    }
    out.push(f);
  }
  return out;
}

/**
 * Check the legacy chat.send `images` (base64 PNG/JPEG, e.g. a screenshot) with the same limits as
 * `files`: at most 5, 20 MB each, real base64, and actually a PNG or JPEG. A `data:` URL prefix is
 * allowed. Returns plain standard base64 for the providers; throws a readable Error for bad input.
 */
export function checkImages(images: unknown): string[] {
  if (images === undefined || images === null) return [];
  if (!Array.isArray(images)) throw new Error("images must be a list.");
  if (images.length > MAX_FILES) throw new Error(`You can attach up to ${MAX_FILES} images to one message.`);
  return images.map((raw, i) => {
    const which = images.length === 1 ? "The image" : `Image ${i + 1}`;
    if (typeof raw !== "string") throw new Error(`${which} isn't valid: it must be base64 text.`);
    const b64 = raw.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").replace(/\s+/g, "");
    if (b64.length > Math.ceil((MAX_FILE_BYTES * 4) / 3) + 8) throw new Error(`${which} is larger than 20 MB.`);
    if (!b64.length) throw new Error(`${which} is empty.`);
    if (!/^[A-Za-z0-9+/_-]+={0,2}$/.test(b64) || b64.length % 4 === 1) throw new Error(`${which} isn't valid base64.`);
    const buf = Buffer.from(b64, "base64");
    if (buf.length > MAX_FILE_BYTES) throw new Error(`${which} is larger than 20 MB.`);
    if (!isModelImage(buf)) throw new Error(`${which} isn't a PNG or JPEG.`);
    return buf.toString("base64");
  });
}

/** What the model sees for a user turn with attachments. */
export function modelTurnText(text: string, files: Pick<PreparedFile, "name" | "kind" | "text" | "note" | "data">[]): string {
  const docs = files.filter((f) => f.kind !== "image");
  const imgs = files.filter((f) => f.kind === "image");
  const parts: string[] = [];
  if (text.trim()) parts.push(text);
  else if (files.length) parts.push(`(The user sent ${files.length === 1 ? "a file" : `${files.length} files`} without a message.)`);
  const unseen = imgs.filter((f) => !f.data);
  if (imgs.length) parts.push(`(Attached image${imgs.length > 1 ? "s" : ""}: ${imgs.map((f) => f.name).join(", ")}${unseen.length ? `; not viewable: ${unseen.map((f) => `${f.name} (${f.note})`).join(", ")}` : ""}.)`);
  if (docs.length) parts.push(attachmentBlock(docs.map((d) => ({ name: d.name, text: d.text ?? "", note: d.note })), ATTACH_TEXT_BUDGET));
  return parts.join("\n\n");
}

interface ConvRow {
  id: string;
  title: string;
  provider: ProviderId;
  model: string;
  created_at: number;
  updated_at: number;
  titled: number;
  session_json: string | null;
  settled_at?: number | null;
  message_count?: number;
  /** 1 = the user picked this chat's model; 0 = it follows the default (provider/model = last used). */
  pinned?: number;
  /** When the user pinned the chat to the top of the list (conversations.pin). */
  pinned_at?: number | null;
  /** Deleted, waiting in the trash for an undo (purged after TRASH_MS). */
  deleted_at?: number | null;
}

/** A temporary task model can resume its own immediately preceding turn. Never
 * feed that session to the chat's normal model, even if routing was disabled. */
function sessionFor(chat: ConvRow, choice: { provider: ProviderId; model: string }): Record<string, unknown> | undefined {
  if (!chat.session_json) return;
  try {
    const saved = JSON.parse(chat.session_json);
    const owner = saved?.taskModel ?? chat;
    if (owner.provider === choice.provider && owner.model === choice.model)
      return saved?.taskModel ? saved.taskSession : saved;
  } catch {}
}

/** How long a deleted chat can be brought back (conversations.restore). */
export const TRASH_MS = 10 * 60_000;

interface MsgRow {
  id: string;
  conversation_id: string;
  role: ChatMessage["role"];
  text: string;
  created_at: number;
  provider: ProviderId | null;
  model: string | null;
  source: ChatMessage["source"] | null;
  error: string | null;
  tool_calls_json: string | null;
  trace_json: string | null;
  model_label?: string | null;
}

const toMessage = (r: MsgRow): ChatMessage => {
  const m: ChatMessage = { id: r.id, conversationId: r.conversation_id, role: r.role, text: r.text, createdAt: Number(r.created_at) };
  if (r.provider) m.provider = r.provider;
  if (r.model) m.model = r.model;
  if (r.source) m.source = r.source;
  if (r.error) m.error = r.error;
  if (r.model_label) m.modelLabel = r.model_label;
  if (r.tool_calls_json) {
    try {
      m.toolCalls = JSON.parse(r.tool_calls_json);
    } catch {}
  }
  return m;
};

/** Lazily (re)creatable speech stream so a turn can pause speech for a spoken confirmation. */
export class SpeechSession {
  private stream: SpeechStream | null = null;
  private dead = false;
  private readonly draining = new Set<SpeechStream>();
  constructor(
    private voice: VoiceService,
    private opts: SpeechOptions,
  ) {}
  push(d: string) {
    if (this.dead) return;
    if (!this.stream) this.stream = this.voice.createSpeech(this.opts);
    this.stream.push(d);
  }
  /** A tool is about to run: speak the sentence that ends the text so far now, not after the tool. */
  commit() {
    this.stream?.commit();
  }
  async flush() {
    const s = this.stream;
    this.stream = null;
    if (!s) return;
    this.draining.add(s);
    try {
      await s.end();
    } finally {
      this.draining.delete(s);
      if (s.isCancelled?.()) this.dead = true;
    }
  }
  cancelled(): boolean {
    return this.dead;
  }
  /** A claim crossed deltas ("I've se" + "t a timer"). Don't let a tool confirmation
   * or end() speak a fragment left in the old sentence buffer. Keep explicit stops final. */
  discardDraft() {
    if (this.stream?.isCancelled?.()) this.dead = true;
    this.stream?.cancel();
    this.stream = null;
  }
  cancel() {
    this.dead = true;
    for (const s of this.draining) s.cancel();
    this.stream?.cancel();
    this.stream = null;
  }
}

/** The user turn as the provider sees it (documents inlined, images as base64). */
interface TurnPayload {
  text: string;
  images?: string[];
}

export interface TurnOptions {
  /** Local timing and pure speculation. Neither goes to a provider or into a persisted queue. */
  latency?: VoiceLatency;
  voicePlan?: TranscriptPlan;
  /** Extra lines appended to the volatile context (e.g. briefing data). Not shown in the UI. */
  extraContext?: string[];
  /** Speak the reply through the desktop speakers even though it isn't a voice turn (briefing). */
  speakDesktop?: boolean;
  /** Finished "calls" whose visuals show with the reply from the start (the briefing's widgets). */
  presetCalls?: ToolCallView[];
  /** Gathers extraContext/presetCalls when the turn starts (a retried briefing gathers its data again). */
  prepare?: () => Promise<Pick<TurnOptions, "extraContext" | "presetCalls"> | undefined>;
  /** A paired device changed this waiting message (chat.queueEdit): the turn is that device's (turnOrigin). */
  fromDevice?: boolean;
  /**
   * ADDITIVE (2026-11-24): this turn is a routine's run (core.ts runRoutine). Its cards wait ROUTINE_CONFIRM_MS
   * (nobody may be at the PC) and raise a "needs your OK" notice; tools the user approved when making it
   * (`approved`) run without a card while the run has read nothing from outside; the chat's earlier runs are only
   * a short history (the chat is reused run after run).
   */
  routine?: RoutineRun;
  /**
   * ADDITIVE (1.17): this turn is something the user asked for on a phone call with Argus (calls/scheduled.ts).
   * Everything that isn't safe asks (CallFacts.viaCall); `onConfirm` hears of each card as it's raised, so a risky
   * one can be asked aloud on the call and a dangerous one announced; cards wait CALL_CONFIRM_MS. `voiceYes`: the
   * user said yes on the call to the whole request (it runs after the call), so its risky steps don't ask again
   * while the turn has read nothing from outside. Dangerous steps always wait for the PC or the phone app.
   */
  call?: { voiceYes?: boolean; onConfirm?(c: { confirmId: string; toolName: string; title: string; detail: string; risk: Risk }): void };
  /** ADDITIVE (1.18): never a quick command (chat.retry: "try again" means the model, not the same tool again). */
  noQuick?: boolean;
  /** Explicit retry can replace an unavailable model, within the task restrictions. */
  retryModel?: TaskModel;
  retryTask?: TaskKind;
  /**
   * ADDITIVE (1.18): sent from a phone that is still locked (chat.send `locked`; locked.ts). Quick commands run as
   * usual; a model turn gets only LOCKED_TOOLS, no built-in web tools, no memories or notice notes, the chat's last
   * few minutes only and never its saved session. The runner refuses anything else (TurnToolState.locked).
   */
  locked?: boolean;
  /**
   * ADDITIVE (1.19): typed in the Ask panel beside Argus's browser: thinks as a browser request does (agentTurn), and
   * hears which page is in front (`ChatDeps.browserAskContext`, read when the turn starts, so a quick command such as
   * "lights off" still answers without a model, and a waiting message keeps the flag over a restart).
   */
  browserAsk?: boolean;
  /**
   * ADDITIVE (1.19.1): with `browserAsk`, the tab the question was asked about (the desktop's id, "b3", and the address
   * it showed when it was sent). Kept with a waiting message, so "this page" stays that tab's page when the turn runs.
   */
  browserTab?: { id: string; url: string };
}

/** How long a card raised by a phone call's request waits (the user may still be talking, or just hung up). */
export const CALL_CONFIRM_MS = 10 * 60_000;

/** How long a routine's card waits for the user (a chat's waits CONFIRM_TTL_MS). */
export const ROUTINE_CONFIRM_MS = 20 * 60_000;
/** A routine's chat shows its model this many earlier messages (a few runs), not the whole pile. */
const ROUTINE_HISTORY = 12;

/** The user turn the briefing sends (briefing.ts); a retry of it gathers the briefing's data again. */
export const BRIEFING_PROMPT = "Briefing, please.";

interface ActiveTurn {
  conversationId: string;
  assistantMessageId: string;
  ac: AbortController;
  desktopVoice: boolean;
  speech: SpeechSession | null;
  clientSpeech: SpeechSession | null;
  /** Settles when this turn has fully finished (used to let a superseding turn wait for it). */
  done?: Promise<void>;
}

/** A message waiting for the chat's current reply to finish (chat.send while busy). */
interface QueuedTurn {
  view: QueuedMessage;
  params: SendParams;
  client: Client | null;
  opts: TurnOptions;
  files: PreparedFile[];
  images: string[];
  assistantMessageId: string;
  clientTurnId?: string;
  /** Held after a restore since then (view.held): dropped HELD_KEEP_MS later unless released or removed. */
  heldAt?: number;
}

export interface ChatDeps {
  db: Db;
  log: Logger;
  hub: Hub;
  settings: SettingsStore;
  providers: Record<ProviderId, Provider>;
  registry: ToolRegistry;
  runner: ToolRunner;
  confirm: ConfirmManager;
  memory: MemoryStore;
  extractor: MemoryExtractor;
  voice(): VoiceService | null;
  devices(): { name: string; kind: string }[];
  defaultModel(provider: ProviderId): string;
  /** Local has a default model name even when its files aren't installed. */
  localModelMissing?(): boolean;
  fastComplete(system: string, user: string, opts?: { maxTokens?: number; format?: unknown }): Promise<string>;
  /** Spoken confirmation: core speaks the question and listens for yes/no. */
  speakConfirm(conversationId: string, confirmId: string, question: string): Promise<void>;
  /** The briefing's data and widgets, gathered fresh (briefing.ts briefingTurnOptions), for a retried briefing. */
  briefingOptions?(): Promise<Pick<TurnOptions, "extraContext" | "presetCalls">>;
  showOverlay(reason: "wake" | "ptt" | "notify" | "reply"): void;
  /** Extra context lines for every turn right now (e.g. who a "reply …" is for after a message notice).
   *  ADDITIVE (proactive): `info` says whose turn it is (held notices to mention, a routine offer to follow up). */
  turnNotes?(info?: { conversationId: string; source: ChatMessage["source"]; userText: string; quick?: boolean }): string[];
  /** ADDITIVE (proactive): a turn finished without error (habits, context reminders). */
  onTurnDone?(info: { conversationId: string; source: ChatMessage["source"]; userText: string; tools: string[]; voice: boolean }): void;
  /**
   * While the local models are held unloaded (llm.unload holdMinutes): another brain for this turn (a signed-in
   * cloud model), or a one-line reply saying the local model is paused. null = run as usual.
   */
  heldTurn?(provider: ProviderId): Promise<{ provider: ProviderId; model: string } | { text: string } | null>;
  /**
   * ADDITIVE (1.18): a quick command ("lights off", "timer 10 minutes") answered without a model (quick.ts). The plan's
   * tool runs through the runner like a model's call (autonomy, the tool chip, activity); its reply is said instead.
   */
  quickTurn?(text: string, info: { source: ChatMessage["source"]; client: Client | null; locked: boolean }): Promise<QuickPlan | null>;
  /** A turn that should think with another model for this turn only (browser and screen requests: Opus 5.5 high). */
  agentTurn?(userText: string, current: { provider: ProviderId; model: string }, browserAsk?: boolean): Promise<{ provider: ProviderId; model: string; effort?: "low" | "medium" | "high" } | null>;
  /**
   * ADDITIVE (1.19): for an Ask-panel turn (TurnOptions.browserAsk), the page in front of the built-in browser: a
   * context line, and `outside` when it carries the page's own words (its title and address, written by the site), so
   * the turn starts as one that has read outside text. Null when the browser can't be reached (the turn runs without it).
   */
  browserAskContext?(tab?: { id: string; url: string }): { text: string; outside?: string } | null;
  /** ADDITIVE (2026-11-24): a routine's step is waiting for the user's OK (a notice says so: nobody may be looking). */
  onRoutineConfirm?(info: { routine: string; title: string; conversationId: string; confirmId: string; waitMs: number }): void;
  /** The saved reply to a routine run, including one that waited across a restart. Stopped turns never report. */
  onRoutineReply?(run: RoutineRun, reply: ChatMessage): void;
}

export class ChatEngine {
  private active = new Map<string, ActiveTurn>();
  // A phone may still be receiving streamed speech after message.done removed its text turn.
  private readonly audioReplies = new Map<string, { clientId: string; speech: SpeechSession }>();
  /** Per conversation: messages sent while a reply was still streaming, oldest first. */
  private queues = new Map<string, QueuedTurn[]>();
  /** Per conversation: the outside text it has taken in since the user's last own message (TurnToolState.tainted). */
  private outside = new Map<string, string>();
  /** Quick commands answered since the chat's model last ran: told to a model that resumes its own session. */
  private quickSince = new Map<string, string[]>();
  /**
   * chat.send request ids already seen (table chat_client_turns), so a resend after a lost acknowledgement never runs
   * a request twice, a restart included. A phone resends for a day at most (its outbox): kept two days.
   */
  private nextReceiptCleanup = 0;
  private clientTurn(id: string): ClientTurn | undefined {
    try {
      const row = this.d.db.get<{ data: string }>("SELECT data FROM chat_client_turns WHERE id = ?", id);
      return row ? JSON.parse(row.data) : undefined;
    } catch (e) {
      this.d.log.warn?.("couldn't read a request receipt", { err: errMsg(e) });
      return undefined;
    }
  }

  private rememberClientTurn(id: string, v: ClientTurn) {
    const now = Date.now();
    if (now >= this.nextReceiptCleanup) {
      this.d.db.run("DELETE FROM chat_client_turns WHERE created_at < ?", now - 48 * 3600_000);
      this.nextReceiptCleanup = now + 3600_000;
    }
    this.d.db.run("INSERT OR REPLACE INTO chat_client_turns(id, created_at, data) VALUES(?, ?, ?)", id, now, JSON.stringify(v));
    // Any client may cancel a request id it makes up (chat.cancel), so the newest RECEIPTS_MAX are all that's kept.
    this.d.db.run("DELETE FROM chat_client_turns WHERE id IN (SELECT id FROM chat_client_turns ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?)", RECEIPTS_MAX);
  }

  /** A waiting message `rowId` went without running: a resend of its request id gets `why`, not a second run. */
  private refuseQueued(clientTurnId: string | undefined, rowId: string, why: string): void {
    if (!clientTurnId) return;
    const seen = this.clientTurn(clientTurnId);
    // Only this message's own receipt (or none): never one that says it ran, or a cancel.
    if (seen && !("result" in seen && seen.result.userMessageId === rowId)) return;
    try {
      this.rememberClientTurn(clientTurnId, { refused: why });
    } catch {}
  }

  /** Cancel by the client's request id — works before the client has seen the chat.send ack. */
  cancelClientTurn(clientTurnId: string): void {
    const id = checkClientTurnId(clientTurnId);
    if (!id) return;
    this.prepareQueued();
    const seen = this.clientTurn(id);
    if (!seen) return this.rememberClientTurn(id, { cancelled: true });
    if (!("result" in seen)) return; // already cancelled, or it never ran
    const r = seen.result;
    if (this.removeQueued(r.conversationId, r.userMessageId)) return; // still waiting: it never runs
    const t = this.active.get(r.conversationId);
    if (t && t.assistantMessageId === r.assistantMessageId) this.cancel(r.conversationId);
    else this.audioReplies.get(r.assistantMessageId)?.speech.cancel();
  }

  /** Chats whose last message (the user's, by id) never got a reply because core stopped or crashed mid-turn. */
  private unanswered = new Map<string, string>();
  /** Core is shutting down: replies cut off now leave their message unanswered (not "stopped"). */
  private stopping = false;

  constructor(private d: ChatDeps) {
    try {
      for (const r of d.db.all<{ cid: string; mid: string; role: string }>(
        `SELECT c.id AS cid, m.id AS mid, m.role AS role FROM conversations c JOIN messages m ON m.id =
           (SELECT id FROM messages WHERE conversation_id = c.id AND role IN ('user','assistant') ORDER BY created_at DESC, rowid DESC LIMIT 1)
         ORDER BY c.updated_at DESC LIMIT 200`,
      ))
        if (r.role === "user") this.unanswered.set(r.cid, r.mid);
    } catch (e) {
      d.log.warn?.("couldn't look for unanswered messages", { err: errMsg(e) });
    }
    // Once (schema v4): chats on the current default follow the default from now on; chats on another
    // model keep it (someone picked it).
    try {
      if (!d.db.getMeta("pinMigrated")) {
        const s = d.settings.get();
        d.db.run("UPDATE conversations SET pinned = 0 WHERE provider = ? AND model = ?", s.provider, d.defaultModel(s.provider));
        d.db.setMeta("pinMigrated", "1");
      }
    } catch (e) {
      d.log.warn?.("pin migration failed", { err: errMsg(e) });
    }
    // Waiting messages survive a restart (resumeQueued). Its own table, not a numbered migration.
    try {
      d.db.sql.exec(
        "CREATE TABLE IF NOT EXISTS chat_queue (id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL, seq INTEGER NOT NULL, created_at INTEGER NOT NULL, data TEXT NOT NULL)",
      );
      d.db.sql.exec(`CREATE TABLE IF NOT EXISTS chat_client_turns (id TEXT PRIMARY KEY, created_at INTEGER NOT NULL, data TEXT NOT NULL);
        CREATE INDEX IF NOT EXISTS chat_client_turns_age ON chat_client_turns(created_at)`);
    } catch (e) {
      d.log.warn?.("couldn't prepare the waiting-message table", { err: errMsg(e) });
    }
    if (d.db.all<{ name: string }>("PRAGMA table_info(messages)")?.every(c => c.name !== "task_kind"))
      d.db.sql.exec("ALTER TABLE messages ADD COLUMN task_kind TEXT");
    // 1.12: pinned chats and the undo trash. Columns added here when missing (not a numbered migration, so
    // nothing else that adds one collides with it); a chat left in the trash by the last run is purged now.
    try {
      const cols = new Set(d.db.all<{ name: string }>("PRAGMA table_info(conversations)").map((c) => c.name));
      if (!cols.has("pinned_at")) d.db.sql.exec("ALTER TABLE conversations ADD COLUMN pinned_at INTEGER");
      if (!cols.has("deleted_at")) d.db.sql.exec("ALTER TABLE conversations ADD COLUMN deleted_at INTEGER");
      this.purgeTrash(Number.MAX_SAFE_INTEGER);
    } catch (e) {
      d.log.warn?.("couldn't add the chat pin/trash columns", { err: errMsg(e) });
    }
  }

  /** Keep a chat's waiting messages in the database (a briefing's, which gathers its data live, stays in memory). */
  private persistQueue(conversationId: string): void {
    // Core is stopping (cancelAll(true) empties the queues): what was waiting stays saved for resumeQueued.
    if (this.stopping) return;
    try {
      // Speech is only for this run of core. Keep a routine's work even if it was going to speak the reply.
      const items = (this.queues.get(conversationId) ?? []).filter((q) => !q.opts.prepare && !q.opts.presetCalls && !q.opts.extraContext && (!q.opts.speakDesktop || q.opts.routine));
      this.d.db.tx(() => {
        this.d.db.run("DELETE FROM chat_queue WHERE conversation_id = ?", conversationId);
        items.forEach((q, i) => {
          const data = {
            view: q.view,
            params: q.params,
            assistantMessageId: q.assistantMessageId,
            clientTurnId: q.clientTurnId,
            ...(q.heldAt !== undefined ? { heldAt: q.heldAt } : {}),
            // Who asked: a paired device's message stays that device's turn after a restart (no client then).
            fromDevice: !!q.opts.fromDevice || q.client?.auth === "device",
            // A routine's run keeps its up-front approvals and longer card wait.
            ...(q.opts.routine ? { routine: q.opts.routine } : {}),
            // Asked for on a phone call: it still asks before anything that isn't safe (the spoken yes isn't kept).
            ...(q.opts.call ? { call: true } : {}),
            // Typed in the browser's Ask panel (its page is read again when the turn starts).
            ...(q.opts.browserAsk ? { browserAsk: true, ...(q.opts.browserTab ? { browserTab: q.opts.browserTab } : {}) } : {}),
            images: q.images,
            files: q.files.map((f) => ({ ...f, data: f.data ? f.data.toString("base64") : undefined })),
          };
          // A held one's row is dated 0 (its own wait is heldAt): 1.19.0, the way back, ignores `held` and would send
          // anything under QUEUE_RESUME_MS old; this way it drops it instead.
          this.d.db.run("INSERT OR REPLACE INTO chat_queue(id, conversation_id, seq, created_at, data) VALUES(?, ?, ?, ?, ?)", q.view.id, conversationId, i, q.view.held ? 0 : q.view.createdAt, JSON.stringify(data));
        });
      });
    } catch (e) {
      this.d.log.warn?.("couldn't save the waiting messages", { err: errMsg(e) });
    }
  }

  private startupQueue?: { resumed: number; dropped: number; touched: Set<string> };

  /**
   * After a restart, before core's listeners open (Core.start): messages that were waiting go back in their chats'
   * queues, so one sent in the first seconds lines up behind them instead of overwriting the saved queue. Nothing is
   * sent until resumeQueued. A row leaves chat_queue only when its message is stored (dispatch) or dropped here: ones
   * older than QUEUE_RESUME_MS, or whose chat is gone, are dropped with a log line, and so are messages held after a
   * restore (QueuedMessage.held) for HELD_KEEP_MS. Runs once; later calls do nothing.
   */
  prepareQueued(now = Date.now()): void {
    if (this.startupQueue) return;
    let rows: { id: string; conversation_id: string; created_at: number; data: string }[] = [];
    try {
      rows = this.d.db.all("SELECT id, conversation_id, created_at, data FROM chat_queue ORDER BY conversation_id, seq");
    } catch (e) {
      this.d.log.warn?.("couldn't read the waiting messages", { err: errMsg(e) });
    }
    let resumed = 0;
    let dropped = 0;
    let expired = 0;
    const touched = new Set<string>();
    const drop = (id: string, clientTurnId?: string, why?: string) => {
      try {
        this.d.db.run("DELETE FROM chat_queue WHERE id = ?", id);
      } catch {}
      if (why) this.refuseQueued(clientTurnId, id, why);
      dropped++;
    };
    for (const r of rows) {
      try {
        const conv = this.convRow(r.conversation_id);
        const d = JSON.parse(r.data) as {
          view: QueuedMessage;
          params: SendParams;
          assistantMessageId: string;
          clientTurnId?: string;
          heldAt?: number;
          fromDevice?: boolean;
          routine?: TurnOptions["routine"];
          call?: boolean;
          browserAsk?: boolean;
          browserTab?: { id: string; url: string };
          images?: string[];
          files?: (Omit<PreparedFile, "data"> & { data?: string })[];
        };
        // Already stored: it ran (its receipt says so), so the row is only a leftover.
        if (d.view.id !== r.id || this.d.db.get("SELECT 1 FROM messages WHERE id = ?", r.id)) {
          drop(r.id);
          continue;
        }
        if (!conv || d.view.conversationId !== conv.id) {
          drop(r.id, d.clientTurnId, "That chat was deleted, so this message wasn't sent.");
          continue;
        }
        if (d.view.held ? now - (d.heldAt ?? now) > HELD_KEEP_MS : now - r.created_at > QUEUE_RESUME_MS) {
          if (d.view.held) expired++;
          drop(r.id, d.clientTurnId, d.view.held ? "This message was put on hold by a restore and never sent." : "This message waited too long while Argus was off, so it wasn't sent.");
          continue;
        }
        // Something said at this PC before the restart is answered in writing: a reply spoken out of nowhere when
        // core starts (maybe hours later, maybe at night) would be a surprise.
        if (d.params.source === "desktop-voice") {
          d.params = { ...d.params, source: "desktop-text" };
          d.view = { ...d.view, source: "desktop-text" };
        }
        const q = this.queues.get(conv.id) ?? [];
        if (q.length >= MAX_QUEUED) {
          drop(r.id, d.clientTurnId, "Too many messages were waiting in that chat, so this one wasn't sent.");
          continue;
        }
        // Its receipt: 1.19.0 kept the request id only in the queued row. One cancelled (or turned into another
        // message) while core was down never runs.
        if (d.clientTurnId) {
          const seen = this.clientTurn(d.clientTurnId);
          if (seen && !("result" in seen && seen.result.userMessageId === r.id)) {
            drop(r.id);
            continue;
          }
          this.rememberClientTurn(d.clientTurnId, { result: { conversationId: conv.id, userMessageId: r.id, assistantMessageId: d.assistantMessageId, queued: true } });
        }
        q.push({
          view: d.view,
          params: d.params,
          client: null,
          opts: { ...(d.fromDevice ? { fromDevice: true } : {}), ...(d.routine ? { routine: d.routine } : {}), ...(d.call ? { call: {} } : {}), ...(d.browserAsk ? { browserAsk: true, browserTab: browserTabOf(d.browserTab) } : {}) },
          files: (d.files ?? []).map((f) => ({ ...f, data: f.data ? Buffer.from(f.data, "base64") : undefined })),
          images: d.images ?? [],
          assistantMessageId: d.assistantMessageId,
          ...(d.clientTurnId ? { clientTurnId: d.clientTurnId } : {}),
          ...(d.view.held ? { heldAt: d.heldAt ?? now } : {}),
        });
        this.queues.set(conv.id, q);
        touched.add(conv.id);
        if (!d.view.held) resumed++;
      } catch (e) {
        this.d.log.warn?.("invalid waiting message", { err: errMsg(e) });
        drop(r.id);
      }
    }
    if (expired) this.d.log.info?.("messages held since a restore were dropped", { n: expired });
    this.startupQueue = { resumed, dropped, touched };
    this.armHeldExpiry();
  }

  private heldTimer?: NodeJS.Timeout;

  /** Messages held after a restore (QueuedMessage.held) that nobody released or removed go after HELD_KEEP_MS. */
  private armHeldExpiry(now = Date.now()): void {
    clearTimeout(this.heldTimer);
    this.heldTimer = undefined;
    let first = Infinity;
    for (const q of this.queues.values()) for (const item of q) if (item.view.held && item.heldAt !== undefined) first = Math.min(first, item.heldAt + HELD_KEEP_MS);
    if (first === Infinity) return;
    this.heldTimer = setTimeout(() => this.expireHeld(), Math.min(Math.max(first - now, 1000), 2 ** 31 - 1));
    this.heldTimer.unref?.();
  }

  /** Drop the held messages whose time is up (a log line says how many). */
  expireHeld(now = Date.now()): number {
    let n = 0;
    for (const [id, q] of [...this.queues]) {
      const gone = q.filter((item) => item.view.held && item.heldAt !== undefined && now - item.heldAt >= HELD_KEEP_MS);
      if (!gone.length) continue;
      const left = q.filter((item) => !gone.includes(item));
      if (left.length) this.queues.set(id, left);
      else this.queues.delete(id);
      for (const item of gone) this.refuseQueued(item.clientTurnId, item.view.id, "This message was put on hold by a restore and never sent.");
      n += gone.length;
      this.emitQueue(id);
    }
    if (n) this.d.log.info?.("messages held since a restore were dropped", { n });
    this.armHeldExpiry(now);
    return n;
  }

  /** Start the recovered turns once, after providers are ready. */
  resumeQueued(now = Date.now()): { resumed: number; dropped: number } {
    this.prepareQueued(now);
    const { resumed, dropped, touched } = this.startupQueue!;
    this.startupQueue = { resumed: 0, dropped: 0, touched: new Set() };
    if (resumed || dropped) this.d.log.info?.("waiting messages from before the restart", { resumed, dropped });
    for (const id of touched) {
      this.emitQueue(id);
      this.drain(id);
    }
    return { resumed, dropped };
  }


  private trashTimers = new Map<string, NodeJS.Timeout>();

  /** Delete for good the chats that went to the trash before `now - TRASH_MS` (all of them with MAX_SAFE_INTEGER). */
  purgeTrash(now = Date.now()): number {
    const rows = this.d.db.all<{ id: string }>("SELECT id FROM conversations WHERE deleted_at IS NOT NULL AND deleted_at <= ?", now - TRASH_MS);
    for (const r of rows) this.purge(r.id);
    return rows.length;
  }

  // ───────────── which model answers ─────────────

  /** The model for a turn in `conv` (see model-choice.ts for the rule). */
  resolveModel(conv: ConvRow | undefined, p?: ProviderId | null, m?: string | null): ResolvedModel {
    const s = this.d.settings.get();
    return resolveTurnModel({
      explicit: { provider: p, model: m },
      conversation: conv ? { provider: conv.provider, model: conv.model, pinned: conv.pinned !== 0 } : undefined,
      defaults: { provider: s.provider, model: this.d.defaultModel(s.provider) },
      providerDefault: (x) => this.d.defaultModel(x),
    });
  }

  private toSummary(r: ConvRow): ConversationSummary {
    const eff = this.resolveModel(r);
    return { ...toSummary(r), provider: eff.provider, model: eff.model, pinned: eff.pinned };
  }

  // ───────────── conversations ─────────────

  private convRow(id: string): ConvRow | undefined {
    return this.d.db.get<ConvRow>(
      "SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count FROM conversations c WHERE c.id = ? AND c.deleted_at IS NULL",
      id,
    );
  }

  summary(id: string): ConversationSummary | undefined {
    const r = this.convRow(id);
    return r ? this.toSummary(r) : undefined;
  }

  list(limit = 50, before?: number, pinnedOnly = false): ConversationSummary[] {
    if (pinnedOnly)
      return this.d.db
        .all<ConvRow>(
          `SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count FROM conversations c
           WHERE c.pinned_at IS NOT NULL AND c.deleted_at IS NULL ORDER BY c.pinned_at DESC LIMIT 200`,
        )
        .map((r) => this.toSummary(r));
    const rows = this.d.db.all<ConvRow>(
      `SELECT c.*, (SELECT COUNT(*) FROM messages m WHERE m.conversation_id = c.id) AS message_count FROM conversations c
       WHERE c.updated_at < ? AND c.deleted_at IS NULL ORDER BY c.updated_at DESC LIMIT ?`,
      before ?? Number.MAX_SAFE_INTEGER,
      Math.max(1, Math.min(500, limit)),
    );
    return rows.map((r) => this.toSummary(r));
  }

  /** conversations.search: chats by what was said in them (and their titles), best first. */
  search(query: string, limit?: number, offset?: number): ConversationSearchHit[] {
    const out: ConversationSearchHit[] = [];
    for (const r of searchConversations(this.d.db, query, { limit, offset })) {
      const conversation = this.summary(r.conversationId);
      if (!conversation) continue;
      const hit: ConversationSearchHit = { conversation, titleMatch: r.titleMatch, matches: r.matches };
      if (r.messageId) hit.messageId = r.messageId;
      if (r.role) hit.role = r.role;
      if (r.snippet) hit.snippet = r.snippet;
      out.push(hit);
    }
    return out;
  }

  // Only in-memory snapshots can be resumed. A restart, restore, edit, retry or
  // eviction makes the next fetch authoritative again. No text or images retained.
  private snapshots = new Map<string, { token: string; row: number }>();

  get(id: string, limit?: number, beforeId?: string, syncToken?: string): RpcMethods["conversations.get"]["result"] {
    const c = this.summary(id);
    if (!c) throw new Error("Conversation not found.");
    // Use rowid as the tiebreaker for messages saved in the same millisecond.
    const before = typeof beforeId === "string" && beforeId ? this.d.db.get<{ created_at: number; rowid: number }>(
      "SELECT created_at, rowid FROM messages WHERE conversation_id = ? AND id = ?", id, beforeId,
    ) : undefined;
    const page = limit && Number.isInteger(limit) && limit > 0 ? Math.min(limit, 256) : 0;
    const sync = typeof syncToken === "string" && !page && !beforeId;
    const snapshot = sync ? this.snapshots.get(id) : undefined;
    const resume = snapshot?.token && snapshot.token === syncToken ? snapshot : undefined;
    const params = before ? [id, before.created_at, before.rowid] : resume ? [id, resume.row] : [id];
    const rows = this.d.db.all<MsgRow & { rowid: number }>(
      "SELECT rowid, id, conversation_id, role, text, created_at, provider, model, source, error, tool_calls_json, model_label FROM messages " +
      "WHERE conversation_id = ? AND role IN ('user','assistant')" + (before ? " AND (created_at, rowid) < (?, ?)" : resume ? " AND rowid > ?" : "") +
      (page ? " ORDER BY created_at DESC, rowid DESC LIMIT ?" : " ORDER BY created_at, rowid"),
      ...params, ...(page ? [page + 1] : []),
    );
    const more = !!page && rows.length > page;
    if (more) rows.pop();
    if (page) rows.reverse();
    const msgs = rows.map(toMessage);
    const att = page || before || resume ? this.pageAttachments(msgs) : this.attachmentRows(id);
    for (const m of msgs) {
      const a = att.get(m.id);
      if (a?.length) m.attachments = a.map(toAttachment);
    }
    const last = msgs[msgs.length - 1];
    if (last && last.role === "user" && this.unanswered.get(id) === last.id && !this.active.has(id) && !this.queues.get(id)?.some((q) => !q.view.held)) last.unanswered = true;
    if (sync) {
      const row = rows.reduce((high, r) => Math.max(high, r.rowid), resume?.row ?? 0);
      const token = snapshot?.row === row ? snapshot.token : shortId("sync_");
      this.snapshots.delete(id);
      if (this.snapshots.size >= 128) this.snapshots.delete(this.snapshots.keys().next().value!);
      this.snapshots.set(id, { token, row });
      return { conversation: c, messages: msgs, syncToken: token, appended: !!resume };
    }
    return { conversation: c, messages: msgs, ...(more ? { more } : {}) };
  }

  private pageAttachments(messages: ChatMessage[]): Map<string, AttRow[]> {
    const out = new Map<string, AttRow[]>();
    for (let i = 0; i < messages.length; i += 256) {
      const ids = messages.slice(i, i + 256).map(m => m.id);
      const sql = "SELECT id, message_id, name, mime, bytes, kind, thumb, chars FROM attachments WHERE message_id IN (" + ids.map(() => "?").join(",") + ") ORDER BY seq";
      for (const r of this.d.db.all<AttRow>(sql, ...ids)) {
        const group = out.get(r.message_id) ?? [];
        group.push(r);
        out.set(r.message_id, group);
      }
    }
    return out;
  }

  /** Stored attachments of a conversation (or one message), by message id, in upload order. */
  private attachmentRows(conversationId: string, messageId?: string, withData = false): Map<string, AttRow[]> {
    const cols = `id, message_id, name, mime, bytes, kind, thumb, ${withData ? "text, data" : "NULL AS text, NULL AS data"}, chars`;
    const rows = messageId
      ? this.d.db.all<AttRow>(`SELECT ${cols} FROM attachments WHERE message_id = ? ORDER BY seq ASC`, messageId)
      : this.d.db.all<AttRow>(`SELECT ${cols} FROM attachments WHERE conversation_id = ? ORDER BY seq ASC`, conversationId);
    const out = new Map<string, AttRow[]>();
    for (const r of rows) (out.get(r.message_id) ?? out.set(r.message_id, []).get(r.message_id)!).push(r);
    return out;
  }

  private storeAttachments(m: ChatMessage, files: PreparedFile[]): void {
    files.forEach((f, i) =>
      this.d.db.run(
        "INSERT INTO attachments(id, message_id, conversation_id, seq, name, mime, bytes, kind, thumb, text, chars, data) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        f.id,
        m.id,
        m.conversationId,
        i,
        f.name,
        f.mime,
        f.bytes,
        f.kind,
        f.thumb ?? null,
        f.kind === "image" ? (f.note ?? null) : JSON.stringify({ text: f.text ?? "", note: f.note }),
        f.kind === "image" ? null : (f.text ?? "").length,
        f.data ?? null,
      ),
    );
  }

  /** Rebuild the prepared files of a stored user message (retry / edit / history). */
  private storedFiles(messageId: string): PreparedFile[] {
    return this.preparedFiles(this.attachmentRows("", messageId, true).get(messageId) ?? []);
  }

  private preparedFiles(rows: AttRow[]): PreparedFile[] {
    return rows.map((r) => {
      const f: PreparedFile = { id: r.id, name: r.name, mime: r.mime, bytes: Number(r.bytes), kind: r.kind };
      if (r.thumb) f.thumb = r.thumb;
      if (r.kind === "image") {
        if (r.data) f.data = Buffer.from(r.data);
        else if (r.text) f.note = r.text;
      } else {
        try {
          const j = JSON.parse(r.text ?? "{}") as { text?: string; note?: string };
          f.text = j.text ?? "";
          if (j.note) f.note = j.note;
        } catch {
          f.text = "";
        }
      }
      return f;
    });
  }

  /**
   * Delete a chat: its reply and queue stop now and it leaves every list, but it waits in the trash for
   * TRASH_MS so conversations.restore can undo it; then (or at the next start) it is deleted for good.
   */
  delete(id: string): void {
    this.unanswered.delete(id);
    if (this.queues.delete(id)) this.emitQueue(id);
    this.cancel(id);
    for (const p of Object.values(this.d.providers)) p.closeSession?.(id);
    if (!this.d.db.run("UPDATE conversations SET deleted_at = ? WHERE id = ? AND deleted_at IS NULL", Date.now(), id).changes) return this.purge(id);
    clearTimeout(this.trashTimers.get(id));
    const t = setTimeout(() => {
      this.trashTimers.delete(id);
      this.purgeTrash();
    }, TRASH_MS + 1000);
    t.unref?.();
    this.trashTimers.set(id, t);
  }

  /** Undo a delete made in the last TRASH_MS. */
  restore(id: string): ConversationSummary {
    if (!this.d.db.run("UPDATE conversations SET deleted_at = NULL WHERE id = ? AND deleted_at IS NOT NULL", id).changes) throw new Error("That chat can't be brought back any more.");
    clearTimeout(this.trashTimers.get(id));
    this.trashTimers.delete(id);
    const s = this.summary(id)!;
    this.d.hub.emit("conversation.updated", s);
    return s;
  }

  /** Pin a chat to the top of the list (or unpin it). */
  pin(id: string, pinned: boolean): ConversationSummary {
    if (!this.d.db.run("UPDATE conversations SET pinned_at = ? WHERE id = ? AND deleted_at IS NULL", pinned ? Date.now() : null, id).changes) throw new Error("Conversation not found.");
    const s = this.summary(id)!;
    this.d.hub.emit("conversation.updated", s);
    return s;
  }

  /** Delete a chat for good. */
  private purge(id: string): void {
    this.snapshots.delete(id);
    this.d.db.run("DELETE FROM attachments WHERE conversation_id = ?", id);
    this.d.db.run("DELETE FROM messages WHERE conversation_id = ?", id);
    this.d.db.run("DELETE FROM conversations WHERE id = ?", id);
    this.d.db.run("DELETE FROM meta WHERE key = ?", `memx:${id}`);
  }

  rename(id: string, title: string): ConversationSummary {
    const t = title.trim().slice(0, 120);
    if (!t) throw new Error("Title can't be empty.");
    if (!this.d.db.run("UPDATE conversations SET title = ?, titled = 1 WHERE id = ?", t, id).changes) throw new Error("Conversation not found.");
    const s = this.summary(id)!;
    this.d.hub.emit("conversation.updated", s);
    return s;
  }

  /** Settle (true) or reopen (false) a chat. A new message reopens it too. */
  settle(id: string, settled: boolean): ConversationSummary {
    if (!this.d.db.run("UPDATE conversations SET settled_at = ? WHERE id = ?", settled ? Date.now() : null, id).changes) throw new Error("Conversation not found.");
    const s = this.summary(id)!;
    this.d.hub.emit("conversation.updated", s);
    return s;
  }

  private createConversation(m: ResolvedModel, title = "New conversation"): ConvRow {
    const now = Date.now();
    const id = shortId("cv_");
    this.d.db.run("INSERT INTO conversations(id, title, provider, model, created_at, updated_at, pinned) VALUES(?, ?, ?, ?, ?, ?, ?)", id, title, m.provider, m.model, now, now, m.pinned ? 1 : 0);
    return this.convRow(id)!;
  }

  private insertMessage(m: ChatMessage, trace?: LocalMsg[], task?: TaskKind): void {
    this.d.db.run(
      "INSERT INTO messages(id, conversation_id, role, text, created_at, provider, model, source, error, tool_calls_json, trace_json, model_label, task_kind) VALUES(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      m.id,
      m.conversationId,
      m.role,
      m.text,
      m.createdAt,
      m.provider ?? null,
      m.model ?? null,
      m.source ?? null,
      m.error ?? null,
      m.toolCalls ? JSON.stringify(m.toolCalls) : null,
      trace ? JSON.stringify(trace) : null,
      m.modelLabel ?? null,
      task ?? null,
    );
  }

  isBusy(conversationId: string): boolean {
    return this.active.has(conversationId);
  }

  isAnyBusy(): boolean {
    return this.active.size > 0;
  }

  activeVoiceTurn(): ActiveTurn | undefined {
    for (const t of this.active.values()) if (t.desktopVoice) return t;
    return undefined;
  }

  /** Stop the reply in progress. Messages queued behind it are NOT dropped: the next one starts now. */
  cancel(conversationId: string): boolean {
    const t = this.active.get(conversationId);
    if (!t) return false;
    this.abortTurn(t);
    this.drain(conversationId);
    return true;
  }

  private abortTurn(t: ActiveTurn): void {
    t.ac.abort();
    t.speech?.cancel();
    t.clientSpeech?.cancel();
  }

  /** Drop the gone socket's speech, retaining the original text turn and resend receipt. */
  clientAudioGone(clientId: string): void {
    for (const entry of this.audioReplies.values()) if (entry.clientId === clientId) entry.speech.cancel();
    for (const queue of this.queues.values()) {
      for (const item of queue) if (item.client?.id === clientId) item.params.wantAudio = false;
    }
  }

  /** Stop speaking (voice.stop / barge-in) without necessarily aborting generation. */
  stopSpeech(): void {
    for (const t of this.active.values()) t.speech?.cancel();
  }

  /**
   * Stop everything: replies in progress and every queue (announced, so nothing vanishes silently). `shutdown`: core
   * is stopping, so a reply cut off before it said anything leaves its message unanswered (offered again next start).
   */
  cancelAll(shutdown = false): void {
    if (shutdown) {
      this.stopping = true;
      clearTimeout(this.heldTimer);
    }
    for (const [id, q] of [...this.queues]) {
      // Held after a restore: they never run by themselves, and they wait for the owner's decision (not a stop's).
      const held = shutdown ? [] : q.filter((item) => item.view.held);
      if (held.length) this.queues.set(id, held);
      else this.queues.delete(id);
      this.emitQueue(id);
    }
    for (const id of [...this.active.keys()]) this.cancel(id);
    for (const entry of this.audioReplies.values()) entry.speech.cancel();
  }

  // ───────────── queue ─────────────

  /** A new message must wait: a reply is still running here (not one already being stopped), or others wait. */
  private mustQueue(conversationId: string): boolean {
    if (this.queues.get(conversationId)?.some((q) => !q.view.held)) return true;
    const t = this.active.get(conversationId);
    return !!t && !t.ac.signal.aborted;
  }

  private emitQueue(conversationId: string): void {
    this.d.hub.emit("chat.queue", { conversationId, items: (this.queues.get(conversationId) ?? []).map((q) => q.view) });
    this.persistQueue(conversationId);
  }

  /** chat.queue: what's waiting (one chat, or all). */
  queued(conversationId?: string): QueuedMessage[] {
    if (conversationId) return (this.queues.get(conversationId) ?? []).map((q) => q.view);
    return [...this.queues.values()].flat().map((q) => q.view);
  }

  /** chat.queueEdit: change a waiting message's text. */
  editQueued(conversationId: string, id: string, rawText: string, fromDevice = false): QueuedMessage {
    const item = this.queues.get(conversationId)?.find((q) => q.view.id === id);
    if (!item) throw new Error("That message was already sent.");
    const text = String(rawText ?? "").trim();
    if (text.length > 100_000) throw new Error("Message is too long.");
    if (!text && !item.files.length && !item.images.length) throw new Error("Message is empty.");
    item.params = { ...item.params, text };
    item.view = { ...item.view, text };
    // A device's words: its turn, and never with a routine's up-front approvals (those were for the routine's prompt;
    // runner.ts preApproved would skip the card the device rule asks for).
    if (fromDevice) item.opts = { ...item.opts, fromDevice: true, ...(item.opts.routine ? { routine: { ...item.opts.routine, approved: undefined } } : {}) };
    this.emitQueue(conversationId);
    return item.view;
  }

  /**
   * chat.queueRelease: a message held after a restore (QueuedMessage.held) goes back in line, behind what else is
   * waiting there, and is sent when its turn comes. `deviceOnly` (an untrusted paired device asked): only a message
   * that was a device's own, so a device can't turn a message typed at this PC into a turn with this PC's rights.
   */
  releaseQueued(conversationId: string, id: string, deviceOnly = false): QueuedMessage {
    const queue = this.queues.get(conversationId);
    const i = queue?.findIndex((q) => q.view.id === id) ?? -1;
    if (!queue || i < 0) throw new Error("That message was already sent or removed.");
    const item = queue[i]!;
    if (!item.view.held) throw new Error("That message isn't on hold.");
    if (deviceOnly && !item.opts.fromDevice && item.client?.auth !== "device") throw new Error("That message was sent from your PC. Send it from there.");
    queue.splice(i, 1);
    item.view = { ...item.view, createdAt: Date.now() };
    delete item.view.held;
    delete item.heldAt;
    queue.push(item);
    this.emitQueue(conversationId);
    this.armHeldExpiry();
    this.drain(conversationId);
    return item.view;
  }

  /** chat.queueRemove (and a phone cancelling its waiting turn): it is never sent. */
  removeQueued(conversationId: string, id: string): boolean {
    const q = this.queues.get(conversationId);
    const i = q?.findIndex((x) => x.view.id === id) ?? -1;
    if (!q || i < 0) return false;
    const [item] = q.splice(i, 1);
    if (!q.length) this.queues.delete(conversationId);
    if (item.clientTurnId) this.rememberClientTurn(item.clientTurnId, { cancelled: true });
    this.emitQueue(conversationId);
    return true;
  }

  private enqueue(conv: ConvRow, params: SendParams, client: Client | null, opts: TurnOptions, files: PreparedFile[], images: string[], clientTurnId?: string): TurnResult {
    const q = this.queues.get(conv.id) ?? [];
    if (q.length >= MAX_QUEUED) throw new Error(`${MAX_QUEUED} messages are already waiting in this chat. Remove one or wait for Argus to catch up.`);
    const view: QueuedMessage = { id: shortId("m_"), conversationId: conv.id, text: params.text, createdAt: Date.now(), ...(params.source ? { source: params.source } : {}) };
    if (files.length) view.attachments = files.map((f) => toAttachment({ id: f.id, message_id: view.id, name: f.name, mime: f.mime, bytes: f.bytes, kind: f.kind, thumb: f.thumb ?? null, text: null, chars: (f.text ?? "").length, data: null }));
    const item: QueuedTurn = { view, params, client, opts, files, images, assistantMessageId: shortId("m_"), clientTurnId };
    q.push(item);
    this.queues.set(conv.id, q);
    if (conv.settled_at != null) {
      this.d.db.run("UPDATE conversations SET settled_at = NULL WHERE id = ?", conv.id);
      const sum = this.summary(conv.id);
      if (sum) this.d.hub.emit("conversation.updated", sum);
    }
    this.emitQueue(conv.id);
    return { conversationId: conv.id, userMessageId: view.id, assistantMessageId: item.assistantMessageId, queued: true };
  }

  /** Start the next waiting message when the chat is free (no reply running, or only one being stopped). */
  private drain(conversationId: string): void {
    const t = this.active.get(conversationId);
    if (t && !t.ac.signal.aborted) return;
    const q = this.queues.get(conversationId);
    if (!q?.length) return;
    const next = q.findIndex((item) => !item.view.held);
    if (next < 0) return;
    const [item] = q.splice(next, 1);
    if (!q.length) this.queues.delete(conversationId);
    const conv = this.convRow(conversationId);
    if (!conv) {
      this.queues.delete(conversationId);
      this.emitQueue(conversationId);
      return;
    }
    try {
      this.dispatch(conv, item.params, item.client, item.opts, item.files, item.images, { user: item.view.id, assistant: item.assistantMessageId });
      this.emitQueue(conversationId);
    } catch (e) {
      this.emitQueue(conversationId);
      // Refused before it was stored (no model, say): a resend of its request id hears why instead of "unknown".
      if (!this.d.db.get("SELECT 1 FROM messages WHERE id = ?", item.view.id)) this.refuseQueued(item.clientTurnId, item.view.id, `This message wasn't sent: ${errMsg(e)}`);
      this.d.log.warn?.("queued message failed", { err: errMsg(e) });
      this.d.hub.emit("notify", { id: shortId("n_"), title: "A waiting message wasn't sent", body: errMsg(e), level: "error", conversationId });
      this.drain(conversationId);
    }
  }

  // ───────────── turns ─────────────

  send(params: SendParams, client: Client | null, opts: TurnOptions = {}, files: PreparedFile[] = []): TurnResult {
    this.prepareQueued();
    const clientTurnId = checkClientTurnId(params.clientTurnId);
    if (clientTurnId) {
      const seen = this.clientTurn(clientTurnId);
      if (seen && "cancelled" in seen) throw new Error("Cancelled.");
      if (seen && "refused" in seen) throw new Error(seen.refused);
      if (seen) {
        // A resend after a lost acknowledgement: never run the request twice. If the turn already
        // finished while the client was away, replay its final message to that client.
        const r = seen.result;
        const live = this.active.get(r.conversationId);
        if (live?.assistantMessageId !== r.assistantMessageId && !this.queues.get(r.conversationId)?.some((q) => q.view.id === r.userMessageId)) {
          const row = this.d.db.get<MsgRow>("SELECT * FROM messages WHERE id = ?", r.assistantMessageId);
          // Taken, but no reply was stored: core stopped or crashed mid-turn (the chat offers "Answer this"), or the
          // reply was replaced since. It may have done part of it, so it isn't run again; the error says to look.
          if (!row) throw new Error(this.convRow(r.conversationId) ? RESENT_UNFINISHED : "That chat was deleted.");
          if (client) this.d.hub.emitTo(client, "message.done", toMessage(row));
        }
        return r;
      }
    }
    const text = String(params.text ?? "").trim();
    const images = checkImages(params.images);
    if (!text && !images.length && !files.length) throw new Error("Message is empty.");
    if (text.length > 100_000) throw new Error("Message is too long.");
    const conv = params.conversationId ? this.convRow(params.conversationId) : undefined;
    if (params.conversationId && !conv) throw new Error("Conversation not found.");
    const source: ChatMessage["source"] = params.source ?? (client?.auth === "device" ? "phone-text" : "desktop-text");
    const p: SendParams = { ...params, text, source };
    // Argus is still answering here: the message waits its turn (sent when the reply finishes).
    if (!conv || !this.mustQueue(conv.id)) return this.dispatch(conv, p, client, opts, files, images);
    const result = this.enqueue(conv, p, client, opts, files, images, clientTurnId);
    if (clientTurnId) this.rememberClientTurn(clientTurnId, { result });
    return result;
  }

  /** Store the user message and start its reply now. `ids`: the ids promised when it was queued. */
  private dispatch(conv: ConvRow | undefined, params: SendParams, client: Client | null, opts: TurnOptions, files: PreparedFile[], images: string[], ids?: { user: string; assistant: string }): TurnResult {
    // A locked phone's message (queued ones and ones resumed after a restart keep it in their params).
    if (params.locked === true && !opts.locked) opts = { ...opts, locked: true };
    const text = params.text;
    const choice = this.pickModel(conv, params.provider, params.model);
    if (!conv) conv = this.createConversation(choice);
    else conv = this.switchModel(conv, choice);
    // Only a reply that is already being stopped can still be here: the new turn waits (briefly) for it
    // to wind down so providers with one live turn per session never see two.
    const prev = this.active.get(conv.id);
    if (prev && !prev.ac.signal.aborted) this.abortTurn(prev);

    const source = params.source!;
    const now = Date.now();
    const userMsg: ChatMessage = { id: ids?.user ?? shortId("m_"), conversationId: conv.id, role: "user", text, createdAt: now, source };
    const assistantMessageId = ids?.assistant ?? shortId("m_");
    const clientTurnId = checkClientTurnId(params.clientTurnId);
    this.d.db.tx(() => {
      this.insertMessage(userMsg);
      if (files.length) this.storeAttachments(userMsg, files);
      if (ids) this.d.db.run("DELETE FROM chat_queue WHERE id = ?", ids.user);
      if (clientTurnId) this.rememberClientTurn(clientTurnId, { result: {
        conversationId: userMsg.conversationId, userMessageId: userMsg.id, assistantMessageId, ...(ids ? { queued: true } : {}),
      } });
    });
    if (files.length) userMsg.attachments = files.map((f) => toAttachment({ id: f.id, message_id: userMsg.id, name: f.name, mime: f.mime, bytes: f.bytes, kind: f.kind, thumb: f.thumb ?? null, text: null, chars: (f.text ?? "").length, data: null }));
    this.d.db.run("UPDATE conversations SET updated_at = ?, settled_at = NULL WHERE id = ?", now, conv.id);
    this.d.hub.emit("message.created", userMsg);
    const payload = this.payload(userMsg.text, files, images);
    return this.startTurn(conv, userMsg, payload, { wantAudio: params.wantAudio, clientTurnId }, client, opts, prev?.done, assistantMessageId);
  }

  /**
   * chat.send with attachments: validates and converts the files (PDF/Office text extraction is async),
   * then sends. Idempotent like send (a resend with the same clientTurnId returns the original turn).
   */
  async submit(params: SendParams, client: Client | null, opts: TurnOptions = {}): Promise<TurnResult> {
    if (!params.files?.length) return this.send(params, client, opts);
    const id = checkClientTurnId(params.clientTurnId);
    this.prepareQueued();
    if (id && this.clientTurn(id)) return this.send(params, client, opts);
    const files = await prepareFiles(params.files);
    return this.send(params, client, opts, files);
  }

  /** The tools a turn offers its model. ask_frontier is for standard-tier models only (a frontier model consulting another is only cost). */
  private turnTools(tier: ReturnType<typeof modelTier>) {
    return this.d.registry.specs((t) => t.name !== "ask_frontier" || tier === "standard");
  }

  /**
   * A turn is likely soon (the phone app came to the front, the PC came back into use, the wake word): get its brain
   * ready the way runTurn would ask for it (Provider.prewarm), and the memory embedder. `conversationId` is the chat on
   * screen; none = a new chat. Nothing for a chat with a reply running. Never throws.
   */
  prewarm(p: { conversationId?: string | null; voice?: boolean; task?: TaskKind }): void {
    try {
      this.d.memory.warm();
      const conv = p.conversationId ? this.convRow(p.conversationId) : undefined;
      if (p.conversationId && !conv) return;
      if (conv && this.active.has(conv.id)) return;
      const s = this.d.settings.get();
      const rule = s.taskRouting?.enabled && p.task && !(p.task === "other" && conv?.pinned) ? s.taskRouting.rules[p.task] : undefined;
      const r = rule?.primary ?? this.resolveModel(conv);
      const provider = this.d.providers[r.provider];
      if (!provider?.prewarm || !r.model) return;
      const session = conv ? sessionFor(conv, r) : undefined;
      void provider
        .prewarm({
          conversationId: conv?.id ?? "",
          model: r.model,
          system: buildSystemPrompt(s),
          tools: rule ? this.d.registry.specs(t => t.name !== "ask_frontier") : this.turnTools(modelTier(r.provider, r.model)),
          voice: !!p.voice,
          builtinWeb: s.autonomy !== "confirm-all",
          ...(rule ? { effort: rule.effort, taskEffort: true } : !p.voice && s.claudeEffort ? { effort: s.claudeEffort } : {}),
          session,
        })
        .catch(() => {});
    } catch (e) {
      this.d.log.debug("prewarm skipped", { err: errMsg(e) });
    }
  }

  /** Provider/model for a turn (resolveModel), checked. */
  private pickModel(conv: ConvRow | undefined, p?: ProviderId | null, m?: string | null): ResolvedModel {
    const r = this.resolveModel(conv, p, m);
    if (!this.d.providers[r.provider]) throw new Error(`Unknown provider: ${r.provider}`);
    if (!r.model) throw new Error("No model selected. Install a local model in Settings → Models.");
    return r;
  }

  /** Store the conversation's model for this turn (and whether it's pinned); a new model starts a new native session. */
  private switchModel(conv: ConvRow, r: ResolvedModel): ConvRow {
    const pinned = r.pinned ? 1 : 0;
    if (conv.provider === r.provider && conv.model === r.model) {
      if ((conv.pinned ?? 1) === pinned) return conv;
      this.d.db.run("UPDATE conversations SET pinned = ? WHERE id = ?", pinned, conv.id);
      return this.convRow(conv.id)!;
    }
    this.d.providers[conv.provider]?.closeSession?.(conv.id);
    this.d.db.run("UPDATE conversations SET provider = ?, model = ?, pinned = ?, session_json = NULL WHERE id = ?", r.provider, r.model, pinned, conv.id);
    return this.convRow(conv.id)!;
  }

  /**
   * conversations.setModel: pin a chat to a model, or (provider null) let it follow the default again.
   * Applies to the next reply; a reply in progress finishes on the model it started with.
   */
  setModel(id: string, provider: ProviderId | null | undefined, model?: string | null): ConversationSummary {
    const conv = this.convRow(id);
    if (!conv) throw new Error("Conversation not found.");
    if (!provider && !model) {
      this.d.db.run("UPDATE conversations SET pinned = 0 WHERE id = ?", id);
    } else {
      const r = this.pickModel(conv, provider, model);
      if (!this.active.has(id)) this.switchModel(conv, r);
      else if (conv.provider !== r.provider || conv.model !== r.model) {
        // Busy: don't close the session under the running turn; runTurn closes it when that turn ends.
        this.d.db.run("UPDATE conversations SET provider = ?, model = ?, pinned = 1, session_json = NULL WHERE id = ?", r.provider, r.model, id);
      } else this.d.db.run("UPDATE conversations SET pinned = 1 WHERE id = ?", id);
    }
    const s = this.summary(id)!;
    this.d.hub.emit("conversation.updated", s);
    return s;
  }

  /** What the provider receives for the user turn. */
  private payload(text: string, files: PreparedFile[], images?: string[]): TurnPayload {
    const imgs = [...(images ?? []), ...files.filter((f) => f.data).map((f) => f.data!.toString("base64"))];
    return { text: files.length ? modelTurnText(text, files) : text, ...(imgs.length ? { images: imgs } : {}) };
  }

  /** Create the assistant message and start streaming it. */
  private startTurn(conv: ConvRow, userMsg: ChatMessage, payload: TurnPayload, audio: { wantAudio?: boolean; clientTurnId?: string }, client: Client | null, opts: TurnOptions, prevDone?: Promise<void>, assistantId?: string): TurnResult {
    this.unanswered.delete(conv.id);
    const asst: ChatMessage = { id: assistantId ?? shortId("m_"), conversationId: conv.id, role: "assistant", text: "", createdAt: Math.max(Date.now(), userMsg.createdAt + 1), provider: conv.provider, model: conv.model };
    this.d.hub.emit("message.created", asst);
    const running = this.runTurn(conv, userMsg, asst, payload, audio, client, opts, prevDone)
      .catch((e) => this.d.log.error("turn crashed", { err: errMsg(e) }))
      .finally(() => this.audioReplies.delete(asst.id));
    const t = this.active.get(conv.id);
    if (t && t.assistantMessageId === asst.id) t.done = running;
    return { conversationId: conv.id, userMessageId: userMsg.id, assistantMessageId: asst.id };
  }

  /** Resolves when the conversation's current turn has finished (immediately when idle). */
  async turnDone(conversationId: string): Promise<ChatMessage | undefined> {
    await this.active.get(conversationId)?.done;
    const row = this.d.db.get<MsgRow>("SELECT * FROM messages WHERE conversation_id = ? AND role = 'assistant' ORDER BY created_at DESC, rowid DESC LIMIT 1", conversationId);
    return row ? toMessage(row) : undefined;
  }

  /**
   * Resolves with one reply (chat.send's assistantMessageId) once its own turn has finished: it may have waited its
   * turn behind another in the chat, which turnDone doesn't see.
   */
  async replyDone(conversationId: string, assistantMessageId: string): Promise<ChatMessage | undefined> {
    for (;;) {
      const live = this.active.get(conversationId);
      const queued = (this.queues.get(conversationId) ?? []).some((q) => q.assistantMessageId === assistantMessageId);
      if (!queued && live?.assistantMessageId !== assistantMessageId) break;
      if (live?.done) await live.done;
      await new Promise((r) => setTimeout(r, 120));
    }
    const row = this.d.db.get<MsgRow>("SELECT * FROM messages WHERE id = ?", assistantMessageId);
    return row ? toMessage(row) : undefined;
  }

  /** Replies (assistant message ids) that were stopped before they finished, the last 64 in this run. */
  private stoppedReplies = new Set<string>();

  /** The reply was stopped (Stop, a newer message in a voice chat, the chat deleted) rather than finished. */
  wasStopped(assistantMessageId: string): boolean {
    return this.stoppedReplies.has(assistantMessageId);
  }

  /** Delete every message after `m` (same conversation); emits messages.removed. Returns the ids. */
  private removeAfter(m: MsgRow): string[] {
    this.snapshots.delete(m.conversation_id);
    const rid = this.d.db.get<{ r: number }>("SELECT rowid AS r FROM messages WHERE id = ?", m.id)!.r;
    const ids = this.d.db
      .all<{ id: string }>("SELECT id FROM messages WHERE conversation_id = ? AND (created_at > ? OR (created_at = ? AND rowid > ?)) ORDER BY created_at ASC, rowid ASC", m.conversation_id, m.created_at, m.created_at, rid)
      .map((r) => r.id);
    if (!ids.length) return ids;
    this.d.db.tx(() => {
      for (const id of ids) {
        this.d.db.run("DELETE FROM attachments WHERE message_id = ?", id);
        this.d.db.run("DELETE FROM messages WHERE id = ?", id);
      }
    });
    this.d.hub.emit("messages.removed", { conversationId: m.conversation_id, messageIds: ids });
    return ids;
  }

  /** The provider's native session (Claude/Codex) still holds the removed turns: start a fresh one,
   *  seeded from the stored history, so the model only sees what's left. */
  private resetSession(conv: ConvRow): ConvRow {
    this.d.providers[conv.provider]?.closeSession?.(conv.id);
    this.d.db.run("UPDATE conversations SET session_json = NULL WHERE id = ?", conv.id);
    return this.convRow(conv.id)!;
  }

  /** Validate the model before edit or retry removes any history. Even the same model needs a fresh session. */
  private replaceReplies(conv: ConvRow, row: MsgRow, provider?: ProviderId | null, model?: string | null): ConvRow {
    const choice = this.pickModel(conv, provider, model);
    if (choice.provider === "local" && this.d.localModelMissing?.()) throw new Error("The local model isn't installed. Set it up in Settings → Models or choose another model.");
    this.removeAfter(row);
    const next = this.switchModel(conv, choice);
    return next.provider === conv.provider && next.model === conv.model ? this.resetSession(next) : next;
  }

  /** chat.retry: drop the replies after the last user message and answer it again. */
  retry(p: RpcMethods["chat.retry"]["params"], client: Client | null): TurnResult {
    let conv = this.convRow(String(p?.conversationId ?? ""));
    if (!conv) throw new Error("Conversation not found.");
    if (this.active.has(conv.id)) throw new Error(BUSY_ERROR);
    const last = this.d.db.get<MsgRow>("SELECT * FROM messages WHERE conversation_id = ? AND role = 'user' ORDER BY created_at DESC, rowid DESC LIMIT 1", conv.id);
    if (!last) throw new Error("There's no message to answer again.");
    // Preserve restrictive Ask-panel hints even though the old answer and its tab may go away.
    const routing = this.d.settings.get().taskRouting?.enabled;
    const retryTask = routing ? this.previousTask(conv.id, last.id) : undefined;
    // Reject incompatible explicit choices before deleting a good answer or
    // changing the chat's pin. A retry with another model pins the chat.
    if (routing && last.source !== "system" && (p.provider || p.model)) {
      const hint = this.attachmentRows("", last.id).get(last.id)?.map(a => a.name).join(" ");
      const match = matchTask(last.text, retryTask ? undefined : this.previousTask(conv.id), false, hint);
      if (retryTask) match.kind = retryTask;
      if (usesTaskRule(match, last.text, true)) {
        const choice = this.pickModel(conv, p.provider, p.model);
        const { provider, model } = choice;
        if (provider !== "codex" && provider !== "claude")
          throw new Error("Choose a Codex or Claude model to retry this task, or turn off Models by task in Settings.");
        if (!allowedTaskModel(match.kind, { provider, model }))
          throw new Error(/astra/i.test(model) ? "Astra is excluded for this task. Choose another model." : "Choose a valid model for this task.");
      }
    }
    conv = this.replaceReplies(conv, last, p.provider, p.model);
    this.d.db.run("UPDATE conversations SET updated_at = ?, settled_at = NULL WHERE id = ?", Date.now(), conv.id);
    const userMsg = toMessage(last);
    const files = this.storedFiles(last.id);
    if (files.length) userMsg.attachments = this.attachmentRows("", last.id).get(last.id)?.map(toAttachment);
    // A briefing's reply came from data gathered for it (and its widgets): answering the bare "Briefing,
    // please." again would lose both, so gather them again.
    const briefing = userMsg.source === "system" && userMsg.text === BRIEFING_PROMPT && this.d.briefingOptions;
    const opts: TurnOptions = briefing ? { prepare: () => this.d.briefingOptions!() } : { noQuick: true, retryTask };
    if ((p.provider || p.model) && (conv.provider === "claude" || conv.provider === "codex"))
      opts.retryModel = { provider: conv.provider, model: conv.model };
    return this.startTurn(conv, userMsg, this.payload(userMsg.text, files), { wantAudio: p.wantAudio }, client, opts);
  }

  /** chat.edit: change a user message's text, drop everything after it and answer again. */
  edit(p: RpcMethods["chat.edit"]["params"], client: Client | null): TurnResult {
    let conv = this.convRow(String(p?.conversationId ?? ""));
    if (!conv) throw new Error("Conversation not found.");
    if (this.active.has(conv.id)) throw new Error(BUSY_ERROR);
    const row = this.d.db.get<MsgRow>("SELECT * FROM messages WHERE id = ? AND conversation_id = ?", String(p.messageId ?? ""), conv.id);
    if (!row) throw new Error("Message not found.");
    if (row.role !== "user") throw new Error("Only your own messages can be edited.");
    const text = String(p.text ?? "").trim();
    if (text.length > 100_000) throw new Error("Message is too long.");
    const files = this.storedFiles(row.id);
    if (!text && !files.length) throw new Error("Message is empty.");
    conv = this.replaceReplies(conv, row);
    this.d.db.run("UPDATE messages SET text = ? WHERE id = ?", text, row.id);
    this.d.db.run("UPDATE conversations SET updated_at = ?, settled_at = NULL WHERE id = ?", Date.now(), conv.id);
    const userMsg: ChatMessage = { ...toMessage(row), text };
    if (files.length) userMsg.attachments = this.attachmentRows("", row.id).get(row.id)?.map(toAttachment);
    this.d.hub.emit("message.updated", userMsg);
    return this.startTurn(conv, userMsg, this.payload(text, files), { wantAudio: p.wantAudio }, client, {});
  }

  private history(conversationId: string, excludeIds: string[], limit = 60, since = 0): HistoryTurn[] {
    const rows = this.d.db
      .all<MsgRow>("SELECT id, role, text, trace_json FROM messages WHERE conversation_id = ? AND role IN ('user','assistant') AND created_at >= ? ORDER BY created_at DESC, rowid DESC LIMIT ?", conversationId, since, limit)
      .filter((r) => !excludeIds.includes(r.id))
      .reverse();
    // Attached documents stay part of the conversation: their text rides along with the user turn.
    // Only the bounded history window needs attachment text. No image bytes or thumbnails.
    const byMessage = new Map<string, AttRow[]>();
    if (rows.length) {
      const params = rows.map(() => "?").join(",");
      const files = this.d.db.all<AttRow>(
        "SELECT id, message_id, name, mime, bytes, kind, text, chars FROM attachments WHERE message_id IN (" + params + ") ORDER BY seq",
        ...rows.map(r => r.id),
      );
      for (const file of files) {
        const group = byMessage.get(file.message_id) ?? [];
        group.push(file);
        byMessage.set(file.message_id, group);
      }
    }
    return rows.map((r) => {
      const t: HistoryTurn = { role: r.role as "user" | "assistant", text: r.text };
      const attachments = byMessage.get(r.id);
      if (attachments) {
        const files = this.preparedFiles(attachments);
        const docs = files.filter((f) => f.kind !== "image");
        const imgs = files.filter((f) => f.kind === "image");
        if (!t.text) t.text = `(sent ${files.length === 1 ? "a file" : `${files.length} files`})`;
        if (imgs.length) t.text += `\n(Attached image${imgs.length > 1 ? "s" : ""}: ${imgs.map((f) => f.name).join(", ")})`;
        if (docs.length) t.attachments = attachmentBlock(docs.map((d) => ({ name: d.name, text: d.text ?? "", note: d.note })), ATTACH_TEXT_BUDGET);
      }
      if (r.trace_json) {
        try {
          t.trace = JSON.parse(r.trace_json);
        } catch {}
      }
      return t;
    });
  }

  /**
   * Memories for a turn: the message itself, and the last exchange before it (a follow-up like "and her
   * birthday?" names nobody). The embedder gets 600 ms; after that the words alone decide (before, a cold embedder
   * meant no memories at all), and the embedding still finishes in the background, loading the model for next time.
   */
  private async relevantMemories(query: string, conversationId?: string, excludeId?: string) {
    const pinned = this.d.memory.pinned(4);
    let hits: { id: string; text: string }[] = [];
    const queries = [query];
    if (conversationId) {
      const prev = this.d.db
        .all<{ role: string; text: string }>("SELECT role, text FROM messages WHERE conversation_id = ? AND id != ? AND role IN ('user','assistant') ORDER BY created_at DESC, rowid DESC LIMIT 2", conversationId, excludeId ?? "")
        .reverse();
      const last = prev.map((m) => truncate(m.text.replace(/\s+/g, " "), 300)).join(" ");
      if (last.trim()) queries.push(`${last} ${query}`.slice(0, 900));
    }
    let timer: NodeJS.Timeout | undefined;
    try {
      // The outer limit only guards against a stuck database read; the store itself stops waiting at 600 ms.
      hits = await Promise.race([this.d.memory.search(queries, 6, undefined, { waitMs: 600 }), new Promise<never[]>((r) => (timer = setTimeout(() => r([]), 2500)))]);
    } catch {}
    clearTimeout(timer);
    const seen = new Set<string>();
    return [...hits, ...pinned].filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true))).slice(0, 8);
  }

  /** Read the last completed reply, so a retry/edit (whose old replies were removed)
   * and a queued follow-up both see the right task, even after a restart. */
  private previousTask(id: string, after?: string): TaskKind | undefined {
    const key = this.d.db.get<{ task_kind: TaskKind }>(
      "SELECT task_kind FROM messages WHERE conversation_id = ? AND role = 'assistant'" +
      (after ? " AND rowid > (SELECT rowid FROM messages WHERE id = ?)" : "") +
      " ORDER BY created_at DESC, rowid DESC LIMIT 1", id, ...(after ? [after] : []),
    )?.task_kind;
    return key && taskKinds.includes(key) ? key : undefined;
  }

  private async chooseTask(routing: TaskRouting, match: TaskMatch, override?: TaskModel): Promise<TaskDecision> {
    const rule = routing.rules[match.kind];
    const first = match.requested ? (/terra|astra/.test(match.requested) ? "codex" : "claude") : (override ?? rule.primary).provider;
    const infos: ProviderInfo[] = [];
    const check = async (id: "codex" | "claude") => {
      const info = await this.d.providers[id]?.info().catch(() => null);
      if (info) infos.push(info);
    };
    await check(first);
    let result = decideTask(match, rule, infos, override);
    if ("error" in result && !match.requested && !override && rule.backup && rule.backup.provider !== first) {
      await check(rule.backup.provider);
      result = decideTask(match, rule, infos);
    }
    return result;
  }

  private async runTurn(conv: ConvRow, userMsg: ChatMessage, asst: ChatMessage, payload: TurnPayload, params: { wantAudio?: boolean; clientTurnId?: string }, client: Client | null, opts: TurnOptions, prevDone?: Promise<void>): Promise<void> {
    const d = this.d;
    const s = d.settings.get();
    const voice = d.voice();
    const latency = opts.latency;
    latency?.mark("dispatch");
    const desktopVoice = userMsg.source === "desktop-voice" || !!opts.speakDesktop;
    const isVoice = desktopVoice || userMsg.source === "phone-voice" || userMsg.source === "pc-voice" || (!!params.wantAudio && userMsg.source !== "phone-text" && userMsg.source !== "desktop-text");
    const ac = new AbortController();
    const turn: ActiveTurn = {
      conversationId: conv.id,
      assistantMessageId: asst.id,
      ac,
      desktopVoice,
      speech: desktopVoice && s.voice.speakReplies && voice?.canSpeakHere() ? new SpeechSession(voice, { target: "desktop", latency, resumable: userMsg.source === "desktop-voice" }) : null,
      clientSpeech: null,
    };
    // Gated on having a voice, not on the wake word worker (a crash of it mustn't silence the phone).
    if (params.wantAudio && client && voice?.canSpeak()) {
      const streamId = shortId("tts_");
      let heard = false;
      turn.clientSpeech = new SpeechSession(voice, {
        conversational: true,
        target: (chunk) => {
          // From the message arriving to its first spoken audio going out (scripts/turn-latency.ts reads it).
          if (!heard) {
            heard = true;
            d.log.info("first audio", { conversationId: conv.id, ms: Date.now() - userMsg.createdAt });
          }
          d.hub.emitTo(client, "tts.chunk", { streamId, seq: chunk.seq, final: chunk.final, sampleRate: chunk.sampleRate, wavBase64: chunk.wav.toString("base64"), clientTurnId: checkClientTurnId(params.clientTurnId) });
        },
      });
      this.audioReplies.set(asst.id, { clientId: client.id, speech: turn.clientSpeech });
    }
    this.active.set(conv.id, turn);
    if (desktopVoice) voice?.setThinking(userMsg.source === "desktop-voice" && turn.speech ? ac.signal : undefined);
    if (prevDone) {
      let wait: NodeJS.Timeout | undefined;
      await Promise.race([prevDone, new Promise((r) => (wait = setTimeout(r, 8000)))]);
      clearTimeout(wait);
    }
    if (opts.prepare) {
      const more = await opts.prepare().catch((e) => (d.log.warn("couldn't gather the turn's data", { err: errMsg(e) }), undefined));
      opts = { ...opts, ...(more ?? {}) };
    }

    // A quick command (quick.ts): its tool and a few words, no model. Not for routines, calls, the briefing, files.
    let quick: QuickPlan | null = null;
    if (!opts.routine && !opts.call && !opts.noQuick && !opts.presetCalls && !opts.extraContext && userMsg.source !== "system" && payload.text === userMsg.text && !payload.images?.length) {
      try {
        quick = (await d.quickTurn?.(userMsg.text, { source: userMsg.source, client, locked: !!opts.locked })) ?? null;
      } catch (e) {
        d.log.warn("quick command check failed", { err: errMsg(e) });
      }
    }

    // The browser's Ask panel: which page is in front, read now (a quick command above needs none). Its title and
    // address are the site's words, so the turn starts as one that has read outside text (risky steps ask first).
    let askOutside: string | undefined;
    let pageHint = "";
    if (opts.browserAsk && !quick) {
      let ask: ReturnType<NonNullable<ChatDeps["browserAskContext"]>> = null;
      try {
        ask = d.browserAskContext?.(opts.browserTab) ?? null;
      } catch (e) {
        d.log.warn("couldn't read the browser's page for the Ask panel", { err: errMsg(e) });
      }
      if (ask) {
        opts = { ...opts, extraContext: [...(opts.extraContext ?? []), ask.text] };
        askOutside = ask.outside;
        pageHint = ask.text;
      }
    }

    // Local model held unloaded: this one turn goes to a cloud model, or says it's paused.
    const chat = conv;
    // Recall and checking the chosen provider are independent. Neither needs to
    // delay the other. Quick commands and locked turns never start recall.
    const t0 = performance.now();
    let recallMs = 0;
    if (!quick && !opts.locked) latency?.mark("recall");
    const recall = quick || opts.locked ? [] : this.relevantMemories(userMsg.text || payload.text.slice(0, 500), conv.id, userMsg.id)
      .catch(e => { d.log.warn("recall failed", { err: errMsg(e) }); return []; })
      .finally(() => { recallMs = performance.now() - t0; latency?.mark("recalled"); });
    let task: TaskKind | undefined;
    let routed: TurnToolState["taskModel"];
    let routingError: string | undefined;
    let backup = false;
    let turnEffort: "low" | "medium" | "high" | undefined;
    if (s.taskRouting?.enabled && !quick && !opts.locked && !opts.call && (userMsg.source !== "system" || opts.routine)) {
      try {
        const hint = [pageHint, opts.browserTab?.url, ...userMsg.attachments?.map(a => a.name) ?? []].join(" ");
        const previous = this.previousTask(conv.id);
        // A speculative match never overrides conversation context, attachment hints or edits.
        const match = !previous && !opts.browserAsk && !hint.trim() && opts.voicePlan?.text === userMsg.text
          ? { ...opts.voicePlan.task }
          : matchTask(userMsg.text, previous, opts.browserAsk, hint);
        if (opts.retryTask) match.kind = opts.retryTask;
        // Explicit desktop/screen work keeps its own Claude-only controller. A
        // manually pinned chat still supplies its normal, non-task replies.
        if (usesTaskRule(match, userMsg.text, !!conv.pinned)) {
          task = match.kind;
          const decision = await this.chooseTask(s.taskRouting, opts.retryModel ? { ...match, requested: undefined } : match, opts.retryModel);
          if ("error" in decision) routingError = decision.error;
          else {
            routed = { ...decision.choice, effort: decision.effort };
            backup = decision.backup;
            turnEffort = decision.effort;
            if (conv.provider !== routed.provider || conv.model !== routed.model)
              conv = { ...conv, provider: routed.provider, model: routed.model, session_json: null };
            asst.provider = conv.provider;
            asst.model = conv.model;
          }
        }
      } catch (e) {
        d.log.warn("task routing failed", { err: errMsg(e) });
        routingError = "I couldn't check the model for this task. Try again or check Models by task in Settings.";
      }
    }
    let held: Awaited<ReturnType<NonNullable<ChatDeps["heldTurn"]>>> = null;
    try {
      if (!quick && !task && !routingError) held = (await d.heldTurn?.(conv.provider)) ?? null;
    } catch {}
    if (held && "provider" in held) conv = { ...conv, provider: held.provider, model: held.model, session_json: null };
    // A browser or screen request: this one turn thinks with Opus 5.5 at high effort (agent-intent.ts).
    if (!task && !routingError && !(held && "text" in held) && !quick && !opts.locked) {
      let up: Awaited<ReturnType<NonNullable<ChatDeps["agentTurn"]>>> = null;
      try {
        up = (await d.agentTurn?.(userMsg.text, { provider: conv.provider, model: conv.model }, opts.browserAsk === true)) ?? null;
      } catch {}
      if (up) {
        if (up.provider !== conv.provider || up.model !== conv.model) {
          conv = { ...conv, provider: up.provider, model: up.model, session_json: null };
          asst.provider = up.provider;
          asst.model = up.model;
        }
        turnEffort = up.effort;
      }
    }
    const provider: Provider = quick
      ? {
          id: conv.provider,
          info: async () => ({ id: conv.provider, label: "", available: true, models: [] }),
          runTurn: async (_input, hooks) => {
            const r = quick.tool === null ? null : await hooks.exec(quick.tool, quick.args);
            const said = quick.reply(r?.ok ?? true, r?.result.text ?? "");
            hooks.onDelta(said);
            return { text: said, modelLabel: "Quick command" };
          },
        }
      : held && "text" in held
        ? {
            id: conv.provider,
            info: async () => ({ id: conv.provider, label: "", available: true, models: [] }),
            runTurn: async (_input, hooks) => (hooks.onDelta(held.text), { text: held.text }),
          }
        : d.providers[conv.provider];
    const calls: ToolCallView[] = [...(opts.presetCalls ?? [])];
    for (const call of calls) d.hub.emit("tool.update", { conversationId: conv.id, messageId: asst.id, call });
    let text = "";
    let speechHeld = false;
    let error: string | undefined;
    let trace: LocalMsg[] | undefined;
    let modelLabel: string | undefined;
    let firstTextAt = 0;
    try {
      const memories = await recall;
      if (routingError) throw new Error(routingError);
      // Quick commands done since this chat's model last answered: a model resuming its own session hasn't seen them.
      // A model change starts fresh on both sides of the handoff, so both see them in history.
      const session = opts.locked || quick ? undefined : sessionFor(chat, conv);
      const missed = quick || opts.locked ? undefined : this.quickSince.get(conv.id);
      if (missed) this.quickSince.delete(conv.id);
      if (missed?.length && session) opts = { ...opts, extraContext: [...(opts.extraContext ?? []), `Done without you since your last reply: ${missed.join("; ")}.`] };
      const system = buildSystemPrompt(s);
      const modelName = provider.modelName?.(conv.model) || undefined;
      const context = buildContext({ settings: s, voice: isVoice, devices: d.devices(), memories, modelName, brainWhere: brainWhere(conv.provider), extra: [...(opts.extraContext ?? []), ...(opts.locked ? [LOCKED_NOTE] : (d.turnNotes?.({ conversationId: conv.id, source: userMsg.source, userText: userMsg.text, ...(quick ? { quick: true } : {}) }) ?? []))] });
      const tier = modelTier(conv.provider, conv.model);
      const outside = this.outside;
      const convId = conv.id;
      // A routine's run starts as its own (the chat is reused run after run; a past run's reading isn't carried).
      const taint = startingTaint(userMsg.source, { files: payload.text !== userMsg.text || !!payload.images?.length, briefing: userMsg.text === BRIEFING_PROMPT, carried: opts.routine ? undefined : outside.get(convId) }) ?? askOutside;
      if (taint) outside.set(convId, taint);
      else outside.delete(convId);
      if (outside.size > 500) outside.delete(outside.keys().next().value!);
      const toolState: TurnToolState = {
        ...(routed ? { taskModel: routed } : {}),
        conversationId: conv.id,
        userText: userMsg.text,
        source: userMsg.source,
        messageId: asst.id,
        tier,
        ...turnOrigin(userMsg.source, client, opts.fromDevice, phoneIsPc(s)),
        get tainted() {
          return outside.get(convId);
        },
        set tainted(v) {
          if (v) outside.set(convId, v);
        },
        voice: isVoice,
        signal: ac.signal,
        calls,
        emit: (call) => d.hub.emit("tool.update", { conversationId: conv.id, messageId: asst.id, call }),
        ...(opts.routine?.approved?.length ? { preApproved: { tools: new Set(opts.routine.approved) } } : {}),
        // On a call: the harmless risky tools are just done; their yes to the whole request covers its risky steps
        // and the tools that reach other people (CALL_VOICE_OK).
        ...(opts.locked ? { locked: true } : {}),
        // An Ask-panel turn has read the page's title and address before any tool runs.
        ...(askOutside ? { readOutside: askOutside } : {}),
        ...(opts.call ? { viaCall: true, preApproved: { tools: CALL_JUST_DO, ...(opts.call.voiceYes ? { risky: true, named: CALL_VOICE_OK } : {}) } } : {}),
        confirm: async (req) => {
          const routine = opts.routine;
          const { confirmId, outcome } = d.confirm.request({ conversationId: conv.id, toolName: req.toolName, title: req.title, detail: req.detail, risk: req.risk }, { signal: ac.signal, ...(routine ? { ttlMs: ROUTINE_CONFIRM_MS } : opts.call ? { ttlMs: CALL_CONFIRM_MS } : {}) });
          if (opts.call?.onConfirm) {
            try {
              opts.call.onConfirm({ confirmId, toolName: req.toolName, title: req.title, detail: req.detail, risk: req.risk });
            } catch {}
          }
          if (routine) {
            try {
              d.onRoutineConfirm?.({ routine: routine.label, title: req.title, conversationId: conv.id, confirmId, waitMs: ROUTINE_CONFIRM_MS });
            } catch {}
          }
          if (desktopVoice && turn.speech && voice?.ready()) {
            await turn.speech.flush().catch(() => {});
            if (!ac.signal.aborted && !turn.speech.cancelled()) void d.speakConfirm(conv.id, confirmId, spokenQuestion(req.title, s.persona.honorific));
          } else if (desktopVoice) d.showOverlay("reply");
          const o = await outcome;
          return o === "approved" ? true : o === "timeout" ? "timeout" : false;
        },
      };
      // Stop pressed while this turn was still getting ready: it ends as stopped and never reaches the provider.
      if (ac.signal.aborted) throw new Error("Cancelled.");
      // A one-turn model change leaves the chat on its chosen model. Its old native session would skip this
      // exchange on resume. Close it before the other model runs (even two Claude models can share a live CLI),
      // so both turns use the usual bounded history. Locked turns keep their separate, restricted session.
      if (chat.session_json && !session && !opts.locked && !quick) this.resetSession(chat);
      const deferHistory = provider.lazyHistory === true && !!session;
      let prior: HistoryTurn[] | undefined;
      const history = () => prior ??= opts.locked ? this.history(conv.id, [userMsg.id], LOCKED_HISTORY_MAX, Date.now() - LOCKED_HISTORY_MS) : this.history(conv.id, [userMsg.id], opts.routine ? ROUTINE_HISTORY : 60);
      // The provider's own tools (Claude's or Codex's web search) count as acting: no claim check then.
      let usedBuiltin = false;
      const turnInput: Parameters<Provider["runTurn"]>[0] = {
          conversationId: conv.id,
          model: conv.model,
          system,
          context,
          history: deferHistory ? [] : history(),
          ...(deferHistory ? { loadHistory: history } : {}),
          ...(routed ? { taskEffort: true } : {}),
          user: { text: payload.text, ...(payload.images?.length ? { images: payload.images } : {}) },
          // ask_frontier is for standard-tier models only (a frontier model consulting another is only cost).
          tools: opts.locked ? d.registry.specs((t) => LOCKED_TOOLS.has(t.name)) : routed ? d.registry.specs(t => t.name !== "ask_frontier") : this.turnTools(tier),
          voice: isVoice,
          signal: ac.signal,
          session,
          builtinWeb: s.autonomy !== "confirm-all" && !opts.locked,
          // A locked turn never runs in a CLI that holds the whole chat (one still open, a spare), nor leaves one behind.
          ...(opts.locked ? { fresh: true } : {}),
          // Voice stays on the provider's quick default; typed turns use the chosen effort.
          ...(turnEffort ? { effort: turnEffort } : !isVoice && s.claudeEffort ? { effort: s.claudeEffort } : {}),
        };
      const offered = turnInput.tools.map(t => t.name);
      const guarded = !quick && conv.provider !== "local" && offered.length > 0;
      // A satellite speaks message.delta itself. Its stream cannot retract a partial
      // word, so batch up to the same safe opening the remote speaker would wait for.
      const paired = guarded && userMsg.source === "pc-voice" ? new SentenceChunker({ conversational: true }) : null;
      const guardSpeech = guarded && (paired || turn.speech || turn.clientSpeech);
      const emitDelta = (delta: string) => d.hub.emit("message.delta", { conversationId: conv.id, messageId: asst.id, delta });
      let pairedSent = 0;
      const sendPaired = (answer: string) => {
        if (!paired) return;
        const delta = answer.startsWith(text.slice(0, pairedSent)) ? answer.slice(pairedSent) : answer;
        if (delta) emitDelta(delta);
        pairedSent = answer.length;
      };
      const speak = (words: string) => {
        turn.speech?.push(words);
        turn.clientSpeech?.push(words);
      };
      const turnHooks: Parameters<Provider["runTurn"]>[1] = {
          onDelta: (delta) => {
            if (ac.signal.aborted) return;
            if (delta) latency?.mark("delta");
            if (!firstTextAt) firstTextAt = Date.now();
            text += delta;
            if (!paired) emitDelta(delta);
            if (speechHeld) return;
            // Check before a clause can leave for either speaker. Include prior words for
            // claims spanning deltas, without rescanning the whole reply for every token.
            if (guardSpeech && !calls.length && !usedBuiltin &&
                claimedAction(text.slice(-delta.length - 512), userMsg.text, offered)) {
              speechHeld = true;
              turn.speech?.discardDraft();
              turn.clientSpeech?.discardDraft();
              return;
            }
            if (paired) {
              if (calls.length || usedBuiltin) sendPaired(text);
              else if (paired.push(delta).length) {
                // A delta can contain a whole sentence plus the start of another
                // ("You're welcome. I've se"). Keep that unfinished sentence here.
                const tail = paired.pendingText();
                const head = text.slice(0, text.length - tail.length);
                sendPaired(text.endsWith(tail) && /[.!?…]$/.test(head) ? text.slice(0, text.length - tail.trimStart().length) : text);
              }
            }
            speak(delta);
          },
          exec: (name, args, callId) => {
            if (ac.signal.aborted) return Promise.reject(new Error("Cancelled."));
            if (!speechHeld) sendPaired(text);
            turn.speech?.commit();
            turn.clientSpeech?.commit();
            const run = d.runner.exec(toolState, name, args, callId);
            // A slow tool on a spoken turn: a soft "on it" sound after 3 s, so the silence isn't mistaken for nothing.
            if (desktopVoice && voice?.workingCue) {
              const cue = setTimeout(() => { if (!ac.signal.aborted) voice.workingCue?.(); }, WORKING_CUE_MS);
              void run.finally(() => clearTimeout(cue)).catch(() => {});
            }
            return run;
          },
          onOutside: (what) => {
            usedBuiltin = true;
            if (!toolState.tainted) toolState.tainted = what;
            toolState.readOutside ??= what;
          },
        };
      if (!quick) latency?.mark("model");
      const out = await provider.runTurn(turnInput, turnHooks);
      if (!quick) latency?.mark("modelDone");
      if (ac.signal.aborted) throw new Error("Cancelled.");
      text = out.text || text;
      trace = out.trace;
      // Claim guard on cloud turns (the local provider holds its reply back and has its own): a reply that says it
      // did something with no tool call behind it gets one quiet second look in the same session.
      const claim = conv.provider !== "local" && !calls.length && !usedBuiltin && !ac.signal.aborted && text.trim() ? claimedAction(text, userMsg.text, offered) : null;
      if (claim) {
        if (guardSpeech) speechHeld = true; // Includes a provider returning final text without streaming it.
        d.log.info("cloud reply claimed an action without a tool call; checking once", { model: conv.model, tool: claim, reply: truncate(text, 120) });
        let again = "";
        const before = calls.length;
        const out2 = await provider
          .runTurn(
            { ...turnInput, loadHistory: undefined, history: [...history(), { role: "user", text: payload.text }, { role: "assistant", text }], user: { text: cloudClaimNudge(claim) }, ...(out.session ? { session: out.session } : {}) },
            { ...turnHooks, onDelta: (delta) => void (again += delta) },
          )
          .catch((e) => (d.log.warn("claim check failed", { err: errMsg(e) }), null));
        if (ac.signal.aborted) throw new Error("Cancelled.");
        again = (out2?.text || again).trim();
        if (out2?.session) out.session = out2.session;
        const stillClaims = !!claimedAction(again, userMsg.text, offered);
        const fixed = claimRecheck(text, again, calls.length > before, stillClaims);
        // A failed recheck does not verify the claim. A paired PC also needs a delta
        // here: without one it reads the original message.done text as a fallback.
        const acted = calls.slice(before).some(c => c.status === "done");
        const answer = !acted && (!out2 || !again || stillClaims) ? NOTHING_DONE : fixed.spoken ?? fixed.text;
        sendPaired(answer);
        if (speechHeld) speak(answer);
        else if (fixed.spoken) speak(`\n${fixed.spoken}`);
        text = fixed.text;
      } else {
        sendPaired(text);
        if (speechHeld) speak(text); // A qualifier or actual tool resolved the claim.
      }
      speechHeld = false;
      // No further text can extend a decimal, abbreviation or URL. Start the last
      // complete phrase while the session and final message are persisted.
      turn.speech?.commit();
      turn.clientSpeech?.commit();
      modelLabel = out.modelLabel ?? (held && "provider" in held ? provider.modelName?.(conv.model) : undefined);
      // A locked turn isn't in the model's saved session either: the next turn hears of it the same way.
      if (routed && task) modelLabel = [modelLabel ?? modelName ?? conv.model, taskNames[task], routed.effort + " effort", ...(backup ? ["backup"] : [])].join(" · ");
      if (quick || opts.locked) {
        const list = this.quickSince.get(conv.id) ?? [];
        list.push(`"${truncate(userMsg.text, 80)}" → "${truncate(text, 80)}"`);
        this.quickSince.set(conv.id, list.slice(-5));
        if (this.quickSince.size > 200) this.quickSince.delete(this.quickSince.keys().next().value!);
      }
      // Only while the chat is still on this model (conversations.setModel may have moved it meanwhile).
      if (out.session && !opts.locked) {
        const temporary = routed && (conv.provider !== chat.provider || conv.model !== chat.model);
        const value = temporary ? { taskModel: { provider: conv.provider, model: conv.model }, taskSession: out.session } : out.session;
        const owner = temporary ? chat : conv;
        d.db.run("UPDATE conversations SET session_json = ? WHERE id = ? AND provider = ? AND model = ?", JSON.stringify(value), conv.id, owner.provider, owner.model);
      }
      d.log.info("turn done", {
        provider: conv.provider,
        ...(task ? { task, backup, effort: turnEffort } : {}),
        model: quick ? `quick:${quick.kind}` : conv.model,
        voice: isVoice,
        ttftMs: out.stats?.ttftMs ? Math.round(out.stats.ttftMs) : undefined,
        tokPerSec: out.stats?.tokPerSec ? Math.round(out.stats.tokPerSec) : undefined,
        totalMs: Math.round(performance.now() - t0),
        tools: calls.map((c) => c.name),
        // Where the wait went (scripts/turn-latency.ts): memory recall before the model, the message to its first
        // text, and how the brain's session was had (Claude: warm, spare, new, resumed).
        recallMs: Math.round(recallMs),
        ...(firstTextAt ? { firstTextMs: firstTextAt - userMsg.createdAt } : {}),
        ...(out.stats?.session ? { session: out.stats.session } : {}),
        source: userMsg.source,
      });
    } catch (e) {
      // The satellite speaks message.done if there were no deltas. If generation failed
      // mid-claim, use the usual failure or cancellation response on that path as well.
      if (speechHeld && userMsg.source === "pc-voice") text = "";
      if (!ac.signal.aborted) {
        error = errMsg(e);
        d.log.warn("turn failed", { provider: conv.provider, model: conv.model, err: error });
      }
    }
    const aborted = ac.signal.aborted;
    if (aborted) {
      // For whoever waits on this reply (a routine keeping its promise open): stopped, even with words already said.
      this.stoppedReplies.add(asst.id);
      if (this.stoppedReplies.size > 64) this.stoppedReplies.delete(this.stoppedReplies.values().next().value!);
    }
    // The raw error is in the log ("turn failed"); the reply and the message's error line get the plain sentence.
    if (error) error = routingError ?? friendlyTurnError(conv.provider, error);
    if (routingError) modelLabel = "Choose a model";
    if (!text.trim() && !aborted) {
      const fallback = error ?? "I'm afraid I have nothing to add.";
      text = fallback;
      d.hub.emit("message.delta", { conversationId: conv.id, messageId: asst.id, delta: fallback });
      turn.speech?.push(fallback);
      turn.clientSpeech?.push(fallback);
    }
    const final: ChatMessage = { ...asst, text: text.trim(), toolCalls: calls.length ? calls : undefined, ...(error ? { error } : {}), ...(modelLabel ? { modelLabel } : {}) };
    if (aborted && !final.text) final.text = "(stopped)";
    const after = this.convRow(conv.id);
    if (aborted && this.stopping && !text.trim() && after) {
      // Cut off by core stopping before anything was said: no "(stopped)" reply, so the next start offers "Answer this".
      if (this.active.get(conv.id) === turn) this.active.delete(conv.id);
      turn.speech?.cancel();
      turn.clientSpeech?.cancel();
      return;
    }
    if (!after) {
      // Deleted while this turn ran: release everything and persist nothing.
      this.queues.delete(conv.id);
      if (this.active.get(conv.id) === turn) this.active.delete(conv.id);
      turn.speech?.cancel();
      turn.clientSpeech?.cancel();
      if (desktopVoice && this.activeVoiceTurn() === undefined) voice?.endTurn({ followUp: false });
      return;
    }
    let saved = false;
    try {
      this.insertMessage(final, trace, task);
      saved = true;
      d.db.run("UPDATE conversations SET updated_at = ? WHERE id = ?", Date.now(), conv.id);
    } catch (e) {
      d.log.warn("couldn't persist reply", { err: errMsg(e) });
    } finally {
      if (this.active.get(conv.id) === turn) this.active.delete(conv.id);
    }
    // The chat moved to another model while this turn ran (conversations.setModel): its session is done.
    if (after.provider !== conv.provider || after.model !== conv.model) provider.closeSession?.(conv.id);
    d.hub.emit("message.done", final);
    const sum = this.summary(conv.id);
    if (sum) d.hub.emit("conversation.updated", sum);
    if (saved && !aborted && opts.routine) {
      try {
        d.onRoutineReply?.(opts.routine, final);
      } catch (e) {
        d.log.warn("couldn't report routine reply", { id: opts.routine.id, err: errMsg(e) });
      }
    }

    // Speech: finish (wait for playback) then hand the mic back.
    // A question listens for the answer; any other spoken answer to something said keeps the mic open a few seconds
    // (Settings.voice.followUp) for "and tomorrow?" without the wake word.
    const listenOn = desktopVoice && !aborted && !this.queues.get(conv.id)?.some((q) => !q.view.held);
    const followUp = listenOn && /\?\s*$/.test(stripMarkdown(final.text));
    const open = listenOn && !followUp && !error && !!turn.speech && userMsg.source === "desktop-voice" && s.voice.followUp !== false;
    await Promise.all([turn.speech?.flush().catch(() => {}), turn.clientSpeech?.flush().catch(() => {})]);
    if (desktopVoice && !ac.signal.aborted && this.activeVoiceTurn() === undefined)
      voice?.endTurn(turn.speech?.cancelled() ? {} : { followUp, open });
    // The next waiting message (after the spoken reply, so replies never talk over each other).
    this.drain(conv.id);

    if (!aborted && !error) {
      if (!conv.titled) void this.autoTitle(conv.id, !!quick);
      // Not after a locked phone's turn: whoever holds the phone could plant (or replace) the owner's memories.
      if (userMsg.source !== "system" && !quick && !opts.locked && !routingError) d.extractor.schedule(conv.id);
      // Nor the proactive hook: it learns habits from the ask and can post "shall I make that a routine?" into this
      // chat, which a locked phone's sheet would show to whoever holds it.
      if (!opts.locked) try {
        d.onTurnDone?.({ conversationId: conv.id, source: userMsg.source, userText: userMsg.text, tools: calls.map((c) => c.name), voice: isVoice });
      } catch (e) {
        d.log.warn("turn hook failed", { err: errMsg(e) });
      }
    }
  }

  private async autoTitle(conversationId: string, quick: boolean): Promise<void> {
    const rows = this.d.db.all<MsgRow>("SELECT id, role, text FROM messages WHERE conversation_id = ? ORDER BY created_at ASC LIMIT 4", conversationId);
    const first = rows.find((r) => r.role === "user");
    if (!first) return;
    let title = "";
    // A quick answer also skips the background title model. Use the first-message title below.
    if (!quick) try {
      const excerpt = rows.map((r) => `${r.role}: ${truncate(r.text, 300)}`).join("\n");
      title = await this.d.fastComplete(
        "You name chat conversations. Reply with ONLY a 2-5 word title in Title Case. No quotes, no emoji, no trailing punctuation.",
        excerpt,
        { maxTokens: 16 },
      );
      title = title.split("\n")[0].replace(/^["'“”‘’\s#*]+|["'“”‘’\s.!*]+$/g, "").replace(/^title:\s*/i, "").slice(0, 60);
    } catch {}
    if (!title || title.split(/\s+/).length > 9) {
      const names = first.text.trim() ? "" : this.d.db.all<{ name: string }>("SELECT name FROM attachments WHERE message_id = ? ORDER BY seq", first.id).map(f => f.name).join(", ");
      title = truncate((first.text.trim() || names || "New conversation").replace(/\s+/g, " "), 48);
    }
    const cur = this.convRow(conversationId);
    if (!cur || cur.titled) return;
    this.d.db.run("UPDATE conversations SET title = ?, titled = 1 WHERE id = ?", title, conversationId);
    const s = this.summary(conversationId);
    if (s) this.d.hub.emit("conversation.updated", s);
  }

  /** ADDITIVE (1.4): a system-originated assistant message (a call's outcome and transcript). */
  /** `toolCalls` (ADDITIVE, 1.10): finished widgets shown with it (an errand's comparison table and report card). */
  postAssistant(conversationId: string, text: string, toolCalls?: ToolCallView[]): ChatMessage | null {
    const conv = this.convRow(conversationId);
    if (!conv) return null;
    const m: ChatMessage = { id: shortId("m_"), conversationId, role: "assistant", text, createdAt: Date.now(), provider: conv.provider, model: conv.model, ...(toolCalls?.length ? { toolCalls } : {}) };
    this.insertMessage(m);
    this.d.db.run("UPDATE conversations SET updated_at = ? WHERE id = ?", m.createdAt, conversationId);
    this.d.hub.emit("message.done", m);
    const sum = this.summary(conversationId);
    if (sum) this.d.hub.emit("conversation.updated", sum);
    return m;
  }

  /**
   * ADDITIVE (2026-11-24): a routine's chat for its next run: the chat exists, isn't busy and isn't full yet. Its
   * native session is dropped, so the run starts small (seeded with the last few runs, TurnOptions.routine).
   */
  routineChat(id: string | undefined, maxMessages: number): string | undefined {
    const conv = id ? this.convRow(id) : undefined;
    if (!conv || this.active.has(conv.id) || this.queues.get(conv.id)?.length || Number(conv.message_count ?? 0) >= maxMessages) return undefined;
    this.resetSession(conv);
    return conv.id;
  }

  /** A new, empty conversation (e.g. for a routine or the briefing). */
  newConversation(provider: ProviderId, model: string, title: string): string {
    return this.createConversation({ provider, model, pinned: true }, title).id;
  }

}

function toSummary(r: ConvRow): ConversationSummary {
  return {
    id: r.id,
    title: r.title,
    updatedAt: Number(r.updated_at),
    createdAt: Number(r.created_at),
    provider: r.provider,
    model: r.model,
    messageCount: Number(r.message_count ?? 0),
    settledAt: r.settled_at == null ? null : Number(r.settled_at),
    ...(r.pinned_at != null ? { pinnedAt: Number(r.pinned_at) } : {}),
  };
}

export function spokenQuestion(title: string, honorific: string): string {
  let q = title.trim().replace(/\?+$/, "");
  q = q.replace(/^(run|start|send|delete|write|lock|put|type|call|open|set)\b/i, (m) => m.toLowerCase());
  return `Shall I ${q.charAt(0).toLowerCase() + q.slice(1)}${honorific ? `, ${honorific}` : ""}?`;
}

/**
 * Errors the providers already word for the user (what happened and what to do): shown and spoken as they are.
 * Anything else is a raw error (a server's text, a code, a stack) and is replaced by a plain sentence; the raw text
 * stays in core.log ("turn failed").
 */
const WRITTEN_FOR_USER =
  /^(The local model |Claude's usage limit |All \d+ Claude accounts |Your Claude API credits |None of your Claude accounts |Claude isn't (signed in|set up)|Codex's usage limit |Codex isn't signed in|No model selected)/;
const NO_NETWORK = /ECONNREFUSED|ECONNRESET|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|fetch failed|socket hang up|getaddrinfo|network (error|is unreachable)/i;
const ANOTHER_MODEL = "pick another model for this chat";

const brainName = (provider: ProviderId) => (provider === "claude" ? "Claude" : provider === "codex" ? "Codex" : "The local model");

/**
 * The reply (spoken too) and the message's error line when a turn failed: one plain sentence that says what
 * happened and what to do next, never a server's own text or an error code.
 */
export function friendlyTurnError(provider: ProviderId, err: string): string {
  const e = err.trim();
  // A usage limit is a statement of fact from the provider; say how to carry on meanwhile.
  if (/^(Claude's usage limit |All \d+ Claude accounts |Codex's usage limit )/.test(e)) return `${e.replace(/\.?$/, ".")} Until then, ${ANOTHER_MODEL}.`;
  if (WRITTEN_FOR_USER.test(e)) return e;
  if (/exceeds? the available context size|context size|context (length|window)|prompt is too long/i.test(e))
    return provider === "claude" || provider === "codex"
      ? "This chat has grown too long for the model. Start a new chat and ask again."
      : "That was too much for the local model's memory. Try a new chat or a shorter message, or pick a cloud model in Settings → Models.";
  if (provider === "ollama" && (NO_NETWORK.test(e) || /isn't running|not running/i.test(e)))
    return "I can't reach Ollama, the local model server. Start Ollama, or pick another model in Settings → Models.";
  if (/model.*not found|\bpull\b/i.test(e)) return "That model isn't installed yet. Install it in Settings → Models, or pick another one.";
  if (NO_NETWORK.test(e)) return `I couldn't reach ${provider === "local" ? "the local model" : brainName(provider)} just now. Check this PC's internet connection, then try again.`;
  if (/overloaded|\b(500|502|503|529)\b|internal server error|service unavailable/i.test(e))
    return `${brainName(provider)} is having trouble on its side right now. Try again in a minute, or ${ANOTHER_MODEL}.`;
  if (/stopped before it finished|closed unexpectedly/i.test(e)) return `${brainName(provider)} stopped before it finished. Try again.`;
  return `${brainName(provider)} couldn't answer that because of an error. Try again, and if it keeps happening, ${ANOTHER_MODEL}.`;
}

function checkClientTurnId(v: unknown): string | undefined {
  return typeof v === "string" && /^[A-Za-z0-9_-]{8,64}$/.test(v) ? v : undefined;
}
