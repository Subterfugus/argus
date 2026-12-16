/**
 * Local-model providers.
 *   - "local":  core-managed llama.cpp llama-server (OpenAI-compatible, :18080). Loads on demand.
 *   - "ollama": any chat models installed in Ollama (secondary). Ollama also always serves the fast
 *               router model and the embedding model (forced to CPU while llama-server owns the GPU).
 * Both run the same in-process agent loop (runLocalLoop) over a LocalBackend.
 */
import fs from "node:fs";
import { createHash } from "node:crypto";
import path from "node:path";
import type { ModelInfo, ProviderInfo, ToolSpec } from "@jarvis/protocol";
import type { Logger } from "../util/log.ts";
import { errMsg, truncate } from "../util/misc.ts";
import { LOCAL_INFRA, LOCAL_RECOMMENDED, localSpec, prettyLocalLabel } from "./catalog.ts";
import { OllamaBackend, OpenAICompatBackend, type LocalBackend, type LocalChatRequest, type LocalMsg, type LocalStatus } from "./local.ts";
import { LLAMA_ALIAS, LLAMA_URL, type LlamaServer } from "./llamaserver.ts";
import { cpuPrompt, estimatePrefixTokens, gpuToolSet, LOCAL_GATEWAY, smallModelPrompt } from "./budget.ts";
import { CLAIM_NUDGE, claimedAction, holdLongEnough, requestedReply, LIVE_KINDS, placeIn, statedLiveData, type LiveKind } from "./claim-guard.ts";
import { MODEL_LINE_RE, modelLine } from "../persona.ts";
import type { HistoryTurn, Provider, TurnHooks, TurnInput, TurnOutput } from "./types.ts";
import { throwIfCancelled } from "./types.ts";

const MAX_ITERATIONS = 8;

export function findOllamaExe(): string | null {
  const cands = [
    process.env.LOCALAPPDATA && path.join(process.env.LOCALAPPDATA, "Programs", "Ollama", "ollama.exe"),
    process.env.ProgramFiles && path.join(process.env.ProgramFiles, "Ollama", "ollama.exe"),
  ].filter(Boolean) as string[];
  for (const c of cands) if (fs.existsSync(c)) return c;
  return null;
}

// ───────────────────────────── shared agent loop ─────────────────────────────

export interface LoopOptions {
  numCtx: number;
  /** Measured size of the rendered system+tools prefix in tokens, when known (llama-server). */
  prefixTokens?: number;
  /** Cap on earlier-turn tokens re-sent each turn (the CPU model re-reads them at ~45-70 tok/s). */
  maxHistoryTokens?: number;
  /**
   * Set for servers that refuse an over-long prompt (llama-server) rather than silently cutting its start
   * (Ollama): the turn is checked up front, trimmed on refusal, and this user-facing text replaces the
   * server's error when even this turn alone doesn't fit.
   */
  contextFullMessage?: string;
  think?: boolean | "low" | "medium" | "high";
  vision: boolean;
  toolsEnabled: boolean;
  /** Sampling per iteration. */
  sampling(iteration: number): Pick<LocalChatRequest, "temperature" | "topP" | "topK" | "minP" | "numGpu">;
  log: Logger;
  /**
   * Re-prompt once when a reply claims an action no tool performed, and never show live data (weather, prices)
   * the reply states without having fetched it (claim-guard.ts). Default on.
   */
  claimGuard?: boolean;
}

/** Heuristic: does this message probably need tools? (temperature 0 for tool turns, research §1b). */
export function looksActionable(text: string): boolean {
  return /\b(open|launch|start|close|set|timer|remind|reminder|alarm|weather|forecast|search|look up|find|file|folder|play|pause|skip|next|volume|mute|cpu|gpu|ram|memory|disk|battery|status|screenshot|screen|clipboard|copy|type|lock|sleep|run|powershell|news|headline|remember|forget|recall|call|text|sms|message|send|phone|flashlight|torch|dnd|thread|t3|project|window|focus|what time|what's my|how much|how many|check|show me|read|write|save|cancel|turn (on|off)|switch)\b/i.test(
    text,
  );
}

/** The server refused the prompt as longer than its context window (llama-server: HTTP 400 "exceeds the available context size"). */
export const isContextOverflow = (e: unknown): boolean => /exceeds? the available context size|context (size|length|window) (exceeded|is too small)|n_ctx/i.test(errMsg(e));

export const CONTEXT_FULL_MESSAGE = "The local model can't fit this message in its memory. Try a shorter message or a new chat, or switch to a cloud model.";

/** A turn that can't fit the local model's context window even with no earlier history. Its message is user-facing. */
export class ContextFullError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ContextFullError";
  }
}

/**
 * The prompt overflowed: make it smaller, oldest first. Drops the oldest earlier exchange; with none left,
 * shortens this turn's tool results. Returns false when nothing is left to cut. `cur` = index of this turn's
 * user message (updated in place).
 */
export function shrinkForContext(messages: LocalMsg[], cur: { userIdx: number }): boolean {
  if (cur.userIdx > 1) {
    let n = 1;
    while (1 + n < cur.userIdx && messages[1 + n].role !== "user") n++;
    messages.splice(1, n);
    cur.userIdx -= n;
    return true;
  }
  let cut = false;
  for (let k = cur.userIdx + 1; k < messages.length; k++) {
    const m = messages[k];
    if (m.role === "tool" && m.content.length > 2000) {
      messages[k] = { ...m, content: truncate(m.content, 1500) + "\n(Shortened to fit the model's memory.)" };
      cut = true;
    }
  }
  return cut;
}

