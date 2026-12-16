/**
 * Turn-taking on a call, the finer points: a "mm-hmm" over Argus's voice pauses it instead of dropping the reply,
 * a slow brain gets a "one moment", a voice that fails mid-call apologises before hanging up, the user can steer a
 * running call, and a wake-up call doesn't end on a sleepy "okay". Simulated calls only: nothing is dialled or played.
 */
import "./virtual-time.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { ownerCallPrompt, type CallBrain, type CallBrief } from "../src/calls/brain.ts";
import { CallSession, isBackchannel, type CallTimings, type CallVoice } from "../src/calls/session.ts";
import { createLogger } from "../src/util/log.ts";
import { FakeSpeech, fakeVoice, SimCall, sleep, type Step } from "./calls-sim.ts";

const FAST: Partial<CallTimings> = {
  ringTimeoutMs: 4000,
  silencePromptMs: 3000,
  statusPollMs: 150,
  idleGraceMs: 300,
  hangupDelayMs: 50,
  brainTimeoutMs: 4000,
  voicemailMaxMs: 8000,
};

function scriptedBrain(reply: (prompt: string, system: string) => string | Promise<string>, log: string[] = []): CallBrain {
  return async (system, prompt, onDelta, signal) => {
    log.push(prompt);
    const text = await reply(prompt, system);
    for (let i = 0; i < text.length; i += 7) {
      if (signal.aborted) throw new Error("aborted");
      onDelta(text.slice(i, i + 7));
      await sleep(3);
    }
    return text;
  };
}

const lastThem = (prompt: string) => prompt.split("\n").filter((l) => l.startsWith("Them: ")).at(-1)?.slice(6) ?? "";

async function runCall(o: {
  steps: Step[];
  brain: CallBrain;
  brief?: Partial<CallBrief>;
  timings?: Partial<CallTimings>;
  setup?: (sim: SimCall, s: CallSession) => void;
  voice?: (v: CallVoice) => CallVoice;
  warmUp?: () => Promise<void>;
}) {
  const speech = new FakeSpeech();
  const spoken: string[] = [];
  const sim = new SimCall({ steps: o.steps, encode: (t) => speech.encode(t), answerAfterMs: 200, speed: 4 });
  const session = new CallSession({
    info: { callId: "c1", conversationId: "cv1", name: "Mom", number: "(312) 555-2368", goal: "ask her to pick up milk and bread" },
    brief: { assistantName: "Argus", userName: "Casey", calleeName: "Mom", goal: "ask her to pick up milk and bread", maxSeconds: 60, ...o.brief },
    audio: sim,
    line: sim,
    voice: o.voice ? o.voice(fakeVoice(speech, spoken)) : fakeVoice(speech, spoken),
    brain: o.brain,
    ...(o.warmUp ? { warmUp: o.warmUp } : {}),
    log: createLogger("call-test"),
    timings: { ...FAST, ...o.timings },
  });
  o.setup?.(sim, session);
  const info = await session.run();
  return { info, sim, spoken };
}

test("isBackchannel: listening sounds, not turns", () => {
  for (const t of ["Mm-hmm.", "mhm", "Uh-huh.", "Yeah.", "Yeah, yeah.", "Right.", "Okay.", "I see.", "Got it."]) assert.ok(isBackchannel(t), t);
  for (const t of ["Wait, what?", "Yeah, but not today.", "Sorry, who is this?", "Okay?", "Stop."]) assert.ok(!isBackchannel(t), t);
});

