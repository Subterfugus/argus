/**
 * When a call may end, and turn-taking: the rules that stop Argus hanging up on its own greeting (live
 * 1.5.0 calls, 2026-11-20: "say hi" → greeting + END → "Bye for now!" → hung up before the person spoke) or
 * answering half a sentence ("Can you tell him that"). Simulated calls only: nothing is dialled or played.
 */
import "./virtual-time.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { acknowledges, askedToStop, callSystemPrompt, dismisses, isOpenGoal, looksUnfinished, saysAwake, summaryPrompt, wrapsUp, type CallBrain, type CallBrief } from "../src/calls/brain.ts";
import { quoteLines } from "../src/calls/manager.ts";
import { CallSession, type CallTimings } from "../src/calls/session.ts";
import { createLogger } from "../src/util/log.ts";
import { FakeSpeech, fakeVoice, SimCall, sleep, type Step } from "./calls-sim.ts";

// ───────────── pieces ─────────────

test("isOpenGoal: no errand vs. an errand", () => {
  for (const g of ["say hi", "Say hello", "say hi and have a brief friendly chat with whoever answers", "Say hello and ask how they're doing, then have a brief conversation", "open conversation", ""])
    assert.ok(isOpenGoal(g), g);
  for (const g of ["ask her to pick up milk and bread", "ask if they're open today", "tell him dinner is at 7", "remind me to call the dentist"]) assert.ok(!isOpenGoal(g), g);
});

test("wrapsUp / acknowledges: their own closing words", () => {
  for (const t of ["Okay, bye!", "Thanks, talk soon.", "Nope, that's all.", "Alright, I gotta go.", "Thank you so much.", "See ya."]) assert.ok(wrapsUp(t), t);
  for (const t of ["Okay, good.", "Denver is going to be really cold tonight.", "Thanks for calling, what did he want?", "I'm good, how are you?", "Sure."]) assert.ok(!wrapsUp(t), t);
  for (const t of ["Sure, I can grab milk and bread on my way home.", "Okay, will do.", "Yes, we're open until nine tonight."]) assert.ok(acknowledges(t), t);
  for (const t of ["Can I ask who this is?", "Denver is going to be really cold tonight."]) assert.ok(!acknowledges(t), t);
});

test("dismisses: waving a call off closes it, a new ask doesn't", () => {
  for (const t of ["Oh nothing, it's good, never mind.", "Never mind.", "Forget it.", "No need, I'm fine.", "Don't worry about it, really."]) assert.ok(dismisses(t), t);
  for (const t of ["Never mind that, can you lock my PC instead", "Nothing is working on my laptop today and I need help", "Is it fine?", "Never mind, actually, what's on tomorrow", "It's good that you called because I need the weather"])
    assert.ok(!dismisses(t), t);
  assert.ok(acknowledges("Oh nothing, it's good, never mind."));
});

test("looksUnfinished: half a sentence waits for the rest", () => {
  for (const t of ["Can you tell him that", "I was going to", "So, um,", "Tell Casey that the", "Well I think..."]) assert.ok(looksUnfinished(t), t);
  for (const t of ["Hello?", "Denver is going to be really cold tonight.", "Yes.", "Okay, bye!", "Hi"]) assert.ok(!looksUnfinished(t), t);
});

