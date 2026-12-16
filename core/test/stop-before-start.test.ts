/**
 * Stop pressed before the provider has started (the turn is still gathering memories, waiting for the previous
 * reply, or checking accounts): the reply must end as stopped without ever running, and every provider must
 * finish at once on a signal that is already aborted (its abort listener would never fire).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatEngine, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";
import { ClaudeProvider } from "../src/providers/claude.ts";
import { CodexProvider } from "../src/providers/codex.ts";
import { CliAccounts } from "../src/providers/accounts.ts";
import { LlamaProvider, OllamaProvider } from "../src/providers/ollama.ts";
import { TurnCancelled, type TurnInput } from "../src/providers/types.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const log = createLogger("test");

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

test("Stop before the provider starts: the provider never runs, the reply ends as stopped, the next message goes after", async () => {
  const db = new Db(":memory:");
  const ran: string[] = [];
  let releaseMemory!: () => void;
  const memoryGate = new Promise<void>((r) => (releaseMemory = r));
  let first = true;
  const provider = stub({
    id: "claude",
    runTurn: async (i: TurnInput, h: { onDelta(d: string): void }) => {
      ran.push(i.user.text);
      h.onDelta(`answer to ${i.user.text}`);
      return { text: `answer to ${i.user.text}` };
    },
  });
  const d = stub<ChatDeps>({
    db,
    log: stub({}),
    hub: stub({}),
    settings: stub({ get: () => ({ provider: "claude", autonomy: "confirm-risky", voice: { speakReplies: false }, persona: { name: "Argus", preset: "butler", userName: "", honorific: "" } }) as never }),
    providers: { claude: provider } as never,
    defaultModel: () => "claude-opus-5-5",
    voice: () => null,
    devices: () => [],
    // The first turn is still looking up memories when Stop is pressed.
    memory: stub({
      pinned: () => [],
      search: async () => {
        if (first) {
          first = false;
          await memoryGate;
        }
        return [];
      },
    }),
    extractor: stub({}),
    registry: stub({ specs: () => [] }),
    fastComplete: async () => "Title",
  });
  const chat = new ChatEngine(d);
  const r = chat.send({ text: "one" }, null);
  await new Promise((res) => setImmediate(res));
  const q = chat.send({ conversationId: r.conversationId, text: "two" }, null);
  assert.equal(q.queued, true);
  assert.equal(chat.cancel(r.conversationId), true);
  releaseMemory();
  await chat.turnDone(r.conversationId);
  await chat.turnDone(r.conversationId);
  assert.deepEqual(ran, ["two"], "the stopped turn never reached the provider");
  const msgs = chat.get(r.conversationId).messages.map((m) => [m.role, m.text]);
  assert.deepEqual(msgs, [
    ["user", "one"],
    ["assistant", "(stopped)"],
    ["user", "two"],
    ["assistant", "answer to two"],
  ]);
  db.close();
});

const aborted = (): TurnInput => {
  const ac = new AbortController();
  ac.abort();
  return { conversationId: "c1", model: "m", system: "", context: "", history: [], user: { text: "hi" }, tools: [], voice: false, signal: ac.signal };
};
const hooks = { onDelta() {}, exec: async () => ({ ok: true, result: { text: "" } }) };

test("Claude: an already-stopped turn picks no account and opens no session", async () => {
  const dir = tempDir("jarvis-stop-claude-");
  const p = new ClaudeProvider(log, dir, new CliAccounts(dir));
  const any = p as unknown as Record<string, unknown>;
  const calls: string[] = [];
  any.accountStatus = async () => (calls.push("status"), { ok: true, detail: "Signed in" });
  any.runOn = async () => (calls.push("runOn"), { text: "x" });
  await assert.rejects(p.runTurn(aborted(), hooks), TurnCancelled);
  assert.deepEqual(calls, []);
});

test("Codex: an already-stopped turn spawns nothing", async () => {
  const dir = tempDir("jarvis-stop-codex-");
  let bound = 0;
  const mcp = stub({ bind: () => (bound++, { token: "t", dispose() {} }) });
  const p = new CodexProvider(log, dir, mcp as never, () => 1, new CliAccounts(dir));
  await assert.rejects(p.runTurn(aborted(), hooks), TurnCancelled);
  assert.equal(bound, 0);
});

test("Local model: an already-stopped turn doesn't load the model", async () => {
  let loads = 0;
  const server = stub({ onState() {}, ensureRunning: async () => void loads++, state: () => "ready", held: () => null, touch() {} });
  const p = new LlamaProvider(log, server as never, "http://127.0.0.1:9");
  await assert.rejects(p.runTurn(aborted(), hooks), TurnCancelled);
  assert.equal(loads, 0);
});

test("Ollama: an already-stopped turn makes no request", async () => {
  const p = new OllamaProvider(log);
  let asked = 0;
  (p as unknown as { capabilities: () => Promise<unknown> }).capabilities = async () => (asked++, { tools: true, vision: false, thinking: false, embedding: false });
  await assert.rejects(p.runTurn(aborted(), hooks), TurnCancelled);
  assert.equal(asked, 0);
});
