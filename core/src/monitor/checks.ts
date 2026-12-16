/**
 * The system monitor's probes and rules. Probes are PowerShell scripts (read-only, no admin needed) that print
 * one JSON object; the rules turn what they found into problems. The rules are pure (unit-tested).
 *
 *  light probe (every 30 min): fixed drives' free space, physical disk health (SMART via Storage), a pending
 *    restart for updates.
 *  heavy probe (every 6 h): Defender (real-time protection, signature age, recent detections), the firewall,
 *    Windows Update's recent history, and which third-party antivirus / firewall Windows Security knows of.
 */

export interface Problem {
  /** Stable per problem ("disk:C:"); one notice per id until it goes away or changes. */
  id: string;
  /** What about it: a change here raises it again ("low" → "critical"). */
  sig: string;
  severity: "warn" | "critical";
  title: string;
  body: string;
  speech: string;
}

export interface LightProbe {
  disks?: { id: string; label?: string; size: number; free: number }[];
  physical?: { name: string; health: string; status?: string }[];
  rebootPending?: boolean;
}

export interface HeavyProbe {
  defender?: { rtp?: boolean; av?: boolean; sigAgeDays?: number; mode?: string; error?: string };
  /** Recent detections (last 7 days). */
  threats?: { id: string; name: string; at: number; resolved?: boolean }[];
  firewall?: { name: string; enabled: boolean }[];
  /** Third-party products Windows Security reports as on (antivirus, firewall). */
  otherAv?: string[];
  otherFirewall?: string[];
  /** Windows Update installs, newest first. result: 2 ok, 3 ok with errors, 4 failed, 5 aborted. */
  updates?: { title: string; at: number; result: number }[];
}

const GB = 1024 ** 3;

export const LIGHT_PROBE = String.raw`
$o = @{}
try { $o.disks = @(Get-CimInstance Win32_LogicalDisk -Filter 'DriveType=3' -ErrorAction Stop | ForEach-Object { @{ id = $_.DeviceID; label = [string]$_.VolumeName; size = [double]$_.Size; free = [double]$_.FreeSpace } }) } catch { }
try { $o.physical = @(Get-PhysicalDisk -ErrorAction Stop | ForEach-Object { @{ name = [string]$_.FriendlyName; health = [string]$_.HealthStatus; status = [string]($_.OperationalStatus -join ',') } }) } catch { }
$o.rebootPending = (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired') -or (Test-Path 'HKLM:\SOFTWARE\Microsoft\Windows\CurrentVersion\Component Based Servicing\RebootPending')
ConvertTo-Json -Compress -Depth 4 $o`;

