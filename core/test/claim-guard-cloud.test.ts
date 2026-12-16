/**
 * The claim guard on cloud turns (2026-11-24): a reply that says it did something with no tool call gets one quiet
 * second look in the same session. The reply that's kept is the one that acted, the correction, or the first one
 * when the second says "OK" (a claim about something done before).
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { ChatEngine, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";
import { claimRecheck, cloudClaimNudge, NOTHING_DONE } from "../src/providers/claim-guard.ts";
import type { TurnInput } from "../src/providers/types.ts";

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

type Step = { text: string; call?: string };

function engine(provider: "claude" | "local", steps: Step[]) {
  const db = new Db(":memory:");
  const inputs: TurnInput[] = [];
  const ran: string[] = [];
  const p = stub({
    id: provider,
    runTurn: async (i: TurnInput, h: { onDelta(d: string): void; exec(name: string, args: unknown, id: string): Promise<unknown> }) => {
      inputs.push(i);
      const s = steps.shift() ?? { text: "?" };
      if (s.call) await h.exec(s.call, {}, "c1");
      h.onDelta(s.text);
      return { text: s.text, session: { claudeSessionId: `s${inputs.length}` } };
    },
  });
  const d = stub<ChatDeps>({
    db,
    log: stub({}),
    hub: stub({ emit: () => {} }),
    settings: stub({ get: () => ({ provider, autonomy: "confirm-risky", voice: { speakReplies: false }, persona: { name: "Argus", preset: "butler", userName: "", honorific: "" } }) as never }),
    providers: { [provider]: p } as never,
    defaultModel: () => (provider === "claude" ? "claude-opus-5-5" : "jarvis"),
    voice: () => null,
    devices: () => [],
    memory: stub({ pinned: () => [], search: async () => [] }),
    extractor: stub({}),
    registry: stub({ specs: () => [{ name: "set_timer", description: "", parameters: { type: "object", properties: {} } }] }),
    runner: stub({
      exec: async (turn: { calls: { name: string }[] }, name: string) => {
        ran.push(name);
        turn.calls.push({ name } as never);
        return { ok: true, result: { text: "Timer set." } };
      },
    }),
    fastComplete: async () => "Title",
  });
  return { chat: new ChatEngine(d), db, inputs, ran };
}

async function reply(e: ReturnType<typeof engine>, text: string): Promise<string> {
  const r = e.chat.send({ text }, null);
  const m = await e.chat.turnDone(r.conversationId);
  return m?.text ?? "";
}

test("cloud claim guard: a claimed timer with no call is checked once; the retry sets it and its words are kept", async () => {
  const e = engine("claude", [{ text: "I've set a timer for 10 minutes." }, { text: "Timer set for 10 minutes.", call: "set_timer" }]);
  assert.equal(await reply(e, "set a timer for 10 minutes"), "Timer set for 10 minutes.");
  assert.equal(e.inputs.length, 2);
  assert.deepEqual(e.ran, ["set_timer"]);
  const second = e.inputs[1];
  assert.match(second.user.text, /no tool ran in this turn/);
  assert.equal(second.session?.claudeSessionId, "s1", "the same session");
  assert.deepEqual(second.history.slice(-2).map((h) => h.role), ["user", "assistant"]);
  e.db.close();
});

test("cloud claim guard: 'OK' keeps the first reply; an honest answer or a real call isn't checked; local turns aren't", async () => {
  const ok = engine("claude", [{ text: "I've set a timer for 10 minutes." }, { text: "OK" }]);
  assert.equal(await reply(ok, "set a timer for 10 minutes"), "I've set a timer for 10 minutes.");
  ok.db.close();
  const plain = engine("claude", [{ text: "It's 14 degrees and sunny." }]);
  await reply(plain, "weather?");
  assert.equal(plain.inputs.length, 1);
  plain.db.close();
  const acted = engine("claude", [{ text: "I've set a timer for 10 minutes.", call: "set_timer" }]);
  await reply(acted, "set a timer for 10 minutes");
  assert.equal(acted.inputs.length, 1);
  acted.db.close();
  const local = engine("local", [{ text: "I've set a timer for 10 minutes." }]);
  await reply(local, "set a timer for 10 minutes");
  assert.equal(local.inputs.length, 1, "the local provider has its own guard");
  local.db.close();
});

test("claimRecheck: what the reply becomes", () => {
  assert.deepEqual(claimRecheck("I set it.", "Set.", true, false), { text: "Set." });
  assert.deepEqual(claimRecheck("I set it.", "OK.", false, false), { text: "I set it." });
  assert.deepEqual(claimRecheck("I set it.", "", false, false), { text: "I set it." });
  assert.deepEqual(claimRecheck("I set it.", "I can't set timers here.", false, false), { text: "I can't set timers here.", spoken: "I can't set timers here." });
  assert.deepEqual(claimRecheck("I set it.", "Timer set.", false, true), { text: `Timer set.\n\n${NOTHING_DONE}`, spoken: NOTHING_DONE });
  assert.match(cloudClaimNudge("set_timer"), /\(set timer\)/);
  assert.match(cloudClaimNudge("set_timer"), /only asked the user something, reply with just: OK/);
});
