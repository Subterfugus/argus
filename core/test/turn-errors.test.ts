import { test } from "node:test";
import assert from "node:assert/strict";
import { ChatEngine, friendlyTurnError, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";
import { limitMessage } from "../src/providers/claude.ts";
import { notReadyMessage } from "../src/providers/ollama.ts";

/**
 * A failed turn's reply (and the message's error line, and what is spoken) is one plain sentence that says what to do
 * next. The real-chat review (2026-12-03) found raw provider errors shown as the reply four times.
 */

const RAW = /HTTP|status|ECONN|ENOTFOUND|ETIMEDOUT|stack|at \w+ \(|\{|"type"|error:|Error:|tokens|\b\d{3}\b|undefined|null|CLI|core\b/;

test("a raw provider error becomes a plain sentence with a next step, and never carries the raw text", () => {
  const cases: [Parameters<typeof friendlyTurnError>[0], string, RegExp][] = [
    // Claude's usage limit, as the provider words it: the fact, then how to carry on.
    ["claude", "Claude's usage limit has been reached for now.", /^Claude's usage limit has been reached for now\. Until then, pick another model for this chat\.$/],
    ["claude", limitMessage([{ label: "Claude 1", limitedUntil: Date.now() + 3600_000 }]), /^Claude's usage limit has been reached\. It resets at .+\. Until then, pick another model for this chat\.$/],
    ["claude", "All 2 Claude accounts have hit their usage limits. Claude 2 is back at 1:00 AM.", /back at 1:00 AM\. Until then, pick another model/],
    ["codex", "Codex's usage limit has been reached for now.", /Until then, pick another model for this chat\.$/],
    // Network trouble: what to check.
    ["claude", "Claude error: request to https://api.anthropic.com/v1/messages failed, reason: getaddrinfo ENOTFOUND api.anthropic.com", /^I couldn't reach Claude just now\. Check this PC's internet connection, then try again\.$/],
    ["codex", "fetch failed", /^I couldn't reach Codex just now\. Check this PC's internet connection/],
    ["local", "connect ECONNREFUSED 127.0.0.1:8080", /^I couldn't reach the local model just now/],
    ["ollama", "Ollama isn't running (connect ECONNREFUSED 127.0.0.1:11434)", /^I can't reach Ollama, the local model server\. Start Ollama, or pick another model in Settings → Models\.$/],
    // The local model's window overflowing (seen 2026-11-19).
    ["local", "Local server HTTP 400: request (16077 tokens) exceeds the available context size (14336 tokens)", /^That was too much for the local model's memory\. Try a new chat or a shorter message/],
    ["claude", "Claude error: prompt is too long: 210000 tokens > 200000 maximum", /^This chat has grown too long for the model\. Start a new chat and ask again\.$/],
    // The provider's side failing.
    ["claude", 'Claude error: API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}', /^Claude is having trouble on its side right now\. Try again in a minute, or pick another model for this chat\.$/],
    ["claude", "Claude stopped before it finished.", /^Claude stopped before it finished\. Try again\.$/],
    // Anything else: no raw text, but still a next step.
    ["claude", "Claude error: TypeError: Cannot read properties of undefined (reading 'content')\n    at Query.next (file:///x.js:1:2)", /^Claude couldn't answer that because of an error\. Try again, and if it keeps happening, pick another model for this chat\.$/],
    ["codex", "Codex error: thread/start failed: {\"code\":-32603}", /^Codex couldn't answer that because of an error\. Try again/],
    ["local", "Ollama: model \"qwen3.6:35b\" not found, try pulling it first", /^That model isn't installed yet\. Install it in Settings → Models, or pick another one\.$/],
  ];
  for (const [provider, raw, want] of cases) {
    const out = friendlyTurnError(provider, raw);
    assert.match(out, want, `${provider}: ${raw}`);
    assert.doesNotMatch(out, RAW, `no raw detail: ${out}`);
    assert.match(out, /\.$/, "one full stop at the end");
    assert.doesNotMatch(out, /\.\./, "no doubled full stops");
  }
});

test("texts the providers already wrote for the user pass through as written", () => {
  for (const [provider, text] of [
    ["claude", "Claude isn't signed in. Sign in again in Settings → Models."],
    ["claude", "Claude isn't set up on this PC yet. Set it up in Settings → Models."],
    ["claude", "Your Claude API credits have run out. Add credits in the Claude Console, then press Try now in Settings → Models."],
    ["claude", "None of your Claude accounts is set to answer with Claude Haiku 5.5. Change that in Settings → Models."],
    ["codex", "Codex isn't signed in. Sign in again in Settings → Models."],
    ["local", notReadyMessage("error", "llama-server keeps crashing (exit 3221225477); see logs/llama-server.log", 1000)],
    ["local", "No model selected. Install a local model in Settings → Models."],
  ] as const) {
    assert.equal(friendlyTurnError(provider, text), text);
  }
});

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

test("a failed turn: the reply, the message's error line and the spoken text are the plain sentence; the raw error is only logged", async () => {
  const db = new Db(":memory:");
  const logged: { msg: string; data: any }[] = [];
  const raw = 'Claude error: API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}';
  const provider = stub({
    id: "claude",
    runTurn: async () => {
      throw new Error(raw);
    },
  });
  const d = stub<ChatDeps>({
    db,
    log: stub({ warn: (msg: string, data: unknown) => logged.push({ msg, data }) }),
    hub: stub({ emit: () => {} }),
    settings: stub({ get: () => ({ provider: "claude", autonomy: "confirm-risky", voice: { speakReplies: false }, persona: { name: "Argus", preset: "butler", userName: "", honorific: "" } }) as never }),
    providers: { claude: provider } as never,
    defaultModel: () => "claude-opus-5-5",
    voice: () => null,
    devices: () => [],
    memory: stub({ pinned: () => [], search: async () => [] }),
    extractor: stub({}),
    registry: stub({ specs: () => [] }),
    fastComplete: async () => "Title",
  });
  const chat = new ChatEngine(d);
  const r = chat.send({ text: "what's the weather?" }, null);
  await chat.turnDone(r.conversationId);
  const reply = chat.get(r.conversationId).messages.at(-1)!;
  assert.equal(reply.role, "assistant");
  assert.equal(reply.text, "Claude is having trouble on its side right now. Try again in a minute, or pick another model for this chat.");
  assert.equal(reply.error, reply.text, "the error line says the same plain thing (the desktop shows it once)");
  assert.ok(logged.some((l) => l.msg === "turn failed" && l.data.err === raw), "the raw error is in the log");
  db.close();
});
