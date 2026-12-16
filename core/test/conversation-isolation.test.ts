/**
 * Bug B ("the model inherits the context of the whole session, even between threads"): what the local model is
 * actually sent. The real ChatEngine drives the real LlamaProvider against a fake llama-server (random port; never
 * the real one on 18080) that records every request body, so these assertions are about the exact prompt.
 *
 * Finding: core keeps conversations apart (history is read per conversation id, the slot is reset to the
 * system+tools snapshot before every turn, and llama.cpp only reuses KV for tokens that are in the new prompt).
 * The leak was in the desktop popup: it kept continuing whichever conversation last had a message anywhere, however
 * old (desktop/src/lib/continue.ts). With the old ~16k-token tool prefix on top, that one thread looked "full".
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { test } from "node:test";
import type { ToolSpec } from "@jarvis/protocol";
import { ChatEngine, type ChatDeps } from "../src/chat.ts";
import { Core } from "../src/core.ts";
import { Db } from "../src/db.ts";
import { CPU_MODE_NOTE, CPU_TOOL_NAMES, gpuToolSet, renderToolsPrefix } from "../src/providers/budget.ts";
import { LlamaProvider } from "../src/providers/ollama.ts";
import type { LlamaServer } from "../src/providers/llamaserver.ts";
import { createLogger } from "../src/util/log.ts";
import { CONTINUE_WINDOW_MS, continueTarget } from "../../desktop/src/lib/continue.ts";
import { PHONE_TOOL_SPECS } from "./fixtures/phone-tools.ts";
import { tempDir } from "./tmp-dirs.ts";

interface Req {
  path: string;
  body: any;
}

/** A minimal llama-server: template, prefill, slot save/restore, tokenize, streamed chat completions. */
/** Request size as the fake counts it (~3.7 chars per token over messages and tools). */
const sizeOf = (body: { messages: unknown; tools?: unknown }) => JSON.stringify(body.messages).length / 3.7 + JSON.stringify(body.tools ?? []).length / 3.7;

async function fakeLlama(opts: { ctx?: number } = {}) {
  const reqs: Req[] = [];
  let n = 0;
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : {};
      const url = req.url ?? "";
      reqs.push({ path: url, body });
      const json = (o: unknown, status = 200) => {
        res.writeHead(status, { "Content-Type": "application/json" });
        res.end(JSON.stringify(o));
      };
      if (url === "/health") return json({ status: "ok" });
      if (url === "/apply-template") {
        const tools = (body.tools ?? []).map((t: { function: ToolSpec }) => t.function);
        return json({ prompt: renderToolsPrefix(body.messages[0].content, tools) + "<|im_start|>user\nx<|im_end|>\n<|im_start|>assistant\n" });
      }
      if (url === "/tokenize") return json({ tokens: Array.from({ length: Math.ceil(String(body.content).length / 3.7) }, (_, i) => i) });
      if (url.startsWith("/completion") || url.startsWith("/slots/")) return json({});
      if (url === "/v1/chat/completions") {
        const size = sizeOf(body);
        if (opts.ctx && size > opts.ctx) return json({ error: { code: 400, message: `request (${Math.round(size)} tokens) exceeds the available context size (${opts.ctx} tokens), try increasing it` } }, 400);
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `reply ${++n}` } }] })}\n\n`);
        res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 2 } })}\n\n`);
        return res.end("data: [DONE]\n\n");
      }
      json({ error: "not found" }, 404);
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return { url, reqs, opts, chats: () => reqs.filter((r) => r.path === "/v1/chat/completions"), close: () => new Promise<void>((r) => srv.close(() => r())) };
}

/** The pieces of a LlamaServer the provider uses, always "ready". */
function stubServer(slotDir: string, cpu: boolean): LlamaServer {
  const s = {
    state: () => "ready",
    stateDetail: () => "",
    config: () => ({ paths: { serverPath: "x", modelPath: "m.gguf", fallbackModelPath: "f.gguf" }, gaming: false }),
    cpuModel: () => cpu,
    vision: () => false,
    numCtx: () => (cpu ? 14336 : 32768),
    slotDir: () => slotDir,
    onState: () => () => {},
    ensureRunning: async () => {},
    touch: () => {},
  };
  return s as unknown as LlamaServer;
}

function stub<T>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

