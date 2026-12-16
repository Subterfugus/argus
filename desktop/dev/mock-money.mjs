/**
 * The money ledger for the mock core (made-up merchants and amounts). money.* RPCs; changes broadcast money.updated.
 */
import { randomUUID } from "node:crypto";

const day = 86400_000;
const now = Date.now();
const d = (ago, h = 12) => {
  const t = new Date(now - ago * day);
  t.setHours(h, 0, 0, 0);
  return t.getTime();
};
const tx = (ago, amount, merchant, category, extra = {}) => ({
  id: `tx_${randomUUID().slice(0, 8)}`,
  at: d(ago, extra.h ?? 12),
  amount,
  currency: "USD",
  merchant,
  category,
  kind: amount < 0 ? "refund" : "purchase",
  status: "posted",
  source: "sms",
  seenIn: ["sms"],
  ...extra,
});

let txs = [
  tx(0, 6.4, "Example Coffee", "Dining", { status: "pending", account: "…4321" }),
  tx(1, 412, "Example Electronics", "Shopping", { flags: ["new_merchant_large"], account: "…4321" }),
  tx(1, 54.2, "Example Grocer", "Groceries", { seenIn: ["sms", "statement"] }),
  tx(2, 15.99, "Example Streaming", "Subscriptions", { source: "statement", seenIn: ["statement"] }),
  tx(3, 23.4, "Example Hardware", "Shopping", { receiptId: "rc_1", tax: true }),
  tx(4, -19.99, "Example Shop", "Shopping", { kind: "refund" }),
  tx(5, 38.0, "Example Fuel", "Fuel"),
  tx(6, 12.5, "Example Taco", "Dining"),
  tx(8, 1200, "Example Property Mgmt", "Rent & housing", { source: "statement", seenIn: ["statement"] }),
  tx(9, 61.75, "Example Grocer", "Groceries"),
  tx(11, 18, "Example Cinema", "Entertainment"),
  tx(13, 44.1, "Example Pharmacy", "Health"),
];
let flags = [
  { id: "mf_1", txId: txs[1].id, kind: "new_merchant_large", text: "$412.00 at Example Electronics, a merchant you haven't paid before.", at: d(1), dismissed: false },
  { id: "mf_2", txId: txs[3].id, kind: "price_increase", text: "Example Cloud went up from $5.99 to $7.99.", at: d(2), dismissed: false },
];
let bills = [
  { id: "bill_1", name: "Rent", amount: 1200, currency: "USD", cadence: "monthly", nextDue: d(-9, 0), origin: "manual", category: "Rent & housing", remindDays: 2 },
  { id: "bill_2", name: "Example Streaming", amount: 15.99, currency: "USD", cadence: "monthly", nextDue: d(-28, 0), origin: "detected", category: "Subscriptions", remindDays: 2 },
  { id: "bill_3", name: "Example Cloud", amount: 7.99, previousAmount: 5.99, currency: "USD", cadence: "monthly", nextDue: d(-12, 0), origin: "detected", category: "Subscriptions", remindDays: 2 },
  { id: "bill_4", name: "Example VPN", amount: 59, currency: "USD", cadence: "yearly", nextDue: d(-5, 0), origin: "detected", category: "Subscriptions", remindDays: 5 },
];
const receipts = [{ id: "rc_1", path: "C:\\Users\\you\\Documents\\Argus\\Receipts\\2026-11\\2026-11-19 Example Hardware 23.40.jpg", merchant: "Example Hardware", at: d(3), total: 23.4, currency: "USD", txId: txs[4].id, tax: true }];
let profile = { fields: [{ key: "Name", value: "Sam Example" }, { key: "Address", value: "1 Example Street, Springfield" }, { key: "Email", value: "sam@example.com" }] };
// Budgets: "Food" counts Groceries + Dining, like the core's budgetScope.
let budgets = [
  { name: "Dining", categories: ["Dining"], limit: 15 },
  { name: "Groceries", categories: ["Groceries"], limit: 400 },
  { name: "Shopping", categories: ["Shopping"], limit: 450 },
];
const budgetCats = (name) => (name.toLowerCase() === "food" ? ["Groceries", "Dining"] : [name]);
let config = { receiptsDir: "C:\\Users\\you\\Documents\\Argus\\Receipts", draftsDir: "C:\\Users\\you\\Documents\\Argus\\Drafts", currency: "USD", phoneIntake: false, largeNew: 200 };

const monthKey = (t) => {
  const x = new Date(t);
  return `${x.getFullYear()}-${String(x.getMonth() + 1).padStart(2, "0")}`;
};
const spent = (list) => Math.round(list.filter((t) => t.kind === "purchase" || t.kind === "refund").reduce((s, t) => s + t.amount, 0) * 100) / 100;

function summary(month) {
  const inMonth = txs.filter((t) => monthKey(t.at) === month);
  const cats = new Map();
  for (const t of inMonth) cats.set(t.category, (cats.get(t.category) ?? 0) + t.amount);
  const [y, m] = month.split("-").map(Number);
  const months = [];
  for (let i = 5; i >= 0; i--) {
    const mk = monthKey(new Date(y, m - 1 - i, 15).getTime());
    months.push({ month: mk, total: i === 0 ? spent(inMonth) : [1890, 2104, 1766, 1932, 2011][i - 1] ?? 0 });
  }
  const billsMonthly = Math.round(bills.reduce((s, b) => s + (b.cadence === "yearly" ? b.amount / 12 : b.amount), 0) * 100) / 100;
  return { currency: "USD", month, total: spent(inMonth), categories: [...cats].map(([name, amount]) => ({ name, amount: Math.round(amount * 100) / 100 })).filter((c) => c.amount > 0).sort((a, b) => b.amount - a.amount), months, billsMonthly };
}

