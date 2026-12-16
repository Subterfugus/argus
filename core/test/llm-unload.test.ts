import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import type { AddressInfo } from "node:net";
import type { LlmLoadStatus } from "@jarvis/protocol";
import { LocalModels, sameOllamaModel, type LlamaControl } from "../src/llm-control.ts";
import { llamaFootprint } from "../src/providers/llamaserver.ts";
import { ChatEngine, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";
import type { TurnInput, TurnOutput } from "../src/providers/types.ts";

const log = { info() {}, warn() {}, error() {}, debug() {}, child: () => log } as never;

/** A fake Ollama: /api/ps lists `loaded`; generate/embed with keep_alive 0 drop a model and are recorded. */
async function fakeOllama(loaded: { name: string; size: number; size_vram: number }[], opts: { generateRefuses?: string[] } = {}) {
  const calls: { path: string; body: any }[] = [];
  const srv = http.createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      const body = raw ? JSON.parse(raw) : undefined;
      calls.push({ path: req.url!, body });
      if (req.url === "/api/ps") return res.end(JSON.stringify({ models: loaded }));
      if ((req.url === "/api/generate" || req.url === "/api/embed") && body?.keep_alive === 0) {
        if (req.url === "/api/generate" && opts.generateRefuses?.includes(body.model)) {
          res.statusCode = 400;
          return res.end(JSON.stringify({ error: "does not support generate" }));
        }
        const i = loaded.findIndex((m) => m.name === body.model);
        if (i >= 0) loaded.splice(i, 1);
        return res.end("{}");
      }
      res.statusCode = 404;
      res.end();
    });
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, calls, loaded, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

function fakeLlama(over: Partial<LlamaControl> = {}) {
  let st: LlmLoadStatus["llama"]["state"] = "ready";
  let child = true;
  let hold: { until: number | null } | null = null;
  const l: LlamaControl & { unloads: number } = {
    unloads: 0,
    state: () => st,
    loaded: () => child && (st === "ready" || st === "starting"),
    external: () => st === "ready" && !child,
    cpuModel: () => false,
    unload: async () => {
      if (!child) return false;
      l.unloads++;
      child = false;
      st = "idle";
      return true;
    },
    setHold: (u) => (hold = u === false ? null : { until: u }),
    held: () => (hold?.until != null && Date.now() >= hold.until ? (hold = null) : hold),
    ...over,
  };
  return l;
}

const GB = 1024 ** 3;
const OURS = ["qwen3.5:2b", "embeddinggemma-2:270m-q8_0-text"];

function models(o: { url: string; llama: LlamaControl; busy?: () => boolean; stopAll?: () => void; emitted?: LlmLoadStatus[] }) {
  return new LocalModels({
    llama: o.llama,
    log,
    ollamaUrl: o.url,
    ollamaModels: () => OURS,
    modelLabel: () => "Qwen3.6 35B-A3B",
    footprint: () => llamaFootprint(false, false, true),
    busy: o.busy ?? (() => false),
    stopAll: o.stopAll ?? (() => {}),
    emit: (s) => o.emitted?.push(s),
    settleMs: 300,
  });
}

test("status: what's loaded, with Argus's Ollama models only (never the user's others)", async () => {
  const o = await fakeOllama([
    { name: "qwen3.5:2b", size: 3 * GB, size_vram: 0 },
    { name: "embeddinggemma-2:270m-q8_0-text", size: GB / 2, size_vram: GB / 2 },
    { name: "llama3:70b", size: 40 * GB, size_vram: 20 * GB }, // the user's own model
  ]);
  try {
    const s = await models({ url: o.url, llama: fakeLlama() }).status();
    assert.equal(s.llama.state, "ready");
    assert.equal(s.llama.model, "Qwen3.6 35B-A3B");
    assert.equal(s.llama.onCpu, false);
    assert.equal(s.llama.vramMiB, 12_500);
    assert.deepEqual(
      s.ollama.map((m) => [m.id, m.vramMiB, m.ramMiB]),
      [
        ["qwen3.5:2b", 0, 3072],
        ["embeddinggemma-2:270m-q8_0-text", 512, 0],
      ],
    );
    assert.equal(s.busy, false);
    assert.equal(s.hold, undefined);
  } finally {
    await o.close();
  }
});

