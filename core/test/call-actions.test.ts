/**
 * Looking things up and doing things from a call with the user, at the core's end (core.ts callLookup / callAct;
 * the call's side is in calls-scheduled.test.ts). A Core in a temp dir with a scripted model and fake tools: no
 * call, no network, nothing of the user's Argus.
 */
import "./virtual-time.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import type { ConfirmRequest, Risk } from "@jarvis/protocol";
import type { CallLive } from "../src/calls/brain.ts";
import { LOOK_MAX_CALLS, lookTools } from "../src/calls/lookup.ts";
import { Core } from "../src/core.ts";
import type { TurnInput } from "../src/providers/types.ts";
import { defineTool, type ToolDef } from "../src/tools/types.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

type Hooks = { onDelta(d: string): void; exec(name: string, args: unknown, id?: string): Promise<{ ok: boolean; result: { text: string } }> };
type Raised = { source: string; title: string; body: string; level?: string; ref?: string; actions?: unknown[]; conversationId?: string };
interface Inner {
  callLookup(ask: string, o: { verified: boolean; signal: AbortSignal }): Promise<string>;
  callAct(ask: string, o: { conversationId: string; voiceYes: boolean; live?: CallLive }): Promise<string>;
}

function makeCore(script: (i: TurnInput, h: Hooks) => Promise<string>) {
  const dataDir = tempDir("jarvis-callact-");
  const core = new Core({ dataDir, log: createLogger("test"), dev: true, noVoice: true, noLlm: true });
  const confirms: ConfirmRequest[] = [];
  const ran: string[] = [];
  const raised: Raised[] = [];
  const inputs: TurnInput[] = [];
  (core.hub as { emit: unknown }).emit = (ev: string, data: unknown) => {
    if (ev === "confirm.request") confirms.push(data as ConfirmRequest);
  };
  (core.hub as { emitTo: unknown }).emitTo = () => {};
  (core.audio as { toast: unknown }).toast = () => {};
  (core.audio as { overlay: unknown }).overlay = () => {};
  (core.notices as { raise: unknown }).raise = async (n: Raised) => void raised.push(n);
  const tool = (name: string, risk: Risk, extra: Partial<ToolDef> = {}): ToolDef =>
    defineTool({ name, description: name, parameters: { type: "object", properties: {} }, risk, label: () => name, run: async () => (ran.push(name), `${name} ran`), ...extra });
  core.registry.register([tool("test_danger", "dangerous"), tool("test_risky", "risky"), tool("test_safe", "safe")]);
  (core.providers.claude as { info: unknown }).info = async () => ({ available: true });
  core.providers.claude.runTurn = async (i, h) => {
    inputs.push(i);
    const text = await script(i, h as unknown as Hooks);
    h.onDelta(text);
    return { text };
  };
  // "Never ask": on a call, that still asks.
  core.settings.patch({ ollamaHelpers: false, autonomy: "full", provider: "claude" });
  return {
    core,
    inner: core as unknown as Inner,
    confirms,
    ran,
    raised,
    inputs,
    chat: () => core.chat.newConversation("claude", "claude-haiku-5-5", "Call: Check-in"),
    async done() {
      core.timers.dispose();
      core.chat.cancelAll();
      core.confirm.cancelAll();
      core.fileIndex.stop();
      core.db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

function fakeLive(answer: boolean | null, up = true) {
  const asked: string[] = [];
  const told: string[] = [];
  const live: CallLive = { up: () => up, ask: async (q) => (asked.push(q), answer), tell: (n) => void told.push(n), saidYes: () => false };
  return { live, asked, told };
}

async function until(f: () => boolean, ms = 4000) {
  const t0 = Date.now();
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const all = async (_i: TurnInput, h: Hooks) => {
  const out: string[] = [];
  for (const n of ["test_safe", "test_risky", "test_danger"]) out.push((await h.exec(n, {})).ok ? `${n}: ok` : `${n}: no`);
  return `**Result:** ${out.join(", ")}.`;
};

test("a thing asked for on a call, while the call is up: safe steps run, a risky one is asked aloud and their yes answers the card, a dangerous one waits for the phone or PC", async () => {
  const t = makeCore(all);
  try {
    const conversationId = t.chat();
    const l = fakeLive(true);
    const work = t.inner.callAct("do the three things", { conversationId, voiceYes: false, live: l.live });
    await until(() => t.confirms.length === 2);
    assert.deepEqual(l.asked, ["Shall I test risky?"], "the risky step is asked on the call");
    assert.deepEqual(t.ran, ["test_safe", "test_risky"], "their spoken yes ran it; the dangerous one hasn't run");
    assert.equal(t.confirms[1]!.risk, "dangerous");
    assert.match(t.confirms[1]!.detail, /asked for on a phone call, so it needs your OK on this PC or on your phone/);
    assert.equal(l.told.length, 1);
    assert.match(l.told[0]!, /^Waiting for their OK: "Test danger" can't be approved by voice\. It has gone to their phone and PC to approve, and waits 10 minutes\.$/);
    assert.equal(t.raised.length, 1, "one notice: the dangerous card (the risky one was answered on the call)");
    assert.deepEqual([t.raised[0]!.source, t.raised[0]!.title, t.raised[0]!.ref], ["call", "Something from your call needs your OK", `confirm:${t.confirms[1]!.confirmId}`]);
    assert.equal(t.raised[0]!.actions?.length, 2, "Approve and Deny, as on a routine's card");
    // The phone app's Approve (the phone counts as this PC by default); a paired laptop's doesn't count.
    assert.throws(() => t.core.confirm.respond(t.confirms[1]!.confirmId, true, false, "remote", "laptop1", "pc"), /approve this one on your PC or your phone/);
    t.core.confirm.respond(t.confirms[1]!.confirmId, true, false, "remote", "phone1", "android");
    assert.equal(await work, "Result: test_safe: ok, test_risky: ok, test_danger: ok.", "what's said on the call: no markdown");
    assert.deepEqual(t.ran, ["test_safe", "test_risky", "test_danger"]);
    assert.equal(t.core.confirm.isGranted("test_risky"), false, "a yes on a call is never remembered");
    const i = t.inputs[0]!;
    assert.equal(i.user.text, "do the three things");
    assert.match(i.context, /asked for this by voice, on a phone call with you that is still going/);
    assert.equal(i.conversationId, conversationId, "in the call's own chat");
  } finally {
    await t.done();
  }
});

test("a no on the call, and no clear answer: the step doesn't run; unanswered, its card waits like a dangerous one", async () => {
  const t = makeCore(async (_i, h) => ((await h.exec("test_risky", {})).ok ? "Sent." : "I didn't send it."));
  try {
    const no = fakeLive(false);
    assert.equal(await t.inner.callAct("send it", { conversationId: t.chat(), voiceYes: false, live: no.live }), "I didn't send it.");
    assert.deepEqual(t.ran, []);
    assert.equal(t.raised.length, 0);
    const unclear = fakeLive(null);
    const work = t.inner.callAct("send it", { conversationId: t.chat(), voiceYes: false, live: unclear.live });
    await until(() => t.raised.length === 1);
    assert.deepEqual(t.ran, [], "no answer isn't a yes");
    assert.equal(t.raised[0]!.ref, `confirm:${t.confirms[1]!.confirmId}`);
    t.core.confirm.respond(t.confirms[1]!.confirmId, true, false, "desktop");
    assert.equal(await work, "Sent.");
  } finally {
    await t.done();
  }
});

test("after the call (LATER): their yes on the call covers the risky steps, a dangerous one still raises a card and a notice; without that yes every step asks", async () => {
  const t = makeCore(all);
  try {
    const yes = t.inner.callAct("do the three things", { conversationId: t.chat(), voiceYes: true });
    await until(() => t.confirms.length === 1);
    assert.deepEqual(t.ran, ["test_safe", "test_risky"]);
    assert.equal(t.confirms[0]!.risk, "dangerous");
    assert.equal(t.raised.length, 1);
    assert.match(t.inputs[0]!.context, /on a phone call with you that has now ended/);
    t.core.confirm.respond(t.confirms[0]!.confirmId, false, false, "desktop");
    assert.equal(await yes, "Result: test_safe: ok, test_risky: ok, test_danger: no.");
    const plain = t.inner.callAct("do the three things", { conversationId: t.chat(), voiceYes: false });
    await until(() => t.confirms.length === 2);
    assert.equal(t.confirms[1]!.risk, "risky", "no yes was given for it: the risky step waits for a card too");
    assert.equal(t.raised.length, 2);
    t.core.confirm.respond(t.confirms[1]!.confirmId, false, false, "desktop");
    await until(() => t.confirms.length === 3);
    t.core.confirm.respond(t.confirms[2]!.confirmId, false, false, "desktop");
    assert.equal(await plain, "Result: test_safe: ok, test_risky: no, test_danger: no.");
  } finally {
    await t.done();
  }
});

test("a stopped call task warns before or after the first words, even if it already ran a tool", async () => {
  for (const partial of ["", "Checking the result"]) {
    let started = false;
    const t = makeCore(async (i, h) => {
      await h.exec("test_safe", {});
      if (partial) h.onDelta(partial);
      started = true;
      return new Promise<string>((_resolve, reject) => i.signal.addEventListener("abort", () => reject(new Error("aborted"))));
    });
    try {
      const conversationId = t.chat();
      const calls = t.core.scheduledCalls as unknown as { doAfter(job: { ask: string; voiceYes: boolean }, id: string): Promise<void> };
      const request = calls.doAfter({ ask: "check it", voiceYes: false }, conversationId);
      await until(() => started);
      assert.equal(t.core.chat.cancel(conversationId), true);
      await request;
      assert.equal(t.raised.length, 1);
      assert.equal(t.raised[0]!.level, "warning");
      assert.match(t.raised[0]!.body, /stopped.*may already have taken effect/);
      assert.doesNotMatch(t.raised[0]!.body, /Done\.|Checking the result/);
      assert.deepEqual(t.ran, ["test_safe"]);
      assert.equal(t.core.chat.get(conversationId).messages.at(-1)?.text, partial || "(stopped)");
    } finally {
      await t.done();
    }
  }
});

test("two things asked for one after the other each get their own answer (the second waits its turn in the chat)", async () => {
  let n = 0;
  const t = makeCore(async (i) => {
    const mine = ++n;
    await new Promise((r) => setTimeout(r, mine === 1 ? 150 : 10));
    return `Did: ${i.user.text}`;
  });
  try {
    const conversationId = t.chat();
    const a = t.inner.callAct("first", { conversationId, voiceYes: false });
    const b = t.inner.callAct("second", { conversationId, voiceYes: false });
    assert.deepEqual(await Promise.all([a, b]), ["Did: first", "Did: second"]);
  } finally {
    await t.done();
  }
});

test("a lookup: only reading tools are offered and run; changes, other tools and anything that would ask are refused; six tool calls at most", async () => {
  const tried: Record<string, string> = {};
  const t = makeCore(async (_i, h) => {
    const go = async (key: string, name: string, args: unknown) => {
      const r = await h.exec(name, args);
      tried[key] = `${r.ok ? "ok" : "no"}: ${r.result.text}`;
    };
    await go("show", "mcp__jarvis__list", { action: "show", list: "shopping" });
    await go("add", "list", { action: "add", list: "shopping", items: ["gold bars"] });
    await go("safe", "test_safe", {});
    await go("risky", "test_risky", {});
    await go("home", "fetch_page", { url: "http://192.168.1.1/admin" });
    await go("cal", "calendar", { action: "delete", title: "Dentist" });
    await go("seventh", "list", { action: "show" });
    return "You have **nothing** on the shopping list.\n\n- none";
  });
  try {
    const out = await t.inner.callLookup("what's on my shopping list", { verified: false, signal: new AbortController().signal });
    assert.equal(out, "You have nothing on the shopping list. none", "plain words for the phone line");
    assert.match(tried.show!, /There's no "shopping" list/, "a read reached the real tool (and an MCP-prefixed name is understood)");
    assert.match(tried.add!, /^no: A lookup can only read: with list that's show\./);
    assert.match(tried.safe!, /^no: A lookup can't use test_safe\./, "safe isn't enough: it must be on the list");
    assert.match(tried.risky!, /^no: A lookup can't use test_risky\./);
    assert.match(tried.home!, /^no: A lookup can only read, and that would need asking first\./, "a page on the home network would raise a card");
    assert.match(tried.cal!, /^no: A lookup can only read: with calendar that's find, free\./);
    assert.match(tried.seventh!, /^no: That's enough looking\./);
    assert.equal(LOOK_MAX_CALLS, 6);
    assert.deepEqual(t.ran, []);
    assert.equal(t.confirms.length, 0, "a lookup never raises a card");
    const i = t.inputs[0]!;
    assert.ok(i.tools.length >= 10 && i.tools.every((x) => lookTools(false).has(x.name)), "only the lookup's tools are offered");
    assert.ok(!i.tools.some((x) => x.name === "recall" || x.name === "chrome"), "a call they made: no memories, no Chrome");
    assert.match(i.system, /You can only read\./);
    assert.deepEqual(i.history, []);
    // A call Argus placed may also look at memories and Chrome's tabs.
    await t.inner.callLookup("what did I say about the trip", { verified: true, signal: new AbortController().signal });
    assert.ok(t.inputs[1]!.tools.some((x) => x.name === "recall"));
  } finally {
    await t.done();
  }
});
