/**
 * Fixes from verifying with real local models (2026-11-20):
 *   2. the context block names the model that's answering (not the system prompt, which stays byte-identical);
 *   3. Ollama replies record their model label like llama-server ones;
 *   4. the GPU model's load says why it's slow when free RAM is short;
 *   5. a live call's prompt keeps its own slot snapshot, so the chat prompt's snapshot survives the call.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import type { ToolSpec } from "@jarvis/protocol";
import { buildContext, buildSystemPrompt, modelLine } from "../src/persona.ts";
import { renderToolsPrefix } from "../src/providers/budget.ts";
import { lowRamNote, RAM_NEED_MIB, type LlamaServer } from "../src/providers/llamaserver.ts";
import type { LocalBackend, LocalChatRequest, LocalChatResult } from "../src/providers/local.ts";
import { LlamaProvider, OllamaProvider } from "../src/providers/ollama.ts";
import type { TurnInput } from "../src/providers/types.ts";
import { defaultSettings } from "../src/settings.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const log = createLogger("test");
const spec = (name: string): ToolSpec => ({ name, description: name, risk: "safe", parameters: { type: "object", properties: {} } });
const CPU_TOOLS = ["set_timer", "set_reminder", "list_timers", "cancel_timer", "remember", "weather", "phone_send_sms", "phone_call", "open_app"].map(spec);

/** A scripted backend: each call takes the next reply; records requests and when deltas were sent. */
function scripted(replies: Partial<LocalChatResult>[]): LocalBackend & { reqs: LocalChatRequest[] } {
  const reqs: LocalChatRequest[] = [];
  return {
    kind: "openai",
    baseUrl: "fake",
    reqs,
    status: async () => "ready",
    listModels: async () => [],
    embed: async () => [],
    async chat(req, onDelta) {
      reqs.push({ ...req, messages: [...req.messages] });
      const r = replies[Math.min(reqs.length - 1, replies.length - 1)]!;
      const content = r.content ?? "";
      // Stream in small pieces, like the server.
      for (let i = 0; i < content.length; i += 7) onDelta?.(content.slice(i, i + 7));
      return { content, toolCalls: r.toolCalls ?? [], stats: { totalMs: 1 } };
    },
  };
}

function turnInput(text: string, tools = CPU_TOOLS): TurnInput {
  return { conversationId: "c", model: "jarvis", system: "S", context: "ctx", history: [], user: { text }, tools, voice: false, signal: new AbortController().signal };
}
function recorder() {
  const deltas: string[] = [];
  const ran: string[] = [];
  return { deltas, ran, hooks: { onDelta: (d: string) => deltas.push(d), exec: async (name: string) => (ran.push(name), { ok: true, result: { text: "Timer set: 10 minutes (ends 15:40)." } }) } };
}

// ───────────────────────────── 2. model name ─────────────────────────────

test("the context block names the answering model; the system prompt doesn't change", () => {
  const settings = defaultSettings();
  const ctx = buildContext({ settings, voice: false, devices: [], memories: [], modelName: "Qwen3.6 35B-A3B" });
  assert.ok(ctx.split("\n").includes(modelLine("Qwen3.6 35B-A3B")));
  assert.ok(modelLine("Qwen3.6 35B-A3B").length < 120, "one short line");
  assert.doesNotMatch(buildContext({ settings, voice: false, devices: [], memories: [] }), /^Model:/m);
  assert.doesNotMatch(buildSystemPrompt(settings), /Qwen|Model:/, "the stable prompt stays model-free (prompt cache)");
});

// ───────────────────────────── 3. Ollama model label ─────────────────────────────

test("Ollama replies carry the model's label, like local llama replies", async () => {
  const p = new OllamaProvider(log);
  (p as unknown as { ollama: LocalBackend }).ollama = scripted([{ content: "Hi there." }]);
  p.capabilities = async () => ({ tools: true, vision: false, thinking: false, embedding: false });
  const out = await p.runTurn({ ...turnInput("hi"), model: "gemma4:12b" }, recorder().hooks);
  assert.equal(out.text, "Hi there.");
  assert.equal(out.modelLabel, "gemma4 12b");
  assert.equal(p.modelName("gemma4:12b"), "gemma4 12b");
});

// ───────────────────────────── 4. free RAM ─────────────────────────────

test("low free RAM: a short note says why the GPU model is slow; none when there's room", () => {
  assert.equal(lowRamNote(RAM_NEED_MIB + 1), "");
  assert.equal(lowRamNote(NaN), "", "unknown: say nothing");
  const n = lowRamNote(6 * 1024);
  assert.match(n, /^low on memory \(6\.0 GB free of the ~12 GB it needs\)/);
  assert.match(n, /slow/);
});

