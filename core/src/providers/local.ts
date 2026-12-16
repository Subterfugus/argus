
export interface LocalToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown> | string;
}

export interface LocalMsg {
  role: "system" | "user" | "assistant" | "tool";
  content: string;
  images?: string[]; // base64
  tool_calls?: LocalToolCall[];
  /** tool messages: which call/tool this answers */
  tool_call_id?: string;
  tool_name?: string;
}

export interface LocalToolDef {
  name: string;
  description: string;
  parameters: unknown;
}

export interface LocalChatRequest {
  model: string;
  messages: LocalMsg[];
  tools?: LocalToolDef[];
  think?: boolean | "low" | "medium" | "high";
  numCtx?: number;
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  minP?: number;
  /** "none" forbids tool calls while keeping the tool list in the prompt (prefix-cache stable). */
  toolChoice?: "auto" | "none";
  /** Ollama only: number of GPU layers (0 = CPU only). */
  numGpu?: number;
  /** JSON schema or "json" for structured output */
  format?: unknown;
  keepAlive?: string;
  signal?: AbortSignal;
}

export interface LocalChatResult {
  content: string;
  toolCalls: LocalToolCall[];
  stats: { ttftMs?: number; totalMs: number; evalCount?: number; tokPerSec?: number; promptTokens?: number; promptMs?: number };
  doneReason?: string;
}

export interface LocalModelEntry {
  id: string;
  sizeBytes?: number;
  vision?: boolean;
}

export type LocalStatus = "missing" | "not-running" | "ready";

export interface PullProgress {
  status: string;
  completed?: number;
  total?: number;
}

export interface LocalBackend {
  readonly kind: "ollama" | "openai";
  readonly baseUrl: string;
  status(): Promise<LocalStatus>;
  listModels(): Promise<LocalModelEntry[]>;
  chat(req: LocalChatRequest, onDelta?: (text: string) => void): Promise<LocalChatResult>;
  embed(model: string, input: string[], cpuOnly?: boolean): Promise<number[][]>;
  pull?(model: string, onProgress: (p: PullProgress) => void, signal?: AbortSignal): Promise<void>;
}

/** Read an HTTP body as newline-delimited lines. */
async function* lines(body: ReadableStream<Uint8Array>): AsyncGenerator<string> {
  const reader = body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let nl: number;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) yield line;
      }
    }
    buf += dec.decode();
    if (buf.trim()) yield buf.trim();
  } finally {
    try {
      reader.releaseLock();
    } catch {}
  }
}

function parseArgs(a: unknown): Record<string, unknown> | string {
  if (a && typeof a === "object") return a as Record<string, unknown>;
  if (typeof a === "string") {
    try {
      const v = JSON.parse(a);
      if (v && typeof v === "object") return v;
    } catch {}
    return a;
  }
  return {};
}

// ───────────────────────────── Ollama ─────────────────────────────

export class OllamaBackend implements LocalBackend {
  readonly kind = "ollama" as const;
  constructor(
    readonly baseUrl: string,
    private findExe: () => string | null,
  ) {}

  async status(): Promise<LocalStatus> {
    try {
      const r = await fetch(`${this.baseUrl}/api/version`, { signal: AbortSignal.timeout(1500) });
      if (r.ok) return "ready";
    } catch {}
    return this.findExe() ? "not-running" : "missing";
  }

  async listModels(): Promise<LocalModelEntry[]> {
    const r = await fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error(`Ollama /api/tags HTTP ${r.status}`);
    const j = (await r.json()) as { models?: { name: string; size?: number; details?: { families?: string[] } }[] };
    return (j.models ?? []).map((m) => ({ id: m.name, sizeBytes: m.size }));
  }

