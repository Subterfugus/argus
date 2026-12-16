/**
 * Hardware detection for setup: the GPU (NVIDIA via nvidia-smi, others via the display-adapter registry
 * keys, which report real VRAM unlike Win32_VideoController.AdapterRAM), RAM, CPU and free disk.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { HardwareInfo } from "@jarvis/protocol";
import { run } from "./util/proc.ts";

export type Gpu = NonNullable<HardwareInfo["gpu"]>;

export interface Machine {
  gpu: Gpu | null;
  ramMiB: number;
  cpu: string;
  threads: number;
  freeDiskMiB: number | null;
}

const MiB = 1024 * 1024;

function vendorOf(name: string): Gpu["vendor"] {
  if (/nvidia|geforce|rtx|quadro/i.test(name)) return "nvidia";
  if (/amd|radeon/i.test(name)) return "amd";
  if (/intel|arc|iris|uhd/i.test(name)) return "intel";
  return "other";
}

async function nvidiaGpu(): Promise<Gpu | null> {
  const r = await run("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader,nounits"], { timeoutMs: 6000 }).catch(() => null);
  if (!r || r.code !== 0) return null;
  const rows = r.stdout
    .trim()
    .split(/\r?\n/)
    .map((l) => l.split(",").map((x) => x.trim()))
    .filter((c) => c.length >= 2 && c[0]);
  rows.sort((a, b) => Number(b[1]) - Number(a[1]));
  const best = rows[0];
  if (!best) return null;
  const vram = Number(best[1]);
  return { name: best[0]!, vendor: "nvidia", vramMiB: Number.isFinite(vram) ? vram : null };
}

const ADAPTER_SCRIPT = [
  "$ErrorActionPreference='SilentlyContinue'",
  "Get-ChildItem 'HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\{4d36e968-e325-11ce-bfc1-08002be10318}' | ForEach-Object {",
  "  $p = Get-ItemProperty $_.PSPath",
  "  if ($p.DriverDesc) { $m = $p.'HardwareInformation.qwMemorySize'; if (-not $m) { $m = $p.'HardwareInformation.MemorySize' }; \"$($p.DriverDesc)|$m\" }",
  "}",
].join("\n");

/** Non-NVIDIA (or NVIDIA without nvidia-smi): the adapter with the most dedicated memory. */
async function registryGpu(): Promise<Gpu | null> {
  const r = await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ADAPTER_SCRIPT], { timeoutMs: 10_000 }).catch(() => null);
  if (!r) return null;
  let best: Gpu | null = null;
  for (const line of r.stdout.split(/\r?\n/)) {
    const [name, mem] = line.split("|").map((s) => s?.trim() ?? "");
    if (!name || /basic display|remote|virtual|parsec|mirage/i.test(name)) continue;
    const bytes = Number(mem);
    const vramMiB = Number.isFinite(bytes) && bytes > 0 ? Math.round(bytes / MiB) : null;
    const g: Gpu = { name, vendor: vendorOf(name), vramMiB };
    if (!best || (g.vramMiB ?? 0) > (best.vramMiB ?? 0)) best = g;
  }
  return best;
}

/**
 * Video memory in use, from Windows' own counters. nvidia-smi misreports used memory on some PCs (the main one
 * among them), which made the local model fall back to the CPU while the card was free. The per-adapter counter
 * is what Task Manager shows; the per-process `\GPU Process Memory(*)\Dedicated Usage` counters can't be summed
 * instead (on the main PC one VPN client alone "uses" 25 GB of a 16 GB card there).
 */
export const GPU_MEM_COUNTER = "\\GPU Adapter Memory(*)\\Dedicated Usage";

/** Whether a typeperf column header is the dedicated-memory counter of a graphics adapter. */
export const isGpuMemColumn = (header: string): boolean => /\\GPU Adapter Memory\([^)]*\)\\Dedicated Usage$/i.test(header.trim());

/** Bytes per adapter → MiB used on the busiest one (the discrete card; an integrated GPU's dedicated share is tiny). */
export function gpuUsedMiB(bytes: number[]): number | null {
  const v = bytes.filter((b) => Number.isFinite(b) && b >= 0);
  return v.length ? Math.round(Math.max(...v) / MiB) : null;
}

let counterReading: { usedMiB: number; at: number } | null = null;

/** The stats sampler's long-running typeperf feeds readings here, so a model load doesn't wait for one. */
export function noteGpuCounter(usedMiB: number): void {
  counterReading = { usedMiB, at: Date.now() };
}

/** Parse `typeperf <GPU_MEM_COUNTER> -sc 1` output. */
export function parseGpuCounterOutput(out: string): number | null {
  const rows = out.split(/\r?\n/).filter((l) => l.startsWith('"'));
  if (rows.length < 2) return null;
  const cells = (l: string) => l.trim().slice(1, -1).split('","');
  const head = cells(rows[0]!);
  const vals = cells(rows[1]!);
  return gpuUsedMiB(head.map((h, i) => (i > 0 && isGpuMemColumn(h) ? Number(vals[i]) : NaN)).filter((n) => !Number.isNaN(n)));
}

/** MiB of video memory in use per the counters (a reading under 6.5 s old, else one ~1 s typeperf sample), or null. */
export async function gpuUsedMiBFromCounters(timeoutMs = 3000): Promise<number | null> {
  if (counterReading && Date.now() - counterReading.at < 6500) return counterReading.usedMiB;
  if (process.platform !== "win32") return null;
  const r = await run("typeperf", [GPU_MEM_COUNTER, "-sc", "1"], { timeoutMs }).catch(() => null);
  const used = r ? parseGpuCounterOutput(r.stdout) : null;
  if (used !== null) noteGpuCounter(used);
  return used;
}

export function freeDiskMiB(dir: string): number | null {
  // statfs needs an existing path: walk up to the first one that exists (the drive root at worst).
  let d = dir;
  while (!fs.existsSync(d)) {
    const up = path.dirname(d);
    if (up === d) return null;
    d = up;
  }
  try {
    const s = fs.statfsSync(d);
    return Math.round((s.bavail * s.bsize) / MiB);
  } catch {
    return null;
  }
}

let cached: { at: number; m: Machine } | null = null;

export async function detectMachine(modelDir: string): Promise<Machine> {
  if (cached && Date.now() - cached.at < 60_000) return { ...cached.m, freeDiskMiB: freeDiskMiB(modelDir) };
  const gpu = (await nvidiaGpu()) ?? (await registryGpu());
  const cpus = os.cpus();
  const m: Machine = {
    gpu,
    ramMiB: Math.round(os.totalmem() / MiB),
    cpu: (cpus[0]?.model ?? "Unknown CPU").replace(/\s+/g, " ").replace(/\(R\)|\(TM\)/gi, "").trim(),
    threads: os.availableParallelism?.() ?? cpus.length,
    freeDiskMiB: freeDiskMiB(modelDir),
  };
  cached = { at: Date.now(), m };
  return m;
}