// ───────────────────────────── 5. call prompt keeps its own snapshot ─────────────────────────────

/** The llama-server endpoints the provider uses (prefill, slot save/restore, template, tokenize, chat). */
async function fakeLlama() {
  const reqs: { path: string; body: any }[] = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const url = req.url ?? "";
      reqs.push({ path: url, body });
      const json = (o: unknown) => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify(o));
      };
      if (url === "/apply-template") {
        const tools = (body.tools ?? []).map((t: { function: ToolSpec }) => t.function);
        const pre = tools.length ? renderToolsPrefix(body.messages[0].content, tools) : `<|im_start|>system\n${body.messages[0].content}<|im_end|>\n`;
        return json({ prompt: pre + "<|im_start|>user\nx<|im_end|>\n<|im_start|>assistant\n" });
      }
      if (url === "/tokenize") return json({ tokens: [1, 2, 3] });
      if (url.startsWith("/completion") || url.startsWith("/slots/")) return json({});
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "Hello." } }] })}\n\n`);
      res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }] })}\n\n`);
      res.end("data: [DONE]\n\n");
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, reqs, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

function stubServer(slotDir: string, note = ""): LlamaServer {
  return {
    state: () => "ready",
    stateDetail: () => "",
    config: () => ({ paths: { serverPath: "x", modelPath: "Qwen3.6-35B-A3B-UD-IQ4_XS.gguf", fallbackModelPath: "Qwen3.5-9B-Q4_K_M.gguf" }, gaming: false }),
    cpuModel: () => false,
    vision: () => false,
    numCtx: () => 32768,
    slotDir: () => slotDir,
    loadNote: () => note,
    onState: () => () => {},
    ensureRunning: async () => {},
    touch: () => {},
  } as unknown as LlamaServer;
}

test("a live call's prompt keeps its own slot snapshot: the next chat turn restores the chat prefix instead of re-filling it", async () => {
  const dir = tempDir("jarvis-slots-");
  const fake = await fakeLlama();
  try {
    const p = new LlamaProvider(log, stubServer(dir), fake.url);
    const chatTurn = { ...turnInput("hi"), context: `ctx\n${modelLine("Gemini 2.5 Pro")}` };
    const steps = () => fake.reqs.splice(0).map((r) => (r.path.startsWith("/slots/") ? `${r.path.replace("/slots/0?action=", "")}:${r.body.filename}` : r.path)).filter((s) => !/tokenize|apply-template/.test(s));

    await p.runTurn(chatTurn, recorder().hooks);
    assert.deepEqual(steps(), ["/completion", "save:jarvis-prefix-gpu.bin", "/v1/chat/completions"]);

    // The phone call: its own prompt, no tools.
    await p.runTurn({ ...turnInput("What do you say next?", []), system: "You are on a live phone call." }, recorder().hooks);
    assert.deepEqual(steps(), ["/completion", "save:jarvis-prefix-gpu-aux.bin", "/v1/chat/completions"]);
    await p.runTurn({ ...turnInput("Them: hello?", []), system: "You are on a live phone call." }, recorder().hooks);
    assert.deepEqual(steps(), ["restore:jarvis-prefix-gpu-aux.bin", "/v1/chat/completions"], "the call's later replies reuse its snapshot");

    // Back to chat: restored from disk in a second, no prefill.
    await p.runTurn(chatTurn, recorder().hooks);
    const back = fake.reqs.slice();
    assert.deepEqual(steps(), ["restore:jarvis-prefix-gpu.bin", "/v1/chat/completions"]);
    assert.ok(fs.existsSync(path.join(dir, "jarvis-prefix-gpu.bin.key")) && fs.existsSync(path.join(dir, "jarvis-prefix-gpu-aux.bin.key")));

    // Item 2 on the local provider: the model line names the model really loaded.
    const sent = back.find((r) => r.path === "/v1/chat/completions")!.body.messages.at(-1).content as string;
    assert.match(sent, /Model: you run on Qwen3\.6 35B-A3B \(on this PC/);
    assert.doesNotMatch(sent, /Gemini/);
  } finally {
    await fake.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the local provider's status shows the low-RAM note", async () => {
  const p = new LlamaProvider(log, stubServer(os.tmpdir(), lowRamNote(5 * 1024)), "http://127.0.0.1:9");
  assert.match((await p.info()).detail ?? "", /^Running Qwen3\.6 35B-A3B \(low on memory \(5\.0 GB free/);
});
