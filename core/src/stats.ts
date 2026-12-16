/**
 * Cheap system stats for the desktop HUD (sampled every 2 s while a client shows them: system.watchStats).
 *
 * - CPU: os.cpus() tick deltas between samples (no child process).
 * - RAM: os.totalmem()/freemem() (percent and MiB).
 * - GPU load, VRAM (percent and MiB), GPU temperature and name: ONE long-running hidden `nvidia-smi … -lms 2000`
 *   child (so it never spawns more than once per 2 s); restarted with backoff; omitted if absent. Used VRAM comes
 *   from Windows' GPU Adapter Memory counter when it can be read (nvidia-smi misreports it on some PCs, see
 *   hardware.ts), read by the same typeperf child as the network counters; nvidia-smi still gives the total.
 * - Local model: state, loaded file and CPU/GPU, from the core (llmInfo).
 * - Network down/up bytes/s: ONE long-running hidden `typeperf -si 2` child over the Network Interface counters
 *   (busiest interface per direction, so VPN/virtual adapters don't double count); omitted if unavailable.
 * - Battery: probed once at start; polled every 60 s only if the machine has one.
 */
import { spawn, type ChildProcess } from "node:child_process";
import os from "node:os";
import readline from "node:readline";
import type { SystemStats } from "@jarvis/protocol";
import type { Logger } from "./util/log.ts";
import { powershell } from "./util/proc.ts";
import { GPU_MEM_COUNTER, gpuUsedMiB, isGpuMemColumn, noteGpuCounter } from "./hardware.ts";

const INTERVAL_MS = 2000;
const STALE_MS = 6500;

interface CpuSnap {
  idle: number;
  total: number;
  at: number;
}

function cpuSnap(): CpuSnap {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.irq + t.idle;
  }
  return { idle, total, at: Date.now() };
}

export interface GpuSample {
  gpu: number;
  vram: number;
  usedMiB: number;
  totalMiB: number;
  tempC?: number;
  name?: string;
}

/** Parse one `utilization.gpu, memory.used, memory.total[, temperature.gpu[, name]]` line. */
export function parseGpuLine(line: string): GpuSample | null {
  const cells = line.split(",").map((s) => s.trim());
  const p = cells.slice(0, 3).map(Number);
  if (p.length < 3 || p.some((n) => !Number.isFinite(n)) || p[2] <= 0) return null;
  const out: GpuSample = { gpu: clampPct(p[0]), vram: clampPct((100 * p[1]) / p[2]), usedMiB: Math.round(p[1]), totalMiB: Math.round(p[2]) };
  const temp = Number(cells[3]);
  if (cells[3] !== undefined && cells[3] !== "" && Number.isFinite(temp)) out.tempC = Math.round(temp);
  const name = cells.slice(4).join(",").trim(); // a name could contain a comma; it's last
  if (name && !/^\[n\/a\]$/i.test(name)) out.name = name.slice(0, 80);
  return out;
}

type Col = "rx" | "tx" | "vram" | null;

/** Parse a typeperf CSV row given the header's column kinds ("rx" | "tx" | "vram" | null per column). */
export function parseTypeperfRow(cols: Col[], line: string): { down: number; up: number; vramUsedMiB?: number } | null {
  const cells = splitCsv(line);
  if (cells.length !== cols.length) return null;
  let down = 0;
  let up = 0;
  let any = false;
  const vram: number[] = [];
  for (let i = 1; i < cells.length; i++) {
    const v = Number(cells[i]);
    if (!cells[i]?.trim() || !Number.isFinite(v)) continue;
    any = true;
    if (cols[i] === "rx") down = Math.max(down, v);
    else if (cols[i] === "tx") up = Math.max(up, v);
    else if (cols[i] === "vram") vram.push(v);
  }
  if (!any) return null;
  const used = gpuUsedMiB(vram);
  return { down: Math.round(down), up: Math.round(up), ...(used !== null ? { vramUsedMiB: used } : {}) };
}

export function typeperfColumns(header: string): Col[] {
  return splitCsv(header).map((h) => (/bytes received\/sec/i.test(h) ? "rx" : /bytes sent\/sec/i.test(h) ? "tx" : isGpuMemColumn(h) ? "vram" : null));
}

/** typeperf quotes every cell: "a","b","c" (counter values never contain quotes). */
function splitCsv(line: string): string[] {
  const t = line.trim();
  if (!t.startsWith('"') || !t.endsWith('"')) return t.split(",");
  return t.slice(1, -1).split('","');
}

