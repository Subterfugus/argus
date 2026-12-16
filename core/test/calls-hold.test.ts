/**
 * Phone menus, keypad tones and hold queues on calls Argus places: synthetic audio and a simulated call
 * (menu → key → hold → a person picks up). No phone is dialled and nothing is played on the PC.
 */
import "./virtual-time.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseReply, SentenceStream, type CallBrain } from "../src/calls/brain.ts";
import { detectDtmf, dtmfTones, keysAllowed } from "../src/calls/dtmf.ts";
import { classifyOnHold, classifyWindow, HoldAudio, looksLikeHold, looksLikeMenu, parseMenu, sameRecording } from "../src/calls/hold.ts";
import { CallSession } from "../src/calls/session.ts";
import { createLogger } from "../src/util/log.ts";
import { speechLike } from "./aec-sim.ts";
import { holdMusic } from "./hold-audio.ts";
import { FakeSpeech, fakeVoice, SimCall, sleep } from "./calls-sim.ts";

const toFloat = (x: Int16Array) => Float32Array.from(x, (v) => v / 32768);
const toInt16 = (x: Float32Array) => Int16Array.from(x, (v) => Math.max(-32768, Math.min(32767, Math.round(v * 32768))));

test("DTMF: generated keys are detected back, at the call rate and after resampling-free 16 kHz", () => {
  for (const sr of [24000, 16000]) assert.equal(detectDtmf(toFloat(dtmfTones("1209*#", sr)), sr), "1209*#");
  // Repeated keys need their gap; noise and speech don't produce keys.
  assert.equal(detectDtmf(toFloat(dtmfTones("11", 16000)), 16000), "11");
  assert.equal(detectDtmf(speechLike(2, 16000, 3), 16000), "");
  assert.equal(detectDtmf(holdMusic(2), 16000), "");
});

test("DTMF: menu choices are free, long numbers only when they're in the goal", () => {
  assert.deepEqual(keysAllowed("2", "ask about my bill"), { ok: true });
  assert.deepEqual(keysAllowed("0#", "ask about my bill"), { ok: true });
  assert.equal(keysAllowed("123456", "ask about my bill").ok, false, "never a made-up number");
  assert.deepEqual(keysAllowed("123456#", "ask about order 123-456"), { ok: true });
  assert.equal(keysAllowed("12a", "x").ok, false);
  assert.equal(keysAllowed("1".repeat(30), "1".repeat(30)).ok, false);
});

test("phone menus: options are read off the prompt", () => {
  const m = "Thank you for calling Example Bank. For billing, press 2. To speak to an agent, press zero. Press 3 for lost cards.";
  assert.ok(looksLikeMenu(m));
  assert.deepEqual(parseMenu(m), [
    { key: "2", label: "billing" },
    { key: "0", label: "To speak to an agent" },
    { key: "3", label: "lost cards" },
  ]);
  assert.equal(looksLikeMenu("Sure, I can pick up the milk."), false);
});

test("hold: recordings vs. a person picking up", () => {
  const before = ["Your call is important to us. Please stay on the line."];
  assert.ok(looksLikeHold(before[0]!));
  assert.equal(classifyOnHold("Your call is very important to us, please stay on the line", before), "recording");
  assert.ok(sameRecording("your call is important to us please stay on the line", before[0]!));
  assert.equal(classifyOnHold("All of our agents are busy assisting other customers.", before), "recording");
  assert.equal(classifyOnHold("Did you know you can also manage your account online?", before), "recording");
  assert.equal(classifyOnHold("Hi, this is Sam, how can I help you?", before), "human");
  assert.equal(classifyOnHold("Hello, Example Bank.", before), "human");
  assert.equal(classifyOnHold("ooh baby baby", before), "unclear", "song lyrics don't count");
});

test("hold audio: music, speech and silence from the sound alone", () => {
  assert.equal(classifyWindow(holdMusic(2)).sound, "music");
  assert.equal(classifyWindow(speechLike(2, 16000, 5)).sound, "speech");
  assert.equal(classifyWindow(new Float32Array(32000).map(() => (Math.random() - 0.5) * 0.001)).sound, "silence");
  const h = new HoldAudio();
  h.push(toInt16(holdMusic(8)));
  assert.equal(h.mostly(), "music");
});

test("parseReply / SentenceStream: KEYS and HOLD lines are acted on, never spoken", () => {
  assert.deepEqual(parseReply("KEYS: 2"), { say: "", end: false, keys: "2" });
  assert.deepEqual(parseReply("KEYS: 1, 2, 3 #"), { say: "", end: false, keys: "123#" });
  assert.deepEqual(parseReply("HOLD: waiting"), { say: "", end: false, hold: true });
  const st = new SentenceStream();
  const out = [...st.push("Sure thing.\nKE"), ...st.push("YS: 2"), ...st.finish()];
  assert.deepEqual(out, ["Sure thing."]);
});

const FAST = { ringTimeoutMs: 4000, silencePromptMs: 3000, statusPollMs: 150, idleGraceMs: 300, hangupDelayMs: 50, brainTimeoutMs: 4000, menuSilenceMs: 700, menuWaitMs: 200 };

function bankBrain(turns: string[]): CallBrain {
  return async (system, prompt, onDelta) => {
    turns.push(prompt);
    let text: string;
    if (system.startsWith("You summarise")) text = "Reached a person at the bank about the bill.";
    else if (/person just picked up/.test(prompt)) text = "Hi, it's Argus calling for Casey about a billing question.";
    else if (/automated phone menu/.test(prompt) && !/Pressed/.test(prompt)) text = "KEYS: 2";
    else if (/Sure/.test(prompt.split("\n").filter((l) => l.startsWith("Them: ")).at(-1) ?? "")) text = "Thanks, bye!\nEND: Reached billing.";
    else text = "HOLD: waiting";
    for (let i = 0; i < text.length; i += 5) {
      onDelta(text.slice(i, i + 5));
      await sleep(2);
    }
    return text;
  };
}