test("prompts: never end on the first turn; whoever answers is a third party; summaries keep who-told-whom straight", () => {
  const base: CallBrief = { assistantName: "Argus", userName: "Casey", calleeName: "(415) 555-2671", goal: "say hi", maxSeconds: 180, openEnded: true };
  const p = callSystemPrompt(base);
  assert.match(p, /Never end the call on your first turn/);
  assert.match(p, /Is now a good time\?/);
  assert.match(p, /Whoever answers is \(415\) 555-2671, not Casey/);
  assert.match(p, /asked me to tell you: …/);
  assert.doesNotMatch(p, /themself|they ARE Casey/);
  const sum = summaryPrompt(base);
  assert.match(sum, /asked me to tell you: …".*Never say you were told or informed/s);
  assert.match(sum, /Casey was not on the call/);
});

test("quoteLines: one blockquote, a hard line break per turn, no empty quote lines", () => {
  const q = quoteLines("(They picked up)\nArgus: Hi.\n\n(415) 555-2671: Okay, good.");
  assert.equal(q, "> (They picked up)\\\n> Argus: Hi.\\\n> (415) 555-2671: Okay, good.");
  assert.doesNotMatch(q, /^>\s*$/m);
});

// ───────────── simulated calls ─────────────

const FAST: Partial<CallTimings> = {
  ringTimeoutMs: 4000,
  silencePromptMs: 3000,
  statusPollMs: 150,
  idleGraceMs: 300,
  hangupDelayMs: 50,
  brainTimeoutMs: 4000,
  voicemailMaxMs: 8000,
};

type Reply = (prompt: string, system: string) => string;

/** Streams a scripted reply; `delayMs` before the first words (a slow model). */
function brainOf(reply: Reply, o: { prompts?: string[]; systems?: string[]; delayMs?: number } = {}): CallBrain {
  return async (system, prompt, onDelta, signal) => {
    o.prompts?.push(prompt);
    o.systems?.push(system);
    const text = reply(prompt, system);
    if (o.delayMs && !system.startsWith("You summarise")) await sleep(o.delayMs);
    for (let i = 0; i < text.length; i += 7) {
      if (signal.aborted) throw new Error("aborted");
      onDelta(text.slice(i, i + 7));
      await sleep(3);
    }
    return text;
  };
}

const lastThem = (prompt: string) => prompt.split("\n").filter((l) => l.startsWith("Them: ")).at(-1)?.slice(6) ?? "";
const jarvisTurns = (prompt: string) => prompt.split("\n").filter((l) => l.startsWith("You: ")).length;

async function runCall(o: { steps: Step[]; brain: CallBrain; brief?: Partial<CallBrief>; timings?: Partial<CallTimings>; maxSeconds?: number }) {
  const speech = new FakeSpeech();
  const spoken: string[] = [];
  const sim = new SimCall({ steps: o.steps, encode: (t) => speech.encode(t), answerAfterMs: 200, speed: 4 });
  const brief: CallBrief = { assistantName: "Argus", userName: "Casey", calleeName: "(415) 555-2671", goal: "say hi", maxSeconds: o.maxSeconds ?? 60, openEnded: true, ...o.brief };
  const session = new CallSession({
    info: { callId: "c1", conversationId: "cv1", name: brief.calleeName, number: "(415) 555-2671", goal: brief.goal },
    brief,
    audio: sim,
    line: sim,
    voice: fakeVoice(speech, spoken),
    brain: o.brain,
    log: createLogger("call-endrules-test"),
    timings: { ...FAST, ...o.timings },
  });
  const info = await session.run();
  const said = info.lines.filter((l) => l.who === "jarvis").map((l) => l.text);
  const heard = info.lines.filter((l) => l.who === "them").map((l) => l.text);
  return { info, sim, spoken, said, heard };
}

/** The live failure: the model greets and writes END on its very first turn. */
const GREET_AND_END = "Hi, it's Argus calling for Casey. Just wanted to say hi and see how you're doing.\nEND: Said hi for Casey.";

test("simulated call: END on the opening turn is ignored — Argus keeps listening, then ends after THEIR goodbye", { timeout: 30_000 }, async () => {
  const brain = brainOf((prompt, system) => {
    if (system.startsWith("You summarise")) return "They're doing great and said bye.";
    const n = jarvisTurns(prompt);
    if (n === 0) return GREET_AND_END;
    if (/bye/i.test(lastThem(prompt))) return "Take care, bye!\nEND: Chatted; they're doing great.";
    // Tries to end again before they've wrapped up (they asked a question).
    return "He's doing well, thanks for asking! Bye for now!\nEND: Said hi.";
  });
  const { info, sim, said, heard } = await runCall({
    brain,
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Oh hey, I'm doing great. How's Casey doing?" },
      { when: "reply", say: "Good to hear. Okay, bye!" },
    ],
  });
  assert.equal(info.endReason, "done");
  assert.equal(sim.hungUp, 1);
  assert.equal(said[0], "Hi, it's Argus calling for Casey. Just wanted to say hi and see how you're doing.", "no 'Bye for now!' tacked onto the greeting");
  assert.equal(said[1], "He's doing well, thanks for asking!", "the early goodbye was held back and dropped");
  assert.match(said[2]!, /bye/i);
  assert.equal(heard.length, 3, heard.join(" | "));
  assert.equal(info.outcome, "They're doing great and said bye.");
});

test("simulated call: END before they've said anything since Argus spoke is ignored; a silent line → 'still there?' → goodbye", { timeout: 30_000 }, async () => {
  const brain = brainOf((_prompt, system) => (system.startsWith("You summarise") ? "No answer after hello." : GREET_AND_END));
  const t0 = Date.now();
  const { info, sim, said } = await runCall({ brain, timings: { silencePromptMs: 700 }, steps: [{ when: "answer", say: "Hello?" }] });
  assert.equal(info.endReason, "no-response");
  assert.equal(sim.hungUp, 1);
  assert.deepEqual(said, ["Hi, it's Argus calling for Casey. Just wanted to say hi and see how you're doing.", "Are you still there?", "I'll let you go for now. Bye!"]);
  assert.ok(Date.now() - t0 < 15_000);
});