test("simulated call: a 'mm-hmm' over Argus pauses it, then Argus carries on (nothing dropped)", { timeout: 30_000 }, async () => {
  const greeting = "Hi Mom, it's Argus calling for Casey. He wanted to ask whether you might be able to stop by the store later today on your way back from work and pick up a couple of things for him.";
  const prompts: string[] = [];
  const brain = scriptedBrain((prompt) => {
    if (!prompt.includes("You: ")) return greeting;
    return "Great, thanks Mom. Bye!\nEND: She'll get milk and bread.";
  }, prompts);
  const { info, sim } = await runCall({
    brain,
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "barge", delayMs: 400, say: "Mm-hmm." },
      { when: "reply", say: "Sure, I'll get them. Thanks, bye!" },
    ],
  });
  assert.ok(sim.flushes >= 1, "the audio was paused");
  const first = info.lines.find((l) => l.who === "jarvis")!;
  assert.doesNotMatch(first.text, /—$/, "not marked as interrupted");
  assert.match(first.text, /pick up a couple of things for him\./, "the whole reply was said");
  assert.ok(!info.lines.some((l) => l.who === "them" && /mm-hmm/i.test(l.text)), "the backchannel isn't a turn");
  // After the pause, Argus's audio played again (the sentence it was in, from the start).
  const after = sim.heard.filter((h) => h.ms > 0);
  assert.ok(after.length >= 3, `played again after the pause (${after.length} pieces)`);
  assert.equal(info.endReason, "done");
  assert.match(prompts.at(-1)!, /Them: Sure, I'll get them/);
});

test("simulated call: real words over Argus still interrupt it", { timeout: 30_000 }, async () => {
  const brain = scriptedBrain((prompt) => {
    if (!prompt.includes("You: ")) return "Hi Mom, it's Argus calling for Casey. He wanted to ask whether you might be able to stop by the store later today on your way back from work and pick up a couple of things for him.";
    if (/Wait, who/.test(lastThem(prompt))) return "It's Argus, Casey's AI assistant. Could you pick up milk and bread?";
    return "Thanks Mom. Bye!\nEND: She'll get milk and bread.";
  });
  const { info } = await runCall({
    brain,
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "barge", delayMs: 400, say: "Wait, who is this?" },
      { when: "reply", say: "Oh okay. Sure, that's fine. Thanks, bye!" },
    ],
  });
  const first = info.lines.find((l) => l.who === "jarvis")!;
  assert.match(first.text, /—$/, "the interrupted line is marked");
  assert.ok(info.lines.some((l) => l.who === "them" && /Wait, who is this\?/.test(l.text)));
  assert.equal(info.endReason, "done");
});

test("simulated call: a slow brain says 'one moment' instead of leaving dead air", { timeout: 30_000 }, async () => {
  let turn = 0;
  const brain = scriptedBrain(async (prompt, system) => {
    if (system.startsWith("You summarise")) return "Mom will get milk and bread.";
    if (!prompt.includes("You: ")) return "Hi Mom, it's Argus calling for Casey. Could you pick up milk and bread today?";
    turn++;
    if (turn === 1) {
      await sleep(900);
      return "Wonderful, thank you. Anything you'd like me to pass on to Casey?";
    }
    return "Okay, I'll tell him. Bye for now!\nEND: Mom will get milk and bread.";
  });
  const { info, spoken } = await runCall({
    brain,
    timings: { fillerMs: 400 },
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Sure, I can do that." },
      { when: "reply", say: "No, that's all. Bye!" },
    ],
  });
  assert.ok(spoken.includes("One moment."), spoken.join(" | "));
  const second = info.lines.filter((l) => l.who === "jarvis")[1]!;
  assert.match(second.text, /^One moment\. Wonderful, thank you\./);
  assert.ok(!info.lines.filter((l) => l.who === "jarvis")[0]!.text.startsWith("One moment"), "never before the greeting");
  assert.equal(info.endReason, "done");
});

test("simulated call: the voice failing mid-call plays the ready-made apology, then hangs up", { timeout: 30_000 }, async () => {
  const brain = scriptedBrain((prompt, system) => {
    if (system.startsWith("You summarise")) return "The call broke off.";
    if (!prompt.includes("You: ")) return "Hi Mom, it's Argus calling for Casey.";
    return "Wonderful, could you pick up milk and bread?";
  });
  const { info, sim, spoken } = await runCall({
    brain,
    warmUp: async () => {},
    voice: (v) => ({
      ...v,
      synth: async (text, cancelled, onPiece) => {
        if (/Wonderful/.test(text)) throw new Error("Google Text-to-Speech didn't answer within 8 seconds.");
        return v.synth(text, cancelled, onPiece);
      },
    }),
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Oh hi, what's up?" },
    ],
  });
  assert.equal(info.endReason, "error");
  assert.ok(spoken.some((s) => /technical problem/.test(s)), "the apology was made during the warm-up");
  const said = info.lines.filter((l) => l.who === "jarvis").map((l) => l.text);
  assert.match(said.at(-1)!, /^Sorry, I'm having a technical problem on my end, so I have to hang up\. I'll let Casey know\./);
  assert.equal(sim.hungUp, 1);
  assert.match(info.outcome!, /voice stopped working/);
});

