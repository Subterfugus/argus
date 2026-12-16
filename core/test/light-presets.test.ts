import { test } from "node:test";
import assert from "node:assert/strict";
import type { LightDevice, LightsStatus } from "@jarvis/protocol";
import type { LightsProvider, LightsSetParams } from "../src/lights/index.ts";
import { lightsTools } from "../src/lights/index.ts";
import { BUILT_IN_PRESETS, LightPresets } from "../src/lights/presets.ts";

/** Fake lights: records every set() and applies it, no network. */
function fake(devices: LightDevice[]) {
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
      for (const d of hit) Object.assign(d, p.on !== undefined ? { on: p.on } : {}, p.brightness !== undefined ? { brightness: p.brightness } : {}, p.colorTemp ? { colorTemp: p.colorTemp, color: undefined } : {}, p.color ? { color: p.color } : {});
      return st();
    },
  };
  let saved: string | undefined;
  const presets = new LightPresets({ load: () => saved, save: (j) => (saved = j) }, () => provider);
  return { calls, provider, presets, devices };
}

const lamps = (): LightDevice[] => [
  { id: "a", name: "Desk lamp", room: "Office", online: true, on: true, brightness: 80, colorTemp: 4000 },
  { id: "b", name: "Ceiling", room: "Office", online: true, on: false },
  { id: "c", name: "Bedside", room: "Bedroom", online: true, on: true, brightness: 30, color: "#ff0000", supportsColor: true },
  { id: "d", name: "Hall", online: true, on: true, brightness: 50 },
];

test("built-in presets apply per room, plus room-less lights one by one", async () => {
  const f = fake(lamps());
  const r = await f.presets.apply("movie mode");
  assert.equal(r.preset.id, "movie");
  assert.deepEqual(
    f.calls.map((c) => c.room ?? c.id),
    ["Office", "Bedroom", "d"],
  );
  assert.ok(f.calls.every((c) => c.on === true && c.brightness === 12 && c.colorTemp === 2400));
  f.calls.length = 0;
  await f.presets.apply("night light", "bedroom");
  assert.deepEqual(f.calls, [{ room: "Bedroom", on: true, brightness: 3, colorTemp: 2200 }]);
  await assert.rejects(f.presets.apply("disco"), /No lighting preset/);
  await assert.rejects(f.presets.apply("relax", "Garage"), /No room called/);
});

test("saved presets snapshot the lights and bring them back", async () => {
  const f = fake(lamps());
  const list = await f.presets.save("Reading");
  const mine = list.find((p) => p.name === "Reading")!;
  assert.ok(mine && !mine.builtIn);
  assert.deepEqual(mine.lights!.find((l) => l.id === "c"), { id: "c", name: "Bedside", on: true, brightness: 30, color: "#ff0000" });
  assert.deepEqual(mine.lights!.find((l) => l.id === "b"), { id: "b", name: "Ceiling", on: false });
  await f.presets.apply("all off");
  assert.ok(f.devices.every((d) => !d.on));
  f.calls.length = 0;
  await f.presets.apply("reading");
  assert.equal(f.devices.find((d) => d.id === "a")!.on, true);
  assert.equal(f.devices.find((d) => d.id === "a")!.brightness, 80);
  assert.equal(f.devices.find((d) => d.id === "c")!.color, "#ff0000");
  assert.equal(f.devices.find((d) => d.id === "b")!.on, false);
  // Same name replaces; built-in names are refused; delete works, built-ins can't be deleted.
  assert.equal((await f.presets.save("reading")).filter((p) => p.name.toLowerCase() === "reading").length, 1);
  await assert.rejects(f.presets.save("Bright"), /built-in/);
  await assert.rejects(f.presets.save("  "), /name/);
  assert.throws(() => f.presets.delete("movie"), /can't be deleted/);
  const after = f.presets.delete(f.presets.find("reading")!.id);
  assert.equal(after.length, BUILT_IN_PRESETS.length);
});

test("one room can be saved on its own", async () => {
  const f = fake(lamps());
  const list = await f.presets.save("Bed", "bedroom");
  assert.deepEqual(list.at(-1)!.lights!.map((l) => l.id), ["c"]);
  assert.equal(list.at(-1)!.room, "bedroom");
});

test("lights_preset and lights_save_preset tools", async () => {
  const f = fake(lamps());
  let emitted = 0;
  const tools = lightsTools(() => f.provider, () => f.presets, () => emitted++);
  const apply = tools.find((t) => t.name === "lights_preset")!;
  const save = tools.find((t) => t.name === "lights_save_preset")!;
  const ctx = {} as never;
  const out = (await apply.run({ preset: "Focus" }, ctx)) as { text: string };
  assert.match(out.text, /Applied "Focus"/);
  await assert.rejects(Promise.resolve(apply.run({ preset: "rave" }, ctx)), /Presets: Bright, Focus/);
  await save.run({ name: "Evening" }, ctx);
  assert.equal(emitted, 1);
  const listed = (await tools.find((t) => t.name === "lights_list")!.run({}, ctx)) as string;
  assert.match(listed, /Presets \(lights_preset\):[\s\S]*Evening: saved \(4 lights\)/);
});