test("simulated call: a reply that is only an unearned goodbye is re-asked, not spoken", { timeout: 30_000 }, async () => {
  const prompts: string[] = [];
  const brain = brainOf(
    (prompt, system) => {
      if (system.startsWith("You summarise")) return "Talked.";
      if (jarvisTurns(prompt) === 0) return "Hi, it's Argus calling for Casey. Is now a good time?";
      if (/bye/i.test(lastThem(prompt))) return "Bye!\nEND: Talked.";
      if (/Don't end the call yet/.test(prompt)) return "Oh nice, what are you up to today?";
      return "Bye for now!\nEND: Said hi.";
    },
    { prompts },
  );
  const { info, said } = await runCall({
    brain,
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Sure, I've got a minute." },
      { when: "reply", say: "Just errands. Okay, bye." },
    ],
  });
  assert.equal(info.endReason, "done");
  assert.deepEqual(said.slice(0, 2), ["Hi, it's Argus calling for Casey. Is now a good time?", "Oh nice, what are you up to today?"]);
  assert.ok(prompts.some((p) => /Don't end the call yet/.test(p)));
});

test("simulated call: half a sentence waits for the rest; the relay is one turn and the call ends only after their goodbye", { timeout: 30_000 }, async () => {
  const prompts: string[] = [];
  const systems: string[] = [];
  const brain = brainOf(
    (prompt, system) => {
      if (system.startsWith("You summarise")) return "(415) 555-2671 asked me to tell you: Denver is going to be really cold tonight.";
      const them = lastThem(prompt);
      if (jarvisTurns(prompt) === 0) return "Hi, it's Argus calling for Casey. Casey asked me to give you a call. Is now a good time?";
      if (them === "Can you tell him that") return "I certainly will.";
      if (/bye/i.test(them)) return "You too, bye!\nEND: They asked me to tell you it'll be cold tonight.";
      if (/Denver/.test(them)) return "Got it, I'll tell Casey it'll be cold tonight. Thanks for the heads up, bye!\nEND: Cold tonight.";
      return "Sorry?";
    },
    { prompts, systems },
  );
  const { info, said, heard } = await runCall({
    brain,
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Can you tell him that" },
      // A pause mid-sentence (1 s of audio), then the rest.
      { when: "answer", delayMs: 250, say: "Denver is going to be really cold tonight." },
      { when: "reply", say: "Okay, thanks, bye." },
    ],
  });
  assert.ok(!said.includes("I certainly will."), `answered half a sentence: ${said.join(" | ")}`);
  assert.equal(heard[1], "Can you tell him that Denver is going to be really cold tonight.", "one turn, merged");
  assert.equal(said[1], "Got it, I'll tell Casey it'll be cold tonight.", "the unearned goodbye was dropped");
  assert.match(said[2]!, /bye/i);
  assert.equal(info.endReason, "done");
  assert.equal(info.outcome, "(415) 555-2671 asked me to tell you: Denver is going to be really cold tonight.");
  assert.match(systems.at(-1)!, /asked me to tell you/, "the summary prompt keeps the direction");
});

test("simulated call: they keep talking while Argus is still thinking → that reply is dropped and the whole turn answered", { timeout: 30_000 }, async () => {
  const prompts: string[] = [];
  const brain = brainOf(
    (prompt, system) => {
      if (system.startsWith("You summarise")) return "Talked.";
      if (jarvisTurns(prompt) === 0) return "Hi, it's Argus calling for Casey. Is now a good time?";
      const them = lastThem(prompt);
      if (/bye/i.test(them)) return "Bye!\nEND: Talked.";
      if (/cold/.test(them)) return "Thanks, I'll pass that on to Casey.";
      return "Oh, what is it?";
    },
    { prompts, delayMs: 700 },
  );
  const { said, heard, info } = await runCall({
    brain,
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Yes. I have a message for him." },
      { when: "answer", delayMs: 250, say: "It's going to be really cold tonight in Denver." },
      { when: "reply", say: "Great, bye." },
    ],
  });
  assert.ok(!said.includes("Oh, what is it?"), said.join(" | "));
  assert.equal(heard[1], "Yes. I have a message for him. It's going to be really cold tonight in Denver.");
  assert.equal(said[1], "Thanks, I'll pass that on to Casey.");
  assert.equal(info.endReason, "done");
});