const clampPct = (n: number) => Math.max(0, Math.min(100, Math.round(n * 10) / 10));

interface Feed {
  name: string;
  child: ChildProcess | null;
  backoff: number;
  restartTimer: NodeJS.Timeout | null;
  absent: boolean;
  startedAt: number;
}

export class StatsSampler {
  private readonly log: Logger;
  private running = false;
  private timer: NodeJS.Timeout | null = null;
  private prev: CpuSnap | null = null;
  private cpu = 0;
  private last: SystemStats = { cpu: 0, ram: 0 };
  private gpu: (GpuSample & { at: number }) | null = null;
  /** Local model state for the HUD (set by core). */
  llmInfo: () => SystemStats["llm"] = () => undefined;
  private net: { down: number; up: number; at: number } | null = null;
  /** Used VRAM per Windows' counter (MiB), when it can be read. */
  private vramCounter: { usedMiB: number; at: number } | null = null;
  private battery: { pct: number; at: number } | null = null;
  private batteryTimer: NodeJS.Timeout | null = null;
  private batteryAbsent = false;
  private sampling: Promise<SystemStats> | null = null;
  private readonly gpuFeed: Feed = { name: "nvidia-smi", child: null, backoff: 1000, restartTimer: null, absent: false, startedAt: 0 };
  private readonly netFeed: Feed = { name: "typeperf", child: null, backoff: 1000, restartTimer: null, absent: false, startedAt: 0 };

  constructor(log: Logger) {
    this.log = log;
  }