  async chat(req: LocalChatRequest, onDelta?: (text: string) => void): Promise<LocalChatResult> {
    const t0 = performance.now();
    const body: Record<string, unknown> = {
      model: req.model,
      stream: true,
      keep_alive: req.keepAlive ?? "30m",
      messages: req.messages.map((m) => {
        const o: Record<string, unknown> = { role: m.role, content: m.content };
        if (m.images?.length) o.images = m.images;
        if (m.tool_calls?.length)
          o.tool_calls = m.tool_calls.map((c) => ({ function: { name: c.name, arguments: typeof c.arguments === "string" ? parseArgs(c.arguments) : c.arguments } }));
        if (m.role === "tool" && m.tool_name) o.tool_name = m.tool_name;
        return o;
      }),
      options: {
        ...(req.numCtx ? { num_ctx: req.numCtx } : {}),
        ...(req.maxTokens ? { num_predict: req.maxTokens } : {}),
        ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
        ...(req.topP !== undefined ? { top_p: req.topP } : {}),
        ...(req.topK !== undefined ? { top_k: req.topK } : {}),
        ...(req.minP !== undefined ? { min_p: req.minP } : {}),
        ...(req.numGpu !== undefined ? { num_gpu: req.numGpu } : {}),
      },
    };
    if (req.think !== undefined) body.think = req.think;
    if (req.format !== undefined) body.format = req.format;
    // Ollama has no tool_choice; "none" simply omits tools.
    if (req.tools?.length && req.toolChoice !== "none") body.tools = req.tools.map((t) => ({ type: "function", function: t }));

    const r = await fetch(`${this.baseUrl}/api/chat`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: req.signal,
    });
    if (!r.ok || !r.body) {
      const txt = await r.text().catch(() => "");
      let msg = txt;
      try {
        msg = JSON.parse(txt).error ?? txt;
      } catch {}
      // Some models reject `think`; retry once without it.
      if (r.status === 400 && req.think !== undefined && /think/i.test(msg)) {
        return this.chat({ ...req, think: undefined }, onDelta);
      }
      throw new Error(`Ollama: ${msg || `HTTP ${r.status}`}`);
    }
    let content = "";
    const toolCalls: LocalToolCall[] = [];
    let ttft: number | undefined;
    let final: Record<string, unknown> = {};
    for await (const line of lines(r.body)) {
      let j: { message?: { content?: string; tool_calls?: { id?: string; function: { name: string; arguments: unknown } }[] }; done?: boolean; error?: string } & Record<string, unknown>;
      try {
        j = JSON.parse(line);
      } catch {
        continue;
      }
      if (j.error) throw new Error(`Ollama: ${j.error}`);
      const c = j.message?.content;
      if (c) {
        if (ttft === undefined) ttft = performance.now() - t0;
        content += c;
        onDelta?.(c);
      }
      for (const tc of j.message?.tool_calls ?? []) {
        if (ttft === undefined) ttft = performance.now() - t0;
        toolCalls.push({ id: tc.id || `call_${toolCalls.length}_${Date.now().toString(36)}`, name: tc.function.name, arguments: parseArgs(tc.function.arguments) });
      }
      if (j.done) final = j;
    }
    const evalCount = Number(final.eval_count ?? 0) || undefined;
    const evalDur = Number(final.eval_duration ?? 0);
    return {
      content,
      toolCalls,
      doneReason: final.done_reason as string | undefined,
      stats: {
        ttftMs: ttft,
        totalMs: performance.now() - t0,
        evalCount,
        tokPerSec: evalCount && evalDur ? (evalCount * 1e9) / evalDur : undefined,
        promptTokens: Number(final.prompt_eval_count ?? 0) || undefined,
        promptMs: final.prompt_eval_duration ? Number(final.prompt_eval_duration) / 1e6 : undefined,
      },
    };
  }

  async embed(model: string, input: string[], cpuOnly = false): Promise<number[][]> {
    const r = await fetch(`${this.baseUrl}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, input, keep_alive: "30m", truncate: true, ...(cpuOnly ? { options: { num_gpu: 0 } } : {}) }),
      signal: AbortSignal.timeout(30_000),
    });
    if (!r.ok) throw new Error(`Ollama embed HTTP ${r.status}: ${(await r.text().catch(() => "")).slice(0, 200)}`);
    const j = (await r.json()) as { embeddings: number[][] };
    return j.embeddings;
  }

  async pull(model: string, onProgress: (p: PullProgress) => void, signal?: AbortSignal): Promise<void> {
    const r = await fetch(`${this.baseUrl}/api/pull`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model, stream: true }),
      signal,
    });
    if (!r.ok || !r.body) throw new Error(`Ollama pull HTTP ${r.status}`);
    // Ollama reports per-layer progress; aggregate across digests for a monotonic overall figure.
    const layers = new Map<string, { completed: number; total: number }>();
    for await (const line of lines(r.body)) {
      let j: { status?: string; digest?: string; total?: number; completed?: number; error?: string };
      try {
        j = JSON.parse(line);
      } catch {
        continue;
      }
      if (j.error) throw new Error(`Ollama pull: ${j.error}`);
      if (j.digest && j.total) layers.set(j.digest, { total: j.total, completed: j.completed ?? 0 });
      let completed = 0;
      let total = 0;
      for (const l of layers.values()) {
        completed += l.completed;
        total += l.total;
      }
      onProgress({ status: j.status ?? "", completed, total });
      if (j.status === "success") return;
    }
  }
}

// ───────────────────────────── OpenAI-compatible (llama-server etc.) ─────────────────────────────

export class OpenAICompatBackend implements LocalBackend {
  readonly kind = "openai" as const;
  constructor(
    readonly baseUrl: string,
    private apiKey?: string,
  ) {}

  private headers(): Record<string, string> {
    return { "Content-Type": "application/json", ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}) };
  }

  async status(): Promise<LocalStatus> {
    try {
      const r = await fetch(`${this.baseUrl}/v1/models`, { headers: this.headers(), signal: AbortSignal.timeout(1500) });
      if (r.ok) return "ready";
    } catch {}
    return "not-running";
  }

  async listModels(): Promise<LocalModelEntry[]> {
    const r = await fetch(`${this.baseUrl}/v1/models`, { headers: this.headers(), signal: AbortSignal.timeout(4000) });
    if (!r.ok) throw new Error(`/v1/models HTTP ${r.status}`);
    const j = (await r.json()) as { data?: { id: string }[] };
    return (j.data ?? []).map((m) => ({ id: m.id }));
  }

  async chat(req: LocalChatRequest, onDelta?: (text: string) => void): Promise<LocalChatResult> {
    const t0 = performance.now();
    const messages = req.messages.map((m) => {
      if (m.role === "tool") return { role: "tool", tool_call_id: m.tool_call_id ?? m.tool_name ?? "call", content: m.content };
      if (m.role === "assistant" && m.tool_calls?.length)
        return {
          role: "assistant",
          content: m.content || null,
          tool_calls: m.tool_calls.map((c) => ({ id: c.id, type: "function", function: { name: c.name, arguments: typeof c.arguments === "string" ? c.arguments : JSON.stringify(c.arguments) } })),
        };
      if (m.images?.length && m.role === "user")
        return {
          role: "user",
          content: [{ type: "text", text: m.content }, ...m.images.map((b) => ({ type: "image_url", image_url: { url: `data:image/jpeg;base64,${b}` } }))],
        };
      return { role: m.role, content: m.content };
    });
    const body: Record<string, unknown> = {
      model: req.model,
      messages,
      stream: true,
      stream_options: { include_usage: true },
      ...(req.maxTokens ? { max_tokens: req.maxTokens } : {}),
      ...(req.temperature !== undefined ? { temperature: req.temperature } : {}),
      ...(req.topP !== undefined ? { top_p: req.topP } : {}),
      ...(req.topK !== undefined ? { top_k: req.topK } : {}),
      ...(req.minP !== undefined ? { min_p: req.minP } : {}),
    };
    if (req.tools?.length) {
      body.tools = req.tools.map((t) => ({ type: "function", function: t }));
      body.tool_choice = req.toolChoice ?? "auto";
    }
    if (req.format !== undefined)
      body.response_format = req.format === "json" ? { type: "json_object" } : { type: "json_schema", json_schema: { name: "out", schema: req.format } };
    // llama-server honours chat_template_kwargs.enable_thinking for Qwen-style templates.
    if (req.think === false) body.chat_template_kwargs = { enable_thinking: false };
    else if (req.think === true) body.chat_template_kwargs = { enable_thinking: true };
    else if (typeof req.think === "string") body.reasoning_effort = req.think;

    const r = await fetch(`${this.baseUrl}/v1/chat/completions`, { method: "POST", headers: this.headers(), body: JSON.stringify(body), signal: req.signal });
    if (!r.ok || !r.body) throw new Error(`Local server HTTP ${r.status}: ${(await r.text().catch(() => "")).slice(0, 300)}`);
    let content = "";
    let shown = 0;
    let ttft: number | undefined;
    const calls = new Map<number, { id: string; name: string; args: string }>();
    const toolsOn = !!req.tools?.length && req.toolChoice !== "none";
    let usage: { completion_tokens?: number; prompt_tokens?: number } | undefined;
    let timings: { predicted_per_second?: number; prompt_ms?: number } | undefined;
    let doneReason: string | undefined;
    for await (const raw of lines(r.body)) {
      if (!raw.startsWith("data:")) continue;
      const data = raw.slice(5).trim();
      if (data === "[DONE]") break;
      let j: any;
      try {
        j = JSON.parse(data);
      } catch {
        continue;
      }
      if (j.usage) usage = j.usage;
      if (j.timings) timings = j.timings;
      const ch = j.choices?.[0];
      if (!ch) continue;
      if (ch.finish_reason) doneReason = ch.finish_reason;
      const d = ch.delta ?? {};
      if (typeof d.content === "string" && d.content) {
        if (ttft === undefined) ttft = performance.now() - t0;
        content += d.content;
        // Hold back anything that may be a tool call the server failed to parse (see salvageToolCalls).
        const upTo = toolsOn ? visibleLength(content) : content.length;
        if (upTo > shown) {
          onDelta?.(content.slice(shown, upTo));
          shown = upTo;
        }
      }
      for (const tc of d.tool_calls ?? []) {
        if (ttft === undefined) ttft = performance.now() - t0;
        const idx = tc.index ?? 0;
        const cur = calls.get(idx) ?? { id: tc.id ?? `call_${idx}`, name: "", args: "" };
        if (tc.id) cur.id = tc.id;
        if (tc.function?.name) cur.name += tc.function.name;
        if (tc.function?.arguments) cur.args += tc.function.arguments;
        calls.set(idx, cur);
      }
    }
    const totalMs = performance.now() - t0;
    const gen = usage?.completion_tokens;
    let toolCalls: LocalToolCall[] = [...calls.values()].map((c) => ({ id: c.id, name: c.name, arguments: parseArgs(c.args) }));
    if (toolsOn && shown < content.length) {
      const known = new Set(req.tools!.map((t) => t.name));
      const s = salvageToolCalls(content, known);
      if (!toolCalls.length && s.calls.length) {
        toolCalls = s.calls;
        content = s.text;
        doneReason = "tool_calls";
      }
      if (content.length > shown) onDelta?.(content.slice(shown));
    }
    return {
      content,
      toolCalls,
      doneReason,
      stats: {
        ttftMs: ttft,
        totalMs,
        evalCount: gen,
        tokPerSec: timings?.predicted_per_second ?? (gen && ttft !== undefined ? (gen * 1000) / Math.max(1, totalMs - ttft) : undefined),
        promptTokens: usage?.prompt_tokens,
        promptMs: timings?.prompt_ms,
      },
    };
  }

  async embed(model: string, input: string[], _cpuOnly = false): Promise<number[][]> {
    const r = await fetch(`${this.baseUrl}/v1/embeddings`, { method: "POST", headers: this.headers(), body: JSON.stringify({ model, input }) });
    if (!r.ok) throw new Error(`embeddings HTTP ${r.status}`);
    const j = (await r.json()) as { data: { embedding: number[] }[] };
    return j.data.map((d) => d.embedding);
  }
}

const TOOL_TAG = "<tool_call>";

/** How much of a streamed reply is safe to show: everything before a (possibly partial) "<tool_call>" tag. */
export function visibleLength(text: string): number {
  const at = text.indexOf(TOOL_TAG);
  if (at >= 0) return at;
  for (let k = Math.min(TOOL_TAG.length - 1, text.length); k > 0; k--) if (TOOL_TAG.startsWith(text.slice(-k))) return text.length - k;
  return text.length;
}

/**
 * Qwen sometimes writes a tool call as text after some prose ("<tool_call><function=x><parameter=y>…"), and
 * llama-server then passes it through as content instead of a call: the user saw the raw XML and the tool
 * never ran. Recover those calls (Qwen XML and Hermes JSON forms, known tool names only) and drop them
 * from the text.
 */
export function salvageToolCalls(text: string, known: Set<string>): { text: string; calls: LocalToolCall[] } {
  const calls: LocalToolCall[] = [];
  const value = (raw: string): unknown => {
    const v = raw.trim();
    try {
      return JSON.parse(v);
    } catch {
      return v;
    }
  };
  const rest = text.replace(/<tool_call>\s*([\s\S]*?)\s*(?:<\/tool_call>|$)/g, (whole, body: string) => {
    const xml = /^<function=([\w.-]+)>([\s\S]*?)(?:<\/function>|$)/.exec(body.trim());
    if (xml && known.has(xml[1]!)) {
      const args: Record<string, unknown> = {};
      for (const m of xml[2]!.matchAll(/<parameter=([\w.-]+)>([\s\S]*?)<\/parameter>/g)) args[m[1]!] = value(m[2]!);
      calls.push({ id: `salvaged_${calls.length}`, name: xml[1]!, arguments: args });
      return "";
    }
    const json = value(body) as { name?: unknown; arguments?: unknown } | string;
    if (json && typeof json === "object" && typeof json.name === "string" && known.has(json.name)) {
      calls.push({ id: `salvaged_${calls.length}`, name: json.name, arguments: (json.arguments ?? {}) as Record<string, unknown> });
      return "";
    }
    return whole;
  });
  return { text: calls.length ? rest.trimEnd() : text, calls };
}