test("simulated call: the user's own number, answered with 'this is Casey', is still just the person Argus called", { timeout: 30_000 }, async () => {
  const systems: string[] = [];
  const brain = brainOf(
    (prompt, system) => {
      if (system.startsWith("You summarise")) return "(415) 555-2671 said hi.";
      if (jarvisTurns(prompt) === 0) return "Hi, it's Argus calling for Casey. Casey asked me to give you a call. Is now a good time?\nEND: Said hi.";
      if (/bye/i.test(lastThem(prompt))) return "Bye!\nEND: Talked.";
      return "Nice to meet you. How's your day going?\nEND: Said hi.";
    },
    { systems },
  );
  const { info, said } = await runCall({
    brain,
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Hey, this is Casey." },
      { when: "reply", say: "Fine. Okay, bye." },
    ],
  });
  // Same prompt all call long: no switch to "talking with the user".
  assert.ok(systems.filter((x) => !x.startsWith("You summarise")).every((x) => x === systems[0]));
  assert.match(systems[0]!, /Whoever answers is \(415\) 555-2671, not Casey/);
  assert.deepEqual(said, ["Hi, it's Argus calling for Casey. Casey asked me to give you a call. Is now a good time?", "Nice to meet you. How's your day going?", "Bye!"]);
  assert.equal(info.endReason, "done");
});

test("simulated call: voicemail still ends (the opening-turn rule doesn't apply)", { timeout: 30_000 }, async () => {
  const brain = brainOf((prompt) =>
    /voicemail/.test(prompt) ? "Hi, it's Argus calling for Casey, just saying hi. Bye!\nEND: Left a short hello on voicemail." : "Hi, it's Argus calling for Casey.",
  );
  const { info, sim } = await runCall({ brain, steps: [{ when: "answer", say: "Hi, you've reached Linda. I can't come to the phone right now, please leave a message after the tone." }] });
  assert.equal(info.endReason, "voicemail");
  assert.equal(info.outcome, "Left a short hello on voicemail.");
  assert.equal(sim.hungUp, 1);
});

test("simulated call: the time limit ends it with a spoken goodbye even if the model ignores the wrap-up note", { timeout: 30_000 }, async () => {
  const brain = brainOf((prompt, system) => {
    if (system.startsWith("You summarise")) return "Ran out of time.";
    if (jarvisTurns(prompt) === 0) return "Hi, it's Argus calling for Casey. Is now a good time?";
    return "Mm, I see.";
  });
  const { info, sim, said } = await runCall({
    brain,
    maxSeconds: 4,
    timings: { wrapUpLeadMs: 1500, silencePromptMs: 20_000 },
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Let me tell you about my day at length." },
    ],
  });
  assert.equal(info.endReason, "time-limit");
  assert.equal(sim.hungUp, 1);
  assert.equal(said.at(-1), "Sorry, I have to go now. Bye for now!");
});

test("parseReply: a copied '<one sentence …>' END placeholder still ends but gives no outcome; wider sign-offs count as goodbye", async () => {
  const { parseReply, saysGoodbye } = await import("../src/calls/brain.ts");
  assert.deepEqual(parseReply('Did you relax after work?\nEND: <one sentence for Casey, written to them as "you", on what happened>'), { say: "Did you relax after work?", end: false });
  assert.deepEqual(parseReply("Okay, take care.\nEND: <one sentence>"), { say: "Okay, take care.", end: true });
  for (const t of ["Have a great rest of your evening.", "Have a safe evening.", "Have a safe drive home.", "Safe travels!"]) assert.ok(saysGoodbye(t), t);
});

// ───────────── errands: ask once for more, end on their goodbye (simulated-call eval, 2026-11-24) ─────────────

