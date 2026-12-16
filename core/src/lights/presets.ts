/**
 * Lighting presets: a few built-in looks (warm-to-cool whites only, so every bulb can do them) plus the
 * user's own, saved as a snapshot of how the lights are right now. Custom presets live in the database
 * (meta "lightPresets"), on the main PC only; laptops and phones reach them through the same RPCs.
 */
import type { LightPreset, LightPresetLight, LightsStatus } from "@jarvis/protocol";
import type { LightsProvider, LightsSetParams } from "./index.ts";

export const BUILT_IN_PRESETS: LightPreset[] = [
  { id: "bright", name: "Bright", builtIn: true, look: { on: true, brightness: 100, colorTemp: 5000 } },
  { id: "focus", name: "Focus", builtIn: true, look: { on: true, brightness: 90, colorTemp: 5600 } },
  { id: "relax", name: "Relax", builtIn: true, look: { on: true, brightness: 45, colorTemp: 2700 } },
  { id: "movie", name: "Movie", builtIn: true, look: { on: true, brightness: 12, colorTemp: 2400 } },
  { id: "night", name: "Night light", builtIn: true, look: { on: true, brightness: 3, colorTemp: 2200 } },
  { id: "off", name: "All off", builtIn: true, look: { on: false } },
];

export const MAX_CUSTOM_PRESETS = 30;

export interface PresetStore {
  load(): string | undefined;
  save(json: string): void;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export class LightPresets {
  constructor(
    private store: PresetStore,
    private lights: () => LightsProvider,
  ) {}

  private custom(): LightPreset[] {
    try {
      const raw = JSON.parse(this.store.load() ?? "[]") as unknown;
      return Array.isArray(raw) ? (raw as LightPreset[]).filter((p) => p && typeof p.id === "string" && typeof p.name === "string") : [];
    } catch {
      return [];
    }
  }

  list(): LightPreset[] {
    return [...BUILT_IN_PRESETS, ...this.custom()];
  }

  /** By id, or by name forgivingly ("movie", "movie mode", "the night light"). */
  find(nameOrId: string): LightPreset | undefined {
    const all = this.list();
    const q = norm(nameOrId).replace(/^(the|my) /, "").replace(/ (mode|preset|scene|lights?)$/, "");
    if (!q) return undefined;
    return (
      all.find((p) => p.id === nameOrId) ??
      all.find((p) => norm(p.name) === q) ??
      all.find((p) => norm(p.name).startsWith(q) || q.startsWith(norm(p.name))) ??
      all.find((p) => norm(p.name).includes(q))
    );
  }

  /** Apply a preset to every light, or to one room's lights. */
  async apply(nameOrId: string, room?: string): Promise<{ preset: LightPreset; status: LightsStatus }> {
    const preset = this.find(nameOrId);
    if (!preset) throw new Error(`No lighting preset called "${nameOrId}".`);
    const lights = this.lights();
    const status = await lights.status();
    if (!status.signedIn) throw new Error("Lights aren't connected yet.");
    const inRoom = (r?: string) => !room || norm(r ?? "") === norm(room);
    if (room && !status.devices.some((d) => inRoom(d.room))) throw new Error(`No room called "${room}".`);

    const calls: LightsSetParams[] = [];
    if (preset.lights?.length) {
      const known = new Set(status.devices.filter((d) => inRoom(d.room)).map((d) => d.id));
      for (const l of preset.lights) if (known.has(l.id)) calls.push(snapshotCall(l));
      if (!calls.length) throw new Error(room ? `"${preset.name}" doesn't include any lights in ${room}.` : `None of the lights in "${preset.name}" are on this account any more.`);
    } else if (preset.look) {
      const look = preset.look;
      const rooms = new Set(status.devices.filter((d) => d.room && inRoom(d.room)).map((d) => d.room!));
      for (const r of rooms) calls.push({ room: r, ...look });
      // Lights without a room are reached one by one (only when no room was asked for).
      if (!room) for (const d of status.devices) if (!d.room) calls.push({ id: d.id, ...look });
    }

    const results = await Promise.allSettled(calls.map((c) => lights.set(c)));
    const ok = results.filter((r): r is PromiseFulfilledResult<LightsStatus> => r.status === "fulfilled");
    if (!ok.length) {
      const first = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
      throw first?.reason instanceof Error ? first.reason : new Error("The lights didn't respond.");
    }
    return { preset, status: ok.at(-1)!.value };
  }

  /** Save how the lights are right now (all of them, or one room's) as a preset. Same name replaces it. */
  async save(name: string, room?: string): Promise<LightPreset[]> {
    const clean = name.replace(/\s+/g, " ").trim();
    if (!clean) throw new Error("Give the preset a name.");
    if (clean.length > 40) throw new Error("Keep the name under 40 characters.");
    const builtIn = BUILT_IN_PRESETS.find((p) => norm(p.name) === norm(clean));
    if (builtIn) throw new Error(`"${builtIn.name}" is a built-in preset. Pick another name.`);
    const status = await this.lights().status();
    if (!status.signedIn) throw new Error("Lights aren't connected yet.");
    const inRoom = (r?: string) => !room || norm(r ?? "") === norm(room);
    const lights: LightPresetLight[] = status.devices
      .filter((d) => d.online && d.on !== undefined && inRoom(d.room))
      .map((d) => ({
        id: d.id,
        name: d.name,
        on: !!d.on,
        ...(d.on && d.brightness !== undefined ? { brightness: d.brightness } : {}),
        ...(d.on && d.color ? { color: d.color } : d.on && d.colorTemp ? { colorTemp: d.colorTemp } : {}),
      }));
    if (!lights.length) throw new Error(room ? `No lights in ${room} are online to save.` : "No lights are online to save.");
    const custom = this.custom().filter((p) => norm(p.name) !== norm(clean));
    if (custom.length >= MAX_CUSTOM_PRESETS) throw new Error(`You can keep up to ${MAX_CUSTOM_PRESETS} presets. Delete one first.`);
    const id = `p_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
    custom.push({ id, name: clean, lights, ...(room ? { room } : {}) });
    this.store.save(JSON.stringify(custom));
    return this.list();
  }

  delete(id: string): LightPreset[] {
    if (BUILT_IN_PRESETS.some((p) => p.id === id)) throw new Error("Built-in presets can't be deleted.");
    const custom = this.custom();
    const next = custom.filter((p) => p.id !== id);
    if (next.length === custom.length) throw new Error("That preset doesn't exist.");
    this.store.save(JSON.stringify(next));
    return this.list();
  }
}

function snapshotCall(l: LightPresetLight): LightsSetParams {
  if (!l.on) return { id: l.id, on: false };
  return {
    id: l.id,
    on: true,
    ...(l.brightness !== undefined ? { brightness: l.brightness } : {}),
    ...(l.color ? { color: l.color } : l.colorTemp ? { colorTemp: l.colorTemp } : {}),
  };
}

/** One line per preset, for the model. */
export function describePresets(list: LightPreset[]): string {
  return list
    .map((p) =>
      p.look
        ? `${p.name}: ${p.look.on ? `on, ${p.look.brightness ?? 100}%${p.look.colorTemp ? `, ${p.look.colorTemp}K` : ""}` : "everything off"}`
        : `${p.name}: saved (${p.lights?.length ?? 0} light${p.lights?.length === 1 ? "" : "s"}${p.room ? `, ${p.room}` : ""})`,
    )
    .join("\n");
}
