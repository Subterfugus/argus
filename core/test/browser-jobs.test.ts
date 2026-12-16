/**
 * A browser job as the phone sees it (1.19): `browser.job` while browser_task runs (its words, the step, its chat),
 * null when it ends, and Stop (`browser.stop`, the phone's notification) ending the loop with a report instead of an
 * error. No browser: a stand-in `browser` tool and a scripted loop.
 */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import os from "node:os";
import type { BrowserJobState, Settings } from "@jarvis/protocol";
import { BrowserJobs } from "../src/browser/jobs.ts";
import { browserTaskTool, type BrowserAgentBrain } from "../src/browser/tools.ts";
import { defineTool, type ToolDef } from "../src/tools/types.ts";
import { ToolRegistry, ToolRunner, type TurnToolState } from "../src/tools/runner.ts";
import { createLogger } from "../src/util/log.ts";

function rig(brain: BrowserAgentBrain, stepMs = 0) {
  const seen: (BrowserJobState | null)[] = [];
  const jobs = new BrowserJobs({ log: createLogger("test"), emit: (s) => seen.push(s), browser: () => "app" });
  const browser = defineTool<{ action: string }>({
    name: "browser",
    description: "stand-in",
    parameters: { type: "object", properties: { action: { type: "string" } }, required: ["action"] },
    risk: "safe",
    label: (a) => `Browser: ${a.action}`,
    async run(a) {
      if (stepMs) await new Promise((r) => setTimeout(r, stepMs));
      return { text: `did ${a.action}` };
    },
  }) as ToolDef;
  const task = browserTaskTool({ brain: async () => brain, browser, jobs }) as ToolDef;
  const registry = new ToolRegistry(() => [], async () => ({ ok: false, result: "" }));
  registry.register([browser, task]);
  const settings = { autonomy: "full", provider: "claude", model: "claude-opus-5-5" } as unknown as Settings;
  const runner = new ToolRunner({ registry, log: createLogger("test"), dataDir: os.tmpdir(), settings: () => settings, isGranted: () => false, services: {} });
  const turn: TurnToolState = {
    conversationId: "c7",
    messageId: "m1",
    tier: "frontier",
    voice: false,
    signal: new AbortController().signal,
    calls: [],
    emit: () => {},
    confirm: async () => true,
  };
  return { jobs, seen, run: (t: string) => runner.exec(turn, "browser_task", { task: t }) };
}

describe("browser jobs for the phone", () => {
  it("says a job is running, follows its steps, and clears when it ends", async () => {
    let mid: BrowserJobState | null = null;
    let r!: ReturnType<typeof rig>;
    r = rig({
      label: "scripted",
      async run(x) {
        await x.exec("browser", { action: "open" });
        await x.exec("browser", { action: "snapshot" });
        mid = r.jobs.state();
        return "Done: found it.";
      },
    });
    const out = await r.run("Find the opening hours of the library");
    assert.equal(out.ok, true, out.result.text);
    assert.match(out.result.text, /^Done: found it\./);
    assert.deepEqual({ ...mid!, step: undefined }, { active: true, task: "Find the opening hours of the library", steps: 2, step: undefined, conversationId: "c7", browser: "app" });
    assert.equal(r.seen[0]?.steps, 0);
    assert.equal(r.seen.at(-1), null);
    assert.equal(r.jobs.state(), null);
  });

  it("Stop ends the loop with what it got to, not an error, and no step runs after it", async () => {
    let afterStop: { ok: boolean; text: string } | undefined;
    let r!: ReturnType<typeof rig>;
    r = rig({
      label: "scripted",
      run: (x) =>
        new Promise<string>((resolve, reject) => {
          void (async () => {
            await x.exec("browser", { action: "open" });
            assert.equal(r.jobs.stop("you pressed Stop on your phone"), true);
            const next = await x.exec("browser", { action: "click" });
            afterStop = { ok: next.ok, text: next.result.text };
            // A real loop rejects once its signal aborts.
            if (x.signal.aborted) reject(new Error("aborted"));
            else resolve("kept going");
          })();
        }),
    });
    const out = await r.run("Book a table");
    assert.equal(out.ok, true, out.result.text);
    assert.match(out.result.text, /^Stopped: you pressed Stop on your phone\./);
    assert.match(out.result.text, /\(1 browser step, scripted\.\)/);
    assert.equal(afterStop?.ok, false);
    assert.match(afterStop!.text, /^Stopped: you pressed Stop on your phone/);
    assert.equal(r.jobs.state(), null);
    assert.equal(r.jobs.stop("again"), false, "nothing left to stop");
  });

  it("a loop that ends mid-step (a provider dropping its tool call on Stop) waits for that step before reporting", async () => {
    let stepDone = false;
    let r!: ReturnType<typeof rig>;
    r = rig(
      {
        label: "scripted",
        run: (x) =>
          new Promise<string>((_resolve, reject) => {
            // The step starts, Stop comes, and the loop ends at once without waiting for the step (as Codex's does).
            void x.exec("browser", { action: "click" }).then(() => (stepDone = true));
            setTimeout(() => {
              r.jobs.stop("you pressed Stop on your phone");
              reject(new Error("aborted"));
            }, 5);
          }),
      },
      80,
    );
    const out = await r.run("Book a table");
    assert.equal(stepDone, true, "the step under way finished before the job was reported");
    assert.match(out.result.text, /^Stopped: you pressed Stop on your phone\./);
    assert.equal(r.jobs.state(), null);
  });

  it("a failing loop still clears the phone's notification", async () => {
    const r = rig({ label: "scripted", run: async () => { throw new Error("model fell over"); } });
    const out = await r.run("Anything");
    assert.equal(out.ok, false);
    assert.equal(r.seen.at(-1), null);
  });

  it("two jobs at once: the newest shows, with how many more; Stop ends both", () => {
    const seen: (BrowserJobState | null)[] = [];
    const jobs = new BrowserJobs({ log: createLogger("test"), emit: (s) => seen.push(s) });
    const a = jobs.begin("first", "c1", new AbortController().signal);
    const b = jobs.begin("second", "c2", new AbortController().signal);
    assert.equal(jobs.state()?.task, "second");
    assert.equal(jobs.state()?.more, 1);
    jobs.stepped(a, 3, "Typing"); // not the one shown: no event
    assert.equal(seen.length, 2);
    assert.equal(jobs.stop("you pressed Stop"), true);
    assert.ok(a.ac.signal.aborted && b.ac.signal.aborted);
    jobs.end(b);
    assert.equal(jobs.state()?.task, "first");
    jobs.end(a);
    assert.equal(seen.at(-1), null);
  });

  it("a turn cancelled from the chat aborts the job too", () => {
    const jobs = new BrowserJobs({ log: createLogger("test") });
    const turn = new AbortController();
    const j = jobs.begin("x", "c1", turn.signal);
    turn.abort();
    assert.equal(j.ac.signal.aborted, true);
    assert.equal(j.stopReason, undefined);
  });
});