test("errand prompt: once the goal is done, ask once if there's anything to pass on; end only on goodbye, thanks or that's all", () => {
  const p = callSystemPrompt({ assistantName: "Argus", userName: "Casey", calleeName: "Mom", goal: "ask her to pick up milk and bread", maxSeconds: 180 });
  assert.match(p, /When the goal is done, ask once whether there's anything else they'd like you to pass on to Casey\./);
  assert.match(p, /end only when they say goodbye, thanks, or that's all/);
  assert.doesNotMatch(p, /the goal is done and they've acknowledged it/);
});

test("simulated errand: 'sure, I'll get them' doesn't end the call; the message they then give is heard; it ends on their goodbye", { timeout: 30_000 }, async () => {
  const brain = brainOf((prompt, system) => {
    if (system.startsWith("You summarise")) return "Mom will get milk and bread, and asked me to tell you dinner is at 7 now.";
    const them = lastThem(prompt);
    if (jarvisTurns(prompt) === 0) return "Hi Mom, it's Argus calling for Casey. Could you pick up milk and bread on your way home?";
    if (/bye|that's all/i.test(them)) return "I'll tell him. Bye!\nEND: Milk and bread; dinner at 7.";
    if (/dinner/i.test(them)) return "Got it, dinner at 7. I'll let Casey know.";
    // What Haiku and Opus did: hang up on the first okay.
    return "Great, thanks Mom. Bye!\nEND: She'll get milk and bread.";
  });
  const { info, said, heard } = await runCall({
    brain,
    brief: { calleeName: "Mom", goal: "ask her to pick up milk and bread", openEnded: false },
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Oh sure, I'll get milk and bread." },
      { when: "reply", say: "Oh, and tell him dinner moved to 7." },
      { when: "reply", say: "That's all. Bye, Argus!" },
    ],
  });
  assert.equal(info.endReason, "done");
  assert.ok(heard.some((h) => /dinner moved to 7/.test(h)), heard.join(" | "));
  assert.ok(said.some((s) => /dinner at 7/.test(s)), said.join(" | "));
  assert.match(said.at(-1)!, /Bye/);
});

test("self-talk: the model's notes to itself are never spoken", async () => {
  const { isSelfTalk, parseReply, SentenceStream } = await import("../src/calls/brain.ts");
  // Opus once said this out loud on a simulated call.
  const leak = "I don't know, so say I'll ask Casey to get back to her. Don't commit. Don't end since asking?";
  for (const s of ["I don't know, so say I'll ask Casey to get back to her.", "Don't commit.", "Don't end since asking?", "Add it to the END line.", "The callee wants a reply."]) assert.ok(isSelfTalk(s), s);
  for (const s of ["Don't end up late tonight!", "I can't commit to that for Casey, but I'll ask him.", "Say hi to Dad for me.", "I'll let him know.", "Is there anything else you'd like me to pass on?"]) assert.ok(!isSelfTalk(s), s);
  assert.equal(parseReply(`Good question. ${leak}`).say, "Good question.");
  const st = new SentenceStream();
  const out = [...st.push("Good question. I don't know, so say I'll ask"), ...st.push(" Casey to get back to her. I'll check with him."), ...st.finish()];
  assert.deepEqual(out, ["Good question.", "I'll check with him."]);
});

test("askedToStop: a plain request ends the call; 'don't hang up' and 'not interested' don't", () => {
  for (const t of ["Please stop calling me.", "Just hang up.", "You can hang up now.", "Take me off your list.", "Leave me alone!", "Don't call here again.", "Go away."]) assert.ok(askedToStop(t), t);
  for (const t of [
    "Please don't hang up, I'm transferring you.",
    "Don't hang up, I'll be right back.",
    "Before you hang up, tell him I said hi.",
    "No need to hang up, he's coming.",
    "Wait, don't go away.",
    "I'm not interested in the blue one, but the red one's fine.",
    "Not interested.",
    "Sure, I'll stop by the store.",
  ])
    assert.ok(!askedToStop(t), t);
});

test("wrapsUp: a later sentence that carries on isn't a wrap-up", () => {
  const table: [string, boolean][] = [
    ["Okay, later today I'll tell him.", false],
    ["Thanks, and can you also tell him…", false],
    ["Thanks, and can you also tell him to bring chairs.", false],
    ["Thank you. Oh, and one more thing, ask him about Sunday.", false],
    ["Thanks, but what time is he coming?", false],
    ["Thanks, wait, actually tell him six.", false],
    ["Later!", true],
    ["Okay, see you later.", true],
    ["Thanks, I'll let him know. Bye!", true],
    ["Thank you so much.", true],
    ["Okay, bye!", true],
    ["That's all, thanks.", true],
    ["Cheers, have a good one.", true],
  ];
  for (const [t, want] of table) assert.equal(wrapsUp(t), want, t);
});

test("saysAwake: a wake-up call needs 'I'm up' or a goodbye", () => {
  for (const t of ["I'm up.", "Yeah, I'm awake.", "I am up now", "Okay okay, getting up now.", "I'm already up, thanks.", "Thanks, bye."]) assert.ok(saysAwake(t), t);
  for (const t of ["Okay.", "Mm.", "Yeah.", "I'm not up yet.", "Five more minutes.", "Thanks."]) assert.ok(!saysAwake(t), t);
});
