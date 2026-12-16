/**
 * The local model's fixed prompt (system prompt + tool schemas) must leave room for the conversation.
 * Bug A (2026-11-20): 86 tools had grown the prefix to ~15.9k tokens, more than the CPU fallback's whole
 * 14,336-token window, so the CPU model refused every turn with "HTTP 400 … exceeds the available context size".
 * Real token counts: `npm --prefix core run prompt-size -- --pc` against a running llama-server.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import type { ToolSpec } from "@jarvis/protocol";
import { friendlyTurnError } from "../src/chat.ts";
import { Core } from "../src/core.ts";
import { buildSystemPrompt } from "../src/persona.ts";
import { CPU_PREFIX_BUDGET, CPU_TOOL_NAMES, cpuPrompt, smallModelPrompt, estimatePrefixTokens, GPU_PREFIX_BUDGET, gpuToolSet, LOCAL_GATEWAY, LOCAL_GATEWAY_TOOLS, pyJson, renderToolsPrefix } from "../src/providers/budget.ts";
import { llamaCtx } from "../src/providers/llamaserver.ts";
import type { LocalBackend, LocalChatRequest, LocalMsg } from "../src/providers/local.ts";
import { buildLocalMessages, ContextFullError, CPU_HISTORY_TOKENS, fixedTokens, LOW_MEMORY_MESSAGE, ollamaTurnShape, runLocalLoop, shrinkForContext } from "../src/providers/ollama.ts";
import { localSpec, DEFAULT_FAST_MODEL } from "../src/providers/catalog.ts";
import type { HistoryTurn, TurnInput } from "../src/providers/types.ts";
import { SATELLITE_TOOL_NAMES } from "../src/satellite/tools.ts";
import { createLogger } from "../src/util/log.ts";
import { PHONE_TOOL_SPECS } from "./fixtures/phone-tools.ts";
import { tempDir } from "./tmp-dirs.ts";

/** The worst common setup: two phones and a paired PC connected (86 tools on 2026-11-20; 74 once the PC became one laptop tool). */
function fullSetup(o: { mail?: boolean } = {}): { system: string; tools: ToolSpec[] } {
  const dataDir = tempDir("jarvis-budget-");
  const core = new Core({ dataDir, log: createLogger("test"), dev: true, noVoice: true, noLlm: true });
  try {
    const pc = core.registry.specs().filter((t) => SATELLITE_TOOL_NAMES.has(t.name));
    const srcs = [
      { deviceId: "p0", deviceName: "Sam's S24+", kind: "phone", tools: PHONE_TOOL_SPECS, connectedAt: 1 },
      { deviceId: "p1", deviceName: "Sam's S21 FE", kind: "phone", tools: PHONE_TOOL_SPECS, connectedAt: 2 },
      { deviceId: "pc", deviceName: "Laptop", kind: "pc", tools: pc, connectedAt: 3 },
    ];
    (core.hub as { phoneToolSources: unknown }).phoneToolSources = () => srcs;
    // A Gmail or Outlook account connected: the mail tools join the list.
    if (o.mail) (core.mail as { hasAccounts: () => boolean }).hasAccounts = () => true;
    return { system: buildSystemPrompt(core.settings.get()), tools: core.registry.specs() };
  } finally {
    core.timers.dispose();
    core.db.close();
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
}

test("prompt budget: the CPU fallback's prefix stays under its budget and leaves room for history, a tool result and the reply", () => {
  const { system, tools } = fullSetup();
  const cpu = cpuPrompt(system, tools);
  const est = estimatePrefixTokens(cpu.system, cpu.tools);
  assert.ok(est <= CPU_PREFIX_BUDGET, `CPU prefix ≈ ${est} tokens > budget ${CPU_PREFIX_BUDGET}: slim the new tool text or leave the tool out of CPU_TOOL_NAMES`);
  const ctx = llamaCtx(true, false);
  const toolResult = 8000 / 3.5; // one full tool result (runLocalLoop truncates to 8000 chars)
  assert.ok(est + CPU_HISTORY_TOKENS + toolResult + 1100 + 500 < ctx, `CPU window ${ctx} too small for prefix ${est} + history + tool result + reply`);
});

test("prompt budget: an Ollama chat turn's window holds its whole prefix (Ollama silently cuts the start of a longer prompt)", () => {
  const { system, tools } = fullSetup();
  // The 2B fast model picked as a chat's model: everyday tools, and a window bigger than its catalog 4k.
  const fast = ollamaTurnShape(localSpec(DEFAULT_FAST_MODEL), system, tools);
  assert.ok(fast.small && fast.tools.length === CPU_TOOL_NAMES.size, `${fast.tools.length} tools`);
  assert.ok(fast.numCtx - estimatePrefixTokens(fast.system, fast.tools) >= 4000, `fast model window ${fast.numCtx}`);
  assert.ok(fast.numCtx <= 10_240, `fast model window ${fast.numCtx} stays small`);
  // Any other Ollama model keeps the full tool list, in a window that fits it (the 8k default didn't).
  const other = ollamaTurnShape(undefined, system, tools);
  assert.equal(other.tools.length, tools.length);
  assert.equal(other.system, system);
  assert.ok(other.numCtx - estimatePrefixTokens(system, tools) >= 4000 && other.numCtx <= 32_768, `window ${other.numCtx}`);
});

test("prompt budget: the GPU prefix stays under its budget (two phones + a paired PC, a mail account connected)", () => {
  const { system, tools: all } = fullSetup({ mail: true });
  assert.ok(all.length >= 70, `${all.length} tools`);
  assert.ok(all.some((t) => t.name === "email"), "the mail tools are in the list once an account is connected");
  // A paired PC is one tool named after it, not a copy of every PC tool (that was ~2.3k tokens).
  assert.ok(all.some((t) => t.name === "laptop") && !all.some((t) => t.name.startsWith("laptop_")));
  // What the GPU model gets (ollama.ts promptFor): the rarely-spoken families folded into more_tools.
  const tools = gpuToolSet(all);
  const est = estimatePrefixTokens(system, tools);
  assert.ok(est <= GPU_PREFIX_BUDGET, `GPU prefix ≈ ${est} tokens > budget ${GPU_PREFIX_BUDGET}: keep new tool descriptions short`);
  assert.ok(llamaCtx(false, false) - est > 16_000, "at least half the 32k window is left for the conversation");
});

test("CPU tool set: every name exists, the two call tools travel together, and the heavy/PC-only tools stay out", () => {
  const { tools } = fullSetup();
  const names = new Set(tools.map((t) => t.name));
  for (const n of CPU_TOOL_NAMES) assert.ok(names.has(n), `${n} is in CPU_TOOL_NAMES but not in the registry (renamed?)`);
  const cpu = new Set(cpuPrompt("", tools).tools.map((t) => t.name));
  assert.equal(cpu.has("call_and_talk"), cpu.has("phone_call"), "call_and_talk and phone_call are offered together (routing relies on the pair)");
  for (const n of ["run_powershell", "write_file", "show_chart", "nearby_places", "t3_start_thread", "phone_shell", "laptop", "jarvis_settings"]) assert.ok(!cpu.has(n), n);
  assert.ok(names.has("jarvis_settings"), "the GPU and cloud models get jarvis_settings");
  for (const n of ["weather", "set_timer", "set_reminder", "update_timer", "lights_set", "remember", "web_search", "calendar", "list"]) assert.ok(cpu.has(n), n);
});

test("CPU and small-model prompts don't describe the visual tools they don't get, but keep calculate", () => {
  const { system, tools } = fullSetup();
  assert.match(system, /show_chart/);
  for (const p of [cpuPrompt(system, tools), smallModelPrompt(system, tools)]) {
    assert.doesNotMatch(p.system, /show_map|show_chart|visuals in the chat/);
    assert.match(p.system, /Use `calculate` for any non-trivial maths/);
  }
});

test("renderToolsPrefix matches the Qwen template's shape (the script checks it byte for byte against a server)", () => {
  const t: ToolSpec = { name: "weather", description: "Get weather → now.", risk: "safe", parameters: { type: "object", properties: { place: { type: "string", description: "City" } }, required: ["place"] } };
  const out = renderToolsPrefix("SYS", [t]);
  assert.ok(out.startsWith("<|im_start|>system\n# Tools\n\nYou have access to the following functions:\n\n<tools>\n"));
  assert.ok(out.includes('{"type": "function", "function": {"name": "weather", "description": "Get weather → now.", "parameters": {"type": "object", "properties": {"place": {"type": "string", "description": "City"}}, "required": ["place"]}}}\n</tools>'));
  assert.ok(out.endsWith("</IMPORTANT>\n\nSYS<|im_end|>\n"));
  assert.equal(renderToolsPrefix("SYS", []), "<|im_start|>system\nSYS<|im_end|>\n");
  assert.equal(pyJson({ a: [1, "x"], b: true }), '{"a": [1, "x"], "b": true}');
});

const turn = (history: HistoryTurn[], text = "now", tools: ToolSpec[] = []): TurnInput => ({
  conversationId: "c",
  model: "jarvis",
  system: "SYS",
  context: "ctx",
  history,
  user: { text },
  tools,
  voice: false,
  signal: new AbortController().signal,
});
const exchanges = (n: number, chars: number): HistoryTurn[] =>
  Array.from({ length: n }, (_, i) => [
    { role: "user" as const, text: `q${i} ${"a".repeat(chars)}` },
    { role: "assistant" as const, text: `a${i}` },
  ]).flat();

test("history trimming: newest exchanges are kept, the oldest go first, and the CPU history cap holds", () => {
  const hist = exchanges(10, 700); // ~200 tokens per exchange
  const all = buildLocalMessages(turn(hist), false, 32768, 1000);
  assert.equal(all.length, 1 + 20 + 1, "everything fits a big window");
  const tight = buildLocalMessages(turn(hist), false, 3000, 1000);
  const kept = tight.filter((m) => m.role === "user").map((m) => m.content.split(" ")[0]);
  assert.ok(kept.length > 1 && kept.length < 11, `${kept.length}`);
  assert.deepEqual(kept.slice(0, -1), hist.filter((h) => h.role === "user").slice(-(kept.length - 1)).map((h) => h.text.split(" ")[0]), "a contiguous run of the newest exchanges");
  assert.equal(tight[1].role, "user", "history never starts mid-exchange");
  const capped = buildLocalMessages(turn(hist), false, 32768, 1000, CPU_HISTORY_TOKENS);
  const histChars = capped.slice(1, -1).reduce((n, m) => n + m.content.length, 0);
  assert.ok(histChars / 3.5 <= CPU_HISTORY_TOKENS, `${Math.round(histChars / 3.5)} tokens of history`);
  // The estimate of the rendered template is used when the server hasn't measured the prefix.
  const tools = fullSetup().tools;
  assert.equal(fixedTokens({ system: "SYS", tools }), estimatePrefixTokens("SYS", tools));
  assert.equal(fixedTokens({ system: "SYS", tools }, 1234), 1234);
});

test("shrinkForContext: drops whole exchanges oldest first, then shortens this turn's tool results, then gives up", () => {
  const msgs: LocalMsg[] = [
    { role: "system", content: "S" },
    { role: "user", content: "u1" },
    { role: "assistant", content: "", tool_calls: [{ id: "1", name: "x", arguments: {} }] },
    { role: "tool", content: "r1" },
    { role: "assistant", content: "a1" },
    { role: "user", content: "u2" },
    { role: "assistant", content: "a2" },
    { role: "user", content: "now" },
    { role: "tool", content: "y".repeat(5000) },
  ];
  const cur = { userIdx: 7 };
  assert.ok(shrinkForContext(msgs, cur));
  assert.deepEqual(msgs.map((m) => m.content.slice(0, 3)), ["S", "u2", "a2", "now", "yyy"]);
  assert.equal(cur.userIdx, 3);
  assert.ok(shrinkForContext(msgs, cur));
  assert.deepEqual(msgs.slice(0, 2).map((m) => m.content), ["S", "now"]);
  assert.ok(shrinkForContext(msgs, cur), "then the tool result");
  assert.ok(msgs[2].content.length < 1600);
  assert.equal(shrinkForContext(msgs, cur), false, "nothing left to cut");
});

/** A backend that refuses prompts above `limit` messages' worth of characters, as llama-server does. */
function refusingBackend(limitChars: number, calls: LocalChatRequest[]): LocalBackend {
  return {
    kind: "openai",
    baseUrl: "fake",
    status: async () => "ready",
    listModels: async () => [],
    embed: async () => [],
    async chat(req, onDelta) {
      calls.push({ ...req, messages: [...req.messages] });
      const size = req.messages.reduce((n, m) => n + m.content.length, 0);
      if (size > limitChars) throw new Error(`Local server HTTP 400: {"error":{"code":400,"message":"request (${Math.round(size / 3.5)} tokens) exceeds the available context size (14336 tokens), try increasing it","type":"exceed_context_size_error"}}`);
      onDelta?.("ok");
      return { content: "ok", toolCalls: [], stats: { totalMs: 1 } };
    },
  };
}
const hooks = { onDelta: () => {}, exec: async () => ({ ok: true, result: { text: "r" } }) };
const loopOpts = (o: object = {}) => ({ numCtx: 14336, prefixTokens: 1000, vision: false, toolsEnabled: true, sampling: () => ({}), log: createLogger("test"), ...o });

test("runLocalLoop: a refused prompt is retried without the oldest history; one that can't fit gives a plain message", async () => {
  const calls: LocalChatRequest[] = [];
  const out = await runLocalLoop(refusingBackend(3000, calls), "jarvis", turn(exchanges(6, 700)), hooks, loopOpts({ contextFullMessage: LOW_MEMORY_MESSAGE }));
  assert.equal(out.text, "ok");
  assert.ok(calls.length > 1, "refused, then retried");
  assert.ok(calls.at(-1)!.messages.length < calls[0].messages.length);
  assert.equal(calls.at(-1)!.messages.at(-1)!.content.endsWith("now"), true, "the current message is always kept");

  // Nothing to trim: the user sees the plain text, never the server's error.
  const err = await runLocalLoop(refusingBackend(10, []), "jarvis", turn([]), hooks, loopOpts({ contextFullMessage: LOW_MEMORY_MESSAGE })).catch((e) => e);
  assert.ok(err instanceof ContextFullError);
  assert.equal(friendlyTurnError("local", err.message), LOW_MEMORY_MESSAGE);
  // Prefix alone too big for the window: refused up front, no request sent.
  const none: LocalChatRequest[] = [];
  const up = await runLocalLoop(refusingBackend(1e9, none), "jarvis", turn([]), hooks, loopOpts({ prefixTokens: 15_000, contextFullMessage: LOW_MEMORY_MESSAGE })).catch((e) => e);
  assert.ok(up instanceof ContextFullError);
  assert.equal(none.length, 0);
  // Backstop: a raw context error from anywhere is reworded.
  assert.doesNotMatch(friendlyTurnError("local", "Local server HTTP 400: request (16077 tokens) exceeds the available context size (14336 tokens)"), /HTTP|tokens/);
});

test("runLocalLoop: a call to a tool the model wasn't given is not executed", async () => {
  const ran: string[] = [];
  let n = 0;
  const backend: LocalBackend = {
    ...refusingBackend(1e9, []),
    async chat(_req, onDelta) {
      if (n++ === 0) return { content: "", toolCalls: [{ id: "1", name: "run_powershell", arguments: { command: "x" } }], stats: { totalMs: 1 } };
      onDelta?.("fine");
      return { content: "fine", toolCalls: [], stats: { totalMs: 1 } };
    },
  };
  const weather: ToolSpec = { name: "weather", description: "w", risk: "safe", parameters: { type: "object", properties: {} } };
  const out = await runLocalLoop(backend, "jarvis", turn([], "hi", [weather]), { onDelta: () => {}, exec: async (name) => (ran.push(name), { ok: true, result: { text: "r" } }) }, loopOpts());
  assert.equal(out.text, "fine");
  assert.deepEqual(ran, []);
  assert.match(String(out.trace?.find((m) => m.role === "tool")?.content), /no tool called run_powershell/);
});

test("GPU gateway: every gated tool exists and is folded into more_tools; cloud brains still get each tool as itself", () => {
  const { tools } = fullSetup({ mail: true });
  const names = new Set(tools.map((t) => t.name));
  for (const n of Object.keys(LOCAL_GATEWAY_TOOLS)) assert.ok(names.has(n), `${n} is gated but not in the registry (renamed?)`);
  assert.ok(!names.has(LOCAL_GATEWAY), "the gateway itself is hidden from the full (cloud) list");
  const gpu = gpuToolSet(tools);
  const gw = gpu.find((t) => t.name === LOCAL_GATEWAY);
  assert.ok(gw, "more_tools is in the GPU list");
  for (const n of Object.keys(LOCAL_GATEWAY_TOOLS)) {
    assert.ok(!gpu.some((t) => t.name === n), `${n} is folded`);
    assert.ok(gw.description.includes(`${n}(`), `${n} is named in the gateway`);
  }
  for (const n of ["money", "email", "call_and_talk", "calendar", "set_reminder"]) assert.ok(gpu.some((t) => t.name === n), n);
});