export const HEAVY_PROBE = String.raw`
$o = @{}
$epoch = [datetime]'1970-01-01Z'
$ms = { param($d) [long]((([datetime]$d).ToUniversalTime() - $epoch.ToUniversalTime()).TotalMilliseconds) }
try { $mp = Get-MpComputerStatus -ErrorAction Stop; $o.defender = @{ rtp = [bool]$mp.RealTimeProtectionEnabled; av = [bool]$mp.AntivirusEnabled; sigAgeDays = [int]$mp.AntivirusSignatureAge; mode = [string]$mp.AMRunningMode } } catch { $o.defender = @{ error = $_.Exception.Message } }
try {
  $since = (Get-Date).AddDays(-7)
  $o.threats = @(Get-MpThreatDetection -ErrorAction Stop | Where-Object { $_.InitialDetectionTime -gt $since } | ForEach-Object {
    $t = Get-MpThreat -ThreatID $_.ThreatID -ErrorAction SilentlyContinue
    @{ id = [string]$_.DetectionID; name = [string]$(if ($t) { $t.ThreatName } else { $_.ThreatID }); at = (& $ms $_.InitialDetectionTime); resolved = [bool]($_.ThreatStatusID -in 2,3,4,5,6) }
  })
} catch { }
try { $o.firewall = @(Get-NetFirewallProfile -ErrorAction Stop | ForEach-Object { @{ name = [string]$_.Name; enabled = [bool]$_.Enabled } }) } catch { }
try {
  $o.otherAv = @(Get-CimInstance -Namespace root/SecurityCenter2 -ClassName AntiVirusProduct -ErrorAction Stop | Where-Object { $_.displayName -notmatch 'Defender' -and ((([int]$_.productState) -shr 12) -band 0xF) -eq 1 } | ForEach-Object { [string]$_.displayName })
  $o.otherFirewall = @(Get-CimInstance -Namespace root/SecurityCenter2 -ClassName FirewallProduct -ErrorAction SilentlyContinue | Where-Object { ((([int]$_.productState) -shr 12) -band 0xF) -eq 1 } | ForEach-Object { [string]$_.displayName })
} catch { }
try {
  $s = New-Object -ComObject Microsoft.Update.Session
  $h = $s.CreateUpdateSearcher()
  $n = $h.GetTotalHistoryCount()
  if ($n -gt 0) { $o.updates = @($h.QueryHistory(0, [Math]::Min(40, $n)) | Where-Object { $_.Operation -eq 1 } | ForEach-Object { @{ title = [string]$_.Title; at = (& $ms $_.Date); result = [int]$_.ResultCode } }) }
} catch { }
ConvertTo-Json -Compress -Depth 4 $o`;

const fmtGb = (b: number) => (b >= 10 * GB ? `${Math.round(b / GB)} GB` : `${(b / GB).toFixed(1)} GB`);

/** Low disk space: under 10% and under 20 GB, or under 5 GB; critical under 2 GB. */
export function diskProblems(p: LightProbe): Problem[] {
  const out: Problem[] = [];
  for (const d of p.disks ?? []) {
    if (!d.size || d.size < 4 * GB) continue;
    const pct = d.free / d.size;
    const critical = d.free < 2 * GB;
    const low = critical || d.free < 5 * GB || (pct < 0.1 && d.free < 20 * GB);
    if (!low) continue;
    const name = `${d.id}${d.label ? ` (${d.label})` : ""}`;
    out.push({
      id: `disk:${d.id}`,
      sig: critical ? "critical" : "low",
      severity: critical ? "critical" : "warn",
      title: critical ? "Disk almost full" : "Low disk space",
      body: `${name} has ${fmtGb(d.free)} free of ${fmtGb(d.size)} (${Math.round(pct * 100)}%).`,
      speech: `Your ${d.id.replace(":", "")} drive is ${critical ? "almost full" : "getting full"}: ${fmtGb(d.free)} left.`,
    });
  }
  return out;
}

export function healthProblems(p: LightProbe): Problem[] {
  const bad = (p.physical ?? []).filter((d) => d.health && !/^healthy$/i.test(d.health) && !/^unknown$/i.test(d.health));
  return bad.map((d) => ({
    id: `smart:${d.name}`,
    sig: d.health.toLowerCase(),
    severity: /unhealthy/i.test(d.health) ? "critical" : "warn",
    title: "Disk health warning",
    body: `Windows reports the disk "${d.name}" as ${d.health}${d.status && !/^ok$/i.test(d.status) ? ` (${d.status})` : ""}. Back up what's on it soon.`,
    speech: `Windows says one of your disks, ${d.name}, is ${d.health.toLowerCase()}. It's worth backing it up.`,
  }));
}

export function rebootProblem(p: LightProbe): Problem[] {
  if (!p.rebootPending) return [];
  return [{ id: "update:restart", sig: "pending", severity: "warn", title: "Restart needed", body: "Windows has updates waiting for a restart to finish installing.", speech: "Windows needs a restart to finish installing updates." }];
}

