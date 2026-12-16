/**
 * Windows wake timers for wake-up calls: a sleeping PC can't place a 6:30 call, so each pending wake-up call gets a
 * scheduled task (\Argus\Wake for call <id>; \Jarvis\ before 1.20, still listed and removed) with "Wake the computer to run this task", a few minutes before the
 * call. The task itself does nothing (cmd /c exit); it only wakes the PC so the call's own timer fires on time.
 * Expired tasks delete themselves an hour later.
 *
 * Also reads how the PC sleeps (powercfg: sleep after, "Allow wake timers"), so schedule_call can warn the user when
 * the call can't happen on its own.
 *
 * Everything goes through a PowerShell runner that tests replace: a test never creates a real task.
 */
import { powershell, type RunResult } from "../util/proc.ts";

/** The PC wakes this long before the call (time to reconnect the phone and Google Voice). */
export const WAKE_LEAD_MS = 3 * 60_000;
export const TASK_PATH = "\\Argus\\";
/** Where tasks went before the app was renamed (1.20). A call set before the update still has its task there. */
export const OLD_TASK_PATH = "\\Jarvis\\";
const TASK_PREFIX = "Wake for call ";

export interface SleepInfo {
  /** Minutes without use before the PC sleeps (null = never). */
  sleepAfterMin: number | null;
  /** Windows' "Allow wake timers": on, off, or important ones only (a user task isn't "important"). */
  wakeTimers: "on" | "off" | "important" | "unknown";
}

export interface WakeTimers {
  /** Wake the PC at `at` (epoch ms) for call `id` (replaces an earlier one for it). */
  set(id: string, at: number): Promise<void>;
  clear(id: string): Promise<void>;
  /** Ids that have a wake task now. */
  list(): Promise<string[]>;
  sleepInfo(): Promise<SleepInfo>;
}

export type PsRunner = (script: string) => Promise<RunResult>;

/** Ids are timer ids (`tmr_…`): only letters, digits, _ and - reach a script. */
function safeId(id: string): string {
  const s = id.replace(/[^A-Za-z0-9_-]/g, "");
  if (!s) throw new Error("bad wake timer id");
  return s;
}

const q = (s: string) => `'${s.replace(/'/g, "''")}'`;

export class WindowsWakeTimers implements WakeTimers {
  constructor(private readonly run: PsRunner = (s) => powershell(s, { timeoutMs: 20_000 })) {}

  private async ps(script: string): Promise<string> {
    const r = await this.run(script);
    if (r.timedOut) throw new Error("PowerShell timed out");
    if (r.code !== 0) throw new Error(r.stderr.trim().split(/\r?\n/)[0] || `PowerShell exited with ${r.code}`);
    return r.stdout;
  }

  async set(id: string, at: number): Promise<void> {
    const name = TASK_PREFIX + safeId(id);
    const ms = Math.round(at);
    await this.ps(
      [
        `$at = [DateTimeOffset]::FromUnixTimeMilliseconds(${ms}).LocalDateTime`,
        "$t = New-ScheduledTaskTrigger -Once -At $at",
        "$t.EndBoundary = $at.AddHours(1).ToString('s')",
        "$s = New-ScheduledTaskSettingsSet -WakeToRun -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -ExecutionTimeLimit (New-TimeSpan -Minutes 1) -DeleteExpiredTaskAfter (New-TimeSpan -Hours 1)",
        "$a = New-ScheduledTaskAction -Execute 'cmd.exe' -Argument '/c exit 0'",
        `Unregister-ScheduledTask -TaskName ${q(name)} -TaskPath ${q(OLD_TASK_PATH)} -Confirm:$false -ErrorAction SilentlyContinue`,
        `Register-ScheduledTask -TaskName ${q(name)} -TaskPath ${q(TASK_PATH)} -Trigger $t -Settings $s -Action $a -Description 'Wakes the PC for a wake-up call Argus will make. Argus removes it when the call is cancelled.' -Force | Out-Null`,
      ].join("\n"),
    );
  }

  async clear(id: string): Promise<void> {
    const name = q(TASK_PREFIX + safeId(id));
    await this.ps(
      [TASK_PATH, OLD_TASK_PATH].map((p) => `Unregister-ScheduledTask -TaskName ${name} -TaskPath ${q(p)} -Confirm:$false -ErrorAction SilentlyContinue`).join("\n"),
    );
  }

  async list(): Promise<string[]> {
    const out = await this.ps(
      `@(@(${[TASK_PATH, OLD_TASK_PATH].map((p) => `Get-ScheduledTask -TaskPath ${q(p)} -ErrorAction SilentlyContinue`).join("; ")}) | ForEach-Object { $_.TaskName }) -join "\`n"`,
    );
    const ids = out
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.startsWith(TASK_PREFIX))
      .map((l) => l.slice(TASK_PREFIX.length));
    return [...new Set(ids)];
  }

  async sleepInfo(): Promise<SleepInfo> {
    const out = await this.ps(
      [
        "$idle = powercfg /query SCHEME_CURRENT SUB_SLEEP STANDBYIDLE | Out-String",
        "$wake = powercfg /query SCHEME_CURRENT SUB_SLEEP RTCWAKE | Out-String",
        "$bat = @(Get-CimInstance Win32_Battery -ErrorAction SilentlyContinue)",
        "$online = $true",
        "if ($bat.Count -gt 0) { $online = ($bat[0].BatteryStatus -eq 2) }",
        "\"online=$online\"",
        "$idle",
        "\"---\"",
        "$wake",
      ].join("\n"),
    );
    return parseSleepInfo(out);
  }
}

/** powercfg's "Current AC/DC Power Setting Index: 0x…" for idle sleep (seconds) and wake timers (0 off, 1 on, 2 important only). */
export function parseSleepInfo(out: string): SleepInfo {
  const online = !/online=False/i.test(out);
  const [idle = "", wake = ""] = out.split(/^---$/m);
  const pick = (block: string): number | null => {
    const m = block.match(new RegExp(`Current ${online ? "AC" : "DC"} Power Setting Index:\\s*0x([0-9a-f]+)`, "i"));
    return m ? parseInt(m[1]!, 16) : null;
  };
  const secs = pick(idle);
  const w = pick(wake);
  return {
    sleepAfterMin: secs === null || secs === 0 ? null : Math.max(1, Math.round(secs / 60)),
    wakeTimers: w === null ? "unknown" : w === 0 ? "off" : w === 2 ? "important" : "on",
  };
}

/**
 * A line for schedule_call's result: what stands between this PC and a wake-up call at `at`, or "" when nothing
 * does (it never sleeps, or it can wake itself).
 */
export function sleepWarning(info: SleepInfo | null, at: number, now: number, wakeTimerSet: boolean): string {
  if (!info || info.sleepAfterMin === null) return "";
  const away = (at - now) / 60_000;
  if (away <= info.sleepAfterMin) return "";
  const sleeps = `This PC goes to sleep after ${info.sleepAfterMin} minutes without use`;
  if (wakeTimerSet && info.wakeTimers === "on") return `${sleeps}, so I've set a Windows wake timer to wake it a few minutes before the call.`;
  if (info.wakeTimers === "off" || info.wakeTimers === "important")
    return `${sleeps}, and Windows' "Allow wake timers" (Power Options, Sleep) is ${info.wakeTimers === "off" ? "off" : "set to important timers only"}, so it can't wake itself for the call: leave it awake, turn wake timers on, or have me set a phone alarm as well.`;
  return `${sleeps}. I've asked Windows to wake it a few minutes before the call.`;
}