export async function runLocalLoop(backend: LocalBackend, model: string, input: TurnInput, hooks: TurnHooks, o: LoopOptions): Promise<TurnOutput> {
  const t0 = performance.now();
  const fullMsg = o.contextFullMessage ?? CONTEXT_FULL_MESSAGE;
  // Even with no history, the fixed prefix plus this message must leave room for a reply.
  if (o.contextFullMessage && fixedTokens(input, o.prefixTokens) + approxTokens(input.context) + approxTokens(input.user.text) + REPLY_RESERVE > o.numCtx) throw new ContextFullError(fullMsg);
  const messages = buildLocalMessages(input, o.vision, o.numCtx, o.prefixTokens, o.maxHistoryTokens);
  const cur = { userIdx: messages.length - 1 };
  const tools = o.toolsEnabled ? input.tools.map(toLocalTool) : [];
  const offered = new Set(tools.map((t) => t.name));
  const trace: LocalMsg[] = [];
  const executed = new Map<string, string>();
  let text = "";
  let ttft: number | undefined;
  let tokPerSec: number | undefined;
  // Claim guard: while no tool has been called, the start of a reply is held back until it's clear it isn't
  // "Timer set." with nothing behind it; such a reply is never shown, the model is asked once more instead.
  let guardLeft = o.claimGuard !== false && offered.size > 0;
  let calledTool = false;
  // Live data (weather, prices) the model can only know from a tool: a reply that states it while none was
  // fetched this turn is held back too. Data already in this turn's context counts, and so does a result from
  // the previous exchange ("and tomorrow?") unless this message names a place that result isn't about.
  const live = new Map<string, { kind: LiveKind; tries: number; failed: boolean }>();
  if (o.claimGuard !== false && offered.size > 0) {
    let prevUser = cur.userIdx - 1;
    while (prevUser >= 0 && messages[prevUser]!.role !== "user") prevUser--;
    const place = placeIn(input.user.text)?.split(",")[0]!.toLowerCase();
    const previous = messages.slice(Math.max(0, prevUser), cur.userIdx).filter((m) => m.role === "tool" && (!place || m.content.toLowerCase().includes(place)));
    for (const kind of LIVE_KINDS) {
      const have = kind.inContext?.test(input.context) || previous.some((m) => kind.sources.test(m.tool_name ?? ""));
      if (!have) live.set(kind.name, { kind, tries: 0, failed: false });
    }
  }
  const unfetched = () => [...live.values()].map((l) => l.kind);
  let i = 0;
  for (; i < MAX_ITERATIONS; i++) {
    if (input.signal.aborted) break;
    const last = i === MAX_ITERATIONS - 1;
    const req: LocalChatRequest = {
      model,
      messages,
      tools,
      // Last iteration: keep the tool list (prefix-cache stability) but forbid calls so it must answer.
      toolChoice: last && tools.length ? "none" : undefined,
      think: o.think,
      numCtx: o.numCtx,
      maxTokens: 1024,
      signal: input.signal,
      ...o.sampling(i),
    };
    let shown = false;
    const show = (d: string) => {
      if (!d) return;
      if (!shown && text && !/\s$/.test(text)) {
        hooks.onDelta(" ");
        text += " ";
      }
      shown = true;
      text += d;
      hooks.onDelta(d);
    };
    let iterText = "";
    const claimCheck = guardLeft && !calledTool && !last;
    // "Reply: sounds good" answered in chat with no call: held whole, and asked again once like a false claim.
    const replyAsked = claimCheck ? requestedReply(input.user.text, offered) : null;
    // Asked for live data not fetched yet: hold the whole reply (it's short, and the data could come anywhere in it).
    const liveKinds = unfetched();
    const holdAll = liveKinds.some((k) => k.asked.test(input.user.text));
    let holding = claimCheck || holdAll || (liveKinds.length > 0 && !calledTool);
    let res;
    try {
      res = await backend.chat(req, (d) => {
        if (ttft === undefined) ttft = performance.now() - t0;
        iterText += d;
        if (!holding) return show(d);
        // Opens with a claim or with unfetched live data: keep holding to the end of this reply; otherwise show it and stream on.
        if (!holdAll && !replyAsked && holdLongEnough(iterText) && !(claimCheck && claimedAction(iterText, input.user.text, offered)) && !statedLiveData(iterText, input.user.text, liveKinds)) {
          holding = false;
          show(iterText);
        }
      });
    } catch (e) {
      // Refused before generating anything (the check is up front, so it costs no prefill): trim and retry.
      if (!isContextOverflow(e) || input.signal.aborted) throw e;
      if (!shrinkForContext(messages, cur)) throw new ContextFullError(fullMsg);
      o.log.info("local prompt over the context window; trimmed", { model, messages: messages.length });
      i--;
      continue;
    }
    if (res.stats.tokPerSec) tokPerSec = res.stats.tokPerSec;
    o.log.debug("local iteration", { model, i, ttftMs: res.stats.ttftMs, tokPerSec: res.stats.tokPerSec, promptTokens: res.stats.promptTokens, calls: res.toolCalls.map((c) => c.name) });
    if (holding && !res.toolCalls.length && !shown && !input.signal.aborted) {
      const claim = claimCheck ? (claimedAction(iterText, input.user.text, offered) ?? (replyAsked && !/\?\s*$/.test(iterText.trim()) ? replyAsked : null)) : null;
      if (claim) {
        guardLeft = false; // once per turn: the next reply is shown whatever it says
        o.log.info("local reply claimed an action without a tool call; asking again", { model, tool: claim, reply: truncate(iterText, 120) });
        messages.push({ role: "assistant", content: iterText }, { role: "user", content: CLAIM_NUDGE });
        continue;
      }
      const stated = statedLiveData(iterText, input.user.text, liveKinds);
      const l = stated && live.get(stated.name);
      if (l) {
        const fb = l.kind.fallback(input.user.text);
        const step = l.failed || last ? "unavailable" : l.tries === 0 ? "nudge" : l.tries === 1 && offered.has(fb.name) ? "fetch" : "unavailable";
        l.tries++;
        o.log.info("local reply stated live data it didn't fetch", { model, kind: l.kind.name, step, reply: truncate(iterText, 120) });
        if (step === "nudge") {
          messages.push({ role: "assistant", content: iterText }, { role: "user", content: l.kind.nudge });
          continue;
        }
        if (step === "fetch") {
          // Asked once already: fetch it for the model, then let it answer from the result.
          calledTool = true;
          const call = { id: `guard-${i}`, name: fb.name, arguments: fb.args };
          const assistantMsg: LocalMsg = { role: "assistant", content: "", tool_calls: [call] };
          const { ok, result } = await hooks.exec(call.name, call.arguments, call.id);
          if (ok) live.delete(l.kind.name);
          else l.failed = true;
          const toolMsg: LocalMsg = { role: "tool", content: truncate(result.text, 8000), tool_name: call.name, tool_call_id: call.id };
          messages.push(assistantMsg, toolMsg);
          trace.push(assistantMsg, { ...toolMsg, content: truncate(result.text, 2000) });
          continue;
        }
        iterText = l.kind.unavailable;
      }
    }
    // Text before a tool call is shown, unless it states live data that call hasn't fetched yet: then it's dropped.
    const unfetchedClaim = holding && res.toolCalls.length > 0 && !!statedLiveData(iterText, input.user.text, liveKinds);
    if (holding && !unfetchedClaim) show(iterText);
    if (!res.toolCalls.length || last) break;
    calledTool = true;
    const assistantMsg: LocalMsg = { role: "assistant", content: unfetchedClaim ? "" : res.content, tool_calls: res.toolCalls };
    messages.push(assistantMsg);
    trace.push(assistantMsg);
    const images: string[] = [];
    for (const call of res.toolCalls) {
      const key = `${call.name}:${JSON.stringify(call.arguments)}`;
      let resultText: string;
      if (executed.has(key)) {
        resultText = executed.get(key)! + "\n(Already done above — not repeated.)";
      } else if (!offered.has(call.name)) {
        // Only the tools this model was given (the CPU fallback gets a reduced set).
        resultText = `There is no tool called ${call.name} right now. Use one of the listed tools, or tell the user it needs the main model or a cloud model.`;
      } else {
        const { ok, result } = await hooks.exec(call.name, call.arguments, call.id);
        resultText = result.text;
        executed.set(key, resultText);
        // A call through the gateway (more_tools) counts as the tool it reached.
        const served = call.name === LOCAL_GATEWAY && typeof (call.arguments as { tool?: unknown } | undefined)?.tool === "string" ? String((call.arguments as { tool: string }).tool) : call.name;
        for (const l of live.values()) if (l.kind.sources.test(served)) ok ? live.delete(l.kind.name) : (l.failed = true);
        if (o.vision && result.images?.length) images.push(...result.images.map((im) => im.base64));
      }
      const toolMsg: LocalMsg = { role: "tool", content: truncate(resultText, 8000), tool_name: call.name, tool_call_id: call.id };
      messages.push(toolMsg);
      trace.push({ ...toolMsg, content: truncate(resultText, 2000) });
    }
    if (images.length) messages.push({ role: "user", content: "(Attached: image(s) returned by the tool above.)", images });
  }
  return { text: text.trim(), trace: trace.length ? trace : undefined, stats: { ttftMs: ttft, tokPerSec, totalMs: performance.now() - t0, iterations: i + 1 } };
}

