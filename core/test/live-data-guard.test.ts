/**
 * The GPU model answered "What's the weather like?" with made-up weather and no tool call in 4-5 of 24 runs
 * (2026-11-20). runLocalLoop holds back a reply that states live data (weather, prices) nothing fetched this
 * turn, asks the model to call the tool, then fetches it itself, and never shows or speaks the made-up text.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolSpec } from "@jarvis/protocol";
import { LIVE_KINDS, placeIn, statedLiveData, userStatements } from "../src/providers/claim-guard.ts";
import type { LocalBackend, LocalChatRequest, LocalChatResult } from "../src/providers/local.ts";
import { runLocalLoop } from "../src/providers/ollama.ts";
import type { HistoryTurn, TurnInput } from "../src/providers/types.ts";
import { createLogger } from "../src/util/log.ts";
import { ChatEngine, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";

const log = createLogger("test");
const spec = (name: string): ToolSpec => ({ name, description: name, risk: "safe", parameters: { type: "object", properties: {} } });
const TOOLS = ["weather", "web_search", "set_timer", "system_status", "calculate", "jarvis_settings"].map(spec);
const kind = (reply: string, request = "What's the weather like?") => statedLiveData(reply, request)?.name ?? null;

test("statedLiveData: made-up weather is caught", () => {
  for (const reply of [
    "It's currently 14°C with light rain.",
    "Good evening, sir. It's 14 degrees and overcast in Toronto.",
    "Fourteen degrees and drizzly, so take a coat.",
    "Expect light rain this afternoon.",
    "Right now it's overcast.",
    "Yes, it's going to rain later, so take an umbrella.",
    "Tomorrow looks sunny with a high of 12.",
    "There's a 40% chance of rain tomorrow.",
    "It feels like 3 out there, with winds of 20 km/h.",
    "**Toronto**: 9°C, overcast. Highs around 10 today.",
    "Bit nippy, sir: it's cold out there today.",
    "Chicago is at 2 degrees with snow showers right now.",
    "It's minus five degrees outside.",
    "Let me check... it's 14°C and raining.",
    "It's a typical November day here — 9°C and overcast.",
    "It's a rather dreary 9 degrees, sir.",
    '{ "location": "Toronto", "current": { "temperature": 4, "condition": "Partly cloudy" } }',
    "It's a bit chilly this evening.",
  ])
    assert.equal(kind(reply), "weather", reply);
  assert.equal(kind("You'll want a jacket: it's chilly this evening.", "do I need a jacket"), "weather");
  assert.equal(kind("Light rain, 14°C.", "is it going to rain"), "weather", "a word from the user's question isn't their statement");
  assert.equal(kind("It's 9 degrees, sir.", "what's the temperature outside?"), "weather", "a bare temperature in reply to a weather question");
});

test("statedLiveData: answers that aren't live weather pass", () => {
  for (const [reply, request] of [
    ["Chicago winters are cold.", "what are Chicago winters like?"],
    ["July in Chicago averages around 29°C.", "how hot does Chicago get?"],
    ["Preheat the oven to 180 degrees and bake for 25 minutes.", "how do I bake this?"],
    ["A fever of 39 degrees is high; see a doctor if it lasts.", "is 39 degrees a fever?"],
    ["Rotate it 90 degrees clockwise.", "how do I fix the angle?"],
    ["The interior angles of a triangle add up to 180 degrees.", "triangle angles?"],
    ["Your CPU is at 65°C, which is warm but fine.", "how hot is my cpu?"],
    ["Want me to check the weather for you?", "what's it like out?"],
    ["I can't see the weather without checking. Shall I look it up?", "weather?"],
    ["If it rains tomorrow, take the bus.", "should I bike tomorrow?"],
    ["Rainy days are perfect for a film.", "any movie ideas?"],
    ["Sorry to hear it's raining. How about a cosy film?", "It's raining here, any movie ideas?"],
    ["At 30 degrees, wear something light.", "It's 30 degrees here, what should I wear?"],
    ["Timer set for 10 minutes.", "10 minute timer"],
    ["Hello! I'm doing well, thanks. How can I help?", "hi"],
    ["The kettle boils at 100 degrees.", "when does water boil?"],
    ["Set the thermostat to 21 degrees for a comfortable room.", "what temperature should my room be?"],
    ["Cool, here's what's on today.", "what's on today?"],
    ["This song is hot right now.", "what's trending?"],
    ["Chrome keeps freezing today? Try clearing its cache.", "chrome keeps freezing"],
    ["It's freezing up because the PC is out of memory right now.", "why is my pc slow"],
    ["Now playing Purple Rain by Prince.", "play purple rain"],
    ["Toronto winters usually hover around -6°C in January.", "how cold are Toronto winters?"],
    ["It's cold in space: about minus 270 degrees.", "how cold is space?"],
    ["20°C is 68°F.", "Convert 20 degrees celsius to fahrenheit"],
    ["It's 23 degrees in here, a comfortable room temperature.", "what's a good room temperature?"],
  ])
    assert.equal(kind(reply!, request), null, reply);
});

test("statedLiveData: live prices stated without a lookup are caught, other money isn't", () => {
  assert.equal(kind("Apple is trading at $189.40 right now.", "how's apple stock doing?"), "price");
  assert.equal(kind("Bitcoin is currently at $67,250.", "bitcoin price"), "price");
  assert.equal(kind("Bitcoin peaked at $69,000 in 2021.", "bitcoin history"), null);
  assert.equal(kind("The Pro plan costs $20 a month.", "how much is pro?"), null);
  assert.equal(kind("That's $42.50 in total.", "add 20 and 22.50"), null);
  // A price question holds the whole reply back (ollama.ts holdAll), so the pattern must match real requests.
  const price = LIVE_KINDS.find((k) => k.name === "price")!;
  for (const q of ["bitcoin price", "how's apple stock doing?", "what's the exchange rate for euros?"]) assert.ok(price.asked.test(q), q);
  assert.ok(!price.asked.test("share my screen"));
});

test("userStatements / placeIn", () => {
  assert.equal(userStatements("It's 30 degrees here, what should I wear?"), "It's 30 degrees here");
  assert.equal(userStatements("is it going to rain"), "");
  assert.equal(placeIn("weather in Chicago"), "Chicago");
  assert.equal(placeIn("what's the weather like in New York tomorrow?"), "New York");
  assert.equal(placeIn("weather for Austin, TX"), "Austin, TX");
  assert.equal(placeIn("weather tomorrow"), undefined);
  assert.equal(placeIn("weather on Friday"), undefined);
  const w = LIVE_KINDS.find((k) => k.name === "weather")!;
  assert.deepEqual(w.fallback("weather in Chicago"), { name: "weather", args: { location: "Chicago" } });
  assert.deepEqual(w.fallback("weather"), { name: "weather", args: {} });
});

// ── the loop ──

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
      for (let i = 0; i < content.length; i += 7) onDelta?.(content.slice(i, i + 7));
      return { content, toolCalls: r.toolCalls ?? [], stats: { totalMs: 1 } };
    },
  };
}

const turnInput = (text: string, o: Partial<TurnInput> = {}): TurnInput => ({
  conversationId: "c",
  model: "jarvis",
  system: "S",
  context: "Reply mode: VOICE (spoken aloud).\nLocation: Toronto",
  history: [],
  user: { text },
  tools: TOOLS,
  voice: true,
  signal: new AbortController().signal,
  ...o,
});
const opts = (o: object = {}) => ({ numCtx: 32768, prefixTokens: 1000, vision: false, toolsEnabled: true, sampling: () => ({}), log, ...o });
const WEATHER = "Toronto: now 9°C, overcast. Tomorrow 3-8°C, light rain.";
/** Records what reached the chat (the speech queue is fed from the same deltas, chat.ts) and what ran. */
function recorder(fail = false) {
  const deltas: string[] = [];
  const ran: { name: string; args: unknown }[] = [];
  return {
    deltas,
    ran,
    hooks: {
      onDelta: (d: string) => deltas.push(d),
      exec: async (name: string, args: unknown) => {
        ran.push({ name, args });
        return fail ? { ok: false, result: { text: "The weather service returned HTTP 503." } } : { ok: true, result: { text: name === "weather" ? WEATHER : "OK" } };
      },
    },
  };
}