/** A ChatEngine on the local provider with the real tool list (two phones connected) and settings. */
async function setup(cpu = false) {
  const dataDir = tempDir("jarvis-isolation-");
  const core = new Core({ dataDir, log: createLogger("test"), dev: true, noVoice: true, noLlm: true });
  const srcs = [0, 1].map((i) => ({ deviceId: `p${i}`, deviceName: `Phone ${i + 1}`, kind: "phone", tools: PHONE_TOOL_SPECS, connectedAt: i + 1 }));
  (core.hub as { phoneToolSources: unknown }).phoneToolSources = () => srcs;
  core.settings.patch({ provider: "local" });
  const fake = await fakeLlama();
  const provider = new LlamaProvider(createLogger("test"), stubServer(path.join(dataDir, "slots"), cpu), fake.url);
  fs.mkdirSync(path.join(dataDir, "slots"), { recursive: true });
  const db = new Db(":memory:");
  const chat = new ChatEngine(
    stub<ChatDeps>({
      db,
      log: createLogger("test"),
      hub: stub({ emit: () => {} }),
      settings: core.settings,
      providers: { local: provider } as never,
      registry: core.registry,
      runner: stub({ exec: async () => ({ ok: true, result: { text: "done" } }) }),
      memory: stub({ pinned: () => [], search: async () => [] }),
      extractor: stub({ schedule: () => {} }),
      voice: () => null,
      devices: () => [],
      defaultModel: () => "jarvis",
      fastComplete: async () => "Title",
    }),
  );
  const say = async (text: string, conversationId?: string) => {
    const r = chat.send({ conversationId, text, source: "desktop-text" }, null);
    const reply = await chat.turnDone(r.conversationId);
    return { id: r.conversationId, reply };
  };
  return {
    say,
    fake,
    specs: core.registry.specs(),
    async done() {
      await fake.close();
      core.timers.dispose();
      core.db.close();
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

test("a new conversation's first request holds only the system prefix, the tools and its own message", async () => {
  const t = await setup();
  try {
    const a = await t.say("My secret word is PAPAYA. Remember it for this chat.");
    await t.say("What's my secret word?", a.id);
    const b = await t.say("Hello there, what can you do?");
    assert.notEqual(b.id, a.id);
    const chats = t.fake.chats();
    assert.equal(chats.length, 3);
    // Sanity: inside conversation A, its own history is sent.
    assert.match(JSON.stringify(chats[1].body.messages), /PAPAYA/);
    // Conversation B: [system, user] and nothing from A.
    const first = chats[2].body;
    assert.deepEqual(first.messages.map((m: { role: string }) => m.role), ["system", "user"]);
    assert.doesNotMatch(JSON.stringify(first), /PAPAYA|secret word|reply 1|reply 2/);
    assert.match(first.messages[1].content, /<context>[\s\S]*<\/context>\n\nHello there, what can you do\?$/);
    assert.deepEqual(first.tools.map((x: { function: { name: string } }) => x.function.name), gpuToolSet(t.specs).map((s) => s.name), "the full tool list on the GPU model (rare tools folded into more_tools)");
    // Every turn starts from the system+tools snapshot, never from the previous turn's slot state.
    const seq = t.fake.reqs.map((r) => (r.path.startsWith("/slots/0?action=restore") ? "restore" : r.path === "/v1/chat/completions" ? "chat" : "")).filter(Boolean);
    for (let i = 1; i < seq.length; i++) if (seq[i] === "chat") assert.ok(seq[i - 1] === "restore" || i === seq.indexOf("chat"), `turn ${i} restored the prefix first: ${seq.join(",")}`);
  } finally {
    await t.done();
  }
});

test("CPU fallback: the reduced tool set and the low-memory note, and still nothing from other conversations", async () => {
  const t = await setup(true);
  try {
    await t.say("Note: the code is 4417.");
    await t.say("Set a timer for ten minutes");
    const chats = t.fake.chats();
    const body = chats[1].body;
    const names: string[] = body.tools.map((x: { function: { name: string } }) => x.function.name);
    assert.ok(names.length > 10 && names.length < t.specs.length, `${names.length} tools`);
    assert.ok(names.every((n) => CPU_TOOL_NAMES.has(n)));
    assert.ok(body.messages[0].content.endsWith(CPU_MODE_NOTE));
    assert.deepEqual(body.messages.map((m: { role: string }) => m.role), ["system", "user"]);
    assert.doesNotMatch(JSON.stringify(body), /4417/);
    // Too big for the CPU window even alone: the plain low-memory message, without asking the server.
    const before = t.fake.chats().length;
    const big = await t.say("x".repeat(60_000));
    assert.equal(t.fake.chats().length, before);
    assert.match(big.reply!.text, /^The local model is running in low-memory mode/);
    assert.doesNotMatch(big.reply!.text + (big.reply!.error ?? ""), /HTTP 400|context size/);
    // The snapshot was taken of the same reduced prefix the turns use.
    const tpl = t.fake.reqs.find((r) => r.path === "/apply-template")!.body;
    assert.deepEqual(tpl.tools.map((x: { function: { name: string } }) => x.function.name), names);
  } finally {
    await t.done();
  }
});

test("a request over the server's context window: oldest history goes first, and the raw HTTP 400 never reaches the user", async () => {
  const t = await setup();
  try {
    const c = await t.say("first " + "lorem ipsum ".repeat(500));
    await t.say("second " + "dolor sit ".repeat(500), c.id);
    // The server's window is now just big enough for turn two: turn three (one more exchange) is refused.
    t.fake.opts.ctx = sizeOf(t.fake.chats()[1].body) + 5;
    const r = await t.say("third: short question", c.id);
    const chats = t.fake.chats();
    assert.equal(chats.length, 4, "refused once, then retried");
    assert.match(JSON.stringify(chats[2].body.messages), /first lorem/, "the refused request had the whole history");
    assert.ok(r.reply && !r.reply.error, r.reply?.error);
    assert.match(r.reply!.text, /^reply \d+$/);
    const ok = t.fake.chats().at(-1)!.body;
    assert.match(ok.messages.at(-1).content, /third: short question$/);
    assert.doesNotMatch(JSON.stringify(ok.messages), /first lorem/, "the oldest exchange was dropped");

    // A message that can't fit even alone: a plain message, not "Local server HTTP 400 … context size".
    const big = await t.say("x".repeat(40_000));
    assert.ok(big.reply);
    assert.doesNotMatch(big.reply!.text + (big.reply!.error ?? ""), /HTTP 400|context size|tokens\)/);
    assert.match(big.reply!.text, /^The local model can't fit this message/);
  } finally {
    await t.done();
  }
});

test("desktop popup/Home: only a conversation active in the last 10 minutes is continued", () => {
  const now = 1_000_000_000;
  assert.equal(continueTarget("c1", now - 60_000, now), "c1");
  assert.equal(continueTarget("c1", now - CONTINUE_WINDOW_MS - 1, now), undefined, "an old thread is not continued (it used to be, however old)");
  assert.equal(continueTarget("c1", undefined, now), undefined, "unknown activity: start fresh");
  assert.equal(continueTarget("c1", 0, now), undefined);
  assert.equal(continueTarget(null, now, now), undefined);
});
