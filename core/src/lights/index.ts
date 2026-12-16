/**
 * Smart lights. The real provider is AiDot (`./aidot/provider.ts`: cloud sign-in once, then local TCP
 * control). `StubLights` stays for tests and as a fallback.
 */
import type { LightPreset, LightsStatus, RpcMethods } from "@jarvis/protocol";
import { defineTool, ToolError, type ToolDef } from "../tools/types.ts";
import { describePresets, type LightPresets } from "./presets.ts";

export type LightsSetParams = RpcMethods["lights.set"]["params"];

export interface LightsProvider {
  status(): Promise<LightsStatus>;
  signIn(email: string, password: string, country: string): Promise<LightsStatus>;
  signOut(): Promise<LightsStatus>;
  refresh(): Promise<LightsStatus>;
  set(p: LightsSetParams): Promise<LightsStatus>;
  /** Light state changed (lights.updated event). */
  onChange?: (s: LightsStatus) => void;
}

export const NOT_CONNECTED = "Lights aren't connected yet.";

/** Validate a lights.set request (shared by the RPC and the tool). */
export function checkLightsSet(p: unknown, opts: { all?: boolean } = {}): LightsSetParams {
  const o = (p && typeof p === "object" ? p : {}) as Record<string, unknown>;
  const out: LightsSetParams = {};
  if (typeof o.id === "string" && o.id.trim()) out.id = o.id.trim().slice(0, 100);
  if (typeof o.room === "string" && o.room.trim()) out.room = o.room.trim().slice(0, 100);
  if (typeof o.on === "boolean") out.on = o.on;
  if (o.brightness !== undefined) {
    const b = Number(o.brightness);
    if (!Number.isFinite(b) || b < 0 || b > 100) throw new Error("Brightness is 0 to 100.");
    out.brightness = Math.round(b);
  }
  if (o.colorTemp !== undefined) {
    const k = Number(o.colorTemp);
    if (!Number.isFinite(k) || k < 1000 || k > 10000) throw new Error("Colour temperature is in kelvin (about 2700 to 6500).");
    out.colorTemp = Math.round(k);
  }
  if (o.color !== undefined) {
    if (typeof o.color !== "string" || !/^#[0-9a-f]{6}$/i.test(o.color)) throw new Error('Colour must look like "#ff8800".');
    out.color = o.color.toLowerCase();
  }
  if (!out.id && !out.room && !opts.all) throw new Error("Say which light (id) or which room.");
  return out;
}

/**
 * The same change on every light (no light or room named): one call per room, then each light without a room, as
 * presets do. A light that doesn't answer doesn't fail the rest; its name comes back in `missed`.
 */
export async function setAllLights(lights: LightsProvider, p: Omit<LightsSetParams, "id" | "room">): Promise<{ count: number; missed: string[] }> {
  const s = await lights.status();
  if (!s.devices.length) throw new Error("There are no lights on this account.");
  const rooms = [...new Set(s.devices.filter((d) => d.room).map((d) => d.room!))];
  const calls: LightsSetParams[] = [...rooms.map((room) => ({ room, ...p })), ...s.devices.filter((d) => !d.room).map((d) => ({ id: d.id, ...p }))];
  const results = await Promise.allSettled(calls.map((c) => lights.set(c)));
  const ok = results.filter((r): r is PromiseFulfilledResult<LightsStatus> => r.status === "fulfilled");
  if (!ok.length) {
    const first = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    throw first?.reason instanceof Error ? first.reason : new Error("The lights didn't answer.");
  }
  const after = ok.at(-1)!.value.devices;
  const failed = new Set(calls.flatMap((c, i) => (results[i]!.status === "rejected" ? s.devices.filter((d) => (c.room ? d.room === c.room : d.id === c.id)).map((d) => d.id) : [])));
  for (const d of after) if (!d.online) failed.add(d.id);
  const missed = s.devices.filter((d) => failed.has(d.id)).map((d) => d.name);
  return { count: s.devices.length, missed };
}

/** "the desk lamp", "the desk lamp and the hall light", "3 lights". */
export function namesOf(list: string[]): string {
  if (list.length > 3) return `${list.length} lights`;
  return list.length > 1 ? `${list.slice(0, -1).join(", ")} and ${list.at(-1)}` : (list[0] ?? "");
}

export function lightsTools(lights: () => LightsProvider, presets?: () => LightPresets, onPresets?: (list: LightPreset[]) => void): ToolDef[] {
  const room = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
  const presetTools: ToolDef[] = presets
    ? [
        defineTool({
          name: "lights_preset",
          description:
            "Apply a lighting preset to all lights or one room: Bright, Focus, Relax, Movie, Night light, All off, or one the user saved (lights_list shows them). For moods ('movie mode', 'night light in the bedroom').",
          parameters: {
            type: "object",
            properties: {
              preset: { type: "string" },
              room: { type: "string", description: "Optional." },
            },
            required: ["preset"],
          },
          risk: "safe",
          label: (a) => `Lights: ${a.preset ?? "preset"}${a.room ? ` in ${a.room}` : ""}`,
          async run(a: Record<string, unknown>) {
            const s = await lights().status();
            if (!s.signedIn) return NOT_CONNECTED;
            const where = room(a.room);
            try {
              const r = await presets().apply(String(a.preset ?? ""), where);
              return { text: `Applied "${r.preset.name}"${where ? ` in ${where}` : ""}.`, summary: `Lights: ${r.preset.name}${where ? ` in ${where}` : ""}` };
            } catch (e) {
              throw new ToolError(`${(e as Error).message} Presets: ${presets().list().map((p) => p.name).join(", ")}.`);
            }
          },
        }),
        defineTool({
          name: "lights_save_preset",
          description: "Save how the lights are now (all, or one room's) as a named preset ('save this as reading'); the same name replaces the old one.",
          parameters: {
            type: "object",
            properties: {
              name: { type: "string" },
              room: { type: "string", description: "Optional." },
            },
            required: ["name"],
          },
          risk: "safe",
          label: (a) => `Saving lights as "${a.name ?? "preset"}"`,
          async run(a: Record<string, unknown>) {
            const name = String(a.name ?? "").trim();
            try {
              const list = await presets().save(name, room(a.room));
              onPresets?.(list);
              return { text: `Saved "${name}". Ask for it any time to bring these lights back.`, summary: `Saved lights preset "${name}"` };
            } catch (e) {
              throw new ToolError((e as Error).message);
            }
          },
        }),
      ]
    : [];
  return [
    ...presetTools,
    defineTool({
      name: "lights_list",
      description: "List the smart lights with room, on/off, brightness and colour.",
      parameters: { type: "object", properties: {} },
      risk: "safe",
      label: () => "Checking the lights",
      async run() {
        const s = await lights().status();
        if (!s.signedIn) return `${NOT_CONNECTED} Tell the user to sign in to AiDot in Settings → Lights on the PC.`;
        if (!s.devices.length) return "No lights found on the AiDot account.";
        const list = s.devices
          .map((d) => `${d.name}${d.room ? ` (${d.room})` : ""} — ${!d.online ? "offline" : d.on ? `on${d.brightness !== undefined ? `, ${d.brightness}%` : ""}${d.color ? `, ${d.color}` : d.colorTemp ? `, ${d.colorTemp}K` : ""}` : "off"}, id ${d.id}`)
          .join("\n");
        return presets ? `${list}\n\nPresets (lights_preset):\n${describePresets(presets().list())}` : list;
      },
    }),
    defineTool({
      name: "lights_set",
      description:
        "Set a light (id), a room's lights, or all (neither): on/off, brightness 0-100, white (kelvin, 2700 warm to 6500 cool) or colour #rrggbb; the rest stays.",
      parameters: {
        type: "object",
        properties: {
          id: { type: "string", description: "Light id or name (lights_list)" },
          room: { type: "string", description: "Sets every light in it" },
          on: { type: "boolean" },
          brightness: { type: "integer" },
          colorTemp: { type: "integer" },
          color: { type: "string" },
        },
      },
      risk: "safe",
      label: (a) => `Setting ${a.room ?? a.id ?? "the lights"}`,
      async run(a: Record<string, unknown>) {
        const s = await lights().status();
        if (!s.signedIn) return NOT_CONNECTED;
        let p: LightsSetParams;
        try {
          p = checkLightsSet(a, { all: true });
        } catch (e) {
          throw new ToolError((e as Error).message);
        }
        const what = p.on === false ? " off" : p.on ? " on" : "";
        if (!p.id && !p.room) {
          // No light or room named: every light (before 1.18 this was an error, and the model listed the lights first).
          let r: { count: number; missed: string[] };
          try {
            r = await setAllLights(lights(), p);
          } catch (e) {
            throw new ToolError((e as Error).message);
          }
          const all = r.count === 1 ? "the light" : `all ${r.count} lights`;
          return { text: r.missed.length ? `Done, but ${namesOf(r.missed)} didn't answer.` : `Done (${all}).`, summary: `Set ${all}${what}` };
        }
        await lights().set(p);
        return { text: "Done.", summary: `Set ${p.room ?? p.id}${what}` };
      },
    }),
  ];
}