test("runLocalLoop: made-up weather is never shown or spoken; the model is asked to call the tool and does", async () => {
  const b = scripted([
    { content: "Good evening, sir. It's 14°C with light rain at the moment." },
    { content: "", toolCalls: [{ id: "1", name: "weather", arguments: {} }] },
    { content: "It's 9 degrees and overcast, sir." },
  ]);
  const r = recorder();
  const out = await runLocalLoop(b, "jarvis", turnInput("What's the weather like?"), r.hooks, opts());
  assert.equal(out.text, "It's 9 degrees and overcast, sir.");
  assert.doesNotMatch(r.deltas.join(""), /14/, "the made-up weather never reached the chat or the voice");
  assert.deepEqual(r.ran.map((x) => x.name), ["weather"]);
  assert.match(String(b.reqs[1]!.messages.at(-1)!.content), /System note: That weather was made up/);
  assert.ok(!out.trace?.some((m) => /14°C/.test(m.content)), "the made-up reply isn't kept in the stored trace");
});

test("runLocalLoop: made up twice → the guard fetches the weather itself (for the place asked) and the model answers from it", async () => {
  const b = scripted([{ content: "Chicago: 2 degrees and snowing." }, { content: "Chicago is at 3 degrees with light snow." }, { content: "Chicago's at 1 degree, clear." }]);
  const r = recorder();
  const out = await runLocalLoop(b, "jarvis", turnInput("weather in Chicago"), r.hooks, opts());
  assert.deepEqual(r.ran, [{ name: "weather", args: { location: "Chicago" } }]);
  assert.equal(b.reqs.length, 3);
  const third = b.reqs[2]!.messages;
  assert.equal(third.at(-1)!.role, "tool");
  assert.equal(third.at(-1)!.content, WEATHER);
  assert.equal(out.text, "Chicago's at 1 degree, clear.", "answered after the data was fetched: shown");
  assert.doesNotMatch(r.deltas.join(""), /2 degrees|3 degrees/);
  assert.ok(out.trace?.some((m) => m.tool_calls?.[0]?.name === "weather"), "the fetch is kept in the trace like any tool call");
});

