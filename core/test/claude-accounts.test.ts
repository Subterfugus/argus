import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { ClaudeAccountRef } from "@jarvis/protocol";
import { AccountUnavailable, ClaudeProvider, claudeErrorKind, limitMessage } from "../src/providers/claude.ts";
import { CliAccounts } from "../src/providers/accounts.ts";
import { sanitizeClaudeAccounts, sanitizeSettings } from "../src/settings.ts";
import { createLogger } from "../src/util/log.ts";
import type { TurnInput, TurnOutput } from "../src/providers/types.ts";
import { tempDir } from "./tmp-dirs.ts";

const log = createLogger("test");

type Script = (account: string) => Promise<TurnOutput>;

/** A ClaudeProvider whose sign-in checks and turns are faked; everything else (picking, failover) is real. */
function fake(list: ClaudeAccountRef[], signedIn: Set<string>, script: Script) {
  const dir = tempDir("jarvis-claude-acc-");
  let changes = 0;
  const p = new ClaudeProvider(log, dir, new CliAccounts(dir), () => list, () => changes++);
  const calls: string[] = [];
  const any = p as unknown as Record<string, unknown>;
  any.accountStatus = async (id: string) => (signedIn.has(id) ? { ok: true, detail: "Signed in", plan: "Claude Max" } : { ok: false, detail: "Not signed in" });
  any.runOn = async (account: string) => {
    calls.push(account);
    return script(account);
  };
  return { p, calls, changes: () => changes };
}

const input = (): TurnInput => ({
  conversationId: "c1",
  model: "claude-opus-5-5",
  system: "",
  context: "",
  history: [],
  user: { text: "hi" },
  tools: [],
  voice: false,
  signal: new AbortController().signal,
});
const hooks = { onDelta() {}, exec: async () => ({ ok: true, result: { text: "" } }) };
const ok = (account: string): TurnOutput => ({ text: `from ${account}`, session: { claudeSessionId: "s", claudeAccount: account }, stats: { totalMs: 1 } });
const two = [
  { id: "1", label: "Claude 1" },
  { id: "2", label: "Claude 2" },
];

test("a turn moves to the next Claude account when the first hits its limit, and stays there", async () => {
  const { p, calls } = fake(two, new Set(["1", "2"]), async (a) => {
    if (a === "1") throw new AccountUnavailable("limit", "1", true, "Claude's usage limit has been reached for now.");
    return ok(a);
  });
  const out = await p.runTurn(input(), hooks);
  assert.equal(out.text, "from 2");
  assert.deepEqual(calls, ["1", "2"]);
  const info = await p.info();
  assert.equal(info.available, true);
  assert.ok(info.accounts![0].limitedUntil! > Date.now(), "account 1 is skipped for a while");
  assert.equal(info.accounts![1].inUse, true);
  // The next turn goes straight to account 2.
  await p.runTurn(input(), hooks);
  assert.deepEqual(calls, ["1", "2", "2"]);
  // "Try now" puts account 1 back first.
  p.clearLimit("1");
  await p.runTurn(input(), hooks).catch(() => {});
  assert.equal(calls[3], "1");
});

test("no retry on another account once the turn already said or did something", async () => {
  const { p, calls } = fake(two, new Set(["1", "2"]), async () => {
    throw new AccountUnavailable("limit", "1", false, "Claude's usage limit has been reached for now.");
  });
  await assert.rejects(p.runTurn(input(), hooks));
  assert.deepEqual(calls, ["1"]);
});

test("signed-out accounts are skipped; ordinary errors don't switch accounts", async () => {
  const { p, calls } = fake(two, new Set(["2"]), async () => {
    throw new Error("Claude error: bad request");
  });
  await assert.rejects(p.runTurn(input(), hooks), /bad request/);
  assert.deepEqual(calls, ["2"]);
});

