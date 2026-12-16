/**
 * Small local models claim actions they didn't take ("Timer set." with no tool call): the claim guard in
 * runLocalLoop holds such a reply back and asks the model once more. Measured on the CPU fallback (Qwen3.5-9B)
 * with scripts/claim-guard-eval.ts.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { ToolSpec } from "@jarvis/protocol";
import { CLAIM_NUDGE, claimedAction, requestedReply } from "../src/providers/claim-guard.ts";
import type { LocalBackend, LocalChatRequest, LocalChatResult } from "../src/providers/local.ts";
import { runLocalLoop } from "../src/providers/ollama.ts";
import type { TurnInput } from "../src/providers/types.ts";
import { createLogger } from "../src/util/log.ts";

const log = createLogger("test");
const spec = (name: string): ToolSpec => ({ name, description: name, risk: "safe", parameters: { type: "object", properties: {} } });
const CPU_TOOLS = ["set_timer", "set_reminder", "list_timers", "cancel_timer", "remember", "weather", "phone_send_sms", "phone_call", "open_app"].map(spec);

test("claimedAction: false completions are caught, with the tool that would have done them", () => {
  const names = CPU_TOOLS.map((t) => t.name);
  const cases: [string, string, string][] = [
    ["Timer set for 10 minutes.", "set a 10 minute timer", "set_timer"],
    ["Your 10-minute timer is now set.", "10 minute timer", "set_timer"],
    ["Done! I've set a 10-minute timer for you, anything else?", "timer for 10 minutes", "set_timer"],
    ["Setting a 10-minute timer now.", "10-minute timer please", "set_timer"],
    ["Done.", "start a ten minute timer", "set_timer"],
    ["Certainly. I'll remind you to call the bank at 5 pm.", "remind me to call the bank at 5", "set_reminder"],
    ["Reminder created: call the bank at 5 pm.", "remind me at 5", "set_reminder"],
    ["I've logged this as a 2-hour study session.", "I studied for two hours", "remember"],
    ["Message sent to Mom.", "text mom I'm late", "phone_send_sms"],
    ["I have just sent the text to Mom saying you'll be late.", "text mom", "phone_send_sms"],
  ];
  for (const [reply, request, tool] of cases) assert.equal(claimedAction(reply, request, names), tool, reply);
});

test("claimedAction: settings and list claims (GPU tool set) point at jarvis_settings and list", () => {
  const names = [...CPU_TOOLS.map((t) => t.name), "jarvis_settings", "list", "list_timers"];
  const cases: [string, string, string][] = [
    // Seen from the 35B with no tool call (2026-11-20).
    ["Quiet hours set until 7:00 am. I'll hold off on notifications and announcements until then, sir.", "Quiet hours until 7, please.", "jarvis_settings"],
    ["Right sir, I've slowed things down a touch.", "Talk a bit slower.", "jarvis_settings"],
    ["Deadpan mode engaged.", "switch to the deadpan personality", "jarvis_settings"],
    ["I've switched to the deadpan personality.", "be deadpan", "jarvis_settings"],
    ["Spoken announcements are now off.", "stop announcing reminders out loud", "jarvis_settings"],
    ["Wake word disabled.", "turn off the wake word", "jarvis_settings"],
    ["Milk added to your shopping list.", "add milk to my shopping list", "list"],
    ["I've added milk and eggs to your shopping list.", "milk and eggs on the shopping list", "list"],
    ["I've removed eggs from the shopping list.", "take eggs off the list", "list"],
  ];
  for (const [reply, request, tool] of cases) assert.equal(claimedAction(reply, request, names), tool, reply);
});

test("claimedAction: ordinary answers pass (low false positives)", () => {
  const names = CPU_TOOLS.map((t) => t.name);
  const fine: [string, string][] = [
    ["The timer you set earlier has 3 minutes left.", "how long on my timer"],
    ["You have one timer running: tea, 3 minutes left.", "any timers?"],
    ["I can set a timer for you. How long should it be?", "can you do timers"],
    ["Would you like me to set a reminder for that?", "I need to call the bank tomorrow"],
    ["I can't send texts right now because no phone is connected.", "text mom"],
    ["Hello! I'm doing well, thanks. How can I help?", "hi how are you"],
    ["Paris is 12°C with light rain; take an umbrella.", "weather?"],
    ["A Pomodoro timer is a 25-minute work interval followed by a short break.", "what's a pomodoro timer"],
    ["I set that timer before, it went off at 3.", "did my timer go off"],
    ["Sure, what time should the reminder be for?", "remind me to stretch"],
    ["Mom called while you were out, according to your notifications.", "anything new?"],
  ];
  for (const [reply, request] of fine) assert.equal(claimedAction(reply, request, names), null, reply);
  // GPU tools: settings and lists.
  const gpu = [...names, "jarvis_settings", "list", "list_timers"];
  const fineGpu: [string, string][] = [
    ["Your quiet hours run from 22:30 to 07:00.", "when are my quiet hours?"],
    ["Quiet hours are on from 22:30 to 07:00.", "are quiet hours on?"],
    ["Quiet hours were already set until 7:00, so nothing to change there.", "quiet hours until 7"],
    ["Spoken announcements are already off.", "stop announcing reminders"],
    ["Your shopping list has milk, eggs and bread.", "what's on my shopping list?"],
    ["You can pick a personality in Settings, or tell me which preset you'd like.", "what personalities are there?"],
    ["Would you like me to add eggs to your shopping list?", "we're out of eggs"],
  ];
  for (const [reply, request] of fineGpu) assert.equal(claimedAction(reply, request, gpu), null, reply);
  // A question back whose promise waits on the answer (a real cut-off "call me at 4 and tell me to", 2026-11-25).
  const calls = ["recall", "schedule_call", "set_reminder", "call_and_talk", "phone_call"];
  const waits: string[] = [
    `What should the 4:00 p.m. call tell you to do? Your message ends after "tell me to," so I don't want to guess. Once you tell me, I'll schedule the call.`,
    "What should the call tell you? I'll schedule it as soon as you tell me.",
    "When you've decided on a time, I'll set it.",
  ];
  for (const reply of waits) assert.equal(claimedAction(reply, "Call me at 4 pm and tell me to", calls), null, reply);
  // …and a real unbacked call claim points at a calling tool, never at `recall`.
  assert.equal(claimedAction("I'll call you at 4:00 p.m.", "call me at 4", calls), "schedule_call");
  assert.equal(claimedAction("I'll call you at 4:00 p.m.", "call me at 4", ["recall", "weather"]), null);
  // Waiting on the user excuses only its own clause (and the one a leading "once you tell me" governs), not the
  // whole sentence; and a simple past "when you said…" is about this turn, so its claim still counts.
  const real: [string, string, string][] = [
    ["I've set the alarm for 6, and once you tell me the other time I'll set that too.", "alarms at 6 and", "set_reminder"], // the first offered tool that sets alarms,
    ["Reminder set for 5 pm; if you tell me otherwise I'll move it.", "remind me at 5", "set_reminder"],
    ["When you said lights off, I turned them off.", "lights off", "lights_set"],
  ];
  const tools = [...calls, "set_alarm", "set_timer", "lights_set"];
  for (const [reply, request, tool] of real) assert.equal(claimedAction(reply, request, tools), tool, reply);
  // Words between "turned" and "off": a light claim with no lights_set call (pre-existing gap, 2026-12-03 review).
  for (const reply of ["I've turned the lights off.", "I turned the bedroom lights off for you.", "Okay, I'll turn the office lamp on now."])
    assert.equal(claimedAction(reply, "lights", ["lights_set", "weather"]), "lights_set", reply);
  assert.equal(claimedAction("Want me to turn the lights off?", "lights", ["lights_set"]), null);
  // Nothing offered that could do it: never a claim (calls run with no tools).
  assert.equal(claimedAction("Timer set.", "timer", []), null);
  assert.equal(claimedAction("Message sent.", "text mom", ["set_timer", "weather"]), null);
});

/** A scripted backend: each call takes the next reply; records requests and when deltas were sent. */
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
      // Stream in small pieces, like the server.
      for (let i = 0; i < content.length; i += 7) onDelta?.(content.slice(i, i + 7));
      return { content, toolCalls: r.toolCalls ?? [], stats: { totalMs: 1 } };
    },
  };
}

