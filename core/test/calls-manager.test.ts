/**
 * The call_and_talk tool as the model would use it: every guard that must stop a call before the
 * approval card, the card itself (always asked, even when autonomy would skip it), and one whole call
 * through the tool runner with a fake phone. No phone is dialled and nothing is played on the PC.
 */
import "./virtual-time.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import type { CallInfo, Settings, ToolSpec } from "@jarvis/protocol";
import type { ActivityEntry } from "../src/activity.ts";
import type { CallBrain } from "../src/calls/brain.ts";
import type { CallBridgeSocket } from "../src/calls/bridge.ts";
import type { GvBackend } from "../src/calls/gvweb/backend.ts";
import { callCharsNeeded, CallManager, callVoiceProblem, pcIsCallDevice, type PhoneSource } from "../src/calls/manager.ts";
import type { VoiceService } from "../src/voice/types.ts";
import { defaultSettings } from "../src/settings.ts";
import { ToolRegistry, ToolRunner, type TurnToolState } from "../src/tools/runner.ts";
import { createLogger } from "../src/util/log.ts";
import { FakeSpeech, fakeVoice, SimCall, sleep } from "./calls-sim.ts";

const BRIDGE_TOOLS: ToolSpec[] = ["lookup", "check", "dial", "hangup", "status"].map((op) => ({
  name: `phone_callbridge_${op}`,
  description: op,
  risk: op === "dial" ? "dangerous" : "safe",
  parameters: { type: "object", properties: {} },
}));

const CONTACTS: Record<string, { name: string; number: string; kind: string }> = {
  mom: { name: "Mom", number: "(312) 555-2368", kind: "mobile" },
  "aunt jo": { name: "Aunt Jo", number: "+44 20 7946 0958", kind: "home" },
};

interface FakePhone {
  check: { ready: boolean; missing: string[]; inCall: boolean; callAudioDevices: string[]; problem?: string };
  calls: string[];
  sim?: SimCall;
}

function setup(
  o: {
    enabled?: boolean;
    phone?: Partial<FakePhone["check"]>;
    noPhone?: boolean;
    brain?: CallBrain;
    sim?: SimCall;
    speech?: FakeSpeech;
    via?: "gvweb" | "phone";
    gvProblem?: string;
    /** The phone can't look anything up (e.g. no contacts permission). */
    lookupFails?: boolean;
    /** A real voice service stand-in instead of the test voice (voiceFor). */
    voiceService?: VoiceService;
  } = {},
) {
  const settings: Settings = defaultSettings();
  settings.calls = { enabled: o.enabled ?? true, maxMinutes: 3, via: o.via ?? "phone" };
  const gvDialled: string[] = [];
  const gv: GvBackend = {
    ready: async () => o.gvProblem ?? null,
    answerLine: () => {
      throw new Error("not used here");
    },
    line: (n) => ({
      dial: async () => {
        gvDialled.push(n);
        await o.sim?.dial();
      },
      hangup: async () => void (await o.sim?.hangup()),
      status: async () => (o.sim ? o.sim.status() : "idle"),
    }),
    audio: () => o.sim!,
  };
  settings.persona.userName = "Casey";
  const phone: FakePhone = {
    check: { ready: true, missing: [], inCall: false, callAudioDevices: ["DESKTOP-JARVIS"], ...o.phone },
    calls: [],
    sim: o.sim,
  };
  const posts: string[] = [];
  const records: ActivityEntry[] = [];
  const states: CallInfo["state"][] = [];
  const speech = o.speech ?? new FakeSpeech();
  const phones = (): PhoneSource[] => (o.noPhone ? [] : [{ deviceId: "p1", deviceName: "S24+", tools: BRIDGE_TOOLS, connectedAt: 1 }]);
  const manager = new CallManager({
    log: createLogger("calls-manager-test"),
    dataDir: ".",
    settings: () => settings,
    phones,
    invoke: async (_dev, name, args) => {
      phone.calls.push(`${name}${Object.keys(args).length ? ` ${JSON.stringify(args)}` : ""}`);
      switch (name) {
        case "phone_callbridge_lookup": {
          if (o.lookupFails) return { ok: false, result: "Argus needs contacts access on the phone." };
          const who = String(args.contact).toLowerCase();
          const hit = CONTACTS[who];
          if (hit) return { ok: true, result: JSON.stringify({ ...hit, fromContacts: true }) };
          if (/\d{3}/.test(who)) return { ok: true, result: JSON.stringify({ name: who, number: who, kind: "", fromContacts: false }) };
          return { ok: false, result: `I couldn't find ${args.contact} in the phone's contacts.` };
        }
        case "phone_callbridge_check":
          return { ok: true, result: JSON.stringify(phone.check) };
        case "phone_callbridge_dial":
          await phone.sim?.dial();
          return { ok: true, result: "Dialing." };
        case "phone_callbridge_hangup":
          await phone.sim?.hangup();
          return { ok: true, result: "Hung up." };
        case "phone_callbridge_status":
          return { ok: true, result: JSON.stringify({ state: phone.sim && (await phone.sim.status()) === "active" ? "offhook" : "idle" }) };
      }
      return { ok: false, result: "no such tool" };
    },
    voice: () => o.voiceService ?? null,
    bridge: { connected: () => false } as unknown as CallBridgeSocket,
    gv,
    brain: o.brain ?? (async () => "Hi."),
    emit: (i) => states.push(i.state),
    post: (_c, text) => posts.push(text),
    record: (e) => records.push(e),
    notify: () => {},
    pcName: () => "DESKTOP-JARVIS",
    audioFor: () => o.sim!,
    ...(o.voiceService ? {} : { voiceFor: () => fakeVoice(speech, []) }),
    timings: { ringTimeoutMs: 4000, silencePromptMs: 3000, statusPollMs: 150, idleGraceMs: 300, hangupDelayMs: 50, brainTimeoutMs: 4000 },
  });
  const registry = new ToolRegistry(
    () => [{ deviceId: "p1", deviceName: "S24+", connectedAt: 1, tools: phones()[0]?.tools ?? [] }],
    async () => ({ ok: true, result: "" }),
  );
  registry.register([manager.tool()]);
  const runner = new ToolRunner({ registry, log: createLogger("t"), dataDir: ".", settings: () => settings, isGranted: () => true, services: null });
  return { settings, phone, manager, runner, registry, posts, records, states, gvDialled };
}

