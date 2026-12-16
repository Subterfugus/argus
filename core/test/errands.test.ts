import { test } from "node:test";
import assert from "node:assert/strict";
import { Db } from "../src/db.ts";
import { dueFrom, ERRAND_MAX_CALLS, ErrandPreempted, ErrandService, errandTool, splitReady, type ErrandBrain, type ErrandDeps, type ErrandRun } from "../src/errands.ts";
import { createLogger } from "../src/util/log.ts";
import type { ToolResult } from "../src/tools/types.ts";

const ZONE = "America/New_York";
/** Sat 21 Nov 2026, 22:00 New York. */
const T0 = Date.parse("2026-11-22T03:00:00Z");
const WRITEUP = "READY: monitor research | top pick is the Dell S2725DS at $279\n\n- **Dell S2725DS** — $279, 1440p 100 Hz.\n\nSources:\n- https://example.com/review";

function harness(brain: () => Promise<ErrandBrain>, over: Partial<ErrandDeps> = {}, db = new Db(":memory:")) {
  const posts: { title: string; text: string }[] = [];
  const notes: { title: string; body: string }[] = [];
  const tools: string[] = [];
  const svc = new ErrandService({
    db,
    log: createLogger("t"),
    zone: () => ZONE,
    clock: () => T0,
    brain,
    tool: async (name) => {
      tools.push(name);
      return { ok: true, text: `${name} result` };
    },
    post: (title, text) => {
      posts.push({ title, text });
      return `c${posts.length}`;
    },
    notify: (title, body) => notes.push({ title, body }),
    emit: () => {},
    ...over,
  });
  return { svc, posts, notes, tools, db };
}

const brainWith = (run: (r: ErrandRun) => Promise<string>): (() => Promise<ErrandBrain>) => async () => ({ label: "Claude Sonnet 5.5", run });

test("dueFrom: next morning by default, or the day and time asked for", () => {
  const at = (ms: number) => new Date(ms).toLocaleString("en-US", { timeZone: ZONE, weekday: "short", hour: "numeric", minute: "2-digit" });
  assert.equal(at(dueFrom(undefined, T0, ZONE)), "Sun 8:00 AM");
  assert.equal(at(dueFrom("by morning", T0, ZONE)), "Sun 8:00 AM");
  assert.equal(at(dueFrom("tomorrow", T0, ZONE)), "Sun 8:00 AM");
  assert.equal(at(dueFrom("tomorrow at 9", T0, ZONE)), "Sun 9:00 AM");
  assert.equal(at(dueFrom("Friday", T0, ZONE)), "Fri 8:00 AM");
  // Asked at 2 am: "by morning" is this morning.
  assert.equal(at(dueFrom(undefined, Date.parse("2026-11-22T07:00:00Z"), ZONE)), "Sun 8:00 AM");
});

test("splitReady: the READY line gives the topic and headline", () => {
  assert.deepEqual(splitReady(WRITEUP).topic, "monitor research");
  assert.equal(splitReady(WRITEUP).headline, "top pick is the Dell S2725DS at $279");
  assert.doesNotMatch(splitReady(WRITEUP).body, /READY/);
  assert.equal(splitReady("No line here. More text.").headline, "No line here.");
});