function toLocalTool(t: ToolSpec) {
  return { name: t.name, description: t.description, parameters: t.parameters };
}

/** ~3.5 chars per token for conversation text (prose runs ~4 on the Qwen tokenizer). */
const approxTokens = (s: string) => Math.ceil(s.length / 3.5);

/** Room kept for the reply (maxTokens 1024) plus chat-template tokens around each message. */
const REPLY_RESERVE = 1100;

/**
 * The system+tools prefix in tokens: the measured count when known (llama-server snapshot), else an estimate
 * of the rendered chat template (budget.ts), which runs well above the schemas' raw JSON size.
 */
export function fixedTokens(input: Pick<TurnInput, "system" | "tools">, prefixTokens = 0): number {
  return prefixTokens > 0 ? prefixTokens : estimatePrefixTokens(input.system, input.tools);
}

/**
 * [system (byte-stable)] [history…] [user: <context>…</context> + text].
 * The system prompt and tool list never change between turns, so llama-server/Ollama reuse the cached
 * prefix (research §1b: 0.27 s vs 4.9 s TTFT). Volatile context rides on the latest user message only;
 * stored history keeps the bare user text. Native tool traces are kept for the last few turns.
 */
export function buildLocalMessages(input: TurnInput, vision: boolean, numCtx: number, prefixTokens = 0, maxHistoryTokens = Infinity): LocalMsg[] {
  // An image costs up to ~2.4k tokens (Qwen: one per 32x32 px of a ≤1568 px picture).
  const images = vision ? (input.user.images?.length ?? 0) : 0;
  const room = numCtx - REPLY_RESERVE - fixedTokens(input, prefixTokens) - approxTokens(input.context) - approxTokens(input.user.text) - images * IMAGE_TOKENS;
  let budget = Math.min(room, maxHistoryTokens);
  const hist: LocalMsg[][] = [];
  const turns = input.history;
  for (let i = turns.length - 1; i >= 0 && budget > 0; i--) {
    const t = turns[i];
    const recent = turns.length - i <= 6;
    const msgs = turnToMessages(t, recent);
    const cost = msgs.reduce((n, m) => n + approxTokens(m.content) + (m.tool_calls ? approxTokens(JSON.stringify(m.tool_calls)) : 0), 0);
    // Always keep the latest exchange (if it is reasonably small) so "what did I just say" works on tight budgets.
    if (cost > budget && !(hist.length === 0 && cost < 1500)) break;
    budget -= cost;
    hist.unshift(msgs);
  }
  while (hist.length && hist[0][0]?.role !== "user") hist.shift();
  const out: LocalMsg[] = [{ role: "system", content: input.system }, ...hist.flat()];
  const userContent = input.context ? `<context>\n${input.context}\n</context>\n\n${input.user.text}` : input.user.text;
  const unseen = !vision && !!input.user.images?.length;
  // Without this the model "sees" the file name and invents a reason it can't read the picture.
  const note = unseen ? "\n\n(The attached image can't be viewed by the model running right now. Say so plainly and don't guess what it shows.)" : "";
  const userMsg: LocalMsg = { role: "user", content: userContent + note };
  if (vision && input.user.images?.length) userMsg.images = input.user.images;
  out.push(userMsg);
  return out;
}

