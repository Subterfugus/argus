/**
 * The money lines for the morning briefing: bills and renewals due in the next few days, unusual charges not yet
 * looked at, and budgets at 75% or more this month (at most 3, fullest first). Null when there's nothing to say (or
 * the ledger isn't running).
 */
import { activeMoney, type MoneyService } from "./service.ts";
import { fmtMoney } from "./detect.ts";
import { BRIEF_FROM, budgetLine, budgetPct } from "./budgets.ts";

const SOON_DAYS = 5;

export function briefingLines(m: MoneyService): string[] {
  const lines: string[] = [];
  const today = new Date(new Date(m.now()).toDateString()).getTime();
  for (const b of m.dueSoon(SOON_DAYS).slice(0, 5)) {
    const days = Math.round((b.nextDue - today) / 86400_000);
    const when = days <= 0 ? "today" : days === 1 ? "tomorrow" : new Date(b.nextDue).toLocaleDateString("en-US", { weekday: "long" });
    const amt = fmtMoney(Math.round(b.amount * 100), b.currency);
    lines.push(b.cadence === "yearly" ? `${b.name} renews ${when} (${amt} for the year).` : `${b.name}, ${amt}, due ${when}.`);
  }
  const flags = m.flags().filter((f) => m.now() - f.at < 7 * 86400_000);
  for (const f of flags.slice(0, 3)) lines.push(f.text);
  if (flags.length > 3) lines.push(`${flags.length - 3} more unusual charges on the Money page.`);
  const full = m.budgets().filter((b) => budgetPct(b) >= BRIEF_FROM).sort((a, b) => budgetPct(b) - budgetPct(a));
  for (const b of full.slice(0, 3)) lines.push(budgetLine(b));
  return lines;
}

export async function briefingSection(): Promise<{ id: string; title: string; lines: string[]; priority: number } | null> {
  const m = activeMoney();
  if (!m) return null;
  try {
    const lines = briefingLines(m);
    if (!lines.length) return null;
    // Flags first in importance; a bill due today or a budget gone over ranks above one due later.
    const urgent = m.flags().length > 0 || m.dueSoon(1).length > 0 || m.budgets().some((b) => b.limit > 0 && b.spent > b.limit);
    return { id: "money", title: "Money", lines, priority: urgent ? 70 : 40 };
  } catch {
    return null;
  }
}
