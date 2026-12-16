/**
 * system_status: CPU, RAM, GPU/VRAM, disks, battery, uptime, top processes.
 */
import os from "node:os";
import { defineTool, type ToolDef } from "../types.ts";
import { psw } from "../../util/psworker.ts";
import { run } from "../../util/proc.ts";
import { fmtBytes, fmtDuration, errMsg } from "../../util/misc.ts";
import { monitorFindings } from "../../monitor/briefing.ts";

export interface GpuInfo {
  name: string;
  util: number;
  memUsedMb: number;
  memTotalMb: number;
  tempC?: number;
}

/** Parse `nvidia-smi --query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu --format=csv,noheader,nounits`. */
export function parseNvidiaSmi(out: string): GpuInfo[] {
  const res: GpuInfo[] = [];
  for (const line of out.split(/\r?\n/)) {
    const parts = line.split(",").map((s) => s.trim());
    if (parts.length < 4) continue;
    const [name, util, used, total, temp] = parts;
    const n = (s: string | undefined) => (s && /^[\d.]+$/.test(s) ? Number(s) : NaN);
    if (Number.isNaN(n(used)) || Number.isNaN(n(total))) continue;
    res.push({ name, util: n(util) || 0, memUsedMb: n(used), memTotalMb: n(total), tempC: Number.isNaN(n(temp)) ? undefined : n(temp) });
  }
  return res;
}

export async function queryGpus(signal?: AbortSignal): Promise<GpuInfo[]> {
  const r = await run(
    "nvidia-smi",
    ["--query-gpu=name,utilization.gpu,memory.used,memory.total,temperature.gpu", "--format=csv,noheader,nounits"],
    { timeoutMs: 5000, signal },
  );
  if (r.code !== 0) return [];
  return parseNvidiaSmi(r.stdout);
}

function cpuTimes() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    const t = c.times;
    idle += t.idle;
    total += t.user + t.nice + t.sys + t.irq + t.idle;
  }
  return { idle, total };
}

interface PsStatus {
  disks: { id: string; label: string; size: number; free: number }[];
  battery: { pct: number; status: number } | null;
  cpu: { n: string; c: number; v: number }[];
  mem: { n: string; c: number; v: number }[];
}

const STATUS_SCRIPT = `
$a = @{}
foreach ($p in [Diagnostics.Process]::GetProcesses()) { try { $a[$p.Id] = $p.TotalProcessorTime.TotalMilliseconds } catch { } }
$sw = [Diagnostics.Stopwatch]::StartNew()
Start-Sleep -Milliseconds 500
$procs = [Diagnostics.Process]::GetProcesses()
$el = $sw.Elapsed.TotalMilliseconds
$cpu = @{}; $mem = @{}; $cnt = @{}
foreach ($p in $procs) {
  if ($p.Id -eq 0) { continue }
  $n = $p.ProcessName
  $cnt[$n] = 1 + [int]$cnt[$n]
  $mem[$n] = [double]$mem[$n] + $p.WorkingSet64
  try { $c = $p.TotalProcessorTime.TotalMilliseconds; if ($a.ContainsKey($p.Id)) { $cpu[$n] = [double]$cpu[$n] + ($c - $a[$p.Id]) } } catch { }
}
$ncpu = [Environment]::ProcessorCount
$topCpu = $cpu.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 5 | ForEach-Object { @{ n = $_.Key; c = $cnt[$_.Key]; v = [Math]::Round(100 * $_.Value / ($el * $ncpu), 1) } }
$topMem = $mem.GetEnumerator() | Sort-Object Value -Descending | Select-Object -First 5 | ForEach-Object { @{ n = $_.Key; c = $cnt[$_.Key]; v = $_.Value } }
$disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' | ForEach-Object { @{ id = $_.DeviceID; label = [string]$_.VolumeName; size = [double]$_.Size; free = [double]$_.FreeSpace } })
$bat = $null
try { $b = Get-CimInstance Win32_Battery | Select-Object -First 1; if ($b) { $bat = @{ pct = [int]$b.EstimatedChargeRemaining; status = [int]$b.BatteryStatus } } } catch { }
ConvertTo-Json -Compress -Depth 4 -InputObject @{ disks = $disks; battery = $bat; cpu = @($topCpu); mem = @($topMem) }
`;

