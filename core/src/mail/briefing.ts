/**
 * The briefing's mail-and-calendar part (wired in by whoever builds the briefing): mail that needs the owner since
 * last evening, and today's calendar clashes and meetings others moved or cancelled. Null when there's nothing to
 * say or no account is connected. Lines are plain sentences (spoken as they are).
 */
import { fmtHm, startOfDay, wallOf } from "../calendar/zone.ts";
import { activeMail, type MailService } from "./index.ts";

export interface BriefingSection {
  id: string;
  title: string;
  lines: string[];
  /** Higher = earlier in the briefing (0–100). */
  priority: number;
}

const clip = (s: string, n = 70) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/** Since 18:00 yesterday (in the owner's zone), or the last 14 hours if that's later. */
export function overnightFrom(now: number, zone: string): number {
  const evening = startOfDay(now, zone) - 6 * 3600_000;
  return Math.max(evening, now - 14 * 3600_000);
}

export async function briefingSection(svc: MailService | null = activeMail(), zoneIn?: string): Promise<BriefingSection | null> {
  if (!svc || !svc.hasAccounts()) return null;
  const zone = zoneIn ?? svc.zone();
  const now = svc.now();
  const lines: string[] = [];
  const needs = svc.needsYou(overnightFrom(now, zone));
  if (needs.length === 1) lines.push(`An email from ${needs[0].from} needs you: ${clip(needs[0].subject || "no subject")}.`);
  else if (needs.length > 1) {
    lines.push(`${needs.length} emails need you.`);
    for (const t of needs.slice(0, 4)) lines.push(`${t.from}: ${clip(t.subject || "no subject")}.`);
    if (needs.length > 4) lines.push(`And ${needs.length - 4} more.`);
  }
  let priority = needs.length ? 60 : 30;
  try {
    const endOfDay = startOfDay(now, zone) + 86400_000;
    const clashes = await svc.conflicts(now, endOfDay);
    for (const c of clashes.slice(0, 3)) {
      if (c.kind === "overlap") lines.push(`${c.a.title} at ${fmtHm(wallOf(c.a.start, zone))} overlaps ${c.b.title}. ${c.fix}`);
      else lines.push(`It's ${c.needMin} minutes from ${c.a.title} to ${c.b.title}, with only ${c.gapMin} between them. ${c.fix}`);
    }
    if (clashes.length) priority = Math.max(priority, 70);
  } catch {}
  for (const n of svc.due(now).filter((x) => /^cal(move|cancel):/.test(x.key)).slice(0, 3)) lines.push(n.body);
  if (!lines.length) return null;
  return { id: "mail", title: "Mail and meetings", lines, priority };
}
