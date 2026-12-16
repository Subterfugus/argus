/**
 * Lights the user has told Argus to ignore (a bulb that was thrown away but is still on the AiDot
 * account, one in someone else's room…). Ignored lights stay listed in Settings, marked `ignored`, so
 * they can be brought back; everything else (the assistant's tools, presets, room commands) works
 * through `view()`, which acts as if they don't exist.
 */
import type { LightsStatus } from "@jarvis/protocol";
import type { LightsProvider, LightsSetParams } from "./index.ts";

export interface IgnoredStore {
  load(): string | null | undefined;
  save(json: string): void;
}

const norm = (s: string | undefined) => (s ?? "").trim().toLowerCase();

export class IgnoredLights {
  private ids: Set<string>;

  constructor(
    private readonly store: IgnoredStore,
    private readonly lights: () => LightsProvider,
  ) {
    let list: unknown = [];
    try {
      list = JSON.parse(store.load() || "[]");
    } catch {
      /* corrupt: start empty */
    }
    this.ids = new Set(Array.isArray(list) ? list.filter((x): x is string => typeof x === "string") : []);
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  /** Ignore (or stop ignoring) one light. Returns the full status with `ignored` flags. */
  async set(id: string, ignored: boolean): Promise<LightsStatus> {
    const st = await this.lights().status();
    if (!st.devices.some((d) => d.id === id)) throw new Error("That light isn't on the account any more.");
    if (ignored) this.ids.add(id);
    else this.ids.delete(id);
    this.store.save(JSON.stringify([...this.ids]));
    return this.mark(st);
  }

  /** Every light, with ignored ones flagged (what Settings shows). */
  mark(st: LightsStatus): LightsStatus {
    return { ...st, devices: st.devices.map((d) => (this.ids.has(d.id) ? { ...d, ignored: true } : d)) };
  }

  /** Only the lights Argus should know about. */
  hide(st: LightsStatus): LightsStatus {
    return { ...st, devices: st.devices.filter((d) => !this.ids.has(d.id)) };
  }

  /** The provider as the assistant and presets see it: ignored lights don't exist. */
  view(): LightsProvider {
    const inner = this.lights;
    return {
      status: async () => this.hide(await inner().status()),
      signIn: async (e, p, c) => this.hide(await inner().signIn(e, p, c)),
      signOut: async () => this.hide(await inner().signOut()),
      refresh: async () => this.hide(await inner().refresh()),
      set: (p) => this.setVisible(p),
    };
  }

  /** Set lights, never touching ignored ones (and not waiting on them when a whole room is set). */
  async setVisible(p: LightsSetParams): Promise<LightsStatus> {
    const inner = this.lights();
    if (!this.ids.size) return this.hide(await inner.set(p));
    const all = (await inner.status()).devices;
    const visible = all.filter((d) => !this.ids.has(d.id));
    if (p.room) {
      const inRoom = visible.filter((d) => norm(d.room) === norm(p.room));
      if (!inRoom.length) throw new Error(`No room called "${p.room}".`);
      // The room has no ignored lights: one room command, as before.
      if (inRoom.length === all.filter((d) => norm(d.room) === norm(p.room)).length) return this.hide(await inner.set(p));
      const { room: _room, ...rest } = p;
      const results = await Promise.allSettled(inRoom.map((d) => inner.set({ ...rest, id: d.id })));
      const ok = results.filter((r): r is PromiseFulfilledResult<LightsStatus> => r.status === "fulfilled");
      if (!ok.length) throw new Error(`The lights in ${inRoom[0].room ?? p.room} are offline.`);
      return this.hide(ok.at(-1)!.value);
    }
    if (p.id) {
      const want = norm(p.id);
      const hit = visible.filter((d) => d.id === p.id || norm(d.name) === want);
      if (!hit.length) {
        const gone = all.find((d) => d.id === p.id || norm(d.name) === want);
        if (gone) throw new Error(`${gone.name} is set to be ignored. It can be turned back on in Settings → Lights.`);
        throw new Error(`No light called "${p.id}".`);
      }
      // Several visible lights share the name: set each by id so ignored namesakes stay untouched.
      if (hit.length === 1) return this.hide(await inner.set({ ...p, id: hit[0].id }));
      const results = await Promise.allSettled(hit.map((d) => inner.set({ ...p, id: d.id })));
      const ok = results.filter((r): r is PromiseFulfilledResult<LightsStatus> => r.status === "fulfilled");
      if (!ok.length) throw (results[0] as PromiseRejectedResult).reason;
      return this.hide(ok.at(-1)!.value);
    }
    return this.hide(await inner.set(p));
  }
}