test("runLocalLoop: when the weather tool failed, made-up weather is replaced, never shown", async () => {
  const b = scripted([{ content: "", toolCalls: [{ id: "1", name: "weather", arguments: {} }] }, { content: "It's 12 degrees and sunny." }]);
  const r = recorder(true);
  const out = await runLocalLoop(b, "jarvis", turnInput("weather"), r.hooks, opts());
  assert.equal(out.text, "I couldn't get the weather just now.");
  assert.equal(r.deltas.join(""), "I couldn't get the weather just now.");
  assert.equal(b.reqs.length, 2);
});

test("runLocalLoop: no second-guessing when the weather was fetched or is already known", async () => {
  // The tool ran this turn.
  const ran = scripted([{ content: "", toolCalls: [{ id: "1", name: "weather", arguments: {} }] }, { content: "9 degrees and overcast." }]);
  assert.equal((await runLocalLoop(ran, "jarvis", turnInput("weather"), recorder().hooks, opts())).text, "9 degrees and overcast.");
  assert.equal(ran.reqs.length, 2);

  // The briefing put the data in the context.
  const brief = scripted([{ content: "Good morning, Sam. 9 degrees and overcast, with rain tomorrow." }]);
  const ctx = "Reply mode: VOICE (spoken aloud).\nWeather data: Toronto: now 9°C, overcast.";
  await runLocalLoop(brief, "jarvis", turnInput("Give me my briefing.", { context: ctx }), recorder().hooks, opts());
  assert.equal(brief.reqs.length, 1);

  // A follow-up answered from the weather fetched a turn ago.
  const history: HistoryTurn[] = [
    { role: "user", text: "weather" },
    {
      role: "assistant",
      text: "9 degrees and overcast.",
      trace: [
        { role: "assistant", content: "", tool_calls: [{ id: "w", name: "weather", arguments: {} }] },
        { role: "tool", content: WEATHER, tool_name: "weather", tool_call_id: "w" },
      ],
    },
  ];
  const follow = scripted([{ content: "Tomorrow brings light rain, 3 to 8 degrees." }]);
  await runLocalLoop(follow, "jarvis", turnInput("and tomorrow?", { history }), recorder().hooks, opts());
  assert.equal(follow.reqs.length, 1);

  // Not weather at all, and the guard off.
  const oven = scripted([{ content: "Preheat the oven to 180 degrees." }]);
  await runLocalLoop(oven, "jarvis", turnInput("oven temp for cookies?"), recorder().hooks, opts());
  assert.equal(oven.reqs.length, 1);
  const off = scripted([{ content: "It's 14°C and raining." }]);
  await runLocalLoop(off, "jarvis", turnInput("weather"), recorder().hooks, opts({ claimGuard: false }));
  assert.equal(off.reqs.length, 1);
});

