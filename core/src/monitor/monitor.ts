/**
 * The system monitor: a cheap background check of this PC that speaks up through the notice engine when
 * something needs the user (checks.ts has the rules).
 *
 * Cost: every 5 minutes it reads memory, backups and paired devices from what core already knows (no processes);
 * nvidia-smi once for the GPU temperature; every 30 minutes one short PowerShell process (disks, disk health,
 * pending restart); every 6 hours another (Defender, firewall, Windows Update). The probes run in their own
 * PowerShell, never the shared worker, so a slow probe can't hold up a tool.
 *
 * Debounce: each problem (by id) is raised once. It is raised again only when it changes (its `sig`: low →
 * critical, a new threat) or after it went away and came back. Raising goes through `raise`, which offers it to
 * the notice engine (raise(), which judges it and holds it for a good moment itself); a `false` from `raise`
 * means not handed over, and it is offered again on the next tick. What was raised survives a restart (`store`).
 */
import os from "node:os";
import type { Logger } from "../util/log.ts";
import { errMsg } from "../util/misc.ts";
import {
  backupProblems,
  deviceProblems,
  diskProblems,
  healthProblems,
  heatProblem,
  memoryProblem,
  rebootProblem,
  securityProblems,
  Sustained,
  updateProblems,
  type BackupFacts,
  type DeviceFacts,
  type HeavyProbe,
  type LightProbe,
  type Problem,
} from "./checks.ts";

export const TICK_MS = 5 * 60_000;
export const LIGHT_EVERY_MS = 30 * 60_000;
export const HEAVY_EVERY_MS = 6 * 3600_000;
/** Memory free below this share, or GPU above this temperature, for SUSTAIN_TICKS ticks running. */
export const MEMORY_FREE_MIN = 0.06;
export const GPU_HOT_C = 85;
export const SUSTAIN_TICKS = 3;

export interface MonitorDeps {
  log: Logger;
  now?: () => number;
  /** Run a probe script in its own PowerShell; returns the parsed JSON. */
  probe(script: "light" | "heavy"): Promise<unknown>;
  backups(): BackupFacts;
  devices(): DeviceFacts[];
  memory?(): { freeMiB: number; totalMiB: number };
  /** GPU temperature in °C, when known. */
  gpuTempC?(): Promise<number | undefined>;
  /** Offer one problem to the user; true when it was given (false = held, try again later). */
  raise(p: Problem): boolean;
  /** Persisted "already raised" state (survives a restart). */
  store?: { load(): string | null; save(json: string): void };
}

interface Raised {
  sig: string;
  given: boolean;
  at: number;
}

export class SystemMonitor {
  private timer: NodeJS.Timeout | null = null;
  private light: LightProbe | null = null;
  private heavy: HeavyProbe | null = null;
  private lightAt = 0;
  private heavyAt = 0;
  private readonly upSince: number;
  private readonly mem = new Sustained(SUSTAIN_TICKS);
  private readonly heat = new Sustained(SUSTAIN_TICKS);
  private lastTemp = 0;
  /** Problems found on the last tick (for the briefing). */
  private current: Problem[] = [];
  private raised = new Map<string, Raised>();
  private ticking = false;

  constructor(private readonly d: MonitorDeps) {
    this.upSince = this.now();
    try {
      const raw = d.store?.load();
      if (raw) for (const [id, r] of Object.entries(JSON.parse(raw) as Record<string, Raised>)) if (r && typeof r.sig === "string") this.raised.set(id, r);
    } catch {}
  }

  private now(): number {
    return this.d.now ? this.d.now() : Date.now();
  }

