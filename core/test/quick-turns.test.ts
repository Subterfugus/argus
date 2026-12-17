/**
 * Quick commands through a whole chat turn (chat.ts runTurn + core.ts quickTurn): a real Core in a temp dir with fake
 * bulbs (never the real lights) and a model that fails the test if it's asked. Also times the fast path.
 * Real clock on purpose: the timing is the point.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import type { ChatMessage, LightDevice, LightsStatus } from "@jarvis/protocol";
import { Core } from "../src/core.ts";
import { historyTranscript, type TurnInput } from "../src/providers/types.ts";
import { lightsTools, type LightsProvider, type LightsSetParams } from "../src/lights/index.ts";
import type { Client } from "../src/server.ts";
import { defineTool, type ToolDef } from "../src/tools/types.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

/** Fake bulbs: applies every set(), no network. `dead` ids never answer. */
function fakeLights(devices: LightDevice[], dead = new Set<string>()) {
  const calls: LightsSetParams[] = [];
  const st = (): LightsStatus => ({ provider: "aidot", signedIn: true, devices: devices.map((d) => ({ ...d })) });
  const provider: LightsProvider = {
    status: async () => st(),
    signIn: async () => st(),
    signOut: async () => st(),
    refresh: async () => st(),
    async set(p) {
      calls.push(p);
      const hit = devices.filter((d) => (p.room ? d.room === p.room : d.id === p.id));
      if (!hit.length) throw new Error("no such light");
      const live = hit.filter((d) => !dead.has(d.id));
      for (const d of hit) if (dead.has(d.id)) d.online = false;
      if (!live.length) throw new Error("That light didn't answer, so it may have lost power.");
      for (const d of live) Object.assign(d, p.on !== undefined ? { on: p.on } : {}, p.brightness !== undefined ? { brightness: p.brightness } : {}, p.color ? { color: p.color } : {});
      return st();
    },
  };
  return { provider, calls, devices };
}

const bedroom = (): LightDevice[] => [
  { id: "a", name: "Ceiling", room: "Bedroom", online: true, on: true, brightness: 80 },
  { id: "b", name: "Desk lamp", room: "Bedroom", online: true, on: true, brightness: 60 },
  { id: "c", name: "Hall", online: true, on: true },
];