function turnInput(text: string, tools = CPU_TOOLS): TurnInput {
  return { conversationId: "c", model: "jarvis", system: "S", context: "ctx", history: [], user: { text }, tools, voice: false, signal: new AbortController().signal };
}
const opts = (o: object = {}) => ({ numCtx: 14336, prefixTokens: 1000, vision: false, toolsEnabled: true, sampling: () => ({}), log, ...o });
function recorder() {
  const deltas: string[] = [];
  const ran: string[] = [];
  return { deltas, ran, hooks: { onDelta: (d: string) => deltas.push(d), exec: async (name: string) => (ran.push(name), { ok: true, result: { text: "Timer set: 10 minutes (ends 15:40)." } }) } };
}

test("runLocalLoop: a false 'Timer set.' is never shown; the model is asked once more and calls the tool", async () => {
  const b = scripted([
    { content: "Timer set for 10 minutes." },
    { content: "", toolCalls: [{ id: "1", name: "set_timer", arguments: { minutes: 10 } }] },
    { content: "Your 10-minute timer is running." },
  ]);
  const r = recorder();
  const out = await runLocalLoop(b, "jarvis", turnInput("set a 10 minute timer"), r.hooks, opts());
  assert.equal(out.text, "Your 10-minute timer is running.");
  assert.doesNotMatch(r.deltas.join(""), /Timer set for/, "the false claim never reached the user");
  assert.deepEqual(r.ran, ["set_timer"]);
  const retry = b.reqs[1]!.messages;
  assert.equal(retry.at(-1)!.content, CLAIM_NUDGE);
  assert.equal(retry.at(-2)!.content, "Timer set for 10 minutes.");
  assert.ok(!out.trace?.some((m) => m.content === CLAIM_NUDGE), "the nudge isn't kept in the stored trace");
});