async function bankCall(o: { outOfBand: boolean; maxHoldMs?: number; human?: boolean }) {
  const speech = new FakeSpeech();
  const spoken: string[] = [];
  const turns: string[] = [];
  const attention: string[] = [];
  const holdUpdates: (number | undefined)[] = [];
  const steps = [
    { when: "answer" as const, say: "Thank you for calling Example Bank. For billing, press 2. To speak to an agent, press 0." },
    { when: "answer" as const, delayMs: 1200, say: "Your call is important to us. Please stay on the line." },
    { when: "answer" as const, delayMs: 600, say: "Your call is important to us. Please stay on the line." },
    ...(o.human === false
      ? []
      : [
          { when: "answer" as const, delayMs: 600, say: "Hi, this is Sam, how can I help you?" },
          { when: "reply" as const, say: "Sure, I can look at that bill for you. Thanks for calling!" },
        ]),
  ];
  const sim = new SimCall({ steps, encode: (t) => speech.encode(t), answerAfterMs: 200, speed: 4 });
  const pressed: string[] = [];
  const played: Int16Array[] = [];
  if (o.outOfBand) (sim as unknown as { dtmf(k: string): Promise<boolean> }).dtmf = async (k) => (pressed.push(k), true);
  const play = sim.play.bind(sim);
  sim.play = (pcm, sr) => {
    played.push(pcm);
    play(pcm, sr);
  };
  const session = new CallSession({
    info: { callId: "c1", conversationId: "cv1", name: "Example Bank", number: "(312) 555-2368", goal: "ask about the bill" },
    brief: { assistantName: "Argus", userName: "Casey", calleeName: "Example Bank", goal: "ask about the bill", maxSeconds: 60 },
    audio: sim,
    line: sim,
    voice: fakeVoice(speech, spoken),
    brain: bankBrain(turns),
    log: createLogger("call-hold-test"),
    timings: { ...FAST, ...(o.maxHoldMs ? { maxHoldMs: o.maxHoldMs } : {}) },
    onAttention: (m) => attention.push(m),
    onUpdate: (i) => holdUpdates.push(i.onHoldSince),
  });
  const info = await session.run();
  return { info, spoken, turns, attention, pressed, played, holdUpdates, sim };
}

test("simulated call: menu → presses 2 → waits on hold without model turns → a person picks up", { timeout: 30_000 }, async () => {
  const r = await bankCall({ outOfBand: true });
  assert.deepEqual(r.pressed, ["2"], "the key went out of band");
  assert.equal(r.info.endReason, "done");
  assert.equal(r.attention.length, 1);
  assert.match(r.attention[0]!, /A person picked up for your call to Example Bank after 1 minute on hold/);
  assert.ok(r.holdUpdates.some((x) => typeof x === "number"), "the call showed it was on hold");
  // Model turns: the menu choice, the greeting after the hold, the goodbye (+ the summary). None during the hold.
  const calls = r.turns.filter((t) => !t.startsWith("Summarise") && !/You summarise/.test(t));
  assert.ok(calls.length <= 4, `turns: ${calls.length}`);
  assert.match(r.spoken.join(" "), /Hi, it's Argus calling for Casey about a billing question\./);
  assert.doesNotMatch(r.spoken.join(" "), /KEYS|HOLD/);
  const notes = r.info.lines.filter((l) => l.who === "note").map((l) => l.text);
  assert.ok(notes.includes("Pressed 2"));
  assert.ok(notes.some((n) => /On hold, waiting for a person/.test(n)));
  assert.ok(notes.some((n) => /A person picked up/.test(n)));
  // The repeated hold message is in the transcript once.
  assert.equal(r.info.lines.filter((l) => l.who === "them" && /important to us/.test(l.text)).length, 1);
});

test("simulated call: without out-of-band keys the tones are played into the call", { timeout: 30_000 }, async () => {
  const r = await bankCall({ outOfBand: false });
  const tones = r.played.map((p) => detectDtmf(toFloat(p), 24000)).filter(Boolean);
  assert.deepEqual(tones, ["2"]);
  assert.equal(r.info.endReason, "done");
});

test("simulated call: nobody picks up within the hold limit → hangs up, says so", { timeout: 30_000 }, async () => {
  const r = await bankCall({ outOfBand: true, human: false, maxHoldMs: 2500 });
  assert.equal(r.info.endReason, "hold-timeout");
  assert.equal(r.attention.length, 0);
  assert.equal(r.sim.hungUp, 1);
  assert.ok(r.info.lines.some((l) => l.who === "note" && /Nobody picked up after/.test(l.text)));
});

test("hold: a recorded 'thank you for calling, how may I help you' waits for a second line", () => {
  const before = ["Your call is important to us. Please stay on the line."];
  assert.equal(classifyOnHold("Thank you for calling Example Bank, how may I help you?", before), "unclear");
  assert.equal(classifyOnHold("Thank you for calling Example Bank, how may I help you?", [...before, "Thank you for calling Example Bank, how may I help you?"]), "recording", "the same greeting again is the recording");
  assert.equal(classifyOnHold("Thank you for calling Example Bank, my name is Dana, how may I help you?", before), "human");
  assert.equal(classifyOnHold("Thank you for holding, this is Sam, how can I help?", before), "human");
  assert.equal(classifyOnHold("Hello? Are you there?", before), "human");
  assert.equal(classifyOnHold("How can I help you today?", before), "human");
});
