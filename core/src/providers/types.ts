/**
 * Provider contract. A provider runs ONE assistant turn: it streams visible text via onDelta and
 * executes tools ONLY through `exec` (the ToolRunner applies validation, autonomy, confirmation,
 * UI events and timeouts). Providers never call tools directly.
 */
import type { ProviderId, ProviderInfo, ToolSpec } from "@jarvis/protocol";
import type { LocalMsg } from "./local.ts";
import type { ToolResult } from "../tools/types.ts";

export interface HistoryTurn {
  role: "user" | "assistant";
  text: string;
  images?: string[];
  /** User turns: the delimited text of documents attached to this message (docs/extract.ts attachmentBlock). */
  attachments?: string;
  /** Local-provider native trace of this assistant turn (assistant tool_calls + tool results), if any. */
  trace?: LocalMsg[];
}

/**
 * A bounded plain-text transcript of earlier turns, used to seed a FRESH native session (Claude/Codex)
 * when a conversation switches provider or its native session was lost — so "the problem above" still
 * means something. Newest turns are kept; tool results ride along briefly.
 */
export function historyTranscript(history: HistoryTurn[], maxChars = 12_000, fileChars = 40_000): string {
  const lines: string[] = [];
  let used = 0;
  let filesLeft = fileChars;
  for (let i = history.length - 1; i >= 0; i--) {
    const h = history[i];
    let line = `${h.role === "user" ? "User" : "Assistant"}: ${h.text.replace(/\s+/g, " ").trim()}`;
    const tools = (h.trace ?? []).filter((m) => m.role === "tool").map((m) => String(m.content ?? "").replace(/\s+/g, " ").slice(0, 300));
    if (tools.length) line += `\n  (tool results: ${tools.join(" | ")})`;
    if (line.length > 3000) line = line.slice(0, 3000) + "…";
    if (used + line.length > maxChars) break;
    // Attached documents (newest first) have their own budget so a follow-up still sees the file.
    used += line.length;
    if (h.attachments && filesLeft > 500) {
      const block = h.attachments.length > filesLeft ? `${h.attachments.slice(0, filesLeft)}\n[… rest of the attachment omitted]` : h.attachments;
      filesLeft -= block.length;
      line += `\n${block}`;
    }
    lines.unshift(line);
  }
  return lines.length ? `<conversation_so_far>\n${lines.join("\n")}\n</conversation_so_far>\n\n` : "";
}

export interface TurnInput {
  conversationId: string;
  model: string;
  /** Stable persona/rules prompt (kept identical across turns so prompt caches stay warm). */
  system: string;
  /** Volatile per-turn context (date/time, devices, relevant memories). Providers place it where it
   *  doesn't invalidate caches (e.g. prefixed to the latest user message). */
  context: string;
  history: HistoryTurn[];
  /** Cloud sessions only need the transcript on a fresh start or reconnect. */
  loadHistory?: () => HistoryTurn[];
  /** A task rule explicitly chose the effort, including for a browser subtask. */
  taskEffort?: boolean;
  user: { text: string; images?: string[] };
  tools: ToolSpec[];
  voice: boolean;
  signal: AbortSignal;
  /** Claude and Codex: thinking effort for this turn (absent: low for voice, medium for text). */
  effort?: "low" | "medium" | "high";
  /** Allow the provider's own read-only web tools (off under confirm-all, where every action must be confirmed). */
  builtinWeb?: boolean;
  /** Provider-specific session state persisted per conversation (e.g. Claude/Codex session ids). */
  session?: Record<string, unknown>;
  /**
   * ADDITIVE (1.18): this turn starts from `history` alone (a locked phone's turn, locked.ts): never the chat's saved
   * session, a session still open for the chat or a spare made for it (they hold the whole chat), and nothing of it is
   * kept for the chat's next turn. Claude runs it on a CLI of its own, closed when the turn ends.
   */
  fresh?: boolean;
}

/** What a turn that hasn't been asked yet will most likely look like (see Provider.prewarm). */
export type PrewarmInput = Pick<TurnInput, "conversationId" | "model" | "system" | "tools" | "voice" | "effort" | "taskEffort" | "builtinWeb" | "session">;

export interface TurnHooks {
  onDelta(text: string): void;
  /** Execute a tool through the ToolRunner. Never throws; errors come back as result text with ok=false. */
  exec(name: string, args: unknown, providerCallId?: string): Promise<{ ok: boolean; result: ToolResult }>;
  /**
   * The provider's own web tool (Claude's WebSearch/WebFetch, Codex's web search) is bringing outside text into
   * the turn. These never pass through the ToolRunner, so the provider reports them here; the turn then asks
   * before risky actions like it does after fetch_page (TurnToolState.tainted).
   */
  onOutside?(what: string): void;
}

export interface TurnOutput {
  text: string;
  trace?: LocalMsg[];
  session?: Record<string, unknown>;
  stats?: {
    ttftMs?: number;
    tokPerSec?: number;
    totalMs: number;
    iterations?: number;
    /** Claude: how the turn got its CLI: an open one ("warm"), the one started ahead of it ("spare"), a new one ("new"), or a new one resuming the saved session ("resumed"). */
    session?: "warm" | "spare" | "new" | "resumed";
  };
  /** Human name of the model that really answered, when the id alone doesn't say (the local model: GPU or CPU fallback). */
  modelLabel?: string;
}


/** The turn was stopped (Stop pressed) before the provider started: finish at once, spend nothing. */
export class TurnCancelled extends Error {
  constructor() {
    super("Cancelled.");
  }
}

/** Providers call this before any slow step (spawning a CLI, loading a model): an already-aborted signal never fires its listeners. */
export function throwIfCancelled(signal: AbortSignal): void {
  if (signal.aborted) throw new TurnCancelled();
}

/** A cloud brain stopped working (signed out, or every account limited): one notice per cause (core.ts shows it). */
export interface BrainNotice {
  /** Dedupe key: the same cause is announced once until it clears. */
  key: string;
  title: string;
  body: string;
}

export interface Provider {
  readonly lazyHistory?: boolean;
  id: ProviderId;
  info(force?: boolean): Promise<ProviderInfo>;
  runTurn(input: TurnInput, hooks: TurnHooks): Promise<TurnOutput>;
  /** The human name of a model ("Qwen3.6 35B-A3B", "Claude Opus 5.5"), for the context block's model line. */
  modelName?(model: string): string;
  /** Drop any live session for a conversation (deleted / provider switched). */
  closeSession?(conversationId: string): void;
  /**
   * A turn is likely soon (the phone app came to the front, the PC came back into use, the wake word): get ready for
   * it, so the turn doesn't wait for that (Claude: start the CLI). Never throws; costs no model call.
   */
  prewarm?(input: PrewarmInput): Promise<void>;
  dispose?(): Promise<void>;
}