  /** Begin sampling every 2 s and start the long-running feeders. Idempotent. */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.startGpu();
    this.startNet();
    if (!this.batteryAbsent) void this.pollBattery();
    this.timer = setInterval(() => void this.sample(), INTERVAL_MS);
    this.timer.unref();
    void this.sample();
  }

  /** Stop the timer and kill child processes. */
  stop(): void {
    this.running = false;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.batteryTimer) clearTimeout(this.batteryTimer);
    this.batteryTimer = null;
    for (const f of [this.gpuFeed, this.netFeed]) {
      if (f.restartTimer) clearTimeout(f.restartTimer);
      f.restartTimer = null;
      const c = f.child;
      f.child = null;
      if (c) {
        try {
          c.kill();
        } catch {}
      }
    }
  }

  /** The most recent sample (cheap; no I/O). */
  latest(): SystemStats {
    return { ...this.last };
  }

  /** PIDs of the feeder processes (for diagnostics / CPU accounting). */
  childPids(): number[] {
    return [this.gpuFeed.child?.pid, this.netFeed.child?.pid].filter((p): p is number => typeof p === "number");
  }

  /** Take a fresh sample now. */
  sample(): Promise<SystemStats> {
    if (this.sampling) return this.sampling;
    this.sampling = this.doSample().finally(() => {
      this.sampling = null;
    });
    return this.sampling;
  }

  private async doSample(): Promise<SystemStats> {
    let now = cpuSnap();
    if (!this.prev) {
      this.prev = now;
      await new Promise((r) => setTimeout(r, 250));
      now = cpuSnap();
    }
    if (now.at - this.prev.at >= 200 && now.total > this.prev.total) {
      this.cpu = clampPct(100 * (1 - (now.idle - this.prev.idle) / (now.total - this.prev.total)));
      this.prev = now;
    }
    const total = os.totalmem();
    const free = os.freemem();
    const s: SystemStats = { cpu: this.cpu, ram: clampPct((100 * (total - free)) / total), ramUsedMiB: Math.round((total - free) / 1048576), ramTotalMiB: Math.round(total / 1048576) };
    const t = Date.now();
    if (this.gpu && t - this.gpu.at < STALE_MS) {
      s.gpu = this.gpu.gpu;
      const counted = this.vramCounter && t - this.vramCounter.at < STALE_MS ? Math.min(this.vramCounter.usedMiB, this.gpu.totalMiB) : null;
      s.vram = counted !== null ? clampPct((100 * counted) / this.gpu.totalMiB) : this.gpu.vram;
      s.vramUsedMiB = counted ?? this.gpu.usedMiB;
      s.vramTotalMiB = this.gpu.totalMiB;
      if (this.gpu.tempC !== undefined) s.gpuTempC = this.gpu.tempC;
      if (this.gpu.name) s.gpuName = this.gpu.name;
    }
    try {
      const llm = this.llmInfo();
      if (llm) s.llm = llm;
    } catch {}
    if (this.net && t - this.net.at < STALE_MS) {
      s.netDown = this.net.down;
      s.netUp = this.net.up;
    }
    if (this.battery) s.batteryPct = this.battery.pct;
    this.last = s;
    return s;
  }

  // ───────────── feeders ─────────────

  private spawnFeed(f: Feed, cmd: string, args: string[], onLine: (line: string) => void, restart: () => void): void {
    if (!this.running || f.absent || f.child) return;
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "ignore"] });
    } catch (e) {
      f.absent = true;
      this.log.info(`${f.name} unavailable; stat omitted`, { error: (e as Error).message });
      return;
    }
    f.child = child;
    f.startedAt = Date.now();
    child.unref();
    (child.stdout as unknown as { unref?(): void })?.unref?.();
    const rl = readline.createInterface({ input: child.stdout! });
    rl.on("line", (line) => {
      try {
        onLine(line);
      } catch {}
    });
    child.on("error", (e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") {
        f.absent = true;
        this.log.info(`${f.name} not found; stat omitted`);
      }
    });
    child.on("exit", (code) => {
      rl.close();
      if (f.child !== child) return;
      f.child = null;
      if (!this.running || f.absent) return;
      const ranMs = Date.now() - f.startedAt;
      if (ranMs > 60_000) f.backoff = 1000;
      this.log.debug(`${f.name} exited; restarting`, { code, inMs: f.backoff });
      f.restartTimer = setTimeout(() => {
        f.restartTimer = null;
        restart();
      }, f.backoff);
      f.restartTimer.unref();
      f.backoff = Math.min(f.backoff * 2, 60_000);
    });
  }

  private startGpu(): void {
    this.spawnFeed(
      this.gpuFeed,
      "nvidia-smi",
      ["-i", "0", "--query-gpu=utilization.gpu,memory.used,memory.total,temperature.gpu,name", "--format=csv,noheader,nounits", `-lms`, String(INTERVAL_MS)],
      (line) => {
        const g = parseGpuLine(line);
        if (g) this.gpu = { ...g, at: Date.now() };
      },
      () => this.startGpu(),
    );
  }

  private startNet(): void {
    let cols: Col[] | null = null;
    this.spawnFeed(
      this.netFeed,
      "typeperf",
      // A counter this PC doesn't have is skipped by typeperf; the others still report.
      ["\\Network Interface(*)\\Bytes Received/sec", "\\Network Interface(*)\\Bytes Sent/sec", GPU_MEM_COUNTER, "-si", String(INTERVAL_MS / 1000)],
      (line) => {
        if (!line.startsWith('"')) return;
        if (!cols) {
          const c = typeperfColumns(line);
          if (c.some((x) => x)) cols = c;
          return;
        }
        const r = parseTypeperfRow(cols, line);
        if (!r) return;
        this.net = { down: r.down, up: r.up, at: Date.now() };
        if (r.vramUsedMiB !== undefined) {
          this.vramCounter = { usedMiB: r.vramUsedMiB, at: Date.now() };
          noteGpuCounter(r.vramUsedMiB);
        }
      },
      () => this.startNet(),
    );
    // Adapter sets change (VPN, hotspot): refresh the instance list every 30 min.
    const c = this.netFeed.child;
    if (c) {
      const t = setTimeout(() => {
        if (this.netFeed.child === c) {
          this.netFeed.backoff = 100;
          c.kill();
        }
      }, 30 * 60_000);
      t.unref();
      c.once("exit", () => clearTimeout(t));
    }
  }

  private async pollBattery(): Promise<void> {
    if (!this.running) return;
    try {
      const r = await powershell("$b = Get-CimInstance Win32_Battery | Select-Object -First 1; if ($b) { [int]$b.EstimatedChargeRemaining }", { timeoutMs: 15_000 });
      const v = Number(r.stdout.trim());
      if (r.code === 0 && r.stdout.trim() === "") {
        this.batteryAbsent = true;
        this.battery = null;
        return;
      }
      if (Number.isFinite(v)) this.battery = { pct: clampPct(v), at: Date.now() };
    } catch {}
    if (!this.running) return;
    this.batteryTimer = setTimeout(() => void this.pollBattery(), 60_000);
    this.batteryTimer.unref();
  }
}
