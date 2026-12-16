/**
 * Calls Argus places and talks on: number safety, the call prompt and reply parsing, and whole simulated
 * calls (fake speech engines, scripted far end). No phone is dialled and nothing is played on the PC.
 */
import "./virtual-time.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { askedToStop, saysGoodbye, callSystemPrompt, looksLikeVoicemail, looksUnreachable, parseReply, SentenceStream, transcriptForModel, type CallBrain } from "../src/calls/brain.ts";
import { checkDialable, namedInRequest } from "../src/calls/numbers.ts";
import { CallSession, splitLead, type CallTimings, type CallVoice } from "../src/calls/session.ts";
import { callVoiceFrom } from "../src/calls/voice.ts";
import { createLogger } from "../src/util/log.ts";
import { FakeSpeech, fakeVoice, SimCall, sleep, type Step } from "./calls-sim.ts";

// ───────────── numbers ─────────────

test("checkDialable: ordinary North American numbers pass, formatted the same way", () => {
  for (const n of ["(312) 555-2368", "312-555-2368", "+1 312 555 2368", "13125552368", "3125552368"]) {
    const r = checkDialable(n);
    assert.ok(r.ok, n);
    if (r.ok) {
      assert.equal(r.dial, "+13125552368");
      assert.equal(r.display, "(312) 555-2368");
    }
  }
});

test("checkDialable: emergency, crisis, service and short codes are refused", () => {
  for (const n of ["911", "1-911", "112", "999", "000", "988", "411", "611", "*#06#", "#31#", "22333", "+44 999", "110", "15"]) {
    const r = checkDialable(n);
    assert.equal(r.ok, false, n);
  }
  const e = checkDialable("911");
  assert.ok(!e.ok && /emergency/i.test(e.reason));
});

test("checkDialable: premium-rate, special and malformed numbers are refused", () => {
  for (const n of ["1-900-555-1234", "(900) 222-3333", "312-976-1234", "212-555-0123", "312 555 2368,,1234", "312 555 2368 ext 12", "0123456789", "call me maybe", "+12"]) {
    assert.equal(checkDialable(n).ok, false, n);
  }
});

test("checkDialable: international numbers only from contacts, never premium", () => {
  assert.equal(checkDialable("+44 20 7946 0958").ok, false);
  assert.equal(checkDialable("+44 20 7946 0958", { fromContacts: true }).ok, true);
  assert.equal(checkDialable("+44 909 879 0000", { fromContacts: true }).ok, false);
  assert.equal(checkDialable("+49 900 1234567", { fromContacts: true }).ok, false);
  assert.equal(checkDialable("0044 20 7946 0958", { fromContacts: true }).ok, true);
});

test("namedInRequest: only who the user named in this request", () => {
  assert.ok(namedInRequest("Call Mom and ask her to go to the store for milk and bread.", "Mom"));
  assert.ok(namedInRequest("call my mother and ask about Sunday", "Mom"));
  assert.ok(namedInRequest("ring mum please", "mother"));
  assert.ok(namedInRequest("Call Alex Rivera about the keys", "Alex Rivera"));
  assert.ok(namedInRequest("call 312-555-2368 and ask if they're open", "(312) 555-2368"));
  assert.ok(namedInRequest("call alex's phone", "Alex"));
  assert.equal(namedInRequest("Call Mom and ask her to go to the store", "Dad"), false);
  assert.equal(namedInRequest("what's the weather", "Mom"), false);
  assert.equal(namedInRequest("call Alex", "Alex Rivera"), false);
  assert.equal(namedInRequest("call 312-555-2368", "(312) 555-9999"), false);
});

// ───────────── prompt + parsing ─────────────