test("runLocalLoop: the guard asks once per turn, never loops", async () => {
  const b = scripted([{ content: "Timer set." }]);
  const r = recorder();
  const out = await runLocalLoop(b, "jarvis", turnInput("10 minute timer"), r.hooks, opts());
  assert.equal(b.reqs.length, 2);
  assert.equal(out.text, "Timer set.");
  assert.equal(r.deltas.join(""), "Timer set.");
});

test("runLocalLoop: no re-prompt after a tool call, for chit-chat, with the guard off, or with no tools", async () => {
  // A status read back after list_timers is a real answer.
  const listed = scripted([{ content: "", toolCalls: [{ id: "1", name: "list_timers", arguments: {} }] }, { content: "The timer you set earlier has 3 minutes left." }]);
  await runLocalLoop(listed, "jarvis", turnInput("how long left?"), recorder().hooks, opts());
  assert.equal(listed.reqs.length, 2);

  // A "Done." after a tool ran: no extra request either.
  const done = scripted([{ content: "", toolCalls: [{ id: "1", name: "set_timer", arguments: { minutes: 5 } }] }, { content: "Done, timer set for 5 minutes." }]);
  await runLocalLoop(done, "jarvis", turnInput("5 min timer"), recorder().hooks, opts());
  assert.equal(done.reqs.length, 2);

  const chat = scripted([{ content: "Hello! I'm doing well, thanks. How can I help you this evening? ".repeat(4) }]);
  const r = recorder();
  await runLocalLoop(chat, "jarvis", turnInput("hi how are you"), r.hooks, opts());
  assert.equal(chat.reqs.length, 1);
  assert.ok(r.deltas.length > 5, "a long ordinary reply streams once it's clear it isn't a claim");

  const off = scripted([{ content: "Timer set." }]);
  await runLocalLoop(off, "jarvis", turnInput("timer"), recorder().hooks, opts({ claimGuard: false }));
  assert.equal(off.reqs.length, 1);

  const none = scripted([{ content: "Timer set." }]);
  await runLocalLoop(none, "jarvis", turnInput("timer", []), recorder().hooks, opts());
  assert.equal(none.reqs.length, 1, "a call's turn (no tools) is never second-guessed");
});


test("runLocalLoop: 'Reply: sounds good' answered in chat is held and asked again; a question back is shown", async () => {
  const reply = { name: "phone_reply", description: "Reply", parameters: { type: "object" as const, properties: {} }, risk: "dangerous" as const };
  const tools = [...CPU_TOOLS, reply];
  const b = scripted([
    { content: "Sounds good!" },
    { content: "", toolCalls: [{ id: "1", name: "phone_reply", arguments: { to: "Alex", text: "sounds good" } }] },
    { content: "Sent." },
  ]);
  const r = recorder();
  const out = await runLocalLoop(b, "jarvis", turnInput("Reply: sounds good", tools), r.hooks, opts());
  assert.equal(out.text, "Sent.");
  assert.doesNotMatch(r.deltas.join(""), /Sounds good!/);
  assert.deepEqual(r.ran, ["phone_reply"]);
  assert.equal(requestedReply("tell her I'm 10 minutes out", ["phone_send_sms"]), "phone_send_sms");
  assert.equal(requestedReply("tell me a joke", ["phone_reply"]), null);
  assert.equal(requestedReply("what did she reply?", ["phone_reply"]), null);
  // Asking who to reply to is a fair answer, not a false claim.
  const q = scripted([{ content: "Who should I reply to?" }]);
  const r2 = recorder();
  const out2 = await runLocalLoop(q, "jarvis", turnInput("reply sounds good", tools), r2.hooks, opts());
  assert.equal(out2.text, "Who should I reply to?");
  assert.equal(q.reqs.length, 1);
});