function turn(userText: string, over: Partial<TurnToolState> = {}): TurnToolState & { cards: { title: string; detail: string; risk: string }[] } {
  const cards: { title: string; detail: string; risk: string }[] = [];
  return {
    conversationId: "cv1",
    messageId: "m1",
    userText,
    tier: "standard",
    voice: false,
    signal: new AbortController().signal,
    calls: [],
    emit: () => {},
    confirm: async (r) => (cards.push({ title: r.title, detail: r.detail, risk: r.risk }), false),
    cards,
    ...over,
  };
}

const ASK = "Call Mom and ask her to go to the store for milk and bread.";
const ARGS = { contact: "Mom", goal: "ask her to go to the store for milk and bread" };

test("call_and_talk: the model never sees the phone's dial/hang-up tools", () => {
  const { registry } = setup();
  const names = registry.specs().map((s) => s.name);
  assert.ok(names.includes("call_and_talk"));
  assert.ok(!names.some((n) => n.includes("callbridge")), names.join(", "));
  assert.equal(registry.get("phone_callbridge_dial"), undefined);
});

test("call_and_talk: off by default, and refused without a card while off", async () => {
  assert.equal(defaultSettings().calls?.enabled, false);
  const { runner, phone } = setup({ enabled: false });
  const t = turn(ASK);
  const r = await runner.exec(t, "call_and_talk", ARGS);
  assert.equal(r.ok, false);
  assert.match(r.result.text, /Calls for me is turned off/);
  assert.equal(t.cards.length, 0, "no approval card for a call that can't happen");
  assert.deepEqual(phone.calls, []);
});