test("an errand runs with read-only tools only, posts its write-up, notifies and is in the briefing once", async () => {
  const h = harness(
    brainWith(async (r) => {
      assert.match(r.prompt, /monitors under \$300/);
      assert.equal((await r.exec("web_search", { query: "monitors" })).ok, true);
      const refused = await r.exec("phone_send_sms", { to: "Mom", text: "hi" });
      assert.equal(refused.ok, false);
      assert.match(refused.text, /isn't available in a background errand/);
      assert.equal((await r.exec("run_powershell", { command: "x" })).ok, false);
      return WRITEUP;
    }),
  );
  const e = h.svc.add("Look into the best 27-inch monitors under $300", dueFrom(undefined, T0, ZONE));
  assert.equal(e.status, "queued");
  await h.svc.tick();
  const done = h.svc.get(e.id)!;
  assert.equal(done.status, "done");
  assert.equal(done.note, "top pick is the Dell S2725DS at $279");
  assert.equal(done.model, "Claude Sonnet 5.5");
  assert.deepEqual(h.tools, ["web_search"], "the refused tools never ran");
  assert.equal(h.posts.length, 1);
  assert.equal(h.posts[0].title, "Errand: Monitor research");
  assert.match(h.posts[0].text, /^\*\*Look into the best 27-inch monitors under \$300\*\*\n\n- \*\*Dell/);
  assert.deepEqual(h.notes, [{ title: "Monitor research is ready", body: "top pick is the Dell S2725DS at $279" }]);
  const b = h.svc.forBriefing();
  assert.equal(b.ready.length, 1);
  b.mark();
  assert.equal(h.svc.forBriefing().ready.length, 0);
});

test("the tool-call cap: past it the model is told to write the answer", async () => {
  let last = "";
  const h = harness(
    brainWith(async (r) => {
      for (let i = 0; i <= ERRAND_MAX_CALLS; i++) last = (await r.exec("fetch_page", { url: "https://x" })).text;
      return WRITEUP;
    }),
  );
  h.svc.add("Research flights to Denver in March", T0 + 3600_000);
  await h.svc.tick();
  assert.match(last, /Tool limit reached/);
  assert.equal(h.tools.length, ERRAND_MAX_CALLS);
});

test("no model free: the errand waits and says why; it never runs", async () => {
  let ran = false;
  const h = harness(async () => ({ wait: "No cloud model is signed in, and the local model isn't loaded (it isn't loaded just for this)." }));
  const e = h.svc.add("Research flights to Denver in March", T0 + 3600_000);
  await h.svc.tick();
  const w = h.svc.get(e.id)!;
  assert.equal(w.status, "queued");
  assert.match(w.note!, /isn't loaded/);
  assert.equal(ran, false);
  assert.equal(h.svc.forBriefing().waiting.length, 1);
});

test("one at a time, cancel while running, give up cleanly on the time cap, preempted ones go back in the queue", async () => {
  // Cancel while it runs: no write-up.
  let release!: () => void;
  const h = harness(brainWith((r) => new Promise((res, rej) => {
    release = () => res(WRITEUP);
    r.signal.addEventListener("abort", () => rej(new Error("aborted")));
  })));
  const a = h.svc.add("First errand please", T0 + 3600_000);
  const b = h.svc.add("Second errand please", T0 + 3600_000);
  const run = h.svc.tick();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(h.svc.get(a.id)!.status, "running");
  await h.svc.tick(); // busy: the second one waits
  assert.equal(h.svc.get(b.id)!.status, "queued");
  assert.equal(h.svc.cancel(a.id), true);
  await run;
  release();
  assert.equal(h.svc.get(a.id)!.status, "cancelled");
  assert.equal(h.posts.length, 0);

  // The time cap.
  const slow = harness(brainWith((r) => new Promise((_, rej) => r.signal.addEventListener("abort", () => rej(new Error("aborted"))))), { maxMs: 30 });
  const s = slow.svc.add("Something slow to research", T0 + 3600_000);
  await slow.svc.tick();
  assert.equal(slow.svc.get(s.id)!.status, "failed");
  assert.match(slow.svc.get(s.id)!.note!, /^Gave up after 1 minutes? without an answer\.$/);
  assert.equal(slow.notes[0].title, "Errand didn't finish");

  // Preempted by a live chat on the local model.
  const pre = harness(brainWith(async () => {
    throw new ErrandPreempted("preempted");
  }));
  const p = pre.svc.add("Local model errand", T0 + 3600_000);
  await pre.svc.tick();
  assert.equal(pre.svc.get(p.id)!.status, "queued");
  assert.equal(pre.posts.length, 0);
});

test("a restart puts a running errand back in the queue (and gives up after repeated restarts)", () => {
  const db = new Db(":memory:");
  const h = harness(async () => ({ wait: "x" }), {}, db);
  const e = h.svc.add("Survives restarts", T0 + 3600_000);
  for (let i = 0; i < 3; i++) {
    db.run("UPDATE errands SET status = 'running' WHERE id = ?", e.id);
    const again = harness(async () => ({ wait: "x" }), {}, db);
    const st = again.svc.get(e.id)!.status;
    assert.equal(st, i < 2 ? "queued" : "failed");
  }
});

test("errand tool: queues, says when, and says plainly when it has to wait; cancel by words", async () => {
  const h = harness(async () => ({ wait: "No cloud model is signed in, and gaming mode is on." }));
  const tool = errandTool(h.svc, { zone: () => ZONE, brain: async () => ({ wait: "No cloud model is signed in, and gaming mode is on." }), clock: () => T0 });
  const r = (await tool.run({ task: "Look into the best 27-inch monitors under $300" }, {} as never)) as ToolResult;
  assert.match(r.text, /^Errand queued, wanted tomorrow at 8:00/);
  assert.match(r.text, /can't start yet: No cloud model is signed in, and gaming mode is on\./);
  assert.deepEqual(r.undo?.kind, "errand");
  const c = (await tool.run({ task: "the monitor one", cancel: true }, {} as never)) as ToolResult;
  assert.match(c.text, /^Cancelled the errand: Look into the best 27-inch monitors/);
  assert.equal(h.svc.list()[0].status, "cancelled");
  // What the local model sent: no cancel flag; and "in 10 minutes" for "while I sleep".
  await tool.run({ task: "Compare the top three password managers", when: "in 10 minutes" }, {} as never);
  assert.ok(h.svc.list()[0].dueAt - T0 > 6 * 3600_000, "next morning, not in 10 minutes");
  const c2 = (await tool.run({ task: "cancel the password manager research errand" }, {} as never)) as ToolResult;
  assert.match(c2.text, /^Cancelled the errand: Compare the top three password managers/);
});

test("the local model's background turn never loads the model, and yields to a live turn", async () => {
  const { LlamaProvider } = await import("../src/providers/ollama.ts");
  let state = "idle";
  let held: { until: number | null } | null = null;
  let loads = 0;
  const server = {
    state: () => state,
    held: () => held,
    stateDetail: () => "",
    config: () => null,
    cpuModel: () => false,
    vision: () => false,
    numCtx: () => 32768,
    onState: () => () => {},
    ensureRunning: async () => void loads++,
    touch: () => {},
  };
  const p = new LlamaProvider(createLogger("t"), server as never, "http://127.0.0.1:9");
  const input = { conversationId: "e", model: "jarvis", system: "s", context: "", history: [], user: { text: "x" }, tools: [], voice: false, signal: new AbortController().signal };
  const hooks = { onDelta: () => {}, exec: async () => ({ ok: false, result: { text: "" } }) };
  await assert.rejects(p.runBackground(input, hooks), /isn't loaded/);
  state = "ready";
  held = { until: null };
  await assert.rejects(p.runBackground(input, hooks), /isn't loaded/);
  held = null;
  // A live turn holds the slot: the errand doesn't queue behind it.
  let done!: () => void;
  const live = p.slot.foreground(undefined, () => new Promise<void>((r) => (done = r)));
  assert.equal(await p.runBackground(input, hooks), null);
  done();
  await live;
  assert.equal(loads, 0, "never asked the server to load");
});
