import { test } from "node:test";
import assert from "node:assert/strict";
import type { LightDevice, LightsStatus } from "@jarvis/protocol";
import type { LightsProvider, LightsSetParams } from "../src/lights/index.ts";
import { lightsTools } from "../src/lights/index.ts";
import { IgnoredLights } from "../src/lights/ignored.ts";
import { LightPresets } from "../src/lights/presets.ts";

/** Fake lights: records every set() and applies it, no network. The thrown-away bulb is offline. */
function fake() {
  const devices: LightDevice[] = [
    { id: "a", name: "Desk lamp", room: "Office", online: true, on: false, brightness: 80 },
    { id: "b", name: "Ceiling", room: "Office", online: true, on: false },
    { id: "x", name: "Old lamp", room: "Office", online: false },
    { id: "c", name: "Bedside", room: "Bedroom", online: true, on: false },
  ];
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
      for (const d of hit) if (p.on !== undefined) d.on = p.on;
      return st();
    },
  };
  let saved: string | undefined;
  const ignored = new IgnoredLights({ load: () => saved, save: (j) => (saved = j) }, () => provider);
  return { calls, devices, provider, ignored, saved: () => saved };
}

test("ignored lights vanish from the assistant's view but stay flagged for Settings", async () => {
  const f = fake();
  const marked = await f.ignored.set("x", true);
  assert.equal(marked.devices.find((d) => d.id === "x")!.ignored, true);
  assert.equal(marked.devices.length, 4);
  assert.deepEqual(JSON.parse(f.saved()!), ["x"]);
  const view = await f.ignored.view().status();
  assert.deepEqual(view.devices.map((d) => d.id), ["a", "b", "c"]);
  // Persisted: a new instance remembers it.
  const again = new IgnoredLights({ load: () => f.saved(), save: () => {} }, () => f.provider);
  assert.ok(again.has("x"));
  // Stop ignoring.
  const back = await f.ignored.set("x", false);
  assert.equal(back.devices.find((d) => d.id === "x")!.ignored, undefined);
  await assert.rejects(f.ignored.set("nope", true), /isn't on the account/);
});

test("a room with an ignored light is set light by light, skipping it", async () => {
  const f = fake();
  await f.ignored.set("x", true);
  await f.ignored.view().set({ room: "office", on: true });
  assert.deepEqual(f.calls, [
    { on: true, id: "a" },
    { on: true, id: "b" },
  ]);
  f.calls.length = 0;
  // A room without ignored lights still goes as one room command.
  await f.ignored.view().set({ room: "Bedroom", on: true });
  assert.deepEqual(f.calls, [{ room: "Bedroom", on: true }]);
  // Naming the ignored light says so, instead of trying it.
  await assert.rejects(f.ignored.view().set({ id: "Old lamp", on: true }), /ignored/);
  await assert.rejects(f.ignored.view().set({ id: "Garage", on: true }), /No light called/);
});

test("presets and tools never touch or mention ignored lights", async () => {
  const f = fake();
  await f.ignored.set("x", true);
  const view = f.ignored.view();
  let saved: string | undefined;
  const presets = new LightPresets({ load: () => saved, save: (j) => (saved = j) }, () => view);
  await presets.apply("bright");
  assert.ok(f.calls.every((c) => c.id !== "x"));
  const list = await presets.save("Evening");
  assert.ok(!list.at(-1)!.lights!.some((l) => l.id === "x"));
  const tools = lightsTools(() => view, () => presets);
  const listed = (await tools.find((t) => t.name === "lights_list")!.run({}, {} as never)) as string;
  assert.doesNotMatch(listed, /Old lamp|offline/);
});