test("runLocalLoop: a weather question's reply is held whole; ordinary replies still stream", async () => {
  // The made-up part comes late in a long reply: still never shown.
  const long = "Good evening, sir, I trust the day treated you kindly and the coffee held out. As for the outside world this evening, ";
  const b = scripted([{ content: long + "it's 14 degrees with light rain." }, { content: "", toolCalls: [{ id: "1", name: "weather", arguments: {} }] }, { content: "9 degrees and overcast." }]);
  const r = recorder();
  await runLocalLoop(b, "jarvis", turnInput("What's it like outside?"), r.hooks, opts());
  assert.doesNotMatch(r.deltas.join(""), /14 degrees|trust the day/);

  const chat = scripted([{ content: "Hello! I'm doing well, thanks. How can I help you this evening? ".repeat(4) }]);
  const r2 = recorder();
  await runLocalLoop(chat, "jarvis", turnInput("hi how are you"), r2.hooks, opts());
  assert.ok(r2.deltas.length > 5, "streams once it's clear it isn't a claim or live data");
});

test("runLocalLoop: an older weather result, or one for another place, doesn't stop the guard", async () => {
  const fetched = (place: string): HistoryTurn[] => [
    { role: "user", text: "weather" },
    {
      role: "assistant",
      text: "9 degrees and overcast.",
      trace: [
        { role: "assistant", content: "", tool_calls: [{ id: "w", name: "weather", arguments: {} }] },
        { role: "tool", content: `${place}: now 9°C, overcast.`, tool_name: "weather", tool_call_id: "w" },
      ],
    },
  ];
  // Asked about Chicago right after Toronto's forecast: Chicago's weather must still be fetched.
  const chicago = scripted([{ content: "Chicago is at 2 degrees with snow." }, { content: "", toolCalls: [{ id: "1", name: "weather", arguments: { location: "Chicago" } }] }, { content: "Chicago: 19 degrees, clear." }]);
  const r = recorder();
  await runLocalLoop(chicago, "jarvis", turnInput("weather in Chicago", { history: fetched("Toronto") }), r.hooks, opts());
  assert.doesNotMatch(r.deltas.join(""), /2 degrees/);
  assert.deepEqual(r.ran, [{ name: "weather", args: { location: "Chicago" } }]);
  // Same place: answered from the earlier result, no second-guessing.
  const again = scripted([{ content: "Chicago's at 9 degrees, overcast." }]);
  await runLocalLoop(again, "jarvis", turnInput("and in Chicago?", { history: fetched("Chicago, Illinois") }), recorder().hooks, opts());
  assert.equal(again.reqs.length, 1);
  // Two exchanges later the old forecast no longer counts.
  const later: HistoryTurn[] = [...fetched("Toronto"), { role: "user", text: "tell me a joke" }, { role: "assistant", text: "No." }];
  const stale = scripted([{ content: "It's 14 degrees and raining." }, { content: "", toolCalls: [{ id: "1", name: "weather", arguments: {} }] }, { content: "9 degrees." }]);
  const r2 = recorder();
  await runLocalLoop(stale, "jarvis", turnInput("what's it like outside now?", { history: later }), r2.hooks, opts());
  assert.doesNotMatch(r2.deltas.join(""), /14 degrees/);
});

