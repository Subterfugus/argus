/**
 * Monthly budgets per category ("dining $300"). A budget counts what the spending questions count for the same
 * word: "dining" (or "eating out") is Dining; "food" is Groceries + Dining, the same as "how much did I spend on
 * food"; a category of the user's own ("Pets") counts charges filed under it. Refunds subtract (MoneyService.spending).
 * Income and transfers are never part of a budget.
 *
 * Notices: one at 80% and one at 100% per budget per month (keys in money.told, so a restart doesn't repeat them).
 */
import type { MoneyBudget } from "@jarvis/protocol";
import { categoriesFor, cleanCategory } from "./categories.ts";

/** Budgets the briefing mentions: at least this share of the limit spent. */
export const BRIEF_FROM = 0.75;
export const WARN_AT = 0.8;

/** What a budget for the user's word covers, and its name ("food" → Food: Groceries + Dining; "eating out" → Dining). */
export function budgetScope(word: string): { key: string; name: string; categories: string[] } {
  const w = String(word ?? "").replace(/\s+/g, " ").trim().slice(0, 40);
  if (!w) throw new Error("Which category is the budget for?");
  const cats = categoriesFor(w).filter((c) => c !== "Income" && c !== "Transfers");
  if (!cats.length) throw new Error("Income and transfers aren't spending, so they can't have a budget.");
  const name = cats.length === 1 ? cats[0]! : cleanCategory(w);
  return { key: name.toLowerCase(), name, categories: cats };
}

/** Whole units for budget lines ("$240", "$1,200"), cents when the amount has them and is small. */
export function wholeMoney(n: number, cur = "USD"): string {
  const digits = Math.abs(n) < 100 && Math.round(n * 100) % 100 !== 0 ? 2 : 0;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: cur, minimumFractionDigits: digits, maximumFractionDigits: digits }).format(n);
  } catch {
    return `${cur} ${n.toFixed(digits)}`;
  }
}

export const budgetPct = (b: MoneyBudget) => (b.limit > 0 ? Math.max(0, b.spent) / b.limit : 0);

/** "Dining: $240 of $300 this month (80%)." / "Food: $520 of $500 this month (104%, over)." */
export function budgetLine(b: MoneyBudget): string {
  const pct = Math.round(budgetPct(b) * 100);
  return `${b.name}: ${wholeMoney(Math.max(0, b.spent), b.currency)} of ${wholeMoney(b.limit, b.currency)} this month (${pct}%${b.spent > b.limit ? ", over" : ""}).`;
}

/** The notice key for one budget, month and threshold. */
export const budgetNoticeKey = (key: string, month: string, level: 80 | 100) => `money:budget:${key}:${month}:${level}`;