function turnToMessages(t: HistoryTurn, withTrace: boolean): LocalMsg[] {
  if (t.role === "user") return [{ role: "user", content: t.attachments ? `${t.text}\n\n${t.attachments}` : t.text }];
  const out: LocalMsg[] = [];
  if (withTrace && t.trace?.length) out.push(...t.trace);
  if (t.text) out.push({ role: "assistant", content: t.text });
  else if (!out.length) out.push({ role: "assistant", content: "(no reply)" });
  return out;
}

const IMAGE_TOKENS = 2_450;

/**
 * Earlier-turn tokens the CPU model re-reads on every turn (the prefix snapshot is restored first, so history
 * is prefilled again each time): ~2k tokens ≈ 30-45 s at the measured 45-70 tok/s. Enough for the last
 * exchange or two; longer CPU chats forget their start rather than taking minutes per reply.
 */
export const CPU_HISTORY_TOKENS = 2_000;

/** Largest window an Ollama chat turn asks for, and what a turn needs beyond the fixed prefix. */
const OLLAMA_MAX_CTX = 32_768;
const OLLAMA_TURN_ROOM = 4_096;

/**
 * Prompt and window for a chat turn on an Ollama model. Ollama silently drops the START of a prompt longer than
 * num_ctx (system prompt and most tools), so the window must hold the whole system+tools prefix (8-13k tokens
 * with the full tool list) plus room for the turn: the catalog's 4k (the 2B fast model) or the 8k default
 * didn't, and the model answered from a fragment ("2 + 2" → "Fourteen"). The small fast model gets the
 * everyday tools only, like the CPU fallback.
 */
export function ollamaTurnShape(spec: { role?: string; numCtx?: number } | undefined, system: string, tools: ToolSpec[]): { system: string; tools: ToolSpec[]; numCtx: number; small: boolean } {
  const small = spec?.role === "fast";
  const p = small ? smallModelPrompt(system, tools) : { system, tools };
  const need = Math.ceil((estimatePrefixTokens(p.system, p.tools) + OLLAMA_TURN_ROOM) / 1024) * 1024;
  return { ...p, numCtx: Math.min(OLLAMA_MAX_CTX, Math.max(spec?.numCtx ?? 8192, need)), small };
}

export const LOW_MEMORY_MESSAGE =
  "The local model is running in low-memory mode on the CPU and can't handle this one. Try again when the graphics card is free (and gaming mode is off), or switch to a cloud model.";

const QWEN_CHAT = { temperature: 0.7, topP: 0.8, topK: 20, minP: 0 };
const QWEN_TOOLS = { temperature: 0, topP: 1, topK: 20, minP: 0 };

// ───────────────────────────── "local" = llama-server ─────────────────────────────

/**
 * llama-server runs with ONE slot, so exactly one job may own it at a time — including prefix restore,
 * generation and the tool waits between iterations of a turn. Foreground jobs (turns, warm-up) queue in
 * order and immediately abort any background job (memory extraction); background jobs only start when
 * nothing is waiting, and give up instead of queueing.
 */
export class SlotScheduler {
  private tail: Promise<void> = Promise.resolve();
  private fgWaiting = 0;
  private busy = false;
  private bg: AbortController | null = null;

  isIdle(): boolean {
    return !this.busy && this.fgWaiting === 0;
  }

  /** Stop a background job (memory extraction) now, e.g. to unload the model. */
  abortBackground(): void {
    this.bg?.abort(new Error("stopped to unload the model"));
  }

  async foreground<T>(signal: AbortSignal | undefined, fn: () => Promise<T>): Promise<T> {
    this.fgWaiting++;
    this.bg?.abort(new Error("preempted by a live turn"));
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((r) => (release = r));
    try {
      await prev;
    } finally {
      this.fgWaiting--;
    }
    try {
      if (signal?.aborted) throw new Error("Cancelled.");
      this.busy = true;
      return await fn();
    } finally {
      this.busy = false;
      release();
    }
  }