const BATTERY_STATUS: Record<number, string> = {
  1: "on battery",
  2: "plugged in",
  3: "fully charged",
  4: "low",
  5: "critical",
  6: "charging",
  7: "charging",
  8: "charging",
  9: "charging",
  11: "partially charged",
};

const systemStatus = defineTool<Record<string, never>>({
  name: "system_status",
  description:
    "This PC's health: CPU, RAM, GPU/VRAM/temperature, disks, battery, uptime, the top processes and the health checks' findings (disk health, updates, Defender, backups). For 'how is the computer doing', 'why is it slow', 'how much space is left'.",
  parameters: { type: "object", properties: {} },
  risk: "safe",
  label: () => "Checking system status",
  timeoutMs: 20_000,
  async run(_a, ctx) {
    const c0 = cpuTimes();
    const t0 = Date.now();
    const [ps, gpus] = await Promise.all([
      psw.json<PsStatus>(STATUS_SCRIPT, { timeoutMs: 15_000, signal: ctx.signal }).catch((e) => {
        ctx.log.warn("system_status script failed", { error: errMsg(e) });
        return null;
      }),
      queryGpus(ctx.signal).catch(() => [] as GpuInfo[]),
    ]);
    if (Date.now() - t0 < 300) await new Promise((r) => setTimeout(r, 300));
    const c1 = cpuTimes();
    const cpuPct = c1.total > c0.total ? Math.round(100 * (1 - (c1.idle - c0.idle) / (c1.total - c0.total))) : 0;
    const cpus = os.cpus();
    const total = os.totalmem();
    const used = total - os.freemem();
    const lines: string[] = [];
    lines.push(`CPU: ${cpuPct}% (${cpus[0]?.model.trim() ?? "CPU"}, ${cpus.length} threads)`);
    lines.push(`RAM: ${fmtBytes(used)} of ${fmtBytes(total)} used (${Math.round((100 * used) / total)}%)`);
    for (const g of gpus) {
      lines.push(
        `GPU: ${g.name} at ${g.util}% load, VRAM ${(g.memUsedMb / 1024).toFixed(1)} of ${(g.memTotalMb / 1024).toFixed(1)} GB (${Math.round((100 * g.memUsedMb) / g.memTotalMb)}%)` +
          (g.tempC != null ? `, ${g.tempC}°C` : ""),
      );
    }
    if (ps) {
      const disks = (ps.disks ?? []).filter((d) => d.size > 0);
      if (disks.length)
        lines.push(
          "Disks: " +
            disks
              .map((d) => `${d.id}${d.label ? ` (${d.label})` : ""} ${fmtBytes(d.free)} free of ${fmtBytes(d.size)} (${Math.round((100 * (d.size - d.free)) / d.size)}% used)`)
              .join("; "),
        );
      if (ps.battery) lines.push(`Battery: ${ps.battery.pct}%, ${BATTERY_STATUS[ps.battery.status] ?? "status unknown"}`);
    }
    lines.push(`Uptime: ${fmtDuration(os.uptime())}`);
    if (ps) {
      const name = (p: { n: string; c: number }) => (p.c > 1 ? `${p.n} (×${p.c})` : p.n);
      if (ps.cpu?.length) lines.push("Top CPU: " + ps.cpu.map((p) => `${name(p)} ${p.v}%`).join(", "));
      if (ps.mem?.length) lines.push("Top memory: " + ps.mem.map((p) => `${name(p)} ${fmtBytes(p.v)}`).join(", "));
    } else lines.push("(Disk, battery and process details unavailable.)");
    const found = monitorFindings();
    if (found) lines.push(found.length ? `Health checks found: ${found.join(" ")}` : "Health checks (disk health, updates, Defender, firewall, backups): nothing wrong.");
    return lines.join("\n");
  },
});

export const systemTools: ToolDef[] = [systemStatus] as ToolDef[];
