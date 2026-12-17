import assert from "node:assert/strict";
import { test } from "node:test";
import { Db } from "../../core/src/db.ts";
import { MoneyService } from "../../core/src/money/service.ts";
import { createLogger } from "../../core/src/util/log.ts";
import { budgetRows, dailySpending, monthStart, selectTransactions, shiftMonth, sources, subtotal } from "../src/dashboard/moneyLedger.ts";

const local = (day, hour = 12) => new Date(2026, 11, day, hour).getTime();
const recent = { by: "at", descending: true };

test("the register and chart agree with the live ledger on refunds, fees, transfers and foreign currency", (t) => {
  const db = new Db(":memory:");
  t.after(() => db.close());
  const core = new MoneyService({ db, log: createLogger("test"), now: () => local(16) });
  for (const [day, kind, amount, currency] of [
    [1, "purchase", 17.1], [1, "purchase", 1.2], [2, "refund", 3.75], [2, "fee", 1.05],
    [3, "transfer", 25], [3, "payment", 3], [4, "income", 1000], [5, "purchase", 13, "EUR"],
  ]) {
    core.addManual({ at: local(day), kind, amount, currency, merchant: "Example " + kind });
  }
  const [from, to] = core.monthRange("2026-12");
  const txs = core.transactions({ from, to });
  const { total, currency } = core.summary("2026-12");
  const daily = dailySpending(txs, "2026-12", currency);
  assert.equal(total, 15.6);
  assert.equal(subtotal(txs, currency), total);
  assert.equal(daily.reduce((n, d) => n + d.cents, 0), 1560);
  assert.equal(daily[0].cents, 1830);
  assert.equal(daily[1].cents, -270);
  assert.deepEqual(daily[2], { day: 3, count: 2, cents: 0 });
  assert.deepEqual(daily[4], { day: 5, count: 1, cents: 0 });
  assert.equal(subtotal(selectTransactions(txs, "", 2, recent), currency), -2.7);
});

test("month navigation and bar counts follow local dates at year boundaries and on leap day", () => {
  assert.equal(shiftMonth("2026-12", 1), "2027-01");
  assert.equal(shiftMonth("2026-01", -1), "2025-12");
  assert.equal(monthStart("2026-12").getTime(), local(1, 0));
  assert.equal(dailySpending([], "2024-02", "USD").length, 29);
  assert.equal(dailySpending([], "2026-02", "USD").length, 28);
  assert.equal(dailySpending([], "2026-11", "USD").length, 30);
  assert.equal(dailySpending([], "2026-12", "USD").length, 31);
});

test("search and sort keep matched sources, masked account, notes and flags searchable without mutating the ledger", () => {
  const sms = { merchant: "Corner Café", at: local(2, 0), amount: 12.5, category: "Dining", source: "sms", seenIn: ["sms", "statement"],
    account: "…1234", note: "team lunch", flags: ["duplicate"], status: "pending", tax: true, receiptId: "r1" };
  const manual = { merchant: "Books", at: local(1, 23), amount: 4.5, category: "Shopping", source: "manual", seenIn: ["manual"] };
  const txs = [manual, sms];
  assert.deepEqual(sources(sms), ["Card alert", "Statement"]);
  for (const query of ["CORNER", "1234", "Dining", "card alert", "Statement", "12.50", "lunch", "pending", "tax", "receipt", "flagged"]) {
    assert.deepEqual(selectTransactions(txs, query, null, recent), [sms]);
  }
  assert.deepEqual(selectTransactions(txs, "corner", 1, recent), []);
  assert.deepEqual(selectTransactions(txs, "", null, recent), [sms, manual]);
  assert.deepEqual(selectTransactions(txs, "", null, { by: "amount", descending: true }), [sms, manual]);
  assert.deepEqual(selectTransactions(txs, "", null, { by: "account", descending: false }), [manual, sms]);
  assert.deepEqual(txs, [manual, sms]);
});

test("combined and unspent budgets stay visible alongside individual spending categories", () => {
  const categories = [{ name: "Dining", amount: 25 }, { name: "Groceries", amount: 12 }];
  const budgets = [
    { name: "Food", categories: ["Dining", "Groceries"], spent: 37, limit: 40 },
    { name: "Dining", categories: ["Dining"], spent: 25, limit: 20 },
    { name: "Pets", categories: ["Pets"], spent: 0, limit: 100 },
  ];
  const rows = budgetRows(categories, budgets);
  assert.deepEqual(rows.map((r) => [r.name, r.amount, r.budget?.limit]), [
    ["Food", 37, 40], ["Dining", 25, 20], ["Groceries", 12, undefined], ["Pets", 0, 100],
  ]);
  assert.equal(categories.length, 2);
  assert.equal(categories[0].budget, undefined);
});