  /** Returns null (without running) when the slot is busy or a foreground job is waiting. */
  async background<T>(fn: (signal: AbortSignal) => Promise<T>): Promise<T | null> {
    if (!this.isIdle()) return null;
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((r) => (release = r));
    const ac = new AbortController();
    try {
      await prev;
      if (this.fgWaiting > 0) return null;
      this.bg = ac;
      this.busy = true;
      return await fn(ac.signal);
    } finally {
      if (this.bg === ac) this.bg = null;
      this.busy = false;
      release();
    }
  }
}

/** A background turn (runBackground) stopped for a live turn or an unload. */
export class BackgroundPreempted extends Error {
  constructor() {
    super("preempted by a live turn");
  }
}

/** Starts with "The local model " so friendlyTurnError shows it as written. */
export const PAUSED_MESSAGE = "The local model is paused. Resume it on Home to use it.";

const OTHER_BRAIN = "or pick a cloud model in Settings → Models";

/**
 * Why a turn couldn't use the local model, said as what happened plus what to do. `detail` is the server's own
 * state detail: while loading it can be a note about the load (low RAM, a busy graphics card), which is no reason
 * on its own, so it is only added to a "still loading" message.
 */
export function notReadyMessage(st: string, detail: string, waitedMs: number): string {
  const d = detail.trim().replace(/\.$/, "");
  switch (st) {
    case "missing":
      return `The local model isn't installed${d ? `: ${d}` : ""}. Set it up in Settings → Models, ${OTHER_BRAIN}.`;
    case "starting": {
      const min = Math.max(1, Math.round(waitedMs / 60_000));
      return `The local model was still loading after ${min} minute${min === 1 ? "" : "s"}${d ? ` (${d})` : ""}. Try again in a minute, ${OTHER_BRAIN}.`;
    }
    case "idle":
      return `The local model was unloaded before it could answer. Try again, ${OTHER_BRAIN}.`;
    case "error":
      if (/did not become healthy in time/i.test(d)) return `The local model timed out while loading. Close some programs to free memory and try again, ${OTHER_BRAIN}.`;
      // The exit code and the log's name stay in core.log and llama-server.log, not in the reply.
      if (/keeps crashing/i.test(d)) return `The local model keeps crashing. Restart Argus and try again, ${OTHER_BRAIN}.`;
      return `The local model stopped${d ? `: ${d}` : ""}. Restart Argus and try again, ${OTHER_BRAIN}.`;
    default:
      return `The local model isn't ready${d ? ` (${d})` : ""}. Try again, ${OTHER_BRAIN}.`;
  }
}

export class LlamaProvider implements Provider {
  readonly id = "local" as const;
  readonly backend: OpenAICompatBackend;

  constructor(
    private log: Logger,
    readonly server: LlamaServer,
    /** The server's base URL (tests point it at a fake server). */
    private url = LLAMA_URL,
  ) {
    this.backend = new OpenAICompatBackend(url);
    // An unloaded/restarted server has no prefix in its slot; forget ours so the next turn restores it.
    server.onState((s) => {
      if (s !== "ready") {
        this.prefixKey = "";
        this.prefixTokens = 0; // the next model may be the other one (GPU ↔ CPU), with a different prefix
      }
    });
  }

  modelLabel(): string {
    const cfg = this.server.config();
    if (!cfg) return "Qwen3.6 35B-A3B";
    if (this.server.cpuModel() && !cfg.gaming) return `${prettyGguf(cfg.paths.fallbackModelPath)} (CPU, graphics card busy)`;
    if (cfg.gaming) return `${prettyGguf(cfg.paths.fallbackModelPath)} (CPU, gaming mode)`;
    return prettyGguf(cfg.paths.modelPath);
  }

  modelName(): string {
    return this.modelLabel();
  }

  /** The low-RAM note while the GPU model loaded short of memory (the busy-GPU case is in the label already). */
  private note(): string {
    const n = this.server.cpuModel() ? "" : (this.server.loadNote?.() ?? "");
    return n ? ` (${n})` : "";
  }

  async info(): Promise<ProviderInfo> {
    const st = this.server.state();
    const detail =
      st === "ready" ? `Running ${this.modelLabel()}${this.note()}` : st === "starting" ? `Starting ${this.modelLabel()}…${this.note()}` : st === "idle" ? `${this.modelLabel()} (loads when you use it)` : this.server.stateDetail() || st;
    return {
      id: "local",
      label: "Local",
      available: st === "ready" || st === "starting" || st === "idle",
      detail,
      models: [{ id: LLAMA_ALIAS, label: this.modelLabel(), tier: "standard", installed: st !== "missing", recommended: true }],
    };
  }

  private async waitReady(signal: AbortSignal): Promise<void> {
    const t0 = Date.now();
    const deadline = t0 + 5 * 60_000;
    while (this.server.state() === "starting" && Date.now() < deadline && !signal.aborted) await new Promise((r) => setTimeout(r, 300));
    throwIfCancelled(signal);
    const st = this.server.state();
    if (st !== "ready" && this.server.held()) throw new Error(PAUSED_MESSAGE);
    if (st !== "ready") throw new Error(notReadyMessage(st, this.server.stateDetail(), Date.now() - t0));
  }

  readonly slot = new SlotScheduler();

  async runTurn(input: TurnInput, hooks: TurnHooks): Promise<TurnOutput> {
    throwIfCancelled(input.signal); // stopped already: don't load the model for it
    await this.server.ensureRunning(); // loads on demand after an idle unload
    await this.waitReady(input.signal);
    throwIfCancelled(input.signal);
    this.server.touch();
    try {
      // Which model answered: the GPU model, or the CPU fallback (gaming mode / graphics card busy).
      return { ...(await this.runReady(input, hooks)), modelLabel: this.modelLabel() };
    } finally {

      this.server.touch(); // idle time counts from the END of the turn
    }
  }