export function moneyRpc(method, p = {}, changed) {
  const ping = () => changed({ at: Date.now() });
  switch (method) {
    case "money.overview": {
      const month = p.month ?? monthKey(now);
      const open = new Map();
      for (const f of flags) if (!f.dismissed) open.set(f.txId, [...(open.get(f.txId) ?? []), f.kind]);
      return {
        summary: summary(month),
        transactions: txs.filter((t) => monthKey(t.at) === month).map((t) => ({ ...t, flags: open.get(t.id) })),
        bills: [...bills].sort((a, b) => a.nextDue - b.nextDue),
        flags: flags.filter((f) => !f.dismissed),
        receipts,
        budgets: budgets.map((b) => ({ ...b, currency: "USD", month, spent: spent(txs.filter((t) => monthKey(t.at) === month && b.categories.includes(t.category))) })),
      };
    }
    case "money.setBudget": {
      const limit = Number(p.limit);
      if (!p.category || !(limit > 0)) throw new Error("Say how much a month.");
      const name = String(p.category).replace(/^\w/, (c) => c.toUpperCase());
      const b = { name, categories: budgetCats(name), limit };
      budgets = [...budgets.filter((x) => x.name.toLowerCase() !== name.toLowerCase()), b].sort((a, z) => a.name.localeCompare(z.name));
      ping();
      return { ...b, currency: "USD", month: monthKey(now), spent: spent(txs.filter((t) => monthKey(t.at) === monthKey(now) && b.categories.includes(t.category))) };
    }
    case "money.removeBudget":
      if (!budgets.some((b) => b.name === p.name)) throw new Error("That budget is gone.");
      budgets = budgets.filter((b) => b.name !== p.name);
      ping();
      return { ok: true };
    case "money.transactions":
      return txs;
    case "money.updateTx": {
      const t = txs.find((x) => x.id === p.id);
      if (!t) throw new Error("That transaction isn't in the ledger.");
      if (p.delete) txs = txs.filter((x) => x.id !== p.id);
      if (p.category) for (const x of txs) if (x.merchant === t.merchant) x.category = p.category;
      if (typeof p.tax === "boolean") t.tax = p.tax;
      ping();
      return { ok: true };
    }
    case "money.dismissFlag":
      for (const f of flags) if (f.id === p.id) f.dismissed = true;
      ping();
      return { ok: true };
    case "money.addBill": {
      const b = { id: `bill_${randomUUID().slice(0, 6)}`, name: p.name, amount: p.amount, currency: "USD", cadence: p.cadence ?? "monthly", nextDue: d(-7, 0), origin: "manual", category: p.category ?? "Subscriptions", remindDays: 2 };
      bills.push(b);
      ping();
      return b;
    }
    case "money.addTx": {
      if (!(Number(p.amount) > 0)) throw new Error("The amount must be more than zero.");
      const t = { id: `tx_${randomUUID().slice(0, 6)}`, at: p.at ?? Date.now(), amount: Number(p.amount), currency: "USD", merchant: String(p.merchant ?? "").trim(), category: p.category || "Other", kind: p.kind ?? "purchase", status: "posted", source: "manual", seenIn: ["manual"], ...(p.note ? { note: p.note } : {}) };
      txs.unshift(t);
      ping();
      return t;
    }
    case "money.removeBill":
      bills = bills.filter((b) => b.id !== p.id);
      ping();
      return { ok: true };
    case "money.import": {
      const header = String(p.text ?? "").split(/\r?\n/)[0] ?? "";
      if (!p.mapping && !/date/i.test(header)) return { added: 0, merged: 0, skipped: 0, needsMapping: header.split(",").map((s) => s.trim()) };
      const rows = String(p.text).split(/\r?\n/).slice(1).filter(Boolean);
      // One amount column and nothing saying which way (no type, debit or credit column): ask, as core does.
      const cols = header.toLowerCase().split(",").map((s) => s.trim());
      const at = (name) => cols.indexOf(String(name ?? "").toLowerCase());
      const [di, de, am] = p.mapping ? [at(p.mapping.date), at(p.mapping.description), at(p.mapping.amount)] : [at("date"), at("description"), at("amount")];
      if (!p.positive && di >= 0 && de >= 0 && am >= 0 && !cols.some((c) => /type|debit|credit/.test(c))) {
        const first = rows.map((r) => r.split(",")).find((r) => Number(r[am]) > 0);
        if (first) return { added: 0, merged: 0, skipped: 0, needsSign: { description: first[de], amount: Number(first[am]), at: new Date(`${first[di]}T12:00`).getTime() } };
      }
      ping();
      return { added: rows.length, merged: 0, skipped: 0 };
    }
    case "money.profile":
      return profile;
    case "money.setProfile": {
      const bad = (p.profile?.fields ?? []).find((f) => /card|password|pin|account number/i.test(f.key));
      if (bad) throw new Error(`Not saved. ${bad.key}: Argus doesn't keep card or bank account numbers, passwords, PINs or ID numbers.`);
      profile = { fields: (p.profile?.fields ?? []).filter((f) => f.key && f.value) };
      return profile;
    }
    case "money.config":
      return config;
    case "money.setConfig":
      config = { ...config, ...(p.patch ?? {}) };
      return config;
    default:
      throw new Error(`Unknown method ${method}`);
  }
}