test("runLocalLoop: made-up weather written next to the tool call isn't shown", async () => {
  const b = scripted([{ content: "It's 14°C and raining. Let me confirm.", toolCalls: [{ id: "1", name: "weather", arguments: {} }] }, { content: "It's 9 degrees and overcast." }]);
  const r = recorder();
  const out = await runLocalLoop(b, "jarvis", turnInput("weather"), r.hooks, opts());
  assert.equal(out.text, "It's 9 degrees and overcast.");
  assert.doesNotMatch(r.deltas.join(""), /14/);
  assert.equal(out.trace?.[0]?.content, "");
});

test("runLocalLoop: a greeting with no weather in it isn't held back", async () => {
  const b = scripted([{ content: "Good evening, sir. What can I do for you?" }]);
  const r = recorder();
  const out = await runLocalLoop(b, "jarvis", turnInput("hello"), r.hooks, opts());
  assert.equal(out.text, "Good evening, sir. What can I do for you?");
  assert.equal(b.reqs.length, 1);
});

// ── end to end: the chat engine, its deltas, the stored message and the voice ──

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

test("chat: a made-up weather reply never reaches the chat, the stored message or the voice", async () => {
  const db = new Db(":memory:");
  const events: { ev: string; data: any }[] = [];
  const spoken: string[] = [];
  const ran: string[] = [];
  const backend = scripted([
    { content: "Good evening, sir. It's 14°C with light rain at the moment." },
    { content: "", toolCalls: [{ id: "1", name: "weather", arguments: {} }] },
    { content: "It's 9 degrees and overcast, sir." },
  ]);
  const provider = stub({ id: "claude", runTurn: (i: TurnInput, h: Parameters<typeof runLocalLoop>[3]) => runLocalLoop(backend, "jarvis", i, h, opts()) });
  const voice = stub({ ready: () => true, canSpeak: () => true, canSpeakHere: () => true, setThinking: () => {}, createSpeech: () => stub({ push: (d: string) => spoken.push(d), commit: () => {}, end: async () => {}, cancel: () => {} }) });
  const d = stub<ChatDeps>({
    db,
    log: stub({}),
    hub: stub({ emit: (ev: string, data: unknown) => events.push({ ev, data }), emitTo: () => {} }),
    settings: stub({ get: () => ({ provider: "claude", autonomy: "confirm-risky", voice: { speakReplies: true }, persona: { name: "Argus", preset: "butler", userName: "", honorific: "" } }) as never }),
    providers: { claude: provider } as never,
    defaultModel: () => "jarvis",
    voice: () => voice,
    devices: () => [],
    memory: stub({ pinned: () => [], search: async () => [] }),
    extractor: stub({}),
    registry: stub({ specs: () => TOOLS }),
    runner: stub({ exec: async (_s: unknown, name: string) => (ran.push(name), { ok: true, result: { text: WEATHER } }) }),
    fastComplete: async () => "Weather",
  });
  const chat = new ChatEngine(d);
  const r = chat.send({ text: "What's the weather like?", source: "desktop-voice" }, null);
  await chat.turnDone(r.conversationId);
  const deltas = events.filter((e) => e.ev === "message.delta").map((e) => e.data.delta).join("");
  assert.equal(deltas, "It's 9 degrees and overcast, sir.");
  assert.equal(spoken.join(""), "It's 9 degrees and overcast, sir.", "only the real weather is spoken");
  const stored = chat.get(r.conversationId).messages.filter((m) => m.role === "assistant").map((m) => m.text);
  assert.deepEqual(stored, ["It's 9 degrees and overcast, sir."]);
  assert.deepEqual(ran, ["weather"]);
  assert.ok(!JSON.stringify(events).includes("14°C"), "no event carries the made-up text");
  db.close();
});