  /**
   * What the loaded model gets as its fixed prompt. The CPU fallback (graphics card busy, or gaming mode) has a
   * 14k window and reads ~45-70 tok/s, so it gets the everyday tools only and a note on what it can't do. Turns,
   * warm-up and memory extraction all go through here, so they share one prefix snapshot per model.
   */
  promptFor(system: string, tools: ToolSpec[]): { system: string; tools: ToolSpec[] } {
    return this.server.cpuModel() ? cpuPrompt(system, tools) : { system, tools: gpuToolSet(tools) };
  }

  private runReady(input: TurnInput, hooks: TurnHooks): Promise<TurnOutput> {
    return this.slot.foreground(input.signal, async () => {
      const cpu = this.server.cpuModel();
      const p = this.promptFor(input.system, input.tools);
      // The model is known for sure only now (the GPU may have been busy, so the CPU fallback loaded).
      const turn: TurnInput = { ...input, ...p, context: input.context.replace(MODEL_LINE_RE, () => modelLine(this.modelLabel(), "local")) };
      await this.ensurePrefix(p.system, p.tools);
      const actionable = looksActionable(input.user.text);
      return runLocalLoop(this.backend, LLAMA_ALIAS, turn, hooks, {
        numCtx: this.server.numCtx(),
        prefixTokens: this.prefixTokens,
        maxHistoryTokens: cpu ? CPU_HISTORY_TOKENS : undefined,
        contextFullMessage: cpu ? LOW_MEMORY_MESSAGE : CONTEXT_FULL_MESSAGE,
        think: false,
        vision: this.server.vision(),
        toolsEnabled: true,
        sampling: (i) => (i > 0 || actionable ? QWEN_TOOLS : QWEN_CHAT),
        log: this.log,
      });
    });
  }

  /**
   * A low-priority turn (an errand) on the model that is ALREADY loaded: never loads it, never queues behind a
   * live turn, and is aborted by one (throws BackgroundPreempted). Null when the slot is busy now. Use the chat's
   * system prompt and tools so the cached prefix stays.
   */
  async runBackground(input: TurnInput, hooks: TurnHooks): Promise<TurnOutput | null> {
    if (this.server.state() !== "ready" || this.server.held()) throw new Error("The local model isn't loaded.");
    this.server.touch();
    try {
      return await this.slot.background(async (preempt) => {
        const p = this.promptFor(input.system, input.tools);
        const turn: TurnInput = { ...input, ...p, signal: AbortSignal.any([preempt, input.signal]) };
        try {
          await this.ensurePrefix(p.system, p.tools);
          return await runLocalLoop(this.backend, LLAMA_ALIAS, turn, hooks, {
            numCtx: this.server.numCtx(),
            prefixTokens: this.prefixTokens,
            maxHistoryTokens: this.server.cpuModel() ? CPU_HISTORY_TOKENS : undefined,
            contextFullMessage: CONTEXT_FULL_MESSAGE,
            think: false,
            vision: false,
            toolsEnabled: true,
            sampling: () => QWEN_TOOLS,
            log: this.log,
          });
        } catch (e) {
          if (preempt.aborted) throw new BackgroundPreempted();
          throw e;
        }
      });
    } finally {
      this.server.touch();
    }
  }

  /**
   * One-shot completion that reuses the conversation prefix (same system prompt + tools) so it doesn't
   * evict the cached KV prefix of the single slot. Used for memory extraction at idle.
   */
  async completeWithPrefix(system: string, tools: ToolSpec[], user: string, opts: { maxTokens?: number; signal?: AbortSignal } = {}): Promise<string> {
    // Low priority: never queue behind or delay a live turn; a turn arriving mid-way aborts this.
    const out = await this.slot.background(async (preempt) => {
      const p = this.promptFor(system, tools);
      await this.ensurePrefix(p.system, p.tools);
      return this.completeNow(p.system, p.tools, user, opts, preempt);
    });
    if (out === null) throw new Error("local model busy");
    return out;
  }

  private async completeNow(system: string, tools: ToolSpec[], user: string, opts: { maxTokens?: number; signal?: AbortSignal }, preempt: AbortSignal): Promise<string> {
    const res = await this.backend.chat({
      model: LLAMA_ALIAS,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      tools: tools.map(toLocalTool),
      toolChoice: "none",
      think: false,
      maxTokens: opts.maxTokens ?? 300,
      temperature: 0,
      signal: AbortSignal.any([preempt, opts.signal ?? AbortSignal.timeout(90_000)]),
    });
    return res.content.trim();
  }

  // ── Prefix snapshot ────────────────────────────────────────────────────────────────────────────
  // Qwen3.6 is a hybrid attention/recurrent model: llama.cpp can only resume from an exact recurrent state,
  // so a new conversation (or a new turn, whose history differs from the previous prompt) would otherwise
  // re-prefill the whole system+tools prefix (~11-13k tokens on the GPU model, ~4k on the CPU one). We prefill exactly the rendered system block
  // once, snapshot the slot to disk, and restore it before every turn: only the conversation tokens are new.
  private prefixKey = "";
  private prefixLock: Promise<void> = Promise.resolve();
  /** Tokens in the snapshotted prefix (0 = unknown), so the history budget uses the real size. */
  private prefixTokens = 0;