test("call_and_talk: only someone the user named in this request", async () => {
  const { runner, phone } = setup();
  const t = turn("Remind me to buy milk and bread.");
  const r = await runner.exec(t, "call_and_talk", ARGS);
  assert.equal(r.ok, false);
  assert.match(r.result.text, /didn't name "Mom"/);
  assert.equal(t.cards.length, 0);
  assert.deepEqual(phone.calls, []);
});

test("call_and_talk: emergency, short and premium numbers are refused before any card", async () => {
  for (const n of ["911", "112", "1-900-555-1234", "611", "*67 312 555 2368"]) {
    const { runner, phone } = setup();
    const t = turn(`Call ${n} and ask about the weather.`);
    const r = await runner.exec(t, "call_and_talk", { contact: n, goal: "ask about the weather" });
    assert.equal(r.ok, false, n);
    assert.equal(t.cards.length, 0, n);
    assert.ok(!phone.calls.some((c) => c.startsWith("phone_callbridge_dial")), n);
  }
});

test("call_and_talk: international numbers only from contacts", async () => {
  const typed = setup();
  const r1 = await typed.runner.exec(turn("Call +44 20 7946 0958 and ask if they're open."), "call_and_talk", { contact: "+44 20 7946 0958", goal: "ask if they're open" });
  assert.equal(r1.ok, false);
  const saved = setup();
  const t = turn("Call Aunt Jo and ask if she got the parcel.");
  await saved.runner.exec(t, "call_and_talk", { contact: "Aunt Jo", goal: "ask if she got the parcel" });
  assert.equal(t.cards.length, 1, "a saved international contact gets as far as the card");
});

test("call_and_talk: phone not ready → a clear reason, no card", async () => {
  const cases: [Partial<FakePhone["check"]>, RegExp][] = [
    [{ missing: ["Call status & hang up", "Nearby devices"] }, /needs these permissions for calls: Call status & hang up, Nearby devices/],
    [{ inCall: true }, /already on a call/],
    [{ callAudioDevices: [] }, /isn't connected to this PC \(DESKTOP-JARVIS\)/],
    [{ callAudioDevices: ["Galaxy Buds2"] }, /would go to Galaxy Buds2, not to this PC/],
    [{ problem: "Bluetooth is off on the phone." }, /Bluetooth is off/],
  ];
  for (const [check, re] of cases) {
    const { runner } = setup({ phone: check });
    const t = turn(ASK);
    const r = await runner.exec(t, "call_and_talk", ARGS);
    assert.equal(r.ok, false);
    assert.match(r.result.text, re);
    assert.equal(t.cards.length, 0);
  }
  const none = setup({ noPhone: true });
  const r = await none.runner.exec(turn(ASK), "call_and_talk", ARGS);
  assert.match(r.result.text, /phone isn't connected/);
});

test("call_and_talk: the card is always asked — even in full autonomy, frontier tier, already granted — and names who, number and goal", async () => {
  const { runner, settings, phone } = setup();
  settings.autonomy = "full";
  const t = turn(ASK, { tier: "frontier" });
  const r = await runner.exec(t, "call_and_talk", ARGS);
  assert.equal(t.cards.length, 1);
  const card = t.cards[0]!;
  assert.equal(card.risk, "dangerous");
  assert.equal(card.title, "Call Mom at (312) 555-2368?");
  assert.match(card.detail, /Mom \(\(312\) 555-2368, mobile\)/);
  assert.match(card.detail, /ask her to go to the store for milk and bread/);
  assert.match(card.detail, /Hi, it's Argus calling for Casey/);
  assert.equal(r.ok, false, "declined");
  assert.ok(!phone.calls.some((c) => c.startsWith("phone_callbridge_dial")), "declined → never dialled");
});

test("pcIsCallDevice matches this PC's Bluetooth name loosely", () => {
  assert.ok(pcIsCallDevice(["DESKTOP-JARVIS"], "DESKTOP-JARVIS"));
  assert.ok(pcIsCallDevice(["desktop jarvis"], "DESKTOP-JARVIS"));
  assert.ok(!pcIsCallDevice(["Galaxy Buds2"], "DESKTOP-JARVIS"));
  assert.ok(!pcIsCallDevice([], "DESKTOP-JARVIS"));
  assert.ok(!pcIsCallDevice([""], "DESKTOP-JARVIS"));
});

test("call_and_talk: approved → dials the resolved number, talks, hangs up, posts the outcome and transcript", { timeout: 30_000 }, async () => {
  const speech = new FakeSpeech();
  const sim = new SimCall({
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Oh hi. Sure, I can grab milk and bread on my way home." },
    ],
    encode: (t) => speech.encode(t),
    answerAfterMs: 200,
    speed: 4,
  });
  const brain: CallBrain = async (system, prompt, onDelta) => {
    const text = system.startsWith("You summarise")
      ? "Mom will get milk and bread."
      : !prompt.includes("You: ")
        ? "Hi Mom, it's Argus calling for Casey. Could you pick up milk and bread from the store today?"
        : "Wonderful, thank you so much. Bye for now!\nEND: Mom said she'll pick up milk and bread.";
    onDelta(text);
    return text;
  };
  const { runner, phone, posts, records, states, manager } = setup({ sim, speech, brain });
  const t = turn(ASK, { confirm: async () => true });
  const r = await runner.exec(t, "call_and_talk", ARGS);
  assert.equal(r.ok, true, r.result.text);
  assert.match(r.result.text, /Calling Mom \(\(312\) 555-2368\) now/);
  assert.ok(phone.calls.includes('phone_callbridge_dial {"number":"+13125552368"}'), phone.calls.join("\n"));

  // Only one call at a time.
  const again = await runner.exec(turn(ASK, { confirm: async () => true }), "call_and_talk", ARGS);
  assert.equal(again.ok, false);
  assert.match(again.result.text, /already on a call/);

  const deadline = Date.now() + 25_000;
  while (manager.active() && Date.now() < deadline) await sleep(50);
  assert.equal(manager.active(), false);
  assert.ok(phone.calls.includes("phone_callbridge_hangup"));
  assert.equal(states.at(-1), "ended");
  assert.equal(posts.length, 1);
  // The outcome is the after-call summary (it keeps who told whom what straight), not the model's END line.
  assert.match(posts[0]!, /^\*\*Call with Mom \(\d+ s\):\*\* Mom will get milk and bread\./);
  assert.match(posts[0]!, /\*\*Transcript\*\*/);
  assert.match(posts[0]!, /> Mom: Hello\?/);
  assert.match(posts[0]!, /> Argus: Hi Mom, it's Argus calling for Casey\./);
  // One quote, a line per turn (hard breaks): no empty ">" lines between turns.
  assert.doesNotMatch(posts[0]!, /^>\s*$/m);
  assert.ok(posts[0]!.includes("> Mom: Hello?\\\n> Argus: "), posts[0]);
  assert.equal(records.length, 1);
  assert.equal(records[0]!.tool, "call_and_talk");
  assert.match(records[0]!.detail ?? "", /Mom will get milk and bread\.\n\nMom: Hello\?/);
});

// ───────────── Google Voice on the web (the default route) ─────────────

test("call_and_talk via Google Voice: the default route", () => {
  assert.equal(defaultSettings().calls?.via, "gvweb");
});

test("call_and_talk via Google Voice: a typed number works without the phone; the card says Google Voice; declined → never dialled", async () => {
  const { runner, gvDialled } = setup({ via: "gvweb", noPhone: true });
  const t = turn("Call 312-555-2368 and ask if they're open today.");
  const r = await runner.exec(t, "call_and_talk", { contact: "312-555-2368", goal: "ask if they're open today" });
  assert.equal(r.ok, false, "declined");
  assert.equal(t.cards.length, 1);
  assert.equal(t.cards[0]!.title, "Call (312) 555-2368?");
  assert.match(t.cards[0]!.detail, /from Google Voice on this PC/);
  assert.match(t.cards[0]!.detail, /will call \(312\) 555-2368 from/);
  assert.deepEqual(gvDialled, []);
});

test("call_and_talk via Google Voice: a name needs the phone's contacts", async () => {
  const none = setup({ via: "gvweb", noPhone: true });
  const t = turn(ASK);
  const r = await none.runner.exec(t, "call_and_talk", ARGS);
  assert.equal(r.ok, false);
  assert.match(r.result.text, /can't look up Mom in your contacts/);
  assert.equal(t.cards.length, 0);
  // With the phone connected, the name is looked up there — and the phone's call checks don't apply.
  const withPhone = setup({ via: "gvweb", phone: { callAudioDevices: [] } });
  const t2 = turn(ASK);
  await withPhone.runner.exec(t2, "call_and_talk", ARGS);
  assert.equal(t2.cards.length, 1);
  assert.equal(t2.cards[0]!.title, "Call Mom at (312) 555-2368?");
  assert.deepEqual(withPhone.phone.calls, ['phone_callbridge_lookup {"contact":"Mom"}']);
});

test("call_and_talk via Google Voice: not ready (not signed in, no cable) → that reason, no card; blocked numbers still refused", async () => {
  const { runner } = setup({ via: "gvweb", noPhone: true, gvProblem: "Argus's Google Voice window isn't signed in." });
  const t = turn("Call 312-555-2368 and ask if they're open.");
  const r = await runner.exec(t, "call_and_talk", { contact: "312-555-2368", goal: "ask if they're open" });
  assert.equal(r.ok, false);
  assert.match(r.result.text, /isn't signed in/);
  assert.equal(t.cards.length, 0);
  for (const n of ["911", "988", "1-900-555-1234", "*67 312 555 2368"]) {
    const x = setup({ via: "gvweb", noPhone: true });
    const tt = turn(`Call ${n} and ask about the weather.`);
    const rr = await x.runner.exec(tt, "call_and_talk", { contact: n, goal: "ask about the weather" });
    assert.equal(rr.ok, false, n);
    assert.equal(tt.cards.length, 0, n);
    assert.deepEqual(x.gvDialled, [], n);
  }
});

test("call_and_talk via Google Voice: approved → Google Voice dials the number, Argus talks, hangs up and posts the outcome", { timeout: 30_000 }, async () => {
  const speech = new FakeSpeech();
  const sim = new SimCall({
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Yes, we're open until nine tonight." },
    ],
    encode: (t) => speech.encode(t),
    answerAfterMs: 200,
    speed: 4,
  });
  const brain: CallBrain = async (system, prompt, onDelta) => {
    const text = system.startsWith("You summarise")
      ? "They're open until nine tonight."
      : !prompt.includes("You: ")
        ? "Hi, it's Argus calling for Casey. Are you open today?"
        : "Great, thank you. Bye!\nEND: They're open until nine tonight.";
    onDelta(text);
    return text;
  };
  const { runner, posts, gvDialled, manager, phone } = setup({ via: "gvweb", noPhone: true, sim, speech, brain });
  const t = turn("Call 312-555-2368 and ask if they're open today.", { confirm: async () => true });
  const r = await runner.exec(t, "call_and_talk", { contact: "312-555-2368", goal: "ask if they're open today" });
  assert.equal(r.ok, true, r.result.text);
  assert.match(r.result.text, /from Google Voice on this PC/);
  const until = Date.now() + 25_000;
  while (manager.active() && Date.now() < until) await sleep(100);
  assert.equal(manager.active(), false, "call finished");
  assert.deepEqual(gvDialled, ["+13125552368"]);
  assert.equal(sim.hungUp, 1);
  assert.deepEqual(phone.calls, [], "the phone isn't used");
  assert.equal(posts.length, 1);
  assert.match(posts[0]!, /open until nine/);
});

// ───────────── the phrasings people actually use (tools/calls routing, docs/calls.md) ─────────────

test("call_and_talk: typed numbers in every common shape reach the card (named in the request, dialable)", async () => {
  const asks: [string, string][] = [
    ["Call the phone number 415-555-2368 and say hello, and respond to any of the users' questions.", "415-555-2368"],
    ["call 415-555-2368 and say hello", "415-555-2368"],
    ["Call me at (415) 555-2368 and ask if I can hear you clearly.", "(415) 555-2368"],
    ["call this number 415 555 2368 and answer their questions", "415 555 2368"],
    ["call 4155552368 and say hi", "4155552368"],
    ["call +1 415-555-2368 and say hi", "+1 415-555-2368"],
    // The model sometimes normalises the number it was given.
    ["Call the phone number 415-555-2368 and say hello.", "(415) 555-2368"],
  ];
  for (const [ask, contact] of asks) {
    const { runner, gvDialled } = setup({ via: "gvweb", noPhone: true });
    const t = turn(ask);
    const r = await runner.exec(t, "call_and_talk", { contact, goal: "say hello and answer their questions" });
    assert.equal(r.ok, false, "declined on the card");
    assert.equal(t.cards.length, 1, `${ask} → ${r.result.text}`);
    assert.equal(t.cards[0]!.title, "Call (415) 555-2368?", ask);
    assert.deepEqual(gvDialled, []);
  }
});

test("call_and_talk via Google Voice: a typed number still works when the phone can't look it up", async () => {
  const { runner, phone } = setup({ via: "gvweb", lookupFails: true });
  const t = turn("Call 415-555-2368 and say hello.");
  await runner.exec(t, "call_and_talk", { contact: "415-555-2368", goal: "say hello" });
  assert.equal(t.cards.length, 1);
  assert.equal(t.cards[0]!.title, "Call (415) 555-2368?");
  assert.deepEqual(phone.calls, ['phone_callbridge_lookup {"contact":"415-555-2368"}']);
  // A name still needs the phone.
  const t2 = turn(ASK);
  const r2 = await runner.exec(t2, "call_and_talk", ARGS);
  assert.equal(r2.ok, false);
  assert.match(r2.result.text, /contacts access/);
  assert.equal(t2.cards.length, 0);
});

test("call_and_talk: while off, the error says exactly what to turn on (and not to call another way)", async () => {
  const { runner } = setup({ enabled: false, via: "gvweb", noPhone: true });
  const t = turn("call 415-555-2368 and say hello");
  const r = await runner.exec(t, "call_and_talk", { contact: "415-555-2368", goal: "say hello" });
  assert.equal(r.ok, false);
  assert.match(r.result.text, /Settings → Calls for me/);
  assert.match(r.result.text, /Don't place the call another way/);
  assert.equal(t.cards.length, 0);
});

// ───────────── no goal ─────────────

test("call_and_talk: just a number, no goal → an open conversation with whoever answers (no own-number special case)", async () => {
  const { runner } = setup({ via: "gvweb", noPhone: true });
  const t = turn("Call 4155552671.");
  const r = await runner.exec(t, "call_and_talk", { contact: "4155552671", goal: "open conversation" });
  assert.equal(t.cards.length, 1, r.result.text);
  assert.equal(t.cards[0]!.title, "Call (415) 555-2671?");
  assert.match(t.cards[0]!.detail, /have a friendly conversation for Casey/);
  assert.match(t.cards[0]!.detail, /hangs up once they've wrapped up/);
});

test("callVoiceProblem: the real reason the voice can't carry a call, and a floor on this month's characters", () => {
  const voice = (g: { configured: boolean; chars?: number; error?: string }, engines = true) =>
    ({
      googleStatus: () => ({ configured: g.configured, month: "2026-11", chars: g.chars ?? 0, cap: 950_000, ...(g.error ? { error: g.error } : {}) }),
      callEngines: () => (engines ? { vadModel: "x", transcribe: async () => "", synth: async () => null } : null),
    }) as unknown as VoiceService;
  assert.match(callVoiceProblem(null, 3)!, /voice isn't running/);
  assert.match(callVoiceProblem(voice({ configured: false }), 3)!, /No Google voice key is saved.*Settings → Voice → Google voice/);
  const cap = "This month's free Google voice allowance is used up (Argus stops at 950,000 of 1,000,000 characters). It starts again on the 1st.";
  assert.match(callVoiceProblem(voice({ configured: true, chars: 950_000, error: cap }), 3)!, /allowance is used up/);
  // A 3-minute call may need 2,700 characters (floored at 3,000): 2,000 left is too few.
  assert.equal(callCharsNeeded(3), 3_000);
  assert.equal(callCharsNeeded(10), 9_000);
  assert.match(callVoiceProblem(voice({ configured: true, chars: 948_000 }), 3)!, /Only 2,000 characters .* left.*may need 3,000/);
  assert.equal(callVoiceProblem(voice({ configured: true, chars: 940_000 }), 3), null);
  assert.match(callVoiceProblem(voice({ configured: true, chars: 945_000 }), 10)!, /Only 5,000 .*may need 9,000/);
  assert.match(callVoiceProblem(voice({ configured: true, error: "Google Text-to-Speech answered 403: API key not valid." }), 3)!, /API key not valid/);
  assert.match(callVoiceProblem(voice({ configured: true }, false), 3)!, /speech recognition models/);
  for (const v of [voice({ configured: false }), voice({ configured: true, chars: 950_000, error: cap })])
    assert.doesNotMatch(callVoiceProblem(v, 3)!, /voice models aren't installed/);
});

test("call_and_talk: with no voice key, the tool says so instead of 'voice models aren't installed'", async () => {
  for (const via of ["phone", "gvweb"] as const) {
    const { runner } = setup({ via, voiceService: { googleStatus: () => ({ configured: false, month: "2026-11", chars: 0, cap: 950_000 }), callEngines: () => null } as unknown as VoiceService });
    const t = turn(ASK);
    const r = await runner.exec(t, "call_and_talk", ARGS);
    assert.equal(r.ok, false);
    assert.match(r.result.text, /No Google voice key is saved/);
    assert.equal(t.cards.length, 0);
  }
});