function makeCore(devices = bedroom(), dead?: Set<string>) {
  const dataDir = tempDir("jarvis-quick-");
  const core = new Core({ dataDir, log: createLogger("test"), dev: true, noVoice: true, noLlm: true });
  const lights = fakeLights(devices, dead);
  void core.lights.close?.();
  (core as { lights: unknown }).lights = lights.provider;
  const done: ChatMessage[] = [];
  const created: ChatMessage[] = [];
  const doneAt: number[] = [];
  (core.hub as { emit: unknown }).emit = (ev: string, data: unknown) => {
    if (ev === "message.done") (done.push(data as ChatMessage), doneAt.push(performance.now()));
    if (ev === "message.created") created.push(data as ChatMessage);
  };
  (core.hub as { emitTo: unknown }).emitTo = () => {};
  (core.audio as { toast: unknown }).toast = () => {};
  (core.audio as { overlay: unknown }).overlay = () => {};
  const inputs: TurnInput[] = [];
  (core.providers.claude as { info: unknown }).info = async () => ({ available: true });
  core.providers.claude.runTurn = async (i, h) => {
    inputs.push(i);
    h.onDelta("model answer");
    return { text: "model answer" };
  };
  core.settings.patch({ ollamaHelpers: false, provider: "claude" });
  return {
    core,
    lights,
    done,
    created,
    doneAt,
    modelTurns: () => inputs.length,
    inputs,
    async close() {
      core.timers.dispose();
      core.chat.cancelAll();
      core.confirm.cancelAll();
      core.fileIndex.stop();
      core.db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

async function until(f: () => boolean, ms = 4000) {
  const t0 = Date.now();
  while (!f()) {
    if (Date.now() - t0 > ms) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 2));
  }
}

test("'turn the lights off' from the PC: no model, every light off, a short reply saved with its tool chip", async () => {
  const t = makeCore();
  try {
    const r = t.core.chat.send({ text: "Hey Argus, turn the lights off please", source: "desktop-text" }, null);
    await until(() => t.done.length === 1);
    const reply = t.done[0]!;
    assert.equal(reply.text, "Lights off.");
    assert.equal(reply.modelLabel, "Quick command");
    assert.equal(reply.toolCalls?.length, 1);
    assert.equal(reply.toolCalls![0]!.name, "lights_set");
    assert.equal(reply.toolCalls![0]!.status, "done");
    assert.equal(t.modelTurns(), 0, "the model was never asked");
    assert.ok(t.lights.devices.every((d) => d.on === false), "every light is off");
    assert.deepEqual(t.lights.calls.map((c) => c.room ?? c.id), ["Bedroom", "c"]);
    // Saved like any turn.
    const msgs = t.core.chat.get(r.conversationId).messages;
    assert.deepEqual(
      msgs.map((m) => [m.role, m.text]),
      [
        ["user", "Hey Argus, turn the lights off please"],
        ["assistant", "Lights off."],
      ],
    );
  } finally {
    await t.close();
  }
});

test("a light that doesn't answer is named in the reply; the rest still change", async () => {
  const t = makeCore([{ id: "a", name: "Ceiling", room: "Bedroom", online: true, on: true }, { id: "c", name: "Hall", online: true, on: true }], new Set(["c"]));
  try {
    t.core.chat.send({ text: "lights off", source: "phone-voice" }, null);
    await until(() => t.done.length === 1);
    assert.equal(t.done[0]!.text, "Lights off, but Hall didn't answer.");
    assert.equal(t.lights.devices[0]!.on, false);
  } finally {
    await t.close();
  }
});

test("presets, a timer and a reminder go through the same path; anything else reaches the model", async () => {
  const t = makeCore();
  try {
    const r = t.core.chat.send({ text: "movie mode", source: "desktop-voice" }, null);
    await until(() => t.done.length === 1);
    assert.equal(t.done[0]!.text, "Movie lights.");
    assert.ok(t.lights.devices.every((d) => d.brightness === 12));
    t.core.chat.send({ text: "timer 10 minutes", source: "phone-text", conversationId: r.conversationId }, null);
    await until(() => t.done.length === 2);
    assert.equal(t.done[1]!.text, "Timer set for 10 minutes.");
    t.core.chat.send({ text: "remind me in 20 minutes to check the oven", source: "phone-text", conversationId: r.conversationId }, null);
    await until(() => t.done.length === 3);
    // Real clock: 20 minutes from 11:40 is said "noon" / "midnight tomorrow" (failed at 23:40 once).
    assert.match(t.done[2]!.text, /^Reminder set for (\d{1,2}(:\d\d)? (am|pm)|noon|midnight)( tomorrow)?\.$/);
    const timers = t.core.timers.pending();
    assert.ok(timers.some((x) => x.kind === "timer"));
    assert.ok(timers.some((x) => x.kind === "reminder" && x.label === "Check the oven"));
    assert.equal(t.modelTurns(), 0);
    t.core.chat.send({ text: "why are the lights so dim", source: "desktop-text", conversationId: r.conversationId }, null);
    await until(() => t.done.length === 4);
    assert.equal(t.done[3]!.text, "model answer");
    assert.equal(t.modelTurns(), 1);
  } finally {
    await t.close();
  }
});

test("an alarm from a phone goes to that phone's clock app; from the PC it's the model's", async () => {
  const t = makeCore();
  try {
    const set: Record<string, unknown>[] = [];
    const tool = defineTool({
      name: "phone_set_alarm",
      description: "Set an alarm on the phone.",
      parameters: { type: "object", properties: { hour: { type: "integer" }, minute: { type: "integer" }, label: { type: "string" } }, required: ["hour"] },
      risk: "safe",
      label: () => "Setting an alarm",
      run: async (a: Record<string, unknown>) => (set.push(a), "Alarm set."),
    }) as ToolDef;
    t.core.registry.register([{ ...tool, deviceId: "ph1", deviceName: "Pixel" } as ToolDef]);
    const phone = { id: "c1", auth: "device", device: { id: "ph1", name: "Pixel", kind: "android", appVersion: "1.17.0" }, tools: [], remote: true, alive: true, connectedAt: 0 } as unknown as Client;
    t.core.chat.send({ text: "set an alarm for 6:45 am", source: "phone-voice" }, phone);
    await until(() => t.done.length === 1);
    assert.equal(t.done[0]!.text, "Alarm set for 6:45 am.");
    assert.deepEqual(set, [{ hour: 6, minute: 45 }]);
    t.core.chat.send({ text: "set an alarm for 6:45 am", source: "desktop-text" }, null);
    await until(() => t.done.length === 2);
    assert.equal(t.done[1]!.text, "model answer");
  } finally {
    await t.close();
  }
});

test("lights_set from a model with no light or room sets every light (it used to fail and the model listed them first)", async () => {
  const f = fakeLights(bedroom());
  const tool = lightsTools(() => f.provider).find((x) => x.name === "lights_set")!;
  const ctx = {} as Parameters<ToolDef["run"]>[1];
  const r = (await tool.run({ on: false }, ctx)) as { text: string };
  assert.equal(r.text, "Done (all 3 lights).");
  assert.ok(f.devices.every((d) => d.on === false));
});

test("timing: a quick command takes well under 100 ms of core time with fake bulbs", async () => {
  const t = makeCore();
  try {
    const ms: number[] = [];
    let conversationId: string | undefined;
    const cpu0 = process.cpuUsage();
    for (let i = 0; i < 20; i++) {
      const t0 = performance.now();
      const r = t.core.chat.send({ text: i % 2 ? "lights on" : "lights off", source: "phone-text", ...(conversationId ? { conversationId } : {}) }, null);
      conversationId = r.conversationId;
      await until(() => t.done.length === i + 1);
      ms.push(t.doneAt[i]! - t0);
    }
    const cpu = process.cpuUsage(cpu0);
    const cpuPerTurn = (cpu.user + cpu.system) / 1000 / 20;
    ms.sort((a, b) => a - b);
    const median = ms[10]!;
    const worst = ms.at(-1)!;
    console.log(`quick command, send → message.done: median ${median.toFixed(1)} ms, worst ${worst.toFixed(1)} ms, CPU ${cpuPerTurn.toFixed(1)} ms a turn (20 turns)`);
    // CPU time, not the wall clock: on a busy machine (other suites running) the wall-clock median was 150-220 ms for
    // the same work, ~10 ms when idle. The model path this replaces took seconds.
    assert.ok(cpuPerTurn < 100, `${cpuPerTurn} ms of CPU a turn`);
    assert.equal(t.modelTurns(), 0);
  } finally {
    await t.close();
  }
});

test("a model that resumes its own session is told what quick commands did since it last answered", async () => {
  const t = makeCore();
  try {
    const r = t.core.chat.send({ text: "what's up", source: "desktop-text" }, null);
    await until(() => t.done.length === 1);
    t.core.db.run("UPDATE conversations SET session_json = ? WHERE id = ?", JSON.stringify({ claudeSessionId: "s1" }), r.conversationId);
    t.core.chat.send({ text: "lights off", source: "phone-voice", conversationId: r.conversationId }, null);
    await until(() => t.done.length === 2);
    t.core.chat.send({ text: "and how bright were they?", source: "desktop-text", conversationId: r.conversationId }, null);
    await until(() => t.done.length === 3);
    assert.match(t.inputs[1]!.context, /Done without you since your last reply: "lights off" → "Lights off\."/);
    // Told once.
    t.core.chat.send({ text: "thanks", source: "desktop-text", conversationId: r.conversationId }, null);
    await until(() => t.done.length === 4);
    assert.doesNotMatch(t.inputs[2]!.context, /Done without you/);
  } finally {
    await t.close();
  }
});

test("a room named in the middle ('turn the lights in the bedroom off') sets only that room, through a real Core", async () => {
  // Core's room lookup once had a regex that could never match ("\b" saved as backspace characters), so every room
  // command went to the model. This checks the rooms really reach the matcher.
  const t = makeCore();
  try {
    t.core.chat.send({ text: "turn the lights in the bedroom off", source: "phone-voice" }, null);
    await until(() => t.done.length === 1);
    assert.equal(t.done[0]!.text, "Bedroom lights off.");
    assert.equal(t.modelTurns(), 0);
    assert.deepEqual(t.lights.calls.map((c) => c.room ?? c.id), ["Bedroom"]);
    assert.equal(t.lights.devices.find((d) => d.name === "Hall")!.on, true, "the hall light wasn't touched");
    t.core.chat.send({ text: "turn on the bedroom lights", source: "phone-voice" }, null);
    await until(() => t.done.length === 2);
    assert.equal(t.done[1]!.text, "Bedroom lights on.");
  } finally {
    await t.close();
  }
});

test("'Try again' on a quick reply asks the model; it doesn't run the same tool again", async () => {
  const t = makeCore();
  try {
    const r = t.core.chat.send({ text: "lights off", source: "desktop-text" }, null);
    await until(() => t.done.length === 1);
    assert.equal(t.lights.calls.length, 2);
    t.core.chat.retry({ conversationId: r.conversationId }, null);
    await until(() => t.done.length === 2);
    assert.equal(t.done[1]!.text, "model answer");
    assert.equal(t.modelTurns(), 1);
    assert.equal(t.lights.calls.length, 2, "no second lights_set");
  } finally {
    await t.close();
  }
});

test("a quick turn still calls off a waiting reminder call, but leaves held notices and offers for the model's next turn", async () => {
  const t = makeCore();
  try {
    const acks: string[] = [];
    const ack = t.core.reminderCalls.ackAll.bind(t.core.reminderCalls);
    t.core.reminderCalls.ackAll = ((why: string) => (acks.push(why), ack(why))) as typeof t.core.reminderCalls.ackAll;
    let taken = 0;
    t.core.proactive.turnNotes = () => (taken++, ["HELD: Mom called"]);
    const r = t.core.chat.send({ text: "lights off", source: "phone-voice" }, null);
    await until(() => t.done.length === 1);
    assert.equal(t.done[0]!.text, "Lights off.");
    assert.equal(acks.length, 1, "talking to Argus acknowledges a reminder that's about to call");
    assert.equal(taken, 0, "nothing held was taken by a reply that can't say it");
    t.core.chat.send({ text: "anything else?", source: "phone-voice", conversationId: r.conversationId }, null);
    await until(() => t.done.length === 2);
    assert.equal(taken, 1);
    assert.match(t.inputs[0]!.context, /HELD: Mom called/);
  } finally {
    await t.close();
  }
});

test("quick commands are still told to the chat's own session after a turn that ran on another model (prebuild review 2026-12-03)", async () => {
  // A browser request thinks with Opus for that turn only, without the chat's saved session: it used to take the
  // "Done without you…" list and drop it, so the chat's own session never heard of the quick exchanges.
  const t = makeCore();
  try {
    const r = t.core.chat.send({ text: "what's up", source: "desktop-text" }, null);
    await until(() => t.done.length === 1);
    t.core.db.run("UPDATE conversations SET session_json = ? WHERE id = ?", JSON.stringify({ claudeSessionId: "s1" }), r.conversationId);
    t.core.chat.send({ text: "lights off", source: "phone-voice", conversationId: r.conversationId }, null);
    await until(() => t.done.length === 2);
    // This one turn on another model (as a browser request runs on Opus while the chat is on Haiku).
    const deps = (t.core.chat as unknown as { d: { agentTurn?: unknown } }).d;
    const agentTurn = deps.agentTurn;
    deps.agentTurn = async () => ({ provider: "claude", model: "claude-sonnet-5-5" });
    t.core.chat.send({ text: "summarize this page", source: "desktop-text", conversationId: r.conversationId }, null);
    await until(() => t.done.length === 3);
    deps.agentTurn = agentTurn;
    t.core.chat.send({ text: "and how bright were they?", source: "desktop-text", conversationId: r.conversationId }, null);
    await until(() => t.done.length === 4);
    // Both models now start fresh and receive the quick exchange in history, exactly once.
    for (const input of t.inputs.slice(1, 3)) {
      assert.equal(input.session, undefined);
      assert.match(historyTranscript(input.history), /User: lights off\nAssistant: Lights off\./);
      assert.doesNotMatch(input.context, /Done without you/);
    }
  } finally {
    await t.close();
  }
});
