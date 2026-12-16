/**
 * Claude account picking without waiting for every sign-in check, sign-in/limit notices, and the idle timer of a
 * replaced turn (it must never close the chat's newer session).
 */
import "./virtual-time.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ClaudeAccountRef } from "@jarvis/protocol";
import { AccountUnavailable, ClaudeProvider, EFFORT_SWITCH_MS, sessionKey } from "../src/providers/claude.ts";
import { CliAccounts } from "../src/providers/accounts.ts";
import type { BrainNotice, TurnInput, TurnOutput } from "../src/providers/types.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const log = createLogger("test");
const never = <T>() => new Promise<T>(() => {});
const ok = { ok: true, detail: "Signed in", plan: "Claude Max" };
const input = (over: Partial<TurnInput> = {}): TurnInput => ({
  conversationId: "c1",
  model: "claude-opus-5-5",
  system: "",
  context: "",
  history: [],
  user: { text: "hi" },
  tools: [],
  voice: false,
  signal: new AbortController().signal,
  ...over,
});
const hooks = { onDelta() {}, exec: async () => ({ ok: true, result: { text: "" } }) };
const out = (account: string): TurnOutput => ({ text: `from ${account}`, session: { claudeAccount: account }, stats: { totalMs: 1 } });

function provider(list: ClaudeAccountRef[]) {
  const dir = tempDir("jarvis-claude-pick-");
  const notices: BrainNotice[] = [];
  const p = new ClaudeProvider(log, dir, new CliAccounts(dir), () => list, () => {}, (n) => notices.push(n));
  const any = p as unknown as Record<string, any>;
  const checks: string[] = [];
  const ran: string[] = [];
  let check: (id: string) => Promise<{ ok: boolean; detail: string }> = async () => ok;
  any.checkAccount = (id: string) => (checks.push(id), check(id));
  let script: (account: string) => Promise<TurnOutput> = async (a) => out(a);
  any.runOn = (account: string) => (ran.push(account), script(account));
  return {
    p,
    any,
    checks,
    ran,
    notices,
    setCheck: (f: typeof check) => (check = f),
    setScript: (f: typeof script) => (script = f),
  };
}

const within = <T>(p: Promise<T>, ms = 1000) => Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error("waited for a sign-in check")), ms))]);

const three: ClaudeAccountRef[] = [
  { id: "1", label: "Claude 1" },
  { id: "2", label: "Claude 2" },
  { id: "3", label: "Claude 3", kind: "apiKey" },
];

test("the first usable account answers without waiting for the others' sign-in checks", async () => {
  const t = provider(three);
  t.setCheck((id) => (id === "1" ? Promise.resolve(ok) : never()));
  const r = await within(t.p.runTurn(input(), hooks));
  assert.equal(r.text, "from 1");
  assert.deepEqual(t.checks, ["1"], "accounts after the first usable one are not checked");
});

test("a stale sign-in check is used as it is and refreshed in the background", async () => {
  const t = provider(three);
  t.any.state.set("1", { status: { at: Date.now() - 60 * 60_000, ...ok } });
  t.setCheck(() => never());
  const r = await within(t.p.runTurn(input(), hooks));
  assert.equal(r.text, "from 1");
  assert.deepEqual(t.checks, ["1"], "one background refresh");
  await within(t.p.runTurn(input(), hooks));
  assert.deepEqual(t.checks, ["1"], "a refresh already running isn't started again");
});

test("order and per-account model limits still hold", async () => {
  const list: ClaudeAccountRef[] = [
    { id: "1", label: "Haiku key", kind: "apiKey", models: ["claude-haiku-5-5"] },
    { id: "2", label: "Claude 2" },
  ];
  const t = provider(list);
  assert.equal((await t.p.runTurn(input(), hooks)).text, "from 2");
  assert.equal((await t.p.runTurn(input({ model: "claude-haiku-5-5" }), hooks)).text, "from 1");
  assert.deepEqual(t.checks, ["2", "1"], "the key limited to Haiku isn't even checked for an Opus turn");
});

