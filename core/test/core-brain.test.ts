/** Core's own uses of the cloud brains: calls and background work run without web tools; brain notices reach every device once. */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { Core } from "../src/core.ts";
import type { TurnInput } from "../src/providers/types.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

function withCore(fn: (core: Core, inputs: TurnInput[]) => Promise<void>) {
  return async () => {
    const dataDir = tempDir("jarvis-brain-");
    const core = new Core({ dataDir, log: createLogger("test"), dev: true, noVoice: true, noLlm: true });
    const inputs: TurnInput[] = [];
    const claude = core.providers.claude as unknown as Record<string, unknown>;
    claude.info = async () => ({ id: "claude", label: "Claude Code", available: true, models: [] });
    claude.runTurn = async (i: TurnInput) => (inputs.push(i), { text: '{"memories":[]}' });
    try {
      await fn(core, inputs);
    } finally {
      core.timers.dispose();
      core.db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  };
}

test(
  "a phone call's brain and memory extraction run with the provider's web search off",
  withCore(async (core, inputs) => {
    const any = core as unknown as Record<string, (...a: unknown[]) => Promise<unknown>>;
    core.settings.patch({ provider: "claude" });
    await any.callBrain!.call(core, "system", "say hello", () => {}, new AbortController().signal);
    await any.extractionComplete!.call(core, "Extract memories.", "user: I like tea", {});
    assert.equal(inputs.length, 2);
    for (const i of inputs) assert.equal(i.builtinWeb, false);
  }),
);

test(
  "a brain notice goes to every device as a warning, and is held for phones that connect later",
  withCore(async (core) => {
    const sent: { ev: string; data: Record<string, unknown> }[] = [];
    (core.hub as unknown as { emit: unknown }).emit = (ev: string, data: Record<string, unknown>) => sent.push({ ev, data });
    (core as unknown as { brainNotice(n: object): void }).brainNotice({ key: "claude:limit", title: "Claude has hit its usage limit", body: "It resets at 1:00 AM." });
    const n = sent.find((s) => s.ev === "notify");
    assert.ok(n);
    assert.equal(n.data.title, "Claude has hit its usage limit");
    assert.equal(n.data.level, "warning");
    assert.equal((core as unknown as { heldNotices: unknown[] }).heldNotices.length, 1);
  }),
);

test(
  "a sign-in lost mid-turn reaches Settings: setup.status goes out with claude false, so the Sign in button shows",
  withCore(async (core) => {
    const sent: { ev: string; data: Record<string, unknown> }[] = [];
    (core.hub as unknown as { emit: unknown }).emit = (ev: string, data: Record<string, unknown>) => sent.push({ ev, data });
    // The provider's view after a turn was refused for its sign-in (`signedOut` in claude.ts).
    const claude = core.providers.claude as unknown as Record<string, unknown>;
    claude.checkStatus = async () => ({ ok: false, detail: "Claude signed this account out." });
    claude.info = async () => ({ id: "claude", label: "Claude Code", available: false, models: [] });
    (core.providers.codex as unknown as Record<string, unknown>).checkStatus = async () => ({ ok: false, detail: "" });
    (core as unknown as { brainNotice(n: object): void }).brainNotice({ key: "claude:auth:1", title: "Claude signed out", body: "Sign in again." });
    for (let i = 0; i < 50 && !sent.some((s) => s.ev === "setup.status"); i++) await new Promise((r) => setTimeout(r, 50));
    const st = sent.find((s) => s.ev === "setup.status");
    assert.ok(st, "setup.status was sent");
    assert.equal(st.data.claude, false);
    assert.ok(sent.some((s) => s.ev === "providers.updated"));
  }),
);
