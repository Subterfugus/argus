import type { MoneyBudget, MoneySummary, MoneyTx, MoneyTxSource } from "@jarvis/protocol";

export const sourceLabels: Record<MoneyTxSource, string> = {
  sms: "Card alert", notification: "Notification", email: "Email", statement: "Statement", manual: "Manual", receipt: "Receipt",
};

export function sources(tx: MoneyTx) {
  return [...new Set([tx.source, ...tx.seenIn])].map((source) => sourceLabels[source] ?? source);
}

export const monthKey = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
export const monthStart = (month: string) => new Date(`${month}-01T00:00:00`);
export function shiftMonth(month: string, step: number) {
  const d = monthStart(month);
  d.setMonth(d.getMonth() + step);
  return monthKey(d);
}

// Match MoneyService.spending exactly. Payments, income and transfers do not count as spending.
// The ledger records cents, and has no exchange rates for adding up other currencies.
function spentCents(t: MoneyTx, currency: string) {
  return t.currency === currency && (t.kind === "purchase" || t.kind === "fee" || t.kind === "refund") ? Math.round(t.amount * 100) : 0;
}

export function subtotal(txs: MoneyTx[], currency: string) {
  return txs.reduce((n, t) => n + spentCents(t, currency), 0) / 100;
}

export function dailySpending(txs: MoneyTx[], month: string, currency: string) {
  const end = monthStart(shiftMonth(month, 1));
  end.setDate(0);
  const days = Array.from({ length: end.getDate() }, (_, i) => ({ day: i + 1, count: 0, cents: 0 }));
  for (const tx of txs) {
    const row = days[new Date(tx.at).getDate() - 1];
    if (row) {
      row.count++;
      row.cents += spentCents(tx, currency);
    }
  }
  return days;
}

export const columns = { at: "Date", merchant: "Merchant", category: "Category", source: "Source", account: "Account", amount: "Amount" };
export type Order = { by: keyof typeof columns; descending: boolean };

export function selectTransactions(txs: MoneyTx[], query: string, day: number | null, order: Order) {
  const q = query.trim().toLowerCase();
  const rows = txs.filter((t) => {
    if (day && new Date(t.at).getDate() !== day) return false;
    if (!q) return true;
    return [t.merchant, t.category, t.note, t.account, ...sources(t), t.source, t.kind, t.tax && "tax", t.receiptId && "receipt",
      t.flags?.length && "flagged", t.currency, t.amount.toFixed(2), t.status].filter(Boolean).join(" ").toLowerCase().includes(q);
  });
  const field = (t: MoneyTx) => order.by === "source" ? sourceLabels[t.source] : (t[order.by] ?? "");
  return rows.sort((a, b) => {
    const x = field(a), y = field(b);
    const delta = typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y));
    return order.descending ? -delta : delta;
  });
}

// A combined budget such as Food is a separate row. Its spending overlaps Groceries and Dining,
// so always use the core's summary total in the footer.
export function budgetRows(categories: MoneySummary["categories"], budgets: MoneyBudget[]) {
  const rows: { name: string; amount: number; budget?: MoneyBudget }[] = categories.map((c) => ({ ...c }));
  for (const budget of budgets) {
    const match = budget.categories.length === 1 && rows.find((c) => c.name.toLowerCase() === budget.name.toLowerCase());
    if (match) match.budget = budget;
    else rows.push({ name: budget.name, amount: budget.spent, budget });
  }
  return rows.sort((a, b) => b.amount - a.amount);
}

export const CATEGORIES = ["Groceries", "Dining", "Transport", "Fuel", "Shopping", "Rent & housing", "Utilities", "Subscriptions", "Entertainment", "Health", "Travel", "Insurance", "Education", "Gifts & donations", "Fees", "Income", "Transfers", "Other"];

// A search re-renders many rows. Reuse the locale-aware formatters between rows and keystrokes.
const currencyFormats = new Map<string, Intl.NumberFormat>();
export const fmt = (n: number, cur = "USD") => {
  try {
    let format = currencyFormats.get(cur);
    if (!format) {
      format = new Intl.NumberFormat(undefined, { style: "currency", currency: cur });
      currencyFormats.set(cur, format);
    }
    return format.format(n);
  } catch {
    return `${cur} ${n.toFixed(2)}`;
  }
};
/** A limit in whole units when it has no cents ("$300"). */
export const fmtLimit = (n: number, cur = "USD") => {
  if (!Number.isInteger(n)) return fmt(n, cur);
  try {
    return new Intl.NumberFormat(undefined, { style: "currency", currency: cur, maximumFractionDigits: 0 }).format(n);
  } catch {
    return `${cur} ${n}`;
  }
};
const shortDate = new Intl.DateTimeFormat(undefined, { month: "short", day: "numeric" });
export const day = (t: number) => shortDate.format(t);