  /** First check after `firstMs` (default 2 min, so startup stays quick), then every 5 minutes. */
  start(firstMs = 2 * 60_000): void {
    if (this.timer) return;
    const loop = () => {
      void this.tick().finally(() => {
        if (!this.timer) return;
        this.timer = setTimeout(loop, TICK_MS);
        this.timer.unref?.();
      });
    };
    this.timer = setTimeout(loop, firstMs);
    this.timer.unref?.();
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  /** Problems right now (as of the last check). */
  problems(): Problem[] {
    return [...this.current];
  }

  async tick(): Promise<Problem[]> {
    if (this.ticking) return this.current;
    this.ticking = true;
    try {
      const now = this.now();
      if (!this.light || now - this.lightAt >= LIGHT_EVERY_MS) {
        this.lightAt = now;
        this.light = ((await this.runProbe("light")) as LightProbe | null) ?? this.light;
      }
      if (!this.heavy || now - this.heavyAt >= HEAVY_EVERY_MS) {
        this.heavyAt = now;
        this.heavy = ((await this.runProbe("heavy")) as HeavyProbe | null) ?? this.heavy;
      }
      const found: Problem[] = [];
      const guard = (what: string, f: () => Problem[]) => {
        try {
          found.push(...f());
        } catch (e) {
          this.d.log.warn("monitor rule failed", { what, err: errMsg(e) });
        }
      };
      if (this.light) {
        const l = this.light;
        guard("disk", () => diskProblems(l));
        guard("health", () => healthProblems(l));
        guard("reboot", () => rebootProblem(l));
      }
      if (this.heavy) {
        const h = this.heavy;
        guard("security", () => securityProblems(h, now));
        guard("updates", () => updateProblems(h, now));
      }
      guard("backup", () => backupProblems(this.d.backups(), now, this.upSince));
      guard("devices", () => deviceProblems(this.d.devices(), now));
      const m = this.d.memory ? this.d.memory() : { freeMiB: os.freemem() / 1048576, totalMiB: os.totalmem() / 1048576 };
      if (this.mem.feed(m.freeMiB / Math.max(1, m.totalMiB) < MEMORY_FREE_MIN)) found.push(memoryProblem(m.freeMiB, m.totalMiB));
      if (this.d.gpuTempC) {
        const t = await this.d.gpuTempC().catch(() => undefined);
        if (t !== undefined) this.lastTemp = t;
        if (this.heat.feed(t !== undefined && t >= GPU_HOT_C)) found.push(heatProblem(this.lastTemp));
      }
      this.current = found;
      this.settle(found, now);
      return found;
    } finally {
      this.ticking = false;
    }
  }

  private async runProbe(which: "light" | "heavy"): Promise<unknown> {
    try {
      return await this.d.probe(which);
    } catch (e) {
      this.d.log.warn("monitor probe failed", { which, err: errMsg(e) });
      return null;
    }
  }

  /** Debounce: raise new or changed problems, retry held ones, forget ones that went away. */
  private settle(found: Problem[], now: number): void {
    const ids = new Set(found.map((p) => p.id));
    let changed = false;
    for (const id of [...this.raised.keys()]) {
      // A probe that couldn't run this time says nothing about its problems: keep them until it answers.
      if (!ids.has(id) && this.covered(id)) {
        this.raised.delete(id);
        changed = true;
      }
    }
    for (const p of found) {
      const r = this.raised.get(p.id);
      if (r && r.sig === p.sig && r.given) continue;
      let given = false;
      try {
        given = this.d.raise(p);
      } catch (e) {
        this.d.log.warn("monitor raise failed", { id: p.id, err: errMsg(e) });
      }
      if (given) this.d.log.info("monitor raised", { id: p.id, sig: p.sig });
      this.raised.set(p.id, { sig: p.sig, given, at: now });
      changed = true;
    }
    if (changed) {
      try {
        this.d.store?.save(JSON.stringify(Object.fromEntries(this.raised)));
      } catch {}
    }
  }

  /** Was this problem's source checked on this tick (so its absence means it's gone)? */
  private covered(id: string): boolean {
    if (/^(disk|smart|update:restart)/.test(id)) return !!this.light;
    if (/^(defender|firewall|update:failed)/.test(id)) return !!this.heavy;
    return true;
  }
}