test("unload: stops llama-server and asks Ollama to drop only Argus's models; embed models via /api/embed", async () => {
  const o = await fakeOllama(
    [
      { name: "qwen3.5:2b", size: 3 * GB, size_vram: 0 },
      { name: "embeddinggemma-2:270m-q8_0-text", size: GB, size_vram: 0 },
      { name: "llama3:70b", size: 40 * GB, size_vram: 20 * GB },
    ],
    { generateRefuses: ["embeddinggemma-2:270m-q8_0-text"] },
  );
  const llama = fakeLlama();
  const emitted: LlmLoadStatus[] = [];
  try {
    const r = await models({ url: o.url, llama, emitted }).unload();
    assert.equal(r.ok, true);
    assert.equal(llama.unloads, 1);
    const stops = o.calls.filter((c) => c.body?.keep_alive === 0).map((c) => `${c.path} ${c.body.model}`);
    assert.deepEqual(stops, ["/api/generate qwen3.5:2b", "/api/generate embeddinggemma-2:270m-q8_0-text", "/api/embed embeddinggemma-2:270m-q8_0-text"]);
    assert.ok(!stops.some((x) => x.includes("llama3")), "the user's own Ollama model is left alone");
    assert.deepEqual(o.loaded.map((m) => m.name), ["llama3:70b"]);
    assert.equal(r.status.llama.state, "idle");
    assert.equal(r.status.llama.model, undefined);
    assert.deepEqual(r.status.ollama, []);
    assert.equal(emitted.length, 1, "UIs are told");
  } finally {
    await o.close();
  }
});

test("unload while a reply runs: refuses (busy) without stopping anything; force stops it first", async () => {
  const o = await fakeOllama([{ name: "qwen3.5:2b", size: GB, size_vram: 0 }]);
  const llama = fakeLlama();
  let busy = true;
  let stopped = 0;
  const m = models({ url: o.url, llama, busy: () => busy, stopAll: () => (stopped++, setTimeout(() => (busy = false), 20)) });
  try {
    const r = await m.unload();
    assert.equal(r.ok, false);
    assert.equal(r.busy, true);
    assert.equal(stopped, 0);
    assert.equal(llama.unloads, 0);
    assert.equal(o.calls.filter((c) => c.body?.keep_alive === 0).length, 0, "nothing unloaded");

    const f = await m.unload({ force: true });
    assert.equal(f.ok, true);
    assert.equal(stopped, 1);
    assert.equal(llama.unloads, 1);
    assert.equal(f.status.busy, false);
  } finally {
    await o.close();
  }
});

test("an external llama-server is shown but never unloaded; Ollama down means nothing of ours is there", async () => {
  const llama = fakeLlama({ loaded: () => false, external: () => true, unload: async () => assert.fail("must not unload an external server") });
  const m = models({ url: "http://127.0.0.1:1", llama }); // nothing listens on port 1
  const s = await m.status();
  assert.equal(s.llama.external, true);
  assert.equal(s.llama.model, undefined);
  assert.deepEqual(s.ollama, []);
  const r = await models({ url: "http://127.0.0.1:1", llama: fakeLlama({ external: () => true, loaded: () => false }) }).unload();
  assert.equal(r.ok, true);
});

test("hold: timed and until-resume, expires by itself, cleared by resume", async () => {
  const llama = fakeLlama();
  const m = models({ url: "http://127.0.0.1:1", llama });
  const t0 = Date.now();
  const r = await m.unload({ holdMinutes: 60 });
  assert.ok(r.status.hold?.until && r.status.hold.until >= t0 + 59 * 60_000);
  const r2 = await m.unload({ holdMinutes: -1 });
  assert.deepEqual(r2.status.hold, { until: null });
  assert.equal((await m.resume()).hold, undefined);
  llama.setHold(Date.now() - 1); // a timed hold that has run out
  assert.equal(llama.held(), null);
  assert.equal((await m.unload({ holdMinutes: 0 })).status.hold, undefined, "0 = no hold");
  m.dispose();
});

test("sameOllamaModel: an untagged name is :latest", () => {
  assert.ok(sameOllamaModel("embeddinggemma", "embeddinggemma:latest"));
  assert.ok(!sameOllamaModel("qwen3.5:2b", "qwen3.5:9b"));
});