export function securityProblems(p: HeavyProbe, now: number): Problem[] {
  const out: Problem[] = [];
  const thirdAv = (p.otherAv ?? []).filter(Boolean);
  const d = p.defender;
  // Defender in passive mode, or another antivirus on: its real-time switch and signatures aren't the protection.
  const defenderPrimary = !!d && !d.error && thirdAv.length === 0 && !/passive|edr|sxs|not running/i.test(d.mode ?? "");
  if (defenderPrimary && d) {
    if (d.rtp === false || d.av === false)
      out.push({ id: "defender:rtp", sig: "off", severity: "critical", title: "Virus protection is off", body: "Microsoft Defender's real-time protection is off, and no other antivirus is on.", speech: "Defender's real-time protection is off." });
    if (typeof d.sigAgeDays === "number" && d.sigAgeDays >= 3)
      out.push({ id: "defender:signatures", sig: d.sigAgeDays >= 7 ? "week" : "days", severity: d.sigAgeDays >= 7 ? "critical" : "warn", title: "Virus definitions out of date", body: `Microsoft Defender's definitions are ${d.sigAgeDays} days old.`, speech: `Defender's virus definitions are ${d.sigAgeDays} days old.` });
  }
  const active = (p.threats ?? []).filter((t) => !t.resolved && now - t.at < 7 * 86400_000);
  if (active.length) {
    const names = [...new Set(active.map((t) => t.name))];
    out.push({
      id: "defender:threats",
      sig: active.map((t) => t.id).sort().join(","),
      severity: "critical",
      title: active.length === 1 ? "Threat detected" : `${active.length} threats detected`,
      body: `Microsoft Defender found ${names.slice(0, 3).join(", ")}${names.length > 3 ? " and more" : ""} in the last week and it isn't marked as removed. Open Windows Security → Protection history.`,
      speech: `Defender found ${active.length === 1 ? "a threat" : `${active.length} threats`} that ${active.length === 1 ? "isn't" : "aren't"} marked as removed.`,
    });
  }
  const fwOff = (p.firewall ?? []).filter((f) => !f.enabled).map((f) => f.name);
  if (fwOff.length && !(p.otherFirewall ?? []).length)
    out.push({ id: "firewall", sig: fwOff.sort().join(","), severity: "critical", title: "Firewall is off", body: `Windows Firewall is off for ${fwOff.join(", ")} networks.`, speech: `Windows Firewall is off for ${fwOff.join(" and ").toLowerCase()} networks.` });
  return out;
}

/** The update's KB number (or its title), to tell a failure that a later install fixed. */
const updateKey = (title: string) => /\bKB\d{6,8}\b/i.exec(title)?.[0].toUpperCase() ?? title.trim().toLowerCase();

/** Updates that failed in the last 14 days and haven't installed since. */
export function updateProblems(p: HeavyProbe, now: number): Problem[] {
  const hist = [...(p.updates ?? [])].sort((a, b) => b.at - a.at);
  const okSince = new Map<string, number>();
  const failed = new Map<string, { title: string; at: number }>();
  for (const u of hist) {
    const k = updateKey(u.title);
    if (u.result === 2 || u.result === 3) {
      if (!okSince.has(k)) okSince.set(k, u.at);
    } else if ((u.result === 4 || u.result === 5) && now - u.at < 14 * 86400_000) {
      const ok = okSince.get(k);
      if (ok !== undefined && ok > u.at) continue;
      if (!failed.has(k)) failed.set(k, { title: u.title, at: u.at });
    }
  }
  if (!failed.size) return [];
  const list = [...failed.values()];
  const short = (t: string) => t.replace(/\s*\(KB\d+\)\s*/i, " ").replace(/\s+/g, " ").trim().slice(0, 80);
  return [
    {
      id: "update:failed",
      sig: [...failed.keys()].sort().join(","),
      severity: "warn",
      title: list.length === 1 ? "An update failed" : `${list.length} updates failed`,
      body: `Windows Update couldn't install ${list.slice(0, 3).map((u) => short(u.title)).join("; ")}${list.length > 3 ? "; …" : ""}. Settings → Windows Update can retry.`,
      speech: list.length === 1 ? "A Windows update failed to install." : `${list.length} Windows updates failed to install.`,
    },
  ];
}