test("simulated call: a note from the user steers the call ('also ask about Sunday')", { timeout: 30_000 }, async () => {
  const prompts: string[] = [];
  const brain = scriptedBrain((prompt, system) => {
    if (system.startsWith("You summarise")) return "Mom will get milk and bread, and she's free Sunday.";
    if (!prompt.includes("You: ")) return "Hi Mom, it's Argus calling for Casey. Could you pick up milk and bread today?";
    if (/Bring it up now/.test(prompt)) return "Oh, and Casey also wanted to ask if you're free on Sunday.";
    if (/Sunday works/.test(lastThem(prompt))) return "Lovely, I'll tell him. Bye for now!\nEND: Mom will get milk and bread and is free Sunday.";
    return "Wonderful, thank you.";
  }, prompts);
  let steered: boolean | undefined;
  const { info, spoken, sim } = await runCall({
    brain,
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Sure, I can do that." },
      { when: "reply", delayMs: 1500, say: "Yes, Sunday works. That's all, bye!" },
    ],
    setup: (sim, s) => {
      const t = setInterval(() => {
        const mine = s.info.lines.filter((l) => l.who === "jarvis").length;
        if (mine >= 2 && !sim.jarvisTalking()) {
          clearInterval(t);
          steered = s.steer("also ask about Sunday");
        }
      }, 50);
    },
  });
  void sim;
  assert.equal(steered, true);
  assert.ok(info.lines.some((l) => l.who === "note" && l.text === "From Casey: also ask about Sunday"));
  assert.ok(spoken.some((x) => /free on Sunday/.test(x)), spoken.join(" | "));
  assert.ok(prompts.some((p) => p.includes("[From Casey: also ask about Sunday]")));
  assert.equal(info.endReason, "done");
});

test("simulated wake-up call: a sleepy 'okay' doesn't end it; 'I'm up' does", { timeout: 30_000 }, async () => {
  const prompts: string[] = [];
  const brain = scriptedBrain((prompt, system) => {
    if (system.startsWith("You summarise")) return "You picked up and said you were up.";
    if (!prompt.includes("You: ")) return "Morning, Casey, it's Argus with your wake-up call. It's six thirty.";
    if (/I'm up/.test(lastThem(prompt))) return "Great, have a good day!\nEND: You said you were up.";
    if (/Don't end the call yet/.test(prompt)) return "Are you really up?";
    return "Great, have a good day!\nEND: You said okay.";
  }, prompts);
  const brief: Partial<CallBrief> = {
    calleeName: "Casey",
    goal: "wake me up",
    owner: { kind: "wake", purpose: "wake me up", now: "Tuesday 24 November, 06:30", hour: 6, snoozesLeft: 2 },
  };
  const { info } = await runCall({
    brain,
    brief,
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Okay." },
      { when: "reply", say: "Yeah, I'm up." },
    ],
  });
  assert.equal(info.endReason, "done");
  const them = info.lines.filter((l) => l.who === "them").map((l) => l.text);
  assert.deepEqual(them, ["Hello?", "Okay.", "Yeah, I'm up."]);
  assert.ok(info.lines.some((l) => l.who === "jarvis" && /really up/.test(l.text)));
});

test("briefing and check-in calls ask 'Is that you?' before anything private", () => {
  const base: CallBrief = { assistantName: "Argus", userName: "Casey", calleeName: "Casey", goal: "x", maxSeconds: 60 };
  for (const kind of ["briefing", "checkin"] as const) {
    const p = ownerCallPrompt({ ...base, owner: { kind, purpose: "brief me", now: "Tuesday", hour: 7, snoozesLeft: 1, context: "Dentist at 3." } });
    assert.match(p, /Is that you, Casey\?/);
    assert.match(p, /before you say anything from the notes below/);
  }
  const wake = ownerCallPrompt({ ...base, owner: { kind: "wake", purpose: "wake me up", now: "Tuesday", hour: 6, snoozesLeft: 1 } });
  assert.doesNotMatch(wake, /Is that you/);
});