  private keyOf(system: string, tools: ToolSpec[]): string {
    // Includes the loaded model: a snapshot only restores into the same model/context it was taken from.
    const model = JSON.stringify({ cfg: this.server.config()?.paths, cpu: this.server.cpuModel(), ctx: this.server.numCtx() });
    return createHash("sha1").update(model).update("|").update(system).update("|").update(JSON.stringify(tools.map(toLocalTool))).digest("hex");
  }

  /**
   * Snapshot file for the loaded model and prompt (GPU and CPU models keep separate snapshots). A prompt with
   * no tools (a live phone call's prompt, a one-off completion) gets its own "aux" file: it used to overwrite
   * the chat prompt's snapshot, so the first chat turn after a call re-prefilled the whole prefix (~90 s on
   * the CPU model) instead of restoring it in about a second.
   */
  snapshotName(tools: ToolSpec[]): string {
    return `jarvis-prefix-${this.server.cpuModel() ? "cpu" : "gpu"}${tools.length ? "" : "-aux"}.bin`;
  }

  /** The key a snapshot on disk was taken with (persisted next to it), so a fresh load can reuse it. */
  private diskKey(file: string): string {
    try {
      return fs.readFileSync(path.join(this.server.slotDir(), file + ".key"), "utf8").trim();
    } catch {
      return "";
    }
  }

  private diskTokens(file: string): number {
    try {
      const n = Number(fs.readFileSync(path.join(this.server.slotDir(), file + ".tokens"), "utf8").trim());
      return Number.isFinite(n) && n > 0 ? n : 0;
    } catch {
      return 0;
    }
  }