test("a lapsed sign-in is marked by the failed turn, skipped next time, and announced once", async () => {
  const t = provider(three.slice(0, 2));
  await t.p.runTurn(input(), hooks);
  await t.p.runTurn(input({ conversationId: "c2" }), hooks); // account 2 checked too, in the background or by now
  t.any.state.set("2", { status: { at: Date.now(), ...ok } });
  t.setScript(async (a) => {
    if (a === "1") throw new AccountUnavailable("auth", "1", true, "Claude Code isn't signed in.");
    return out(a);
  });
  assert.equal((await t.p.runTurn(input(), hooks)).text, "from 2");
  assert.equal((await t.p.runTurn(input(), hooks)).text, "from 2");
  assert.deepEqual(t.ran.slice(-3), ["1", "2", "2"], "account 1 is skipped once it failed its sign-in");
  const auth = t.notices.filter((n) => n.key === "claude:auth:1");
  assert.equal(auth.length, 1);
  assert.match(auth[0]!.body, /Claude 1 isn't signed in any more\. Argus uses Claude 2 meanwhile/);
});

test("every account limited: one notice with the reset time, again only after Claude worked in between", async () => {
  const t = provider(three.slice(0, 2));
  const reset = Date.now() + 3 * 3600_000;
  let limited = true;
  t.setScript(async (a) => {
    if (!limited) return out(a);
    t.any.markLimited(a, reset);
    throw new AccountUnavailable("limit", a, true, "Claude's usage limit has been reached for now.");
  });
  await assert.rejects(t.p.runTurn(input(), hooks), /All 2 Claude accounts have hit their usage limits/);
  await assert.rejects(t.p.runTurn(input(), hooks));
  const lim = t.notices.filter((n) => n.key === "claude:limit");
  assert.equal(lim.length, 1, "once per cause");
  assert.match(lim[0]!.body, /is back at/);
  limited = false;
  t.p.clearLimit("1");
  await t.p.runTurn(input(), hooks);
  limited = true;
  t.p.clearLimit("1");
  await assert.rejects(t.p.runTurn(input(), hooks));
  assert.equal(t.notices.filter((n) => n.key === "claude:limit").length, 2);
});

test("a replaced turn's idle timer never closes the chat's newer session", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout"] });
  const dir = tempDir("jarvis-claude-idle-");
  const p = new ClaudeProvider(log, dir, new CliAccounts(dir), () => [{ id: "1", label: "Claude 1" }]);
  const any = p as unknown as Record<string, any>;
  any.accountStatus = async () => ok;
  any.sessionSaved = () => true;
  type FakeSession = { turn: { resolve(o: { text: string }): void } | null; closed: boolean; [k: string]: unknown };
  const opened: FakeSession[] = [];
  any.openSession = (i: TurnInput, account: string) => {
    const s: FakeSession = {
      key: sessionKey(i),
      model: i.model,
      account,
      conversationId: i.conversationId,
      sessionId: `sid${opened.length + 1}`,
      turn: null,
      idle: null,
      dead: false, // like the real session: it is marked dead later, when its message pump ends
      toolNames: "",
      effort: "medium",
      closed: false,
      input: { push() {}, close() {} },
      q: { interrupt: async () => {}, close: () => (s.closed = true) },
    };
    any.sessions.set(i.conversationId, s);
    opened.push(s);
    return s;
  };
  const settle = () => new Promise((r) => setImmediate(r));

  const t1 = p.runTurn(input(), hooks);
  await settle();
  opened[0]!.turn!.resolve({ text: "one" });
  await t1;
  const t2 = p.runTurn(input(), hooks); // same session, still running when t3 replaces it
  await settle();
  const t3 = p.runTurn(input(), hooks);
  await settle();
  await t2;
  assert.equal(opened.length, 2, "t3 runs on a fresh session");
  assert.equal(opened[0]!.closed, true);
  ctx.mock.timers.tick(10 * 60_000 + 1);
  assert.equal(opened[1]!.closed, false, "t3's session is still open 10 minutes later");
  assert.equal(any.sessions.get("c1"), opened[1]);
  opened[1]!.turn!.resolve({ text: "three" });
  await t3;
  ctx.mock.timers.tick(10 * 60_000 + 1);
  assert.equal(opened[1]!.closed, true, "an idle session still closes after 10 minutes");
});

test("effort: a voice turn after a typed one switches effort on the open session; a refused switch reopens it", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-claude-effort-"));
  const p = new ClaudeProvider(log, dir, new CliAccounts(dir), () => [{ id: "1", label: "Claude 1" }]);
  const any = p as unknown as Record<string, any>;
  any.accountStatus = async () => ok;
  any.sessionSaved = () => true;
  const opened: Record<string, any>[] = [];
  const applied: unknown[] = [];
  let refuse = false;
  any.openSession = (i: TurnInput, account: string) => {
    const s: Record<string, any> = {
      key: sessionKey(i),
      model: i.model,
      account,
      conversationId: i.conversationId,
      sessionId: `sid${opened.length + 1}`,
      turn: null,
      idle: null,
      dead: false,
      toolNames: "",
      effort: i.voice ? "low" : (i.effort ?? "medium"),
      resumed: i.session?.claudeSessionId,
      input: { push: () => queueMicrotask(() => s.turn?.resolve({ text: "ok" })), close() {} },
      q: {
        interrupt: async () => {},
        close: () => (s.dead = true),
        applyFlagSettings: async (x: unknown) => {
          if (refuse) throw new Error("no");
          applied.push(x);
        },
      },
    };
    any.sessions.set(i.conversationId, s);
    opened.push(s);
    return s;
  };
  await p.runTurn(input(), hooks);
  await p.runTurn(input({ voice: true }), hooks);
  await p.runTurn(input({ voice: true }), hooks);
  await p.runTurn(input({ effort: "high" }), hooks);
  assert.equal(opened.length, 1, "one CLI session for all four turns");
  assert.deepEqual(applied, [{ effortLevel: "low" }, { effortLevel: "high" }]);
  refuse = true;
  await p.runTurn(input({ voice: true }), hooks);
  assert.equal(opened.length, 2, "refused: a new session at the new effort");
  assert.equal(opened[1]!.resumed, "sid1", "resuming the same conversation");
  assert.equal(opened[0]!.dead, true);
  // A different tool set still opens a new session (its tools are fixed when it starts).
  refuse = false;
  await p.runTurn(input({ voice: true, tools: [{ name: "weather", description: "", parameters: { type: "object", properties: {} }, risk: "safe" }] }), hooks);
  assert.equal(opened.length, 3);
  // A CLI that never answers the switch: given up after EFFORT_SWITCH_MS, and the turn runs on a reopened session.
  opened[2]!.q.applyFlagSettings = () => new Promise(() => {});
  const t0 = Date.now();
  await p.runTurn(input({ tools: [{ name: "weather", description: "", parameters: { type: "object", properties: {} }, risk: "safe" }] }), hooks);
  assert.equal(opened.length, 4, "a hung switch reopens instead of hanging the turn");
  assert.ok(Date.now() - t0 < EFFORT_SWITCH_MS + 3000);
  p.closeSession("c1");
});
