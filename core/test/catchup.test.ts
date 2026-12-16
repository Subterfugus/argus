/**
 * "What did I miss?" (src/knowledge/catchup*.ts): the generic digest of a thread, reading the phone's
 * thread JSON (and the older text answer), and the catch_up tool with a stand-in phone. Fictional people only.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { digestThread, formatDigest, parsePhoneMessages, type ThreadMessage } from "../src/knowledge/catchup.ts";
import { catchUpTool, readPhoneThreads } from "../src/knowledge/catchup-tool.ts";
import { createLogger } from "../src/util/log.ts";
import { ToolError, type ToolContext } from "../src/tools/types.ts";

const now = Date.UTC(2026, 10, 22, 18);
const min = 60_000;
const m = (from: string, ago: number, text: string, mine = false): ThreadMessage => ({ from, time: now - ago * min, text, ...(mine ? { mine } : {}) });

const family: ThreadMessage[] = [
  m("Dad", 90, "Morning all"),
  m("Sis", 80, "lol"),
  m("Mom", 70, "Sam, can you bring the folding chairs on Sunday?"),
  m("Dad", 60, "Let's do dinner at 6 on Sunday then"),
  m("Sis", 50, "Anyone know a good plumber?"),
  m("Mom", 40, "Agreed, 6 it is. I've booked the table at Rosa's."),
  m("Sis", 10, "Sam are you coming or not?"),
];

test("digest: who wrote, questions to the user (by name), decisions, and that the group is waiting on them", () => {
  const d = digestThread(family, { me: ["Sam"] });
  assert.equal(d.count, 7);
  assert.deepEqual(d.people.map((p) => p.name).sort(), ["Dad", "Mom", "Sis"]);
  assert.deepEqual(d.questions.map((q) => q.from), ["Mom", "Sis"], "a question to anyone (the plumber) isn't the user's");
  assert.deepEqual(d.decisions.map((q) => q.text.slice(0, 12)), ["Sam, can you", "Let's do din", "Agreed, 6 it"]);
  assert.equal(d.needsReply, true);
  const out = formatDigest("Family (WhatsApp group)", d, now);
  assert.match(out, /^Family \(WhatsApp group\): 7 messages from (Dad|Mom|Sis) \(\d\)/);
  assert.match(out, /Questions for the user \(not answered yet\):\n- \d\d:\d\d Mom: Sam, can you bring/);
  assert.match(out, /Waiting on the user: yes/);
  assert.match(out, /Summarise briefly/);
  assert.match(formatDigest("Family", d, now, true), /two to four spoken sentences/);
});

test("digest: a question the user already answered isn't open; in a one-to-one chat every question is theirs", () => {
  const thread = [m("Alex", 30, "Are we still on for Friday?"), m("Me", 20, "Yes!", true), m("Alex", 10, "Great, see you at 7")];
  const d = digestThread(thread, { me: ["Sam"] });
  assert.equal(d.questions.length, 0);
  assert.equal(d.needsReply, false);
  assert.ok(d.decisions.some((x) => /see you at 7/.test(x.text)));
  const open = digestThread([m("Alex", 5, "Did you get the tickets?")], { me: [] });
  assert.equal(open.questions.length, 1);
  assert.equal(open.needsReply, true);
  assert.equal(formatDigest("Alex", digestThread([], {}), now), "Nothing new in Alex.");
});

test("digest: highlights are capped and keep the latest messages for context", () => {
  const many = Array.from({ length: 80 }, (_, i) => m(i % 2 ? "Dad" : "Sis", 200 - i, `chat ${i}`));
  const d = digestThread(many, { maxHighlights: 10 });
  assert.equal(d.highlights.length, 10);
  assert.equal(d.highlights.at(-1)!.text, "chat 79");
});

test("the phone's answer: thread JSON, or the older text format with times rebuilt from 'ago'", () => {
  const json = JSON.stringify({
    chats: [{ chat: "Family", app: "WhatsApp", group: true, messages: [{ from: "Mom", time: now - min, text: "hi", unread: true }, { from: "Me", time: now, text: "hey", mine: true }] }],
    notes: ["Texts aren't read: allow it."],
  });
  const j = readPhoneThreads(json, now);
  assert.equal(j.chats[0].group, true);
  assert.deepEqual(j.chats[0].messages[1], { from: "Me", time: now, text: "hey", mine: true });
  assert.deepEqual(j.notes, ["Texts aren't read: allow it."]);

  const text = 'Family (WhatsApp group) — reply: phone_reply to="Family" app="WhatsApp"\n- 5 min ago, Sis: dinner sunday?\n- 2 h ago, Dad: lol\nMom (Messages, text) — reply: phone_send_sms contact="Mom"\n- just now: call me\nIf the user now says "reply …"';
  const p = parsePhoneMessages(text, now);
  assert.deepEqual(p.map((c) => [c.chat, c.app, c.group]), [["Family", "WhatsApp", true], ["Mom", "Messages", false]]);
  assert.deepEqual(p[0].messages.map((x) => [x.from, now - x.time]), [["Sis", 5 * min], ["Dad", 120 * min]]);
  assert.equal(p[1].messages[0].from, "Mom");
  assert.deepEqual(readPhoneThreads(text, now).notes, []);
});

function ctx(): ToolContext {
  return { conversationId: "c", callId: "x", signal: new AbortController().signal, log: createLogger("test"), dataDir: "", settings: () => ({}) as never, voice: false, services: null };
}

test("catch_up: asks the phone for the whole chat in thread mode, digests it, and is marked as outside text", async () => {
  const calls: Record<string, unknown>[] = [];
  const tool = catchUpTool({
    phones: () => [{ deviceId: "p1", deviceName: "Sam's phone" }],
    invoke: async (_d, name, args) => {
      calls.push({ name, ...args });
      return { ok: true, result: JSON.stringify({ chats: [{ chat: "Family", app: "WhatsApp", group: true, messages: family }], notes: [] }) };
    },
    me: () => ["Sam"],
  });
  assert.equal(tool.untrusted, "messages someone sent you");
  assert.equal(tool.risk, "safe");
  const out = await tool.run({ chat: "family", hours: 5 }, ctx());
  assert.deepEqual(calls[0], { name: "phone_messages", from: "family", thread: true, hours: 5, limit: 10 });
  const t = typeof out === "string" ? out : out.text;
  assert.match(t, /^Family \(WhatsApp group\): 7 messages/);
  assert.match(t, /Waiting on the user: yes/);

  // A thread the model already has (an email thread): no phone needed.
  const none = catchUpTool({ phones: () => [], invoke: async () => ({ ok: false, result: "" }), me: () => ["Sam"] });
  const mail = await none.run({ title: "Email: venue booking", messages: [{ from: "Priya", time: "2026-11-22T09:00:00Z", text: "Sam, can you confirm the venue by Friday?" }] }, ctx());
  assert.match(typeof mail === "string" ? mail : mail.text, /^Email: venue booking: 1 message from Priya \(1\)[\s\S]*Questions for the user/);
  await assert.rejects(() => none.run({ chat: "Family" }, ctx()), (e: Error) => e instanceof ToolError && /No phone/.test(e.message));
});
