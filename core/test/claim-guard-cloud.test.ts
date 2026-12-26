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
import { SentenceChunker } from "../src/voice/text.ts";
import type { SpeechOptions, SpeechStream } from "../src/voice/types.ts";

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

type Step = { text: string; deltas?: string[]; call?: string; fail?: boolean };

function engine(provider: "claude" | "local", steps: Step[]) {
  const db = new Db(":memory:");
  const inputs: TurnInput[] = [];
  const ran: string[] = [];
  const heard = { desktop: [] as string[], paired: [] as string[] };
  const during: string[][] = [];
  const socket: string[] = [];
  const voice = stub({
    canSpeak: () => true, canSpeakHere: () => true,
    createSpeech(opts: SpeechOptions): SpeechStream {
      const chunker = new SentenceChunker({ conversational: true });
      const speaker = opts.target === "desktop" ? heard.desktop : heard.paired;
      return {
        id: "mock",
        push: d => speaker.push(...chunker.push(d)),
        commit: () => speaker.push(...chunker.commit()),
        end: async () => { speaker.push(...chunker.flush()); },
        cancel() {},
      };
    },
  });
  const p = stub({
    id: provider,
    runTurn: async (i: TurnInput, h: { onDelta(d: string): void; exec(name: string, args: unknown, id: string): Promise<unknown> }) => {
      inputs.push(i);
      const s = steps.shift() ?? { text: "?" };
      if (s.call) await h.exec(s.call, {}, "c1");
      for (const d of s.deltas ?? [s.text]) {
        h.onDelta(d);
        during.push([...heard.desktop, ...heard.paired]);
      }
      if (s.fail) throw new Error("mock failure");
      return { text: s.text, session: { claudeSessionId: `s${inputs.length}` } };
    },
  });
  const d = stub<ChatDeps>({
    db,
    log: stub({}),
    hub: stub({ emit: (event: string, data: { delta: string }) => { if (event === "message.delta") socket.push(data.delta); } }),
    settings: stub({ get: () => ({ provider, autonomy: "confirm-risky", voice: { speakReplies: true }, persona: { name: "Argus", preset: "butler", userName: "", honorific: "" } }) as never }),
    providers: { [provider]: p } as never,
    defaultModel: () => (provider === "claude" ? "claude-opus-5-5" : "jarvis"),
    voice: () => voice,
    devices: () => [],
    memory: stub({ pinned: () => [], search: async () => [] }),
    extractor: stub({}),
    registry: stub({ specs: () => [{ name: "set_timer", description: "", parameters: { type: "object", properties: {} } }] }),
    runner: stub({
      exec: async (turn: { calls: { name: string }[] }, name: string) => {
        ran.push(name);
        turn.calls.push({ name, status: "done" } as never);
        return { ok: true, result: { text: "Timer set." } };
      },
    }),
    fastComplete: async () => "Title",
  });
  return { chat: new ChatEngine(d), db, inputs, ran, heard, during, socket };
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

async function bothSpeakers(steps: Step[], source: "desktop-voice" | "pc-voice" = "desktop-voice") {
  const e = engine("claude", steps);
  try {
    const r = e.chat.send({ text: "set a ten minute timer", source, wantAudio: true }, stub({ id: "paired", auth: "local" }));
    const reply = await e.chat.turnDone(r.conversationId);
    return { ...e, answer: reply?.text };
  } finally {
    e.db.close();
  }
}

test("neither speaker hears an unverified claim or a fragment when the cloud corrects itself", async () => {
  const deltas = ["I've se", "t a timer for ten minutes, and you", " can relax now. Is that okay?"];
  const corrected = "I couldn't set a timer.";
  const e = await bothSpeakers([{ text: deltas.join(""), deltas }, { text: corrected }]);
  assert.equal(e.inputs.length, 2);
  assert.equal(e.answer, corrected);
  assert.deepEqual(e.during.flat(), []);
  assert.deepEqual(e.heard, { desktop: [corrected], paired: [corrected] });
});

test("a cloud claim speaks only the verified result, a correction, or the no-action warning", async () => {
  const first = "Timer set for ten minutes.";
  for (const [check, expected] of [
    [{ text: "I started the timer.", call: "set_timer" }, "I started the timer."],
    [{ text: "OK" }, first],
    [{ text: "Timer set again." }, NOTHING_DONE],
    [{ text: "", fail: true }, NOTHING_DONE],
  ] as const) {
    const e = await bothSpeakers([{ text: first, deltas: ["Tim", "er se", "t for ten minutes."] }, check], "pc-voice");
    assert.equal(e.inputs.length, 2);
    assert.deepEqual(e.heard.desktop, []);
    assert.equal(e.heard.paired.join(" "), expected);
    assert.deepEqual(e.socket, [expected]);
    assert.deepEqual(e.during.flat(), []);
  }
});

test("a paired PC without server-side audio receives safe text on its existing delta socket", async () => {
  const e = engine("claude", [
    { text: "I've set your timer, and you can relax.", deltas: ["I've ", "set your timer, and you", " can relax."] },
    { text: "I could not start it." },
  ]);
  try {
    const r = e.chat.send({ text: "set a timer", source: "pc-voice" }, null);
    await e.chat.turnDone(r.conversationId);
    assert.deepEqual(e.socket, ["I could not start it."]);
    assert.deepEqual(e.heard, { desktop: [], paired: [] });
  } finally {
    e.db.close();
  }
});

test("a paired PC never falls back to a claim that the provider left unfinished", async () => {
  const e = await bothSpeakers([{ text: "I've set a timer for", fail: true }], "pc-voice");
  assert.equal(e.inputs.length, 1);
  assert.ok(e.answer);
  assert.doesNotMatch(e.answer, /set a timer/i);
  assert.deepEqual(e.socket, [e.answer]);
});

test("a safe sentence sent to a paired PC leaves a partial claim behind", async () => {
  const deltas = ["You're welcome. I've se", "t a timer."];
  const e = await bothSpeakers([{ text: deltas.join(""), deltas }, { text: "I couldn't start it." }], "pc-voice");
  assert.deepEqual(e.socket, ["You're welcome. ", "I couldn't start it."]);
});

test("ordinary replies and verified tool results still reach both speakers on the first safe clause", async () => {
  for (const [first, call] of [
    ["Your next meeting starts at nine,", undefined],
    ["The timer is set for ten minutes,", "set_timer"],
  ] as const) {
    const deltas = [first + " and you", " have a free afternoon."];
    const e = await bothSpeakers([{ text: deltas.join(""), deltas, call }]);
    assert.equal(e.inputs.length, 1);
    assert.deepEqual(e.during[0], [first, first]);
    assert.deepEqual(e.heard.desktop, [first, "and you have a free afternoon."]);
    assert.deepEqual(e.heard.paired, e.heard.desktop);
  }
});
