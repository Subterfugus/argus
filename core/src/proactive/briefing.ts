/**
 * The briefing hook: one section for the briefing to show (commitments due, goals check-in, held notices).
 * The briefing calls `briefingSection()`; it returns null when there's nothing to say. Held notices it lists are
 * marked told (the briefing is where they come out). The proactive service registers the source at start.
 */

export interface BriefingSection {
  id: string;
  title: string;
  lines: string[];
  /** Higher first. 30 = routine, 60 = something due today, 70 = an important held notice. */
  priority: number;
}

let source: (() => Promise<BriefingSection | null>) | null = null;

/** Set by ProactiveService (one per core). */
export function setBriefingSource(fn: (() => Promise<BriefingSection | null>) | null): void {
  source = fn;
}

export async function briefingSection(): Promise<BriefingSection | null> {
  if (!source) return null;
  try {
    return await source();
  } catch {
    return null;
  }
}