export interface BackupFacts {
  /** Newest backup of any kind (ms), null when there is none. */
  newestAt: number | null;
  /** The last daily backup's error, when it failed. */
  lastError?: string | null;
}

/** Backup failed, or none for 36 hours (it is tried hourly once a day is up). Not in the first 2 hours of a run. */
export function backupProblems(b: BackupFacts, now: number, upSinceMs: number): Problem[] {
  if (b.lastError) return [{ id: "backup", sig: "failed", severity: "warn", title: "Backup failed", body: "Argus's daily backup failed. It tries again in an hour, and Settings → Backups can make one now.", speech: "Argus's daily backup failed." }];
  if (now - upSinceMs < 2 * 3600_000) return [];
  if (b.newestAt === null || now - b.newestAt > 36 * 3600_000) {
    const days = b.newestAt === null ? null : Math.floor((now - b.newestAt) / 86400_000);
    return [{ id: "backup", sig: "overdue", severity: "warn", title: "Backup overdue", body: b.newestAt === null ? "Argus hasn't made a backup of its data yet." : `Argus's last backup is ${days} day${days === 1 ? "" : "s"} old. Settings → Backups can make one now.`, speech: "Argus's daily backup is overdue." }];
  }
  return [];
}

export interface DeviceFacts {
  id: string;
  name: string;
  kind: string;
  online: boolean;
  pairedAt?: number;
  lastSeenAt?: number;
}

/** Offline unusually long: a phone 2 days, a paired PC 7 days. Never-seen devices and fresh pairings don't count. */
export function deviceProblems(list: DeviceFacts[], now: number): Problem[] {
  const out: Problem[] = [];
  for (const d of list) {
    if (d.online || !d.lastSeenAt) continue;
    if (d.pairedAt && now - d.pairedAt < 86400_000) continue;
    const limit = d.kind === "pc" ? 7 * 86400_000 : 2 * 86400_000;
    const gone = now - d.lastSeenAt;
    if (gone < limit) continue;
    const days = Math.floor(gone / 86400_000);
    out.push({
      id: `device:${d.id}`,
      sig: `offline:${d.lastSeenAt}`,
      severity: "warn",
      title: `${d.name} is offline`,
      body: `${d.name} hasn't connected to Argus for ${days} days.${d.kind === "pc" ? "" : " Open the Argus app on it, or check it's still paired."}`,
      speech: `${d.name} hasn't connected for ${days} days.`,
    });
  }
  return out;
}

/** Consecutive-sample tracker for sustained conditions (memory pressure, heat). */
export class Sustained {
  private n = 0;
  constructor(readonly need: number) {}
  /** Feed one sample; true once the condition held `need` samples running. */
  feed(bad: boolean): boolean {
    this.n = bad ? this.n + 1 : 0;
    return this.n >= this.need;
  }
}

export function memoryProblem(freeMiB: number, totalMiB: number): Problem {
  const pct = Math.round((100 * freeMiB) / Math.max(1, totalMiB));
  return { id: "memory", sig: "pressure", severity: "warn", title: "Memory is running low", body: `Only ${(freeMiB / 1024).toFixed(1)} GB of ${(totalMiB / 1024).toFixed(0)} GB memory has been free (${pct}%) for the last 15 minutes. Closing big apps will help.`, speech: "Your PC has been low on memory for a while." };
}

export function heatProblem(tempC: number): Problem {
  return { id: "heat:gpu", sig: "hot", severity: tempC >= 90 ? "critical" : "warn", title: "GPU running hot", body: `The graphics card has been at ${Math.round(tempC)} °C for 15 minutes.`, speech: `Your graphics card has been running hot, ${Math.round(tempC)} degrees.` };
}