  private async post(pathname: string, body: unknown, timeoutMs: number): Promise<any> {
    const r = await fetch(`${this.url}${pathname}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!r.ok) throw new Error(`${pathname} → HTTP ${r.status}: ${truncate(await r.text().catch(() => ""), 200)}`);
    return r.json().catch(() => ({}));
  }

  /** Make the slot hold exactly the system+tools prefix (snapshot restore, or a fresh prefill when it changed). */
  private ensurePrefix(system: string, tools: ToolSpec[]): Promise<void> {
    const run = async () => {
      const key = this.keyOf(system, tools);
      const file = this.snapshotName(tools);
      if (key !== this.prefixKey && key === this.diskKey(file)) {
        // Freshly loaded model, or back from another prompt (a call), unchanged prompt: restore the snapshot
        // from disk (~1 s) instead of re-prefilling ~5k tokens (35-45 s on a cold load).
        try {
          const t0 = performance.now();
          await this.post("/slots/0?action=restore", { filename: file }, 60_000);
          this.prefixKey = key;
          this.prefixTokens = this.diskTokens(file);
          this.log.info("prefix snapshot restored from disk", { ms: Math.round(performance.now() - t0) });
          return;
        } catch (e) {
          this.log.warn("prefix restore from disk failed; re-prefilling", { err: errMsg(e) });
        }
      }
      if (key !== this.prefixKey) {
        await this.snapshotPrefix(system, tools, key);
        return; // the slot now holds exactly the prefix
      }
      try {
        await this.post("/slots/0?action=restore", { filename: file }, 20_000);
      } catch (e) {
        this.log.debug("prefix restore failed", { err: errMsg(e) });
        this.prefixKey = "";
      }
    };
    const p = this.prefixLock.then(run, run);
    this.prefixLock = p.catch(() => {});
    return p.catch(() => {});
  }

  private async snapshotPrefix(system: string, tools: ToolSpec[], key: string): Promise<void> {
    const t0 = performance.now();
    try {
      const tpl = await this.post(
        "/apply-template",
        {
          messages: [
            { role: "system", content: system },
            { role: "user", content: "x" },
          ],
          tools: tools.map((t) => ({ type: "function", function: toLocalTool(t) })),
          chat_template_kwargs: { enable_thinking: false },
        },
        10_000,
      );
      const prompt = String(tpl.prompt ?? "");
      const cut = prompt.indexOf("<|im_start|>", 1); // start of the first non-system message
      if (!prompt || cut <= 0) throw new Error("unexpected chat template output");
      await this.post("/completion", { prompt: prompt.slice(0, cut), n_predict: 0, cache_prompt: true, id_slot: 0 }, 180_000);
      await this.post("/slots/0?action=save", { filename: this.snapshotName(tools) }, 60_000);
      this.prefixKey = key;
      const tok = await this.post("/tokenize", { content: prompt.slice(0, cut) }, 10_000).catch(() => null);
      this.prefixTokens = Array.isArray(tok?.tokens) ? tok.tokens.length : 0;
      try {
        fs.writeFileSync(path.join(this.server.slotDir(), this.snapshotName(tools) + ".key"), key);
        fs.writeFileSync(path.join(this.server.slotDir(), this.snapshotName(tools) + ".tokens"), String(this.prefixTokens));
      } catch {}
      this.log.info("prefix snapshot saved", { ms: Math.round(performance.now() - t0), tokens: this.prefixTokens });
    } catch (e) {
      this.prefixKey = "";
      this.prefixTokens = 0; // unknown: the history budget falls back to the (conservative) estimate
      this.log.warn("prefix snapshot failed", { err: errMsg(e) });
    }
  }

  /** Prefill + snapshot the stable system+tools prefix so the first real turn is fast. */
  async warm(system: string, tools: ToolSpec[]): Promise<number> {
    const t0 = performance.now();
    this.prefixKey = ""; // server (re)started: the slot is empty (ensurePrefix restores from disk if it can)
    const p = this.promptFor(system, tools);
    await this.slot.foreground(undefined, () => this.ensurePrefix(p.system, p.tools));
    return performance.now() - t0;
  }
}

function prettyGguf(p: string): string {
  const b = path.basename(p).replace(/\.gguf$/i, "");
  const m = b.match(/^(Qwen[\d.]+)-([\d.]+B)(?:-(A\d+B))?/i);
  if (m) return `${m[1]} ${m[2]}${m[3] ? `-${m[3]}` : ""}`;
  return b;
}

// ───────────────────────────── "ollama" ─────────────────────────────

interface Caps {
  tools: boolean;
  vision: boolean;
  thinking: boolean;
  embedding: boolean;
}

export class OllamaProvider implements Provider {
  readonly id = "ollama" as const;
  readonly ollama: OllamaBackend;
  private caps = new Map<string, Caps>();
  private infoCache: { at: number; info: ProviderInfo } | null = null;
  /** When true (llama-server owns the GPU), Ollama work is forced onto the CPU. */
  cpuOnly = () => false;

  constructor(private log: Logger) {
    this.ollama = new OllamaBackend(process.env.OLLAMA_HOST_URL || "http://127.0.0.1:11434", findOllamaExe);
  }

  status(): Promise<LocalStatus> {
    return this.ollama.status();
  }

  async capabilities(model: string): Promise<Caps> {
    const hit = this.caps.get(model);
    if (hit) return hit;
    let caps: Caps = { tools: true, vision: !!localSpec(model)?.vision, thinking: false, embedding: false };
    try {
      const r = await fetch(`${this.ollama.baseUrl}/api/show`, { method: "POST", body: JSON.stringify({ model }), signal: AbortSignal.timeout(4000) });
      if (r.ok) {
        const j = (await r.json()) as { capabilities?: string[] };
        const c = new Set(j.capabilities ?? []);
        caps = { tools: c.has("tools"), vision: c.has("vision"), thinking: c.has("thinking"), embedding: c.has("embedding") && !c.has("completion") };
        this.caps.set(model, caps);
      }
    } catch {}
    return caps;
  }

  async installedModels(): Promise<{ id: string; sizeBytes?: number }[]> {
    try {
      return await this.ollama.listModels();
    } catch {
      return [];
    }
  }

  async info(force = false): Promise<ProviderInfo> {
    if (!force && this.infoCache && Date.now() - this.infoCache.at < 15_000) return this.infoCache.info;
    const st = await this.ollama.status();
    const models: ModelInfo[] = [];
    let detail: string;
    if (st === "ready") {
      const installed = await this.installedModels();
      const embed = new Set(LOCAL_INFRA.filter((m) => m.role === "embed").map((m) => m.id));
      for (const m of installed) {
        if (embed.has(m.id)) continue;
        const caps = await this.capabilities(m.id);
        if (caps.embedding) continue;
        models.push({ id: m.id, label: prettyLocalLabel(m.id), tier: "standard", installed: true, sizeBytes: m.sizeBytes, recommended: !!localSpec(m.id)?.recommended });
      }
      for (const r of LOCAL_RECOMMENDED) if (!models.some((m) => m.id === r.id)) models.push({ id: r.id, label: r.label, tier: "standard", installed: false, sizeBytes: r.sizeBytes, recommended: !!r.recommended });
      detail = `${installed.length} model${installed.length === 1 ? "" : "s"} installed`;
    } else detail = st === "missing" ? "Ollama is not installed" : "Ollama is not running";
    const info: ProviderInfo = { id: "ollama", label: "Ollama", available: st === "ready" && models.some((m) => m.installed), detail, models };
    this.infoCache = { at: Date.now(), info };
    return info;
  }

  invalidate(): void {
    this.infoCache = null;
  }

  modelName(model: string): string {
    return prettyLocalLabel(model);
  }

  async runTurn(input: TurnInput, hooks: TurnHooks): Promise<TurnOutput> {
    throwIfCancelled(input.signal);
    const spec = localSpec(input.model);
    const caps = await this.capabilities(input.model);
    throwIfCancelled(input.signal);
    const shape = ollamaTurnShape(spec, input.system, input.tools);
    const turn: TurnInput = { ...input, system: shape.system, tools: shape.tools };
    const out = await runLocalLoop(this.ollama, input.model, turn, hooks, {
      numCtx: shape.numCtx,
      maxHistoryTokens: shape.small ? CPU_HISTORY_TOKENS : undefined,
      contextFullMessage: CONTEXT_FULL_MESSAGE,
      think: spec?.think ?? (caps.thinking ? false : undefined),
      vision: caps.vision,
      toolsEnabled: caps.tools,
      sampling: () => ({ temperature: looksActionable(input.user.text) ? 0 : 0.6, ...(this.cpuOnly() ? { numGpu: 0 } : {}) }),
      log: this.log,
    });
    // Like the llama-server replies: the chat shows which model answered.
    return { ...out, modelLabel: this.modelName(input.model) };
  }

  /** Small one-shot completion (titles, light classification) on the fast router model. */
  async complete(model: string, system: string, user: string, opts: { format?: unknown; maxTokens?: number; signal?: AbortSignal; temperature?: number } = {}): Promise<string> {
    const res = await this.ollama.chat({
      model,
      messages: [
        { role: "system", content: system },
        { role: "user", content: user },
      ],
      think: false,
      numCtx: 2048,
      maxTokens: opts.maxTokens ?? 200,
      temperature: opts.temperature ?? 0.2,
      format: opts.format,
      numGpu: this.cpuOnly() ? 0 : undefined,
      signal: opts.signal ?? AbortSignal.timeout(60_000),
    });
    return res.content.trim();
  }

  embed(model: string, input: string[]): Promise<number[][]> {
    return this.ollama.embed(model, input, this.cpuOnly());
  }
}
