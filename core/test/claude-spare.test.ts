/**
 * The Claude CLI started ahead of a turn (ClaudeProvider.prewarm, 1.18): most turns came after a quiet spell and paid
 * for starting the CLI (~0.5-0.8 s); a spare started when the phone app comes to the front, the PC comes back into use
 * or the wake word fires is handed to the turn when it was started for exactly that turn. Fake CLI sessions only.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { ClaudeProvider, OTHER_IDLE_CLOSE_MS, SPARE_IDLE_MS, sessionKey } from "../src/providers/claude.ts";
import { CliAccounts } from "../src/providers/accounts.ts";
import type { PrewarmInput, TurnInput } from "../src/providers/types.ts";
import { Hub, type Client } from "../src/server.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const log = createLogger("test");
const ok = { ok: true, detail: "Signed in" };
const hooks = { onDelta() {}, exec: async () => ({ ok: true, result: { text: "" } }) };
const weather = { name: "weather", description: "", parameters: { type: "object" as const, properties: {} }, risk: "safe" as const };
const turn = (over: Partial<TurnInput> = {}): TurnInput => ({
  conversationId: "c1",
  model: "claude-haiku-5-5",
  system: "sys",
  context: "",
  history: [],
  user: { text: "hi" },
  tools: [],
  voice: true,
  signal: new AbortController().signal,
  ...over,
});
const warm = (over: Partial<PrewarmInput> = {}): PrewarmInput => ({ conversationId: "", model: "claude-haiku-5-5", system: "sys", tools: [], voice: true, ...over });

function setup(accounts: { id: string; label: string; models?: string[] }[] = [{ id: "1", label: "Claude 1" }]) {
  const dir = tempDir("jarvis-claude-spare-");
  const p = new ClaudeProvider(log, dir, new CliAccounts(dir), () => accounts);
  const any = p as unknown as Record<string, any>;
  any.accountStatus = async () => ok;
  for (const a of accounts) any.state.set(a.id, { status: { at: Date.now(), ...ok } }); // checked at start, as in the app
  any.sessionSaved = () => true;
  const opened: Record<string, any>[] = [];
  const applied: unknown[] = [];
  any.openSession = (i: TurnInput, account: string, register = true) => {
    const s: Record<string, any> = {
      key: sessionKey(i),
      model: i.model,
      account,
      conversationId: i.conversationId,
      sessionId: i.session?.claudeSessionId ?? `sid${opened.length + 1}`,
      resume: i.session?.claudeSessionId,
      turn: null,
      idle: null,
      dead: false,
      toolNames: "",
      effort: i.effort ?? (i.voice ? "low" : "medium"),
      register,
      closed: false,
      input: { push: () => queueMicrotask(() => s.turn?.resolve({ text: "ok" })), close() {} },
      q: {
        interrupt: async () => {},
        close: () => ((s.closed = true), (s.dead = true)),
        applyFlagSettings: async (x: unknown) => void applied.push(x),
      },
    };
    if (register) any.sessions.set(i.conversationId, s);
    opened.push(s);
    return s;
  };
  return { p, any, opened, applied };
}

test("a spare started for a new chat is the next new chat's session: no second CLI, said as 'spare'", async () => {
  const { p, any, opened } = setup();
  await p.prewarm(warm());
  assert.equal(opened.length, 1);
  assert.equal(opened[0]!.register, false, "the spare isn't any chat's yet");
  assert.equal(any.sessions.size, 0);
  await p.prewarm(warm()); // the phone's view again: the same spare is kept
  assert.equal(opened.length, 1);
  const r = await p.runTurn(turn({ conversationId: "new1" }), hooks);
  assert.equal(r.stats?.session, "spare");
  assert.equal(opened.length, 1, "the turn ran on the spare");
  assert.equal(any.sessions.get("new1"), opened[0]);
  assert.equal(opened[0]!.conversationId, "new1");
  const again = await p.runTurn(turn({ conversationId: "new1" }), hooks);
  assert.equal(again.stats?.session, "warm");
  p.closeSession("new1");
});

test("a turn that doesn't match the spare starts its own CLI, as before", async () => {
  const { p, opened } = setup();
  await p.prewarm(warm());
  // Another tool set (a phone connected meanwhile), another model: the spare can't take them.
  assert.equal((await p.runTurn(turn({ conversationId: "a", tools: [weather] }), hooks)).stats?.session, "new");
  assert.equal((await p.runTurn(turn({ conversationId: "b", model: "claude-opus-5-5" }), hooks)).stats?.session, "new");
  // A chat with a saved session must resume it: a fresh spare isn't that.
  assert.equal((await p.runTurn(turn({ conversationId: "c", session: { claudeSessionId: "old", claudeAccount: "1" } }), hooks)).stats?.session, "resumed");
  assert.equal(opened.length, 4);
  assert.equal(opened[0]!.closed, false, "the spare still waits for a turn it fits");
  assert.equal((await p.runTurn(turn({ conversationId: "d" }), hooks)).stats?.session, "spare");
  for (const id of ["a", "b", "c", "d"]) p.closeSession(id);
});

test("a spare for the chat on screen resumes its saved session and is used only by that chat", async () => {
  const { p, opened } = setup();
  const saved = { claudeSessionId: "s-c7", claudeAccount: "1" };
  await p.prewarm(warm({ conversationId: "c7", session: saved }));
  assert.equal(opened[0]!.resume, "s-c7");
  assert.equal((await p.runTurn(turn({ conversationId: "other" }), hooks)).stats?.session, "new", "another chat doesn't take it");
  assert.equal((await p.runTurn(turn({ conversationId: "c7", session: saved }), hooks)).stats?.session, "spare");
  assert.equal(opened.length, 2);
  p.closeSession("c7");
  p.closeSession("other");
});

test("a spare started for a spoken request switches effort in place for a typed one", async () => {
  const { p, applied } = setup();
  await p.prewarm(warm({ voice: true }));
  const r = await p.runTurn(turn({ conversationId: "t", voice: false, effort: "high" }), hooks);
  assert.equal(r.stats?.session, "spare");
  assert.deepEqual(applied, [{ effortLevel: "high" }]);
  p.closeSession("t");
});

test("nothing is started for a chat whose CLI is already open, and an unused spare closes after SPARE_IDLE_MS", async (ctx) => {
  ctx.mock.timers.enable({ apis: ["setTimeout"] });
  const { p, any, opened } = setup();
  await p.runTurn(turn({ conversationId: "open" }), hooks);
  await p.prewarm(warm({ conversationId: "open" }));
  assert.equal(opened.length, 1, "the open chat needs no spare");
  await p.prewarm(warm());
  assert.equal(opened.length, 2);
  ctx.mock.timers.tick(SPARE_IDLE_MS + 1);
  assert.equal(opened[1]!.closed, true, "the spare waited 5 minutes and closed");
  assert.equal(any.spare, null);
  p.closeSession("open");
});

test("no sign-in (or none checked yet), no spare", async () => {
  const { p, any, opened } = setup();
  let checks = 0;
  any.accountStatus = async () => (checks++, { ok: false, detail: "Not signed in" });
  any.state.set("1", { status: { at: Date.now(), ok: false, detail: "Not signed in" } });
  await p.prewarm(warm());
  assert.equal(opened.length, 0);
  any.state.clear(); // never checked yet: no spare, and no sign-in check started just for it
  await p.prewarm(warm());
  assert.equal(opened.length, 0);
  assert.equal(checks, 0);
});

test("a spare for a chat goes stale once another session adds to its saved one: it is closed, never taken", async () => {
  const { p, any, opened } = setup();
  const saved = { claudeSessionId: "s-c7", claudeAccount: "1" };
  await p.prewarm(warm({ conversationId: "c7", session: saved }));
  // "Summarize this page" answered on Opus: its own CLI resumes s-c7 and adds the exchange to it.
  assert.equal((await p.runTurn(turn({ conversationId: "c7", model: "claude-opus-5-5", session: saved }), hooks)).stats?.session, "resumed");
  assert.equal(opened[0]!.closed, true, "the spare loaded s-c7 before that exchange");
  assert.equal(any.spare, null);
  // Back on Haiku: a new CLI resumes s-c7 with the Opus exchange in it, not the stale spare.
  assert.equal((await p.runTurn(turn({ conversationId: "c7", session: saved }), hooks)).stats?.session, "resumed");
  p.closeSession("c7");

  // The chat reset (messages edited) or deleted: its spare goes with its session.
  await p.prewarm(warm({ conversationId: "c8", session: { claudeSessionId: "s-c8", claudeAccount: "1" } }));
  const sp = opened.at(-1)!;
  p.closeSession("c8");
  assert.equal(sp.closed, true);
  assert.equal(any.spare, null);
});

test("prewarm picks the account the turn will use without checking any, skips limited ones, and stops after dispose", async () => {
  const { p, any, opened } = setup([
    { id: "1", label: "Opus key", models: ["claude-opus-5-5"] },
    { id: "2", label: "Claude 2" },
    { id: "3", label: "Claude 3" },
  ]);
  let checks = 0;
  any.accountStatus = async () => (checks++, ok);
  await p.prewarm(warm());
  assert.equal(opened[0]!.account, "2", "the key limited to Opus doesn't take a Haiku chat");
  any.state.get("2").limitedUntil = Date.now() + 60_000;
  await p.prewarm(warm());
  assert.equal(opened[0]!.closed, true);
  assert.equal(opened[1]!.account, "3", "account 2 is at its limit: the turn will go to 3");
  any.state.get("3").limitedUntil = Date.now() + 60_000;
  await p.prewarm(warm({ voice: false }));
  assert.equal(opened.length, 2, "every account limited: nothing to get ready");
  any.state.get("2").status.at = 0; // stale: a turn would refresh it, getting ready doesn't
  delete any.state.get("2").limitedUntil;
  await p.prewarm(warm({ voice: false }));
  assert.equal(opened.length, 3);
  assert.equal(checks, 0);
  await p.dispose();
  assert.equal(opened[2]!.closed, true);
  await p.prewarm(warm());
  assert.equal(opened.length, 3, "nothing starts once disposed");
  assert.equal(any.spare, null);
});

test("the hub says when a phone comes to the front or turns to another chat, not on its keep-alive repeats", () => {
  const hub = new Hub(log, {} as never, () => ({}) as never);
  const shown: (string | null)[] = [];
  hub.onViewShown = (_c, v) => void shown.push(v.conversationId);
  const c = { device: { name: "phone" } } as unknown as Client;
  hub.setView(c, { conversationId: null, background: true });
  hub.setView(c, { conversationId: null, background: false }); // the app came to the front on Home
  hub.setView(c, { conversationId: null, background: false }); // keep-alive probe
  hub.setView(c, { conversationId: "c1", background: false }); // opened a chat
  hub.setView(c, { conversationId: "c1", background: false });
  hub.setView(c, { conversationId: "c1", background: true });
  hub.setView(c, { conversationId: "c1", background: false }); // back again
  assert.deepEqual(shown, [null, "c1", "c1"]);
});

// A locked phone's turn (locked.ts, TurnInput.fresh) starts from its short history alone. Before, runOn closed the
// chat's open CLI (another tool set) and carried its session id over, so the locked turn resumed the whole chat; and
// the locked turn's own CLI stayed the chat's, so the next unlocked turn resumed that one and lost the chat.
test("a locked turn neither resumes the chat's open CLI nor leaves its own behind for the next turn", async () => {
  const { p, any, opened } = setup();
  const saved = { claudeSessionId: "s-c", claudeAccount: "1" };
  const full = [weather, { ...weather, name: "run_powershell" }];
  assert.equal((await p.runTurn(turn({ conversationId: "c", session: saved, tools: full }), hooks)).stats?.session, "resumed");
  const chat = opened[0]!;
  const locked = await p.runTurn(turn({ conversationId: "c", tools: [weather], builtinWeb: false, fresh: true }), hooks);
  assert.equal(locked.stats?.session, "new");
  assert.equal(opened.length, 2);
  assert.equal(opened[1]!.resume, undefined, "the locked turn resumed the chat's session");
  assert.equal(locked.session, undefined, "nothing for the chat to save");
  assert.equal(opened[1]!.closed, true, "its CLI closes with the turn");
  assert.equal(chat.closed, false, "the chat's own CLI is left as it was");
  assert.equal(any.sessions.get("c"), chat);
  const next = await p.runTurn(turn({ conversationId: "c", session: saved, tools: full }), hooks);
  assert.equal(next.stats?.session, "warm");
  assert.equal(next.session?.claudeSessionId, "s-c");

  // Locked first, on a chat with nothing open: the next unlocked turn resumes the chat's saved session.
  await p.runTurn(turn({ conversationId: "e", tools: [weather], builtinWeb: false, fresh: true }), hooks);
  assert.equal(any.sessions.has("e"), false);
  const e = await p.runTurn(turn({ conversationId: "e", session: { claudeSessionId: "s-e", claudeAccount: "1" }, tools: full }), hooks);
  assert.equal(e.stats?.session, "resumed");
  assert.equal(e.session?.claudeSessionId, "s-e", "the chat lost its session to the locked turn's");
  p.closeSession("c");
  p.closeSession("e");
});

test("a locked turn never takes the spare made for its chat, and leaves it for the chat's next turn", async () => {
  const { p, opened } = setup();
  const saved = { claudeSessionId: "s-d", claudeAccount: "1" };
  // The locked phone's sheet showed the chat (client.view): a spare resuming its saved session.
  await p.prewarm(warm({ conversationId: "d", session: saved, tools: [weather] }));
  const r = await p.runTurn(turn({ conversationId: "d", tools: [weather], fresh: true }), hooks);
  assert.equal(r.stats?.session, "new", "the spare holds the whole chat");
  assert.equal(opened[1]!.resume, undefined);
  assert.equal(opened[0]!.closed, false);
  assert.equal((await p.runTurn(turn({ conversationId: "d", session: saved, tools: [weather] }), hooks)).stats?.session, "spare");
  p.closeSession("d");
});

test("a CLI started with Claude's own web tools isn't reused for a turn without them", async () => {
  const { p, opened } = setup();
  await p.runTurn(turn({ conversationId: "w", tools: [weather] }), hooks);
  assert.equal((await p.runTurn(turn({ conversationId: "w", tools: [weather], builtinWeb: false }), hooks)).stats?.session, "resumed");
  assert.equal(opened[0]!.closed, true);
  p.closeSession("w");
});

test("only the chat used last keeps its CLI 10 minutes; another idle chat's closes after a minute and resumes later", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { p, any, opened } = setup();
  await p.runTurn(turn({ conversationId: "mine", voice: false }), hooks);
  t.mock.timers.tick(2 * 60_000);
  await p.runTurn(turn({ conversationId: "routine", voice: false }), hooks);
  assert.equal(any.sessions.size, 2);
  t.mock.timers.tick(OTHER_IDLE_CLOSE_MS - 1000);
  assert.ok(any.sessions.has("mine"), "not yet");
  t.mock.timers.tick(1000);
  assert.ok(!any.sessions.has("mine"), "the older idle chat's CLI went a minute after the other turn");
  assert.equal(opened[0]!.closed, true);
  assert.ok(any.sessions.has("routine"), "the chat used last keeps its own");
  t.mock.timers.tick(8 * 60_000);
  assert.ok(any.sessions.has("routine"));
  // Back to the first chat: resumed from its saved session, and it is now the one kept.
  const r = await p.runTurn(turn({ conversationId: "mine", voice: false, session: { claudeSessionId: "sid1" } }), hooks);
  assert.equal(r.stats?.session, "resumed");
  t.mock.timers.tick(OTHER_IDLE_CLOSE_MS);
  assert.ok(!any.sessions.has("routine"));
  assert.ok(any.sessions.has("mine"));
  t.mock.timers.tick(10 * 60_000);
  assert.ok(!any.sessions.has("mine"), "and closes after its own 10 minutes as before");
  void SPARE_IDLE_MS;
});