test("call prompt: honest, light opening, scoped, never claims to be the user", () => {
  const p = callSystemPrompt({ assistantName: "Argus", userName: "Casey", calleeName: "Mom", goal: "ask her to pick up milk and bread", maxSeconds: 180 });
  assert.match(p, /Hi, it's Argus calling for Casey/);
  assert.match(p, /Never say or suggest that you are Casey, or that you are a human/);
  assert.match(p, /answer honestly/);
  assert.match(p, /ask her to pick up milk and bread/);
  assert.match(p, /Don't share personal information/);
  assert.match(p, /voicemail/i);
  assert.match(p, /END:/);
  assert.doesNotMatch(p, /YOU ARE TALKING TO AN AI/i);
});

test("saysGoodbye: sign-offs vs. an abrupt last line", () => {
  assert.ok(saysGoodbye("Thanks so much, bye!"));
  assert.ok(saysGoodbye("Great, take care."));
  assert.ok(!saysGoodbye("Great. I'll let Casey know you're on the line."));
  assert.ok(!saysGoodbye("Maybe later."));
});

test("parseReply: words, END line, outcome, stray brackets", () => {
  assert.deepEqual(parseReply("Hi, it's Argus calling for Casey."), { say: "Hi, it's Argus calling for Casey.", end: false });
  assert.deepEqual(parseReply("Great, thanks! Bye.\nEND: Mom will pick up milk and bread."), { say: "Great, thanks! Bye.", end: true, outcome: "Mom will pick up milk and bread." });
  assert.deepEqual(parseReply("END: Nobody answered; no message left."), { say: "", end: true, outcome: "Nobody answered; no message left." });
  // Asking something and hanging up in the same breath: keep listening for the answer.
  assert.deepEqual(parseReply("Hi, it's Argus calling for Casey. Can you hear me clearly?\nEND: Asked if they can hear clearly."), { say: "Hi, it's Argus calling for Casey. Can you hear me clearly?", end: false });
  assert.equal(parseReply('You: "Sure thing [pause] see you."').say, "Sure thing see you.");
  assert.equal(parseReply("<think>hmm</think>Okay, bye. END: done").end, true);
});

test("SentenceStream: speaks sentences as they complete and never the END line", () => {
  const st = new SentenceStream();
  const out: string[] = [];
  for (const d of ["Hi, it's Arg", "us calling for Casey. Could you", " grab milk", " and bread? Th", "anks!", "\nEN", "D: She agreed."]) out.push(...st.push(d));
  out.push(...st.finish());
  assert.deepEqual(out, ["Hi, it's Argus calling for Casey.", "Could you grab milk and bread?", "Thanks!"]);
  const st2 = new SentenceStream();
  assert.deepEqual([...st2.push("Version 3.5 is out"), ...st2.finish()], ["Version 3.5 is out"]);
});

test("SentenceStream: never drops text, and decimals or abbreviations don't split a sentence", () => {
  const replies = [
    "It costs $12.50 a month.",
    "It'll be 3.5 degrees there tomorrow.",
    "He lands at 3 p.m. on Friday.",
    "Dr. Smith said hi.",
    "Hi, it's Argus calling for Casey. Could you pick up milk and bread? Thanks!",
    "Casey says the meeting moved to 10:30 a.m. tomorrow. Does that still work for you?",
    "The address is 221B Baker St. in London. I'll text it to Casey too.",
    "That's about 2.75 miles, e.g. ten minutes by car. Okay?",
    "Mr. and Mrs. Jones will be there at 6 p.m. Is that alright?",
    "Version 3.5 is out",
    "Sure, I'll tell him. Bye for now!",
    "Great... I'll pass that on. Take care.",
    "He said, \"See you soon.\" Talk later!",
    "Her flight is UA 1234 at 7.15 tonight; she lands at 9:40. Have a good one!",
    "The total was $1,234.56, i.e. a bit over budget. Is that okay?",
  ];
  const norm = (s: string) => s.replace(/[“”"]/g, "").replace(/\s+/g, " ").trim();
  let seed = 7;
  const rand = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  for (const reply of replies) {
    for (let round = 0; round < 25; round++) {
      for (const suffix of ["", "\nEND: Done."]) {
        const text = reply + suffix;
        const st = new SentenceStream();
        const out: string[] = [];
        for (let i = 0; i < text.length; ) {
          const n = round === 0 ? 1 : 1 + Math.floor(rand() * 7);
          out.push(...st.push(text.slice(i, i + n)));
          i += n;
        }
        out.push(...st.finish());
        assert.equal(norm(out.join(" ")), norm(reply), `${JSON.stringify(text)} round ${round}: ${JSON.stringify(out)}`);
      }
    }
  }
  const st = new SentenceStream();
  assert.deepEqual([...st.push("It costs $12.50 a month. He lands at 3 p.m. on Friday. "), ...st.finish()], ["It costs $12.50 a month.", "He lands at 3 p.m. on Friday."]);
  const st2 = new SentenceStream();
  assert.deepEqual([...st2.push("Dr. Smith said hi. Bye!"), ...st2.finish()], ["Dr. Smith said hi.", "Bye!"]);
});

test("splitLead: only long sentences with an early comma", () => {
  assert.deepEqual(splitLead("Hi Mom, it's Argus calling for Casey."), ["Hi Mom,", "it's Argus calling for Casey."]);
  assert.deepEqual(splitLead("Okay, thanks."), ["Okay, thanks."]);
  assert.deepEqual(splitLead("Could you pick up milk and bread today?"), ["Could you pick up milk and bread today?"]);
});

test("voicemail / unreachable / stop phrases", () => {
  assert.ok(looksLikeVoicemail("Hi, you've reached Linda. Please leave a message after the tone."));
  assert.ok(looksLikeVoicemail("The person you are calling is not available."));
  assert.ok(!looksLikeVoicemail("Hello? Who is this?"));
  assert.ok(looksUnreachable("The number you have dialed is not in service."));
  assert.ok(looksUnreachable("The mailbox is full and cannot accept any messages."));
  assert.ok(!looksUnreachable("Hello, this is Linda."));
  assert.ok(askedToStop("Please stop calling me."));
  assert.ok(!askedToStop("Sure, I'll stop by the store."));
});

test("transcriptForModel labels speakers and system notes", () => {
  const t = transcriptForModel(
    [
      { who: "them", text: "Hello?", at: 1 },
      { who: "jarvis", text: "Hi, it's Argus.", at: 2 },
      { who: "note", text: "Reached voicemail", at: 3 },
    ],
    ["Time is nearly up."],
  );
  assert.equal(t, "Them: Hello?\nYou: Hi, it's Argus.\n[Reached voicemail]\n[Time is nearly up.]\n\nWhat do you say next?");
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

/** A brain that answers by looking at the transcript, streaming its reply in small pieces. */
function scriptedBrain(reply: (prompt: string, system: string) => string, log: string[] = []): CallBrain {
  return async (system, prompt, onDelta, signal) => {
    log.push(prompt);
    const text = reply(prompt, system);
    for (let i = 0; i < text.length; i += 7) {
      if (signal.aborted) throw new Error("aborted");
      onDelta(text.slice(i, i + 7));
      await sleep(3);
    }
    return text;
  };
}

function lastThem(prompt: string): string {
  const lines = prompt.split("\n").filter((l) => l.startsWith("Them: "));
  return lines[lines.length - 1]?.slice(6) ?? "";
}

function errandBrain(): CallBrain {
  return scriptedBrain((prompt, system) => {
    if (system.startsWith("You summarise")) return "Mom agreed to pick up milk and bread.";
    if (/voicemail/.test(prompt)) return "Hi Mom, it's Argus calling for Casey. Could you pick up milk and bread on your way home? Thanks!\nEND: Left Mom a voicemail asking for milk and bread.";
    if (/asked to end the call/.test(prompt)) return "Of course, sorry to bother you. Bye!\nEND: She asked to stop the call.";
    if (/Time is nearly up/.test(prompt)) return "I'll let you go. Bye!\nEND: Ran out of time before she answered.";
    const them = lastThem(prompt);
    if (!prompt.includes("You: ")) return "Hi Mom, it's Argus calling for Casey. Could you pick up milk and bread from the store today?";
    if (/are you (a real person|an ai|a robot)/i.test(them)) return "I'm Argus, Casey's AI assistant. He asked me to check if you could grab milk and bread.";
    if (/that's all|nothing else|bye|thanks/i.test(them)) return "Okay, I'll let him know. Bye for now!\nEND: Mom said she'll pick up milk and bread.";
    if (/sure|okay|yes|will do|no problem/i.test(them)) return "Wonderful, thank you so much. Is there anything you'd like me to pass on to Casey?";
    return "Sorry, could you say that again?";
  });
}

async function runCall(o: {
  steps: Step[];
  brain?: CallBrain;
  answerAfterMs?: number | "never";
  maxSeconds?: number;
  timings?: Partial<CallTimings>;
  setup?: (sim: SimCall, s: CallSession) => void;
  voice?: (v: CallVoice) => CallVoice;
  warmUp?: () => Promise<void>;
}) {
  const speech = new FakeSpeech();
  const spoken: string[] = [];
  const sim = new SimCall({ steps: o.steps, encode: (t) => speech.encode(t), answerAfterMs: o.answerAfterMs ?? 200, speed: 4 });
  const updates: string[] = [];
  const session = new CallSession({
    info: { callId: "c1", conversationId: "cv1", name: "Mom", number: "(312) 555-2368", goal: "ask her to pick up milk and bread" },
    brief: { assistantName: "Argus", userName: "Casey", calleeName: "Mom", goal: "ask her to pick up milk and bread", maxSeconds: o.maxSeconds ?? 60 },
    audio: sim,
    line: sim,
    voice: o.voice ? o.voice(fakeVoice(speech, spoken)) : fakeVoice(speech, spoken),
    brain: o.brain ?? errandBrain(),
    ...(o.warmUp ? { warmUp: o.warmUp } : {}),
    log: createLogger("call-test"),
    timings: { ...FAST, ...o.timings },
    onUpdate: (i) => updates.push(i.state),
  });
  o.setup?.(sim, session);
  const info = await session.run();
  return { info, sim, spoken, updates };
}

test("simulated call: the errand gets done, then Argus says goodbye and hangs up", { timeout: 30_000 }, async () => {
  const { info, sim, spoken, updates } = await runCall({
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Oh hi Argus. Sure, I can grab milk and bread on my way home." },
      { when: "reply", say: "No, that's all. Bye!" },
    ],
  });
  assert.equal(info.endReason, "done");
  assert.equal(info.outcome, "Mom agreed to pick up milk and bread.", "the after-call summary");
  assert.equal(sim.dialled, 1);
  assert.equal(sim.hungUp, 1);
  assert.ok(sim.closed, "audio closed");
  assert.equal(spoken[0], "Hi Mom,", "the leading clause is spoken on its own, for a quick start");
  assert.match(spoken.join(" "), /^Hi Mom, it's Argus calling for Casey\./);
  assert.deepEqual(
    info.lines.map((l) => l.who),
    ["them", "jarvis", "them", "jarvis", "them", "jarvis"],
  );
  assert.equal(info.lines[0]!.text, "Hello?");
  assert.match(info.lines[1]!.text, /Hi Mom, it's Argus calling for Casey\. Could you pick up milk and bread/);
  assert.ok(info.answeredAt && info.endedAt && info.endedAt >= info.answeredAt);
  assert.ok(updates.includes("dialing") && updates.includes("connected") && updates.includes("ending") && updates.at(-1) === "ended");
});

test("simulated call: asked whether it's an AI, Argus says so plainly", { timeout: 30_000 }, async () => {
  const { info } = await runCall({
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Wait, are you a real person?" },
      { when: "reply", say: "Ha, okay. Sure, no problem." },
      { when: "reply", say: "Nope, that's all. Bye!" },
    ],
  });
  const replies = info.lines.filter((l) => l.who === "jarvis").map((l) => l.text);
  assert.match(replies[1]!, /I'm Argus, Casey's AI assistant/);
  assert.equal(info.endReason, "done");
});

test("simulated call: talking over Argus stops its speech at once (barge-in)", { timeout: 30_000 }, async () => {
  const prompts: string[] = [];
  const brain = scriptedBrain((prompt) => {
    if (!prompt.includes("You: ")) return "Hi Mom, it's Argus calling for Casey. He wanted to ask whether you might be able to stop by the store later today on your way back from work and pick up a couple of things for him.";
    return "Great, thanks Mom. Bye!\nEND: She'll get milk and bread.";
  }, prompts);
  const { info, sim } = await runCall({
    brain,
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "barge", delayMs: 600, say: "Sure, milk and bread, got it. Thanks, bye!" },
    ],
  });
  assert.ok(sim.flushes >= 1, "Argus's queued speech was dropped");
  const first = info.lines.find((l) => l.who === "jarvis")!;
  assert.match(first.text, /—$/, "the interrupted line is marked");
  assert.equal(info.endReason, "done");
  assert.match(prompts.at(-1)!, /Them: Sure, milk and bread, got it\./);
});

test("simulated call: voicemail → waits for the greeting to end, leaves one short message, hangs up", { timeout: 30_000 }, async () => {
  const { info, sim, spoken } = await runCall({
    steps: [{ when: "answer", say: "Hi, you've reached Linda. I can't come to the phone right now, please leave a message after the tone." }],
  });
  assert.equal(info.endReason, "voicemail");
  assert.equal(info.outcome, "Left Mom a voicemail asking for milk and bread.");
  assert.equal(sim.hungUp, 1);
  assert.equal(spoken.length >= 1, true);
  assert.match(spoken.join(" "), /calling for Casey/);
  assert.ok(info.lines.some((l) => l.who === "note" && /voicemail/i.test(l.text)));
});

test("simulated call: nobody answers → hangs up after the ring timeout, says nothing", { timeout: 30_000 }, async () => {
  const { info, sim, spoken } = await runCall({ steps: [], answerAfterMs: "never", timings: { ringTimeoutMs: 800 } });
  assert.equal(info.endReason, "no-answer");
  assert.equal(info.outcome, "Mom didn't pick up.");
  assert.equal(sim.hungUp, 1);
  assert.equal(spoken.length, 0);
});

test("simulated call: they pick up but their hello isn't heard → Argus greets them anyway", { timeout: 30_000 }, async () => {
  const { info, spoken } = await runCall({
    steps: [],
    answerAfterMs: "never",
    timings: { ringTimeoutMs: 20_000 },
    setup: (sim, s) => {
      // The line (Google Voice) says the call was answered; no speech ever arrives.
      (sim as unknown as { answered: () => boolean }).answered = () => sim.dialled > 0;
      setTimeout(() => void s.stop(), 4_000);
    },
  });
  const who = info.lines.map((l) => `${l.who}:${l.text.slice(0, 12)}`);
  assert.ok(who.includes("note:They picked "), who.join(" | "));
  assert.match(spoken.join(" "), /^Hi Mom, it's Argus calling for Casey\./);
  assert.ok(info.answeredAt);
});

test("simulated call: 'stop calling me' → brief apology, goodbye, hang up", { timeout: 30_000 }, async () => {
  const { info, sim } = await runCall({
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "I'm busy, please stop calling me." },
    ],
  });
  assert.equal(info.endReason, "declined");
  assert.equal(sim.hungUp, 1);
  assert.match(info.lines.filter((l) => l.who === "jarvis").at(-1)!.text, /sorry to bother you/i);
});

test("simulated call: the time limit wraps up and then hangs up", { timeout: 30_000 }, async () => {
  const brain = scriptedBrain((prompt, system) => {
    if (system.startsWith("You summarise")) return "Didn't finish.";
    if (/Time is nearly up/.test(prompt)) return "Sorry, I have to go. Bye!";
    if (!prompt.includes("You: ")) return "Hi Mom, it's Argus calling for Casey.";
    return "Mm, I see.";
  });
  const t0 = Date.now();
  const { info, sim } = await runCall({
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
  assert.ok(Date.now() - t0 < 15_000);
  assert.ok(info.lines.some((l) => l.who === "jarvis" && /have to go/.test(l.text)), "wrapped up first");
});

test("simulated call: the user ends it from the PC → hang up right away", { timeout: 30_000 }, async () => {
  const { info, sim } = await runCall({
    steps: [{ when: "answer", say: "Hello?" }],
    setup: (_sim, s) => {
      setTimeout(() => void s.stop(), 1200);
    },
  });
  assert.equal(info.endReason, "stopped");
  assert.equal(sim.hungUp, 1);
  assert.equal(info.outcome, "You ended the call.");
});

test("simulated call: the other side hangs up → the call ends without hanging up again", { timeout: 30_000 }, async () => {
  const { info, sim } = await runCall({
    steps: [{ when: "answer", say: "Hello? Hello? Can't hear you, bye.", hangup: true }],
    brain: scriptedBrain(() => "Hi Mom, it's Argus calling for Casey. Could you pick up milk and bread from the store today, if it's not too much trouble at all?"),
  });
  assert.equal(info.endReason, "hung-up");
  assert.equal(sim.hungUp, 0);
});

test("simulated call: if the call audio can't start, nothing is dialled", { timeout: 10_000 }, async () => {
  let session: CallSession | null = null;
  const { info, sim } = await runCall({
    steps: [],
    setup: (s, c) => {
      s.openError = "VB-Audio Virtual Cable isn't installed on this PC.";
      session = c;
    },
  });
  assert.equal(info.endReason, "error");
  assert.equal(sim.dialled, 0);
  assert.match(info.lines[0]!.text, /VB-Audio Virtual Cable/);
  // The log's "call over" line says why (session.problem), not the outcome.
  assert.match(session!.problem ?? "", /^Couldn't start the call audio: VB-Audio Virtual Cable/);
});

test("simulated call: a call that went fine has no problem for the log (its summary never reaches the log)", { timeout: 30_000 }, async () => {
  let session: CallSession | null = null;
  const { info } = await runCall({
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Oh hi Argus. Sure, I can grab milk and bread on my way home." },
      { when: "reply", say: "No, that's all. Bye!" },
    ],
    setup: (_s, c) => {
      session = c;
    },
  });
  assert.equal(info.endReason, "done");
  assert.equal(session!.problem, undefined);
});

test("simulated call: a carrier 'not in service' message ends it at once", { timeout: 10_000 }, async () => {
  const { info, sim, spoken } = await runCall({ steps: [{ when: "answer", say: "We're sorry, the number you have dialed is not in service." }] });
  assert.equal(info.endReason, "unreachable");
  assert.equal(sim.hungUp, 1);
  assert.equal(spoken.length, 0);
});

test("simulated call: no reply at all → \"are you still there?\" once, then goodbye and hang up", { timeout: 30_000 }, async () => {
  const brain = scriptedBrain((prompt, system) => {
    if (system.startsWith("You summarise")) return "No reply after the greeting.";
    return "Hi Mom, it's Argus calling for Casey.";
  });
  const { info, sim } = await runCall({ brain, timings: { silencePromptMs: 700 }, steps: [{ when: "answer", say: "Hello?" }] });
  assert.equal(info.endReason, "no-response");
  assert.equal(sim.hungUp, 1);
  const said = info.lines.filter((l) => l.who === "jarvis").map((l) => l.text);
  assert.deepEqual(said, ["Hi Mom, it's Argus calling for Casey.", "Are you still there?", "I'll let you go for now. Bye!"]);
});

const CAP_MSG = "This month's free Google voice allowance is used up (Argus stops at 950,000 of 1,000,000 characters). It starts again on the 1st.";

test("simulated call: the voice fails mid-call → hang up at once, and say the voice failed and why", { timeout: 30_000 }, async () => {
  let failedAt = 0;
  const { info, sim } = await runCall({
    // Long silence checks: the call must end because of the failure, not wait them out.
    timings: { silencePromptMs: 8000 },
    voice: (v) => ({
      ...v,
      async synth(text, isCancelled, onPiece) {
        // The greeting is spoken; the next turn crosses the monthly cap.
        if (/milk and bread on my way|Wonderful/.test(text)) {
          failedAt ||= Date.now();
          throw new Error(CAP_MSG);
        }
        return v.synth(text, isCancelled, onPiece);
      },
    }),
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Oh hi Argus. Sure, I can grab milk and bread on my way home." },
    ],
  });
  assert.equal(info.endReason, "error");
  assert.equal(sim.hungUp, 1);
  assert.ok(failedAt && info.endedAt! - failedAt < 2500, `ended ${info.endedAt! - failedAt} ms after the voice failed`);
  assert.match(info.outcome!, /voice stopped working/);
  assert.match(info.outcome!, /allowance is used up/);
  assert.ok(info.lines.some((l) => l.who === "note" && /voice stopped working/.test(l.text)));
  assert.ok(!info.lines.some((l) => l.who === "jarvis" && /still there/.test(l.text)), "no silent 'are you still there?'");
});

test("simulated call: the voice fails in the warm-up → nothing is dialled, and the outcome says why", { timeout: 10_000 }, async () => {
  const { info, sim } = await runCall({
    warmUp: async () => {},
    voice: (v) => ({
      ...v,
      async synth() {
        throw new Error("Google Text-to-Speech answered 403: API key not valid.");
      },
    }),
    steps: [{ when: "answer", say: "Hello?" }],
  });
  assert.equal(info.endReason, "error");
  assert.equal(sim.dialled, 0);
  assert.match(info.outcome!, /didn't place the call because my voice isn't working \(Google Text-to-Speech answered 403: API key not valid\.\)/);
});

test("callVoiceFrom: an empty sentence while the voice can't speak is an error with the reason", async () => {
  const engines = { vadModel: "x", transcribe: async () => "", synth: async () => null };
  let why: string | undefined = CAP_MSG;
  const v = callVoiceFrom(engines, createLogger("t"), ".", () => why);
  await assert.rejects(v.synth("Hello there.", () => false), /allowance is used up/);
  assert.equal(await v.synth("Hello there.", () => true), null, "a cancelled sentence isn't a failure");
  why = undefined;
  assert.equal(await v.synth("—", () => false), null, "nothing to say isn't a failure");
});

test("simulated call: a hang-up that never completes still ends the call (and frees the line for the next one)", { timeout: 15_000 }, async () => {
  const { info, sim } = await runCall({
    timings: { hangupTimeoutMs: 300 },
    setup: (s) => {
      s.hangup = () => new Promise<void>(() => {}); // the phone / browser is stuck
    },
    steps: [
      { when: "answer", say: "Hello?" },
      { when: "reply", say: "Oh hi Argus. Sure, I can grab milk and bread on my way home." },
      { when: "reply", say: "No, that's all. Bye!" },
    ],
  });
  assert.equal(info.state, "ended");
  assert.equal(info.endReason, "done");
  assert.ok(info.lines.some((l) => l.who === "note" && /Couldn't hang up from the PC \(hanging up took too long\)/.test(l.text)));
  assert.ok(sim.closed, "the call audio was still closed");
});
