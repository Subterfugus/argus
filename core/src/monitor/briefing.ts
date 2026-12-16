/**
 * The system monitor's part of the morning briefing: what's wrong with this PC right now (low disk, Defender
 * off, a failed backup, a phone offline for days…), most serious first. Null when all is well, so the briefing
 * says nothing about it.
 *
 * `briefingSection()` is the hook the briefing calls; core registers the running monitor with `setBriefingMonitor`.
 */
import type { Problem } from "./checks.ts";

export interface BriefingSection {
  id: string;
  title: string;
  lines: string[];
  /** Higher sorts earlier. 80 when something is critical, 40 for warnings. */
  priority: number;
}

let source: { problems(): Problem[] } | null = null;

/** Core: the monitor whose findings the briefing reports (null to stop). */
export function setBriefingMonitor(m: { problems(): Problem[] } | null): void {
  source = m;
}

/** The section from a list of problems (pure; unit-tested). */
export function sectionFrom(problems: Problem[]): BriefingSection | null {
  if (!problems.length) return null;
  const sorted = [...problems].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === "critical" ? -1 : 1));
  return {
    id: "system",
    title: "Your PC",
    lines: sorted.slice(0, 6).map((p) => p.body),
    priority: sorted.some((p) => p.severity === "critical") ? 80 : 40,
  };
}

export async function briefingSection(): Promise<BriefingSection | null> {
  try {
    return sectionFrom(source?.problems() ?? []);
  } catch {
    return null;
  }
}

/** For system_status: the monitor's current findings, worst first; [] when all is well; null when no monitor runs
 *  (a linked laptop, tests). */
export function monitorFindings(): string[] | null {
  if (!source) return null;
  try {
    return sectionFrom(source.problems())?.lines ?? [];
  } catch {
    return null;
  }
}