test("when every account is over its limit the message says so", async () => {
  const { p, calls } = fake(two, new Set(["1", "2"]), async (a) => {
    throw new AccountUnavailable("limit", a, true, "limit");
  });
  await assert.rejects(p.runTurn(input(), hooks), /All 2 Claude accounts have hit their usage limits\. Claude \d is back at/);
  assert.deepEqual(calls, ["1", "2"]);
  // Both limited: the next turn still tries the one that resets soonest, once.
  await assert.rejects(p.runTurn(input(), hooks));
  assert.equal(calls.length, 3);
  const info = await p.info();
  assert.match(info.detail!, /All 2 Claude accounts/);
});

test("not signed in anywhere", async () => {
  const { p, calls } = fake(two, new Set(), async (a) => ok(a));
  await assert.rejects(p.runTurn(input(), hooks), /isn't signed in/);
  assert.deepEqual(calls, []);
  assert.equal((await p.info()).available, false);
});

test("limit and sign-in errors are recognised", () => {
  assert.equal(claudeErrorKind("You've hit your limit · resets 1am (America/New_York)"), "limit");
  assert.equal(claudeErrorKind("Claude AI usage limit reached|1795100000"), "limit");
  assert.equal(claudeErrorKind("API Error: 429 rate_limit_error"), "limit");
  assert.equal(claudeErrorKind("Invalid API key · Please run /login"), "auth");
  assert.equal(claudeErrorKind("OAuth token has expired"), "auth");
  assert.equal(claudeErrorKind("Claude error: prompt is too long"), undefined);
});

test("limit messages", () => {
  const now = new Date(2026, 10, 19, 20, 0).getTime();
  const at1 = new Date(2026, 10, 20, 1, 0).getTime();
  assert.equal(limitMessage([{ label: "Claude 1", limitedUntil: at1 }], now), "Claude's usage limit has been reached. It resets at 1:00 AM.");
  assert.equal(limitMessage([{ label: "Claude 1" }], now), "Claude's usage limit has been reached for now.");
  assert.equal(
    limitMessage([{ label: "Work", limitedUntil: at1 + 3600_000 }, { label: "Home", limitedUntil: at1 }], now),
    "All 2 Claude accounts have hit their usage limits. Home is back at 1:00 AM.",
  );
  assert.match(limitMessage([{ label: "Claude 1", limitedUntil: now + 3 * 86400_000 }], now), /resets at \w+day at /);
});

test("Claude account list in settings is cleaned up", () => {
  assert.deepEqual(sanitizeClaudeAccounts(undefined), [{ id: "1", label: "Claude 1" }]);
  assert.deepEqual(sanitizeClaudeAccounts([]), [{ id: "1", label: "Claude 1" }]);
  assert.deepEqual(
    sanitizeClaudeAccounts([{ id: "2", label: "  Work   sub " }, { id: "2", label: "dupe" }, { id: "../x", label: "bad" }, { id: "0" }, { id: "1", label: "" }, "junk"]),
    [
      { id: "2", label: "Work sub" },
      { id: "1", label: "Claude 1" },
    ],
  );
  assert.equal(sanitizeClaudeAccounts(Array.from({ length: 20 }, (_, i) => ({ id: String(i + 1), label: "x" }))).length, 8);
  assert.deepEqual(sanitizeSettings({}).claudeAccounts, [{ id: "1", label: "Claude 1" }]);
});

test("each Claude account has its own sign-in folder", () => {
  const dir = tempDir("jarvis-acc-");
  const a = new CliAccounts(dir);
  assert.equal(a.claudeDirFor("1"), path.join(dir, "accounts", "claude"));
  assert.equal(a.claudeDirFor("2"), path.join(dir, "accounts", "claude-2"));
  assert.equal(a.claudeEnv("2").CLAUDE_CONFIG_DIR, path.join(dir, "accounts", "claude-2"));
  assert.equal(a.claudeEnv().CLAUDE_CONFIG_DIR, path.join(dir, "accounts", "claude"));
  assert.throws(() => a.claudeDirFor("../../x"));
  fs.writeFileSync(path.join(a.claudeDirFor("2"), ".credentials.json"), "{}");
  a.removeClaudeDir("2");
  assert.equal(fs.existsSync(path.join(dir, "accounts", "claude-2")), false);
  assert.equal(fs.existsSync(path.join(dir, "accounts", "codex")), true);
});