test("footprint: GPU MoE, dense GPU, CPU", () => {
  assert.deepEqual(llamaFootprint(false, false, false), { vramMiB: 11_000, ramMiB: 12_000 });
  assert.deepEqual(llamaFootprint(false, true, false), { vramMiB: 6_500, ramMiB: 1_000 });
  assert.deepEqual(llamaFootprint(true, false, true), { vramMiB: 0, ramMiB: 6_000 });
});

// ───────────── chat while held ─────────────

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

function chatWith(heldTurn: ChatDeps["heldTurn"]) {
  const db = new Db(":memory:");
  const settings = { provider: "local", model: "jarvis", autonomy: "confirm-risky", voice: { speakReplies: false }, persona: { name: "Argus", preset: "butler", userName: "", honorific: "" } };
  const ran: string[] = [];
  const closed: string[] = [];
  const provider = (id: string) =>
    stub({
      id,
      modelName: (m: string) => `${id}/${m}`,
      closeSession: (cid: string) => closed.push(`${id}:${cid}`),
      runTurn: async (input: TurnInput, h: { onDelta(d: string): void }): Promise<TurnOutput> => {
        ran.push(`${id}:${input.model}`);
        h.onDelta("hi");
        return { text: "hi" };
      },
    });
  const done: any[] = [];
  const d = stub<ChatDeps>({
    db,
    log: stub({}),
    hub: stub({ emit: (ev: string, data: unknown) => ev === "message.done" && done.push(data) }),
    settings: stub({ get: () => settings as never }),
    providers: { claude: provider("claude"), codex: provider("codex"), local: provider("local") } as never,
    defaultModel: (p: string) => (p === "claude" ? "claude-opus-5-5" : "jarvis"),
    voice: () => null,
    devices: () => [],
    memory: stub({ pinned: () => [], search: async () => [] }),
    extractor: stub({}),
    registry: stub({ specs: () => [] }),
    fastComplete: async () => "Title",
    heldTurn,
  });
  return { db, ran, closed, done, chat: new ChatEngine(d) };
}

async function until(cond: () => boolean) {
  for (let i = 0; i < 200 && !cond(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(cond());
}

test("held: a local chat's turn goes to the cloud model once; the chat keeps its own model", async () => {
  const e = chatWith(async (p) => (p === "local" ? { provider: "claude", model: "claude-opus-5-5" } : null));
  const r = e.chat.send({ text: "hello" }, null);
  await until(() => e.done.length === 1);
  assert.deepEqual(e.ran, ["claude:claude-opus-5-5"], "the local model is never asked");
  assert.equal(e.done[0].modelLabel, "claude/claude-opus-5-5");
  const row = e.db.get<{ provider: string; model: string }>("SELECT provider, model FROM conversations WHERE id = ?", r.conversationId)!;
  assert.deepEqual([row.provider, row.model], ["local", "jarvis"]);
  assert.ok(e.closed.includes(`claude:${r.conversationId}`), "the borrowed cloud session is closed");
});

test("held with no cloud: one line that the local model is paused, nothing runs", async () => {
  const e = chatWith(async () => ({ text: "The local model is paused. Resume it on Home to use it now." }));
  e.chat.send({ text: "hello" }, null);
  await until(() => e.done.length === 1);
  assert.deepEqual(e.ran, []);
  assert.equal(e.done[0].text, "The local model is paused. Resume it on Home to use it now.");
});

test("not held: runs as usual", async () => {
  const e = chatWith(async () => null);
  e.chat.send({ text: "hello" }, null);
  await until(() => e.done.length === 1);
  assert.deepEqual(e.ran, ["local:jarvis"]);
});

test("LlamaServer: nothing loads it on demand while held; unload without a spawned server is a no-op", async () => {
  const { LlamaServer } = await import("../src/providers/llamaserver.ts");
  const os = await import("node:os");
  const srv = new LlamaServer(log, os.tmpdir());
  let starts = 0;
  (srv as any).cfg = { paths: { serverPath: "x", modelPath: "y", fallbackModelPath: "z" }, gaming: false };
  (srv as any).start = async () => void starts++;
  srv.setHold(Date.now() + 60_000);
  await srv.ensureRunning();
  assert.equal(starts, 0, "held: the wake word / a message doesn't reload it");
  srv.setHold(false);
  await srv.ensureRunning();
  assert.equal(starts, 1);
  assert.equal(await srv.unload(), false);
});
