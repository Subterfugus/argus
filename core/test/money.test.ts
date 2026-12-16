/**
 * The money ledger with synthetic alerts, emails and statements (made-up merchants and amounts only).
 * Times are local (the ledger works in the PC's own zone), so the tests build them with local Date parts.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Db } from "../src/db.ts";
import { createLogger } from "../src/util/log.ts";
import { cleanMerchant, maskDigits, merchantKey, parseAlert, parseManual } from "../src/money/parse.ts";
import { parseCsvStatement, parseOfx, parseStatement } from "../src/money/statements.ts";
import { categoriesFor } from "../src/money/categories.ts";
import { MoneyService, ingestTransactionText, setActiveMoney, type MoneyDeps } from "../src/money/service.ts";
import { briefingSection } from "../src/money/briefing.ts";
import { moneyTools } from "../src/money/tools.ts";
import { importRequest } from "../src/money/rpc.ts";
import { checkProfile, profileValueFor } from "../src/money/profile.ts";
import { draftLetter, fillForm, listFields } from "../src/money/forms.ts";
import { phoneMoneyText } from "../src/money/phone.ts";
import type { ToolContext, ToolResult } from "../src/tools/types.ts";
import { ToolRegistry, ToolRunner } from "../src/tools/runner.ts";
import { defaultSettings } from "../src/settings.ts";
import { tempDir } from "./tmp-dirs.ts";

const L = (y: number, mo: number, d: number, h = 12, mi = 0) => new Date(y, mo - 1, d, h, mi).getTime();
const NOW = L(2026, 11, 22, 10, 0);

function harness(over: Partial<MoneyDeps> = {}) {
  const dir = tempDir("jarvis-money-");
  let now = NOW;
  const db = new Db(":memory:");
  const svc = new MoneyService({ db, log: createLogger("t"), now: () => now, documentsDir: dir, ...over });
  return { svc, db, dir, setNow: (t: number) => (now = t) };
}

const ctx = (conversationId = "c1"): ToolContext => ({
  conversationId,
  callId: "x",
  signal: new AbortController().signal,
  log: createLogger("t"),
  dataDir: os.tmpdir(),
  settings: () => ({}) as never,
  voice: false,
  services: {},
});

// ───────────── parsing ─────────────

test("card SMS: amount, merchant, last four, pending", () => {
  const p = parseAlert("Example Bank: A $42.17 purchase was made at EXAMPLE COFFEE #1234 SEATTLE WA on card ending 4321.", { source: "sms", receivedAt: NOW });
  assert.ok(p);
  assert.equal(p.amount, 42.17);
  assert.equal(p.currency, "USD");
  assert.equal(p.merchant, "Example Coffee");
  assert.equal(p.account, "…4321");
  assert.equal(p.kind, "purchase");
  assert.equal(p.status, "pending");
  assert.equal(p.at, NOW);
});

test("refunds, deposits, foreign charges and other alert shapes", () => {
  const r = parseAlert("Refund of $19.99 from Example Shop posted to your card ending 4321", { source: "email", receivedAt: NOW });
  assert.equal(r?.kind, "refund");
  assert.equal(r?.amount, -19.99);
  assert.equal(r?.status, "posted");
  assert.equal(r?.merchant, "Example Shop");
  const d = parseAlert("Direct deposit of $2,150.00 from EXAMPLE PAYROLL LLC was posted.", { source: "notification", receivedAt: NOW });
  assert.equal(d?.kind, "income");
  assert.equal(d?.amount, -2150);
  const f = parseAlert("You spent €23.50 at Example Bistro Paris with your card x9876", { source: "notification", receivedAt: NOW });
  assert.equal(f?.currency, "EUR");
  assert.equal(f?.foreign, true);
  assert.equal(f?.merchant, "Example Bistro Paris");
  const g = parseAlert("Example Card: Transaction of USD 64.00 at EXAMPLE FUEL 0042 authorized.", { source: "sms", receivedAt: NOW });
  assert.equal(g?.amount, 64);
  assert.equal(g?.merchant, "Example Fuel");
});

test("codes, balances and declines are not transactions", () => {
  assert.equal(parseAlert("Your Example Bank verification code is 482913. Don't share it.", { source: "sms", receivedAt: NOW }), null);
  assert.equal(parseAlert("Example Bank: your available balance is $1,203.44.", { source: "sms", receivedAt: NOW }), null);
  assert.equal(parseAlert("A $30.00 purchase at Example Store was declined.", { source: "sms", receivedAt: NOW }), null);
  assert.equal(parseAlert("Lunch with Sam at noon?", { source: "sms", receivedAt: NOW }), null);
});

test("card numbers never survive: long digit runs keep their last four", () => {
  assert.equal(maskDigits("card 4111 1111 1111 1111 used"), "card …1111 used");
  assert.equal(maskDigits("acct 000123456789"), "acct …6789");
  assert.equal(maskDigits("$12.50 on 11/20"), "$12.50 on 11/20");
});

test("merchant names are tidied and keyed", () => {
  assert.equal(cleanMerchant("SQ *EXAMPLE BAKERY #44 PORTLAND OR"), "Example Bakery");
  assert.equal(cleanMerchant("POS DEBIT EXAMPLE MART 0042"), "Example Mart");
  assert.equal(merchantKey("Example Coffee Co #12"), merchantKey("EXAMPLE COFFEE"));
});

test("the user's own words: I spent $12 on lunch", () => {
  const p = parseManual("I spent $12 on lunch", NOW);
  assert.equal(p?.amount, 12);
  assert.equal(p?.merchant, "Lunch");
  const q = parseManual("paid 40 for gas at Example Fuel yesterday", NOW);
  assert.equal(q?.amount, 40);
  assert.equal(q?.merchant, "Example Fuel");
  assert.equal(q?.at, NOW - 86400_000);
  assert.deepEqual(categoriesFor("food"), ["Groceries", "Dining"]);
});

// ───────────── statements ─────────────

test("CSV: signed amounts (negative = out), preamble lines, quoted fields", () => {
  const csv = `Account,Example Checking ...6789\nExported,2026-11-21\n\nDate,Description,Amount,Balance\n11/02/2026,"EXAMPLE GROCER, INC #12",-54.20,900.00\n11/03/2026,EXAMPLE PAYROLL,2000.00,2900.00\n11/04/2026,EXAMPLE STREAMING,-15.99,2884.01\n`;
  const r = parseCsvStatement(csv, undefined, "in");
  assert.ok("rows" in r);
  assert.equal(r.rows.length, 3);
  assert.equal(r.rows[0].amount, 54.2);
  assert.equal(r.rows[0].kind, "purchase");
  assert.equal(r.rows[0].merchant, "Example Grocer Inc");
  assert.equal(r.rows[1].kind, "income");
  assert.equal(r.rows[1].amount, -2000);
  assert.equal(new Date(r.rows[2].at).getDate(), 4);
});

test("CSV: card exports with positive purchases, debit/credit columns, day-first dates", () => {
  const card = parseCsvStatement("Transaction Date,Post Date,Description,Category,Type,Amount\n2026-11-05,2026-11-06,EXAMPLE CINEMA,Entertainment,Sale,24.00\n2026-11-07,2026-11-07,PAYMENT THANK YOU,,Payment,-300.00\n2026-11-08,2026-11-09,EXAMPLE TACO,Food,Sale,11.50\n2026-11-09,2026-11-09,EXAMPLE BOOKS,Shopping,Sale,18.00\n");
  assert.ok("rows" in card);
  assert.equal(card.rows[0].amount, 24);
  assert.equal(card.rows[1].kind, "payment");
  const dc = parseCsvStatement("Date;Details;Money out;Money in\n13/11/2026;EXAMPLE BAKERY;4,50;\n14/11/2026;REFUND EXAMPLE SHOP;;10,00\n");
  assert.ok("rows" in dc);
  assert.equal(dc.rows[0].amount, 4.5);
  assert.equal(new Date(dc.rows[0].at).getMonth(), 10);
  assert.equal(new Date(dc.rows[0].at).getDate(), 13);
  assert.equal(dc.rows[1].amount, -10);
  assert.equal(dc.rows[1].kind, "refund");
});

test("CSV: unknown columns ask for a mapping, then import with it", () => {
  const text = "When,What,How much\n2026-11-10,EXAMPLE DELI,-9.25\n";
  const a = parseCsvStatement(text);
  assert.ok("needsMapping" in a);
  assert.deepEqual(a.needsMapping, ["When", "What", "How much"]);
  const b = parseCsvStatement(text, { date: "When", description: "What", amount: "How much" });
  assert.ok("rows" in b);
  assert.equal(b.rows[0].amount, 9.25);
});

test("OFX (SGML) and QFX", () => {
  const ofx = `OFXHEADER:100\nDATA:OFXSGML\n<OFX><BANKMSGSRSV1><STMTTRNRS><STMTRS><CURDEF>USD<BANKTRANLIST>\n<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261112120000<TRNAMT>-33.10<FITID>A1<NAME>EXAMPLE PHARMACY\n<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261113<TRNAMT>12.00<FITID>A2<NAME>EXAMPLE SHOP<MEMO>REFUND\n</BANKTRANLIST></STMTRS></STMTTRNRS></BANKMSGSRSV1></OFX>`;
  const r = parseOfx(ofx);
  assert.ok("rows" in r);
  assert.equal(r.rows.length, 2);
  assert.equal(r.rows[0].amount, 33.1);
  assert.equal(r.rows[0].ref, "ofx2:-:A1");
  assert.deepEqual(r.rows[0].legacy, ["ofx:A1"]);
  assert.equal(r.rows[1].kind, "refund");
  assert.equal(parseStatement("x.qfx", ofx).format, "ofx");
});

/** What the user is asked, and each row's amount (positive = money out) once they've answered. */
const asked = (csv: string) => {
  const r = parseCsvStatement(csv);
  assert.ok("needsSign" in r, JSON.stringify(r));
  return r.needsSign;
};
const amounts = (csv: string, positive?: "out" | "in") => {
  const r = parseCsvStatement(csv, undefined, positive);
  assert.ok("rows" in r, JSON.stringify(r));
  return r.rows.map((x) => x.amount);
};

test("CSV: one amount column that says nothing about its signs asks, and the answer doesn't depend on the other rows", () => {
  const pay = "Date,Description,Amount\n11/03/2026,EXAMPLE PAYROLL,2200.00\n";
  const both = `${pay}11/04/2026,EXAMPLE BAKERY,-12.00\n`;
  assert.deepEqual(asked(pay), { description: "EXAMPLE PAYROLL", amount: 2200, at: L(2026, 11, 3) });
  assert.equal(asked(both).description, "EXAMPLE PAYROLL");
  assert.deepEqual(amounts(pay, "in"), [-2200]);
  assert.deepEqual(amounts(both, "in"), [-2200, 12]);
  assert.deepEqual(amounts(pay, "out"), [2200]);
  assert.deepEqual(amounts(both, "out"), [2200, -12]);
  // Only negative amounts: the usual way, without asking.
  assert.deepEqual(amounts("Date,Description,Amount\n11/04/2026,EXAMPLE BAKERY,-12.00\n"), [12]);
});

test("CSV: debit/credit columns, types and markers decide row by row, whatever the mix", () => {
  const h = "Date,Description,Amount,Type\n";
  assert.deepEqual(amounts(`${h}11/03/2026,A SHOP,10.00,DEBIT\n`), [10]);
  assert.deepEqual(amounts(`${h}11/03/2026,A SHOP,10.00,DEBIT\n11/04/2026,B CO,20.00,CREDIT\n`), [10, -20]);
  assert.deepEqual(amounts(`${h}11/03/2026,A SHOP,-10.00,ACH_DEBIT\n11/04/2026,B CO,20.00,Direct Deposit\n11/05/2026,C,-5.00,MISC\n11/06/2026,D,7.00,MISC\n`), [10, -20, 5, -7], "typed rows show what the signs mean");
  // No signs in the file at all: the types say nothing about a row without one.
  assert.equal(asked(`${h}11/03/2026,A SHOP,10.00,Debit\n11/04/2026,B CO,20.00,Credit\n11/05/2026,C,5.00,\n`).description, "C");
  assert.deepEqual(amounts("Date,Description,Amount\n11/03/2026,A SHOP,10.00\n11/04/2026,B CO,20.00 CR\n11/05/2026,PAYMENT THANK YOU,-30.00\n"), [10, -20, 30]);
  assert.deepEqual(amounts("Date,Description,Amount,Debit,Credit\n11/03/2026,A SHOP,10.00,10.00,\n11/04/2026,B CO,20.00,,20.00\n"), [10, -20]);
  assert.deepEqual(amounts(`${h}11/03/2026,A SHOP,-10.00,Sale\n11/04/2026,E-TRANSFER RECEIVED,30.00,Other\n`), [10, -30]);
  // A written plus is money in (a payments app's "+ $5.00" / "- $5.00"); it says nothing about a plain number beside it.
  assert.deepEqual(amounts("Date,Description,Amount\n11/03/2026,A FRIEND,+ $25.00\n11/04/2026,B FRIEND,- $5.00\n"), [-25, 5]);
  assert.equal(asked("Date,Description,Amount\n11/03/2026,A PAYMENT,+50.00\n11/04/2026,B SHOP,12.00\n").description, "B SHOP");
});

test("OFX: each statement in a file has its own account and currency; a card number is never kept", () => {
  const r = parseOfx(`OFXHEADER:100\n${ofx("BANK1", "000111222", [["42", -20, "EXAMPLE DELI"]])}${ofx("BANK1", "000333444", [["42", -35, "EXAMPLE BOOKS"]], "EUR")}${ofx("", "4111111111111111", [["42", -5, "EXAMPLE TACO"]])}`);
  assert.ok("rows" in r);
  assert.deepEqual(r.rows.map((x) => [x.amount, x.currency, x.account]), [[20, "USD", undefined], [35, "EUR", undefined], [5, "USD", "…1111"]]);
  assert.equal(new Set(r.rows.map((x) => x.ref)).size, 3);
  assert.doesNotMatch(JSON.stringify(r.rows), /000111222|000333444|41111/);
});

// ───────────── the ledger ─────────────

/** One OFX statement: a card's without a bank id. */
function ofx(bank: string, acct: string, rows: [id: string, amount: number, name: string, day?: string][], cur = "USD"): string {
  const tag = bank ? "STMTRS" : "CCSTMTRS";
  const from = bank ? `<BANKACCTFROM><BANKID>${bank}<ACCTID>${acct}<ACCTTYPE>CHECKING</BANKACCTFROM>` : `<CCACCTFROM><ACCTID>${acct}</CCACCTFROM>`;
  return `<${tag}><CURDEF>${cur}${from}<BANKTRANLIST>\n${rows.map(([id, a, n, d]) => `<STMTTRN><TRNTYPE>OTHER<DTPOSTED>${d ?? "20261112"}<TRNAMT>${a}<FITID>${id}<NAME>${n}\n`).join("")}</BANKTRANLIST></${tag}>\n`;
}
const csvOf = (...rows: string[]) => `Date,Description,Amount\n${rows.join("\n")}\n`;
const counts = (r: { added: number; merged: number; skipped: number }) => [r.added, r.merged, r.skipped];

test("statements: the sign question imports nothing; a wrong answer is put right by importing again", () => {
  const { svc } = harness();
  const csv = csvOf("09/03/2026,EXAMPLE PAYROLL,2200.00", "10/03/2026,EXAMPLE PAYROLL,2200.00", "11/03/2026,EXAMPLE PAYROLL,2200.00", "11/04/2026,EXAMPLE BAKERY,-12.00");
  assert.equal(svc.importStatement("a.csv", csv).needsSign?.amount, 2200);
  assert.equal(svc.transactions().length, 0);
  assert.deepEqual(counts(svc.importStatement("a.csv", csv, undefined, "out")), [4, 0, 0]);
  assert.ok(svc.bills().some((b) => b.name === "Example Payroll"));
  assert.deepEqual(counts(svc.importStatement("a.csv", csv, undefined, "in")), [0, 4, 0]);
  const pay = svc.transactions({ query: "payroll" });
  assert.deepEqual(pay.map((t) => [t.amount, t.kind, t.category]), Array(3).fill([-2200, "income", "Income"]));
  assert.deepEqual(svc.transactions({ query: "bakery" }).map((t) => [t.amount, t.kind]), [[12, "purchase"]]);
  assert.ok(!svc.bills().some((b) => b.name === "Example Payroll"), "pay isn't a bill");
  assert.equal(svc.flags().filter((f) => pay.some((t) => t.id === f.txId)).length, 0);
  assert.deepEqual(counts(svc.importStatement("a.csv", csv, undefined, "in")), [0, 0, 4]);
  // A charge and its refund on one day are two rows, not one read both ways.
  const back = csvOf("11/10/2026,EXAMPLE SHOP,-9.00", "11/10/2026,EXAMPLE SHOP,9.00");
  assert.deepEqual(counts(svc.importStatement("b.csv", back, undefined, "in")), [2, 0, 0]);
  assert.deepEqual(counts(svc.importStatement("b.csv", back, undefined, "in")), [0, 0, 2]);
});

test("statements: the same FITID in two accounts is two charges", () => {
  const { svc } = harness();
  const a = ofx("BANK1", "000111222", [["42", -20, "EXAMPLE DELI"]]);
  const b = ofx("BANK1", "000333444", [["42", -35, "EXAMPLE BOOKS"], ["43", -20, "EXAMPLE DELI"]]);
  assert.deepEqual(counts(svc.importStatement("stmt.ofx", a)), [1, 0, 0]);
  assert.deepEqual(counts(svc.importStatement("other.ofx", b)), [2, 0, 0], "the same deli and amount on another account isn't a repeat");
  assert.deepEqual(counts(svc.importStatement("stmt.ofx", a)), [0, 0, 1]);
  assert.deepEqual(counts(svc.importStatement("renamed.ofx", b)), [0, 0, 2]);
  // The same account number at another bank.
  assert.deepEqual(counts(svc.importStatement("stmt.ofx", ofx("BANK2", "000111222", [["42", -20, "EXAMPLE DELI"]]))), [1, 0, 0]);
  // A third account with the same FITID, day, place and amount: still its own charge, and each file again adds nothing.
  const c = ofx("BANK1", "000555666", [["42", -20, "EXAMPLE DELI"]]);
  assert.deepEqual(counts(svc.importStatement("third.ofx", c)), [1, 0, 0]);
  for (const f of [a, b, c]) assert.equal(svc.importStatement("again.ofx", f).added, 0);
  assert.deepEqual(svc.transactions().map((t) => `${t.amount} ${t.currency} ${t.status}`).sort(), ["20 USD posted", "20 USD posted", "20 USD posted", "20 USD posted", "35 USD posted"]);
});

test("statements: another currency never merges; importing again adds nothing", () => {
  const { svc } = harness();
  const usd = ofx("BANK1", "000111222", [["1", -12, "EXAMPLE BAKERY"]]);
  const eur = ofx("BANK1", "000333444", [["2", -12, "EXAMPLE BAKERY"]], "EUR");
  const csv = "Date,Description,Amount,Currency\n11/12/2026,EXAMPLE BAKERY,-12.00,EUR\n11/12/2026,EXAMPLE BAKERY,-12.00,GBP\n";
  for (const round of [0, 1]) {
    assert.deepEqual(counts(svc.importStatement("a.ofx", usd)), round ? [0, 0, 1] : [1, 0, 0]);
    assert.deepEqual(counts(svc.importStatement("b.ofx", eur)), round ? [0, 0, 1] : [1, 0, 0]);
    assert.deepEqual(counts(svc.importStatement("c.csv", csv)), round ? [0, 0, 2] : [1, 1, 0], "the EUR row is the OFX one's");
  }
  assert.deepEqual(svc.transactions().map((t) => `${t.amount} ${t.currency}`).sort(), ["12 EUR", "12 GBP", "12 USD"]);
});

test("statements: a row merged into another file's charge is found again on every later import", async () => {
  const { svc } = harness();
  await svc.ingest({ source: "sms", text: "Example Bank: $12.00 purchase at EXAMPLE BAKERY on card ending 4321. Pending.", receivedAt: L(2026, 11, 11, 8) });
  const a = ofx("BANK1", "000111222", [["1", -12, "EXAMPLE BAKERY"]]);
  const b = csvOf("11/12/2026,EXAMPLE BAKERY,-12.00");
  for (const round of [0, 1, 2]) {
    assert.deepEqual(counts(svc.importStatement("a.ofx", a)), round ? [0, 0, 1] : [0, 1, 0]);
    assert.deepEqual(counts(svc.importStatement("b.csv", b)), round ? [0, 0, 1] : [0, 1, 0]);
  }
  assert.equal(svc.transactions().length, 1);
  // Deleted by the user, it's a new row again (as it always was).
  svc.updateTx(svc.transactions()[0].id, { delete: true });
  assert.deepEqual(counts(svc.importStatement("b.csv", b)), [1, 0, 0]);
});

test("statements: overlapping months keep daily coffees apart", () => {
  const { svc } = harness();
  svc.importStatement("october.csv", csvOf("10/30/2026,EXAMPLE COFFEE,-5.00", "10/31/2026,EXAMPLE COFFEE,-5.00"));
  assert.deepEqual(counts(svc.importStatement("november.csv", csvOf("10/31/2026,EXAMPLE COFFEE,-5.00", "11/01/2026,EXAMPLE COFFEE,-5.00", "11/01/2026,EXAMPLE COFFEE,-5.00"))), [2, 0, 1]);
});

test("statements: a pending row becomes posted, also with a new date or a tip, and never goes back", () => {
  const { svc } = harness();
  const h = "Date,Description,Amount,Status\n";
  const pending = `${h}11/18/2026,EXAMPLE DELI,-9.00,Pending\n11/18/2026,EXAMPLE GRILL,-40.00,Pending\n11/18/2026,EXAMPLE BOOKS,-15.00,Pending\n`;
  const posted = `${h}11/18/2026,EXAMPLE DELI,-9.00,Posted\n11/20/2026,EXAMPLE GRILL,-48.00,Posted\n11/18/2026,EXAMPLE BOOKS,-15.00,Pending\n11/19/2026,EXAMPLE BOOKS,-15.00,Posted\n`;
  assert.deepEqual(counts(svc.importStatement("card.csv", pending)), [3, 0, 0]);
  assert.deepEqual(counts(svc.importStatement("card.csv", posted)), [1, 2, 1], "a pending row still in the file isn't the posted one beside it");
  const state = () => svc.transactions().map((t) => `${t.merchant} ${t.amount} ${t.status}`).sort();
  const want = ["Example Books 15 pending", "Example Books 15 posted", "Example Deli 9 posted", "Example Grill 48 posted"];
  assert.deepEqual(state(), want);
  svc.importStatement("card.csv", posted);
  svc.importStatement("card.csv", pending);
  assert.deepEqual(state(), want);
});

test("statements: what older versions stored is recognized, and a charge they lost is added", () => {
  const { svc, db, dir } = harness();
  // As 1.19 left it: refs without an account, only the first one kept for a merged charge.
  const old = (id: string, cents: number, merchant: string, ref: string, seen: string[], status = "posted") =>
    db.run(
      "INSERT INTO money_tx(id, at, cents, currency, merchant, mkey, category, kind, status, source, seen_json, ref, created_at) VALUES(?, ?, ?, 'USD', ?, ?, 'Other', 'purchase', ?, 'statement', ?, ?, 0)",
      id, L(2026, 11, 12), cents, merchant, merchantKey(merchant), status, JSON.stringify(seen), ref,
    );
  old("tx_a", 2000, "Example Deli", "ofx:42", ["statement|aofx"]);
  old("tx_b", 1200, "Example Bakery", "ofx:1", ["statement|aofx", "statement|bcsv"]);
  old("tx_c", 900, "Example Books", oldCsvRef(9, "EXAMPLE BOOKS"), ["statement|bcsv"], "pending");
  const again = new MoneyService({ db, log: createLogger("t"), now: () => NOW, documentsDir: dir });
  const a = ofx("BANK1", "000111222", [["42", -20, "EXAMPLE DELI"], ["1", -12, "EXAMPLE BAKERY"]]);
  const b = "Date,Description,Amount,Status\n11/12/2026,EXAMPLE BAKERY,-12.00,Posted\n11/12/2026,EXAMPLE BOOKS,-9.00,Posted\n";
  assert.deepEqual(counts(again.importStatement("z.ofx", ofx("BANK1", "000333444", [["42", -35, "EXAMPLE BOOKS"]]))), [1, 0, 0], "lost before: another account's 42");
  assert.deepEqual(counts(again.importStatement("a.ofx", a)), [0, 0, 2]);
  assert.deepEqual(counts(again.importStatement("b.csv", b)), [0, 2, 0]);
  assert.deepEqual(counts(again.importStatement("a.ofx", a)), [0, 0, 2]);
  assert.deepEqual(counts(again.importStatement("b.csv", b)), [0, 0, 2]);
  assert.equal(again.tx("tx_c")?.status, "posted");
  assert.equal(svc.transactions().length, 4);
});

/** The CSV row id 1.19 stored (32-bit FNV-1a of date, amount and description), for 12 November 2026. */
function oldCsvRef(amount: number, description: string): string {
  let h = 0x811c9dc5;
  for (const c of `${L(2026, 11, 12)}|${amount}|${description}`) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193);
  return `csv:${(h >>> 0).toString(36)}:1`;
}

test("importing through the tool and the desktop's request: the question, then the answer", async () => {
  const { svc, db, dir } = harness();
  const file = path.join(dir, "pay.csv");
  const csv = csvOf("11/03/2026,EXAMPLE PAYROLL,2200.00");
  fs.writeFileSync(file, csv);
  const tool = moneyTools(svc, db).find((t) => t.name === "money_import")!;
  const q = await tool.run({ path: file }, ctx());
  assert.match(typeof q === "string" ? q : q.text, /Nothing imported yet[^]*EXAMPLE PAYROLL", 2200\.00[^]*positive "out" if they spent it, "in" if they received it/);
  assert.equal(svc.transactions().length, 0);
  const r = importRequest(svc, { name: "pay.csv", text: csv });
  assert.equal(r.added, 0);
  assert.equal(r.needsSign?.description, "EXAMPLE PAYROLL");
  assert.equal(importRequest(svc, { name: "pay.csv", text: csv, positive: "in" }).added, 1);
  assert.equal(svc.transactions()[0].kind, "income");
  await tool.run({ path: file, positive: "in" }, ctx());
  assert.equal(svc.transactions().length, 1);
  const mapped = { name: "m.csv", text: "When,What,How much\n2026-11-10,EXAMPLE DELI,9.25\n", mapping: { date: "When", description: "What", amount: "How much" } };
  assert.equal(importRequest(svc, mapped).needsSign?.amount, 9.25);
  assert.equal(importRequest(svc, { ...mapped, positive: "out" }).added, 1);
  assert.throws(() => importRequest(svc, { name: "x.csv", text: " " }), /empty/);
});

test("importing as a model calls it: the money dispatcher, the question, then positive inside args", async () => {
  const { svc, db, dir } = harness();
  const file = path.join(dir, "card.csv");
  fs.writeFileSync(file, csvOf("11/03/2026,EXAMPLE GROCER,54.20", "11/05/2026,EXAMPLE REFUND CO,-10.00"));
  const reg = new ToolRegistry(() => [], async () => ({ ok: true, result: "" }));
  reg.register(moneyTools(svc, db));
  const runner = new ToolRunner({ registry: reg, log: createLogger("t"), dataDir: dir, settings: () => ({ ...defaultSettings(), autonomy: "auto" }), isGranted: () => false, services: null });
  const cards: string[] = [];
  const turn = { conversationId: "c1", messageId: "m1", tier: "standard" as const, voice: false, signal: new AbortController().signal, calls: [], emit: () => {}, confirm: async (c: { title?: string }) => (cards.push(String(c.title ?? "")), true) };
  const text = (r: { result: ToolResult }) => (typeof r.result === "string" ? r.result : r.result.text);
  const q = await runner.exec(turn, "money", { tool: "import", args: { path: file } });
  assert.ok(q.ok);
  assert.match(text(q), /^Nothing imported yet: card\.csv doesn't say[^]*"EXAMPLE GROCER", 54\.20, on Nov 3, 2026: did they spend it or receive it\? Then call again with positive "out" if they spent it, "in" if they received it\. Don't decide it yourself\.$/);
  assert.doesNotMatch(text(q), /usually|probably|likely|most banks|assume|default/i, "nothing that invites the model to answer for the user");
  assert.equal(svc.transactions().length, 0);
  // A made-up word for the answer is refused before anything is read.
  const bad = await runner.exec(turn, "money", { tool: "import", args: { path: file, positive: "spent" } });
  assert.ok(!bad.ok);
  assert.equal(svc.transactions().length, 0);
  // The answer inside args, as the question says; and the same call flat (the dispatcher's other form) adds nothing more.
  const r = await runner.exec(turn, "money", { tool: "import", args: { path: file, positive: "out" } });
  assert.match(text(r), /^Imported card\.csv: 2 new/);
  assert.deepEqual(svc.transactions().map((t) => t.amount).sort(), [-10, 54.2]);
  assert.match(text(await runner.exec(turn, "money", { tool: "import", path: file, positive: "out" })), /0 new, 0 matched ones already seen, 2 already imported/);
  assert.equal(svc.transactions().length, 2);
});

/** The whole ledger, sorted: what a re-import must not change. */
const ledger = (svc: MoneyService) =>
  svc
    .transactions({ limit: 500 })
    .map((t) => `${new Date(t.at).getMonth() + 1}/${new Date(t.at).getDate()} ${t.merchant} ${t.amount} ${t.currency} ${t.kind} ${t.status}`)
    .sort();

test("CSV: what the file says wins over an answer it didn't need (the model can't turn it round)", () => {
  const typed = "Date,Description,Amount,Type\n11/02/2026,EXAMPLE GROCER,-54.20,Sale\n11/03/2026,EXAMPLE PAYROLL,2000.00,\n11/04/2026,EXAMPLE STREAMING,-15.99,\n";
  assert.deepEqual(amounts(typed, "out"), [54.2, -2000, 15.99]);
  // (A card payment is kept as a positive amount of kind "payment": neither spending nor income.)
  assert.deepEqual(amounts("Date,Description,Amount\n11/03/2026,A SHOP,10.00\n11/05/2026,PAYMENT THANK YOU,-30.00\n", "in"), [10, 30]);
  // Rows that say it themselves keep their way round whatever the answer.
  assert.deepEqual(amounts("Date,Description,Amount\n11/03/2026,A SHOP,10.00\n11/04/2026,B CO,20.00 CR\n11/05/2026,C,5.00\n", "in"), [-10, -20, -5]);
});

test("CSV: the ways banks write amounts and files", () => {
  const rows = [
    `11/01/2026,"EXAMPLE DELI, LLC",(4.50),95.50`,
    `11/02/2026,EXAMPLE CAFE,4.50-,91.00`,
    `11/03/2026,"EXAMPLE ""QUOTED"" SHOP","-$1,234.56",`,
    `11/04/2026,"EXAMPLE TWO
LINES",-12.00,`,
    `11/05/2026,EXAMPLE ZERO,0.00,`,
  ];
  const csv = `﻿Date,Description,Amount,Balance,\r\n${rows.map((r) => `${r},`).join("\r\n")}\r\n`;
  const r = parseCsvStatement(csv);
  assert.ok("rows" in r, JSON.stringify(r));
  assert.deepEqual(r.rows.map((x) => [x.description, x.amount]), [["EXAMPLE DELI, LLC", 4.5], ["EXAMPLE CAFE", 4.5], ['EXAMPLE "QUOTED" SHOP', 1234.56], ["EXAMPLE TWO\nLINES", 12], ["EXAMPLE ZERO", 0]]);
  // A zero row isn't a transaction.
  const { svc } = harness();
  assert.deepEqual(counts(svc.importStatement("odd.csv", csv)), [4, 0, 1]);
  assert.deepEqual(counts(svc.importStatement("odd.csv", csv)), [0, 0, 5]);
  // Decimal commas, CR/DR marks, and a currency sign that names it.
  const eu = parseCsvStatement("Date;Description;Amount\n01/11/2026;EXAMPLE BAKERY;1.234,56 DR\n13/11/2026;EXAMPLE SHOP;€20,00 CR\n");
  assert.ok("rows" in eu);
  assert.deepEqual(eu.rows.map((x) => [x.amount, x.currency, new Date(x.at).getDate()]), [[1234.56, undefined, 1], [-20, "EUR", 13]]);
});

test("CSV and OFX: days that don't exist and amounts that aren't numbers are unreadable rows, never stored", () => {
  const csv = parseCsvStatement(
    csvOf("12/32/2026,BAD DAY,-5.00", "02/30/2026,NO SUCH DAY,-5.00", "11/02/2026,NO AMOUNT,N/A", "11/02/2026,SPREADSHEET,-1.23E+05", "11/02/2026,TOO BIG,-12345678901.00", "11/02/26,SHORT YEAR,-3.00", `"Feb 3, 2026",WORDS,-4.00`),
  );
  assert.ok("rows" in csv);
  assert.deepEqual(csv.rows.map((x) => [x.description, x.amount, new Date(x.at).getMonth() + 1, new Date(x.at).getDate()]), [["SHORT YEAR", 3, 11, 2], ["WORDS", 4, 2, 3]]);
  assert.equal(csv.errors, 5);
  // Day-first for the whole file (25/04 can't be month-first), so 04/25 in it is an unreadable row, not 2028.
  const dm = parseCsvStatement(csvOf("25/04/2026,A,-5.00", "04/25/2026,B,-5.00", "03/04/2026,C,-5.00"));
  assert.ok("rows" in dm);
  assert.deepEqual(dm.rows.map((x) => [x.description, new Date(x.at).getMonth() + 1, new Date(x.at).getDate()]), [["A", 4, 25], ["C", 4, 3]]);
  assert.equal(dm.errors, 1);
  const bad = parseCsvStatement(csvOf("13/13/2026,A,-5.00"));
  assert.deepEqual("rows" in bad && [bad.rows.length, bad.errors], [0, 1]);
  const o = parseOfx("OFXHEADER:100\n<OFX><STMTTRN><DTPOSTED>20261399<TRNAMT>-5<NAME>X\n<STMTTRN><DTPOSTED>20261102<TRNAMT><NAME>Y\n<STMTTRN><DTPOSTED>20261102<TRNAMT>-6<FITID>1<NAME>Z\n");
  assert.ok("rows" in o);
  assert.deepEqual([o.rows.map((x) => x.amount), o.errors], [[6], 2]);
  const { svc } = harness();
  assert.deepEqual(importRequest(svc, { name: "x.csv", text: csvOf("11/02/2026,NO AMOUNT,N/A", "11/02/2026,A SHOP,-2.00") }), { added: 1, merged: 0, skipped: 0, errors: 1 });
});

test("statements: a month, a filtered part of it and the month again keep one row each, the same way round", () => {
  const { svc } = harness();
  const month = csvOf("11/02/2026,EXAMPLE GROCER,54.20", "11/03/2026,EXAMPLE PAYROLL,-2000.00", "11/04/2026,EXAMPLE COFFEE,4.50", "11/04/2026,EXAMPLE COFFEE,4.50", "11/09/2026,EXAMPLE STREAMING,15.99");
  const part = csvOf("11/03/2026,EXAMPLE PAYROLL,-2000.00", "11/04/2026,EXAMPLE COFFEE,4.50");
  assert.equal(svc.importStatement("nov.csv", month).needsSign?.description, "EXAMPLE GROCER");
  assert.deepEqual(counts(svc.importStatement("nov.csv", month, undefined, "out")), [5, 0, 0]);
  const want = ledger(svc);
  assert.deepEqual(counts(svc.importStatement("nov-filtered.csv", part, undefined, "out")), [0, 0, 2]);
  assert.deepEqual(counts(svc.importStatement("nov.csv", month, undefined, "out")), [0, 0, 5]);
  assert.deepEqual(ledger(svc), want);
  assert.ok(want.includes("11/3 Example Payroll -2000 USD income posted"));
  // The part answered the other way: those rows turn round (the latest answer), and nothing is added beside them.
  assert.deepEqual(counts(svc.importStatement("nov-filtered.csv", part, undefined, "in")), [0, 2, 0]);
  assert.equal(svc.transactions({ limit: 500 }).length, 5);
  assert.ok(ledger(svc).includes("11/3 Example Payroll 2000 USD purchase posted"));
  // And back again with the month.
  assert.deepEqual(counts(svc.importStatement("nov.csv", month, undefined, "out")), [0, 2, 3]);
  assert.deepEqual(ledger(svc), want);
});

test("statements: a wrong answer next to an alert is never counted twice", async () => {
  const { svc } = harness();
  await svc.ingest({ source: "sms", text: "Example Bank: $42.17 purchase at EXAMPLE DINER on card ending 4321.", receivedAt: L(2026, 11, 12, 19) });
  const csv = csvOf("11/12/2026,EXAMPLE DINER,42.17", "11/13/2026,EXAMPLE PAYROLL,-900.00");
  // Answered right first: the row merges with the alert; answered wrong after: the alert's way stands.
  assert.deepEqual(counts(svc.importStatement("a.csv", csv, undefined, "out")), [1, 1, 0]);
  assert.deepEqual(counts(svc.importStatement("a.csv", csv, undefined, "in")), [0, 1, 1]);
  assert.deepEqual(ledger(svc), ["11/12 Example Diner 42.17 USD purchase posted", "11/13 Example Payroll 900 USD purchase posted"]);

  // Answered wrong first: the diner is added as money in beside the alert. The right answer takes that reading out.
  const b = harness();
  await b.svc.ingest({ source: "sms", text: "Example Bank: $42.17 purchase at EXAMPLE DINER on card ending 4321.", receivedAt: L(2026, 11, 12, 19) });
  b.svc.importStatement("a.csv", csv, undefined, "in");
  assert.equal(b.svc.transactions().length, 3);
  b.svc.importStatement("a.csv", csv, undefined, "out");
  assert.deepEqual(ledger(b.svc), ["11/12 Example Diner 42.17 USD purchase posted", "11/13 Example Payroll -900 USD income posted"]);
  assert.deepEqual(counts(b.svc.importStatement("a.csv", csv, undefined, "out")), [0, 0, 2]);

  // What the owner put on the wrong reading (a note, a tax tag, a receipt) moves to the row that stays.
  const c = harness();
  await c.svc.ingest({ source: "sms", text: "Example Bank: $42.17 purchase at EXAMPLE DINER on card ending 4321.", receivedAt: L(2026, 11, 12, 19) });
  c.svc.importStatement("a.csv", csv, undefined, "in");
  const wrong = c.svc.transactions({ query: "diner" }).find((t) => t.amount < 0)!;
  c.svc.updateTx(wrong.id, { note: "team lunch", tax: true });
  c.db.run("INSERT INTO money_receipts (id, path, merchant, at, cents, currency, tx_id, tax, created_at) VALUES ('rc_1', 'r.jpg', 'Example Diner', ?, 4217, 'USD', ?, 0, ?)", L(2026, 11, 12), wrong.id, NOW);
  c.db.run("UPDATE money_tx SET receipt_id = 'rc_1' WHERE id = ?", wrong.id);
  c.svc.importStatement("a.csv", csv, undefined, "out");
  const kept = c.svc.transactions({ query: "diner" });
  assert.deepEqual(kept.map((t) => [t.amount, t.note, t.tax]), [[42.17, "team lunch", true]]);
  assert.equal(c.db.get<{ tx_id: string }>("SELECT tx_id FROM money_receipts WHERE id = 'rc_1'")?.tx_id, kept[0].id);
  assert.equal(c.db.get<{ receipt_id: string }>("SELECT receipt_id FROM money_tx WHERE id = ?", kept[0].id)?.receipt_id, "rc_1");
});

test("statements: a wrong answer never turns round a row another file said the direction of", () => {
  const { svc } = harness();
  // A card's CSV (positive = spent, nothing saying so), answered right; then the same card's OFX, which says it.
  const csv = csvOf("11/12/2026,EXAMPLE DINER,42.17", "11/13/2026,EXAMPLE BOOKS,15.00");
  assert.deepEqual(counts(svc.importStatement("transactions.csv", csv, undefined, "out")), [2, 0, 0]);
  assert.deepEqual(counts(svc.importStatement("card.ofx", `OFXHEADER:100\n<OFX>${ofx("", "4111222233334444", [["A1", -42.17, "EXAMPLE DINER"]])}</OFX>`)), [0, 1, 0]);
  const before = ledger(svc);
  // The same CSV answered the other way: the row only the answer said turns round; the diner, which the OFX said, stays.
  svc.importStatement("transactions.csv", csv, undefined, "in");
  assert.deepEqual(ledger(svc), ["11/12 Example Diner 42.17 USD purchase posted", "11/13 Example Books -15 USD income posted"]);
  svc.importStatement("transactions.csv", csv, undefined, "out");
  assert.deepEqual(ledger(svc), before);
});

test("a card used abroad: the pending alert in euros and the dollars it posted for are one charge, in dollars", async () => {
  const bistro = "You spent €20.00 at Example Bistro with your card x4321";
  // A bank email for the posted charge.
  const a = harness();
  await a.svc.ingest({ source: "notification", text: bistro, receivedAt: L(2026, 11, 10, 20) });
  await a.svc.ingest({ source: "email", text: "Transaction alert: you made a purchase of $21.80 at Example Bistro with your card ending in 4321.", receivedAt: L(2026, 11, 11, 9), sender: "alerts@bank.example.com" });
  assert.deepEqual(ledger(a.svc), ["11/10 Example Bistro 21.8 USD purchase posted"]);
  // The card's statement (in dollars, without a currency column).
  const b = harness();
  await b.svc.ingest({ source: "notification", text: bistro, receivedAt: L(2026, 11, 10, 20) });
  assert.deepEqual(counts(b.svc.importStatement("card.csv", "Transaction Date,Description,Amount,Type\n11/10/2026,EXAMPLE BISTRO PARIS,21.80,Sale\n")), [0, 1, 0]);
  assert.deepEqual(ledger(b.svc), ["11/10 Example Bistro 21.8 USD purchase posted"]);
  // A euro amount and a dollar amount that are the same number are still two charges.
  const c = harness();
  await c.svc.ingest({ source: "notification", text: "You spent €12.00 at Example Bakery with your card x4321", receivedAt: L(2026, 11, 10, 9) });
  await c.svc.ingest({ source: "email", text: "Transaction alert: you made a purchase of $12.00 at Example Bakery with your card ending in 4321.", receivedAt: L(2026, 11, 10, 15), sender: "alerts@bank.example.com" });
  assert.equal(c.svc.transactions().length, 2);
});

test("statements: a charge in one file and its refund in another stay two rows", () => {
  const { svc } = harness();
  // "Debits only" and "credits only" exports: the first says (all negative), the second is answered.
  const debits = csvOf("11/10/2026,EXAMPLE SHOP,-9.00", "11/11/2026,EXAMPLE DELI,-12.00");
  const credits = csvOf("11/10/2026,EXAMPLE SHOP,9.00");
  assert.deepEqual(counts(svc.importStatement("debits.csv", debits)), [2, 0, 0]);
  assert.deepEqual(counts(svc.importStatement("credits.csv", credits, undefined, "in")), [1, 0, 0]);
  assert.deepEqual(counts(svc.importStatement("debits.csv", debits)), [0, 0, 2]);
  assert.deepEqual(counts(svc.importStatement("credits.csv", credits, undefined, "in")), [0, 0, 1]);
  assert.deepEqual(ledger(svc), ["11/10 Example Shop -9 USD income posted", "11/10 Example Shop 9 USD purchase posted", "11/11 Example Deli 12 USD purchase posted"]);
});

test("statements: a month answered wrong next to one the file said leaves no stray row when answered again", () => {
  const { svc } = harness();
  // October's types say which way its rows go; November's file doesn't, and is answered wrong first.
  const oct = "Date,Description,Amount,Type\n10/29/2026,EXAMPLE PAYROLL,1000.00,Direct deposit\n10/30/2026,EXAMPLE COFFEE,-4.50,Sale\n10/31/2026,EXAMPLE BOOKS,-18.00,Sale\n";
  const nov = csvOf("10/31/2026,EXAMPLE BOOKS,-18.00", "11/01/2026,EXAMPLE COFFEE,-4.50", "11/03/2026,EXAMPLE PAYROLL,1000.00");
  assert.deepEqual(counts(svc.importStatement("oct.csv", oct)), [3, 0, 0]);
  assert.ok(svc.importStatement("nov.csv", nov).needsSign);
  assert.deepEqual(counts(svc.importStatement("nov.csv", nov, undefined, "out")), [3, 0, 0], "the books row the other way round is another row while October's file says otherwise");
  assert.deepEqual(counts(svc.importStatement("nov.csv", nov, undefined, "in")), [0, 2, 1]);
  const want = ["10/29 Example Payroll -1000 USD income posted", "10/30 Example Coffee 4.5 USD purchase posted", "10/31 Example Books 18 USD purchase posted", "11/1 Example Coffee 4.5 USD purchase posted", "11/3 Example Payroll -1000 USD income posted"];
  assert.deepEqual(ledger(svc), want);
  for (const f of [oct, nov]) svc.importStatement("again.csv", f, undefined, "in");
  assert.deepEqual(ledger(svc), want);
});

test("statements: a card check of a dollar, a hold missing from a later file, and an older pending file after the posted one", async () => {
  const { svc } = harness();
  const h = "Date,Description,Amount,Status\n";
  const pending = `${h}11/18/2026,EXAMPLE FUEL,-1.00,Pending\n11/18/2026,EXAMPLE GARAGE,-100.00,Pending\n11/18/2026,EXAMPLE DELI,-9.00,Pending\n`;
  const posted = `${h}11/19/2026,EXAMPLE FUEL,-43.17,Posted\n11/20/2026,EXAMPLE GARAGE,-61.40,Posted\n11/21/2026,EXAMPLE DELI,-9.00,Pending\n11/17/2026,EXAMPLE CAFE,-3.00,Posted\n`;
  assert.deepEqual(counts(svc.importStatement("a.csv", pending)), [3, 0, 0]);
  // The deli's 18th is gone from a file that lists pending rows, but a new pending deli row isn't its posting.
  assert.deepEqual(counts(svc.importStatement("b.csv", posted)), [2, 2, 0]);
  const want = ["11/17 Example Cafe 3 USD purchase posted", "11/18 Example Deli 9 USD purchase pending", "11/18 Example Fuel 43.17 USD purchase posted", "11/18 Example Garage 61.4 USD purchase posted", "11/21 Example Deli 9 USD purchase pending"];
  assert.deepEqual(ledger(svc), want);
  for (const f of [pending, posted, pending]) svc.importStatement("x.csv", f);
  assert.deepEqual(ledger(svc), want);

  // Posted first, then the older pending file: one charge, still posted at the posted amount.
  const b = harness();
  b.svc.importStatement("posted.csv", `${h}11/20/2026,EXAMPLE GRILL,-48.00,Posted\n`);
  assert.deepEqual(counts(b.svc.importStatement("pending.csv", `${h}11/18/2026,EXAMPLE GRILL,-40.00,Pending\n`)), [0, 1, 0]);
  assert.deepEqual(ledger(b.svc), ["11/20 Example Grill 48 USD purchase posted"]);
  // A pending row dated after a posted one at the same place is another meal, also for the same amount.
  assert.deepEqual(counts(b.svc.importStatement("later.csv", `${h}11/23/2026,EXAMPLE GRILL,-44.00,Pending\n11/24/2026,EXAMPLE GRILL,-48.00,Pending\n`)), [2, 0, 0]);
  assert.deepEqual(counts(b.svc.importStatement("later.csv", `${h}11/23/2026,EXAMPLE GRILL,-44.00,Pending\n11/24/2026,EXAMPLE GRILL,-48.00,Pending\n`)), [0, 0, 2]);

  // A card check from an alert, then the statement's posted amount.
  const c = harness();
  await c.svc.ingest({ source: "sms", text: "Example Bank: $1.00 purchase at EXAMPLE FUEL on card ending 4321. Pending.", receivedAt: L(2026, 11, 18, 8) });
  assert.deepEqual(counts(c.svc.importStatement("s.ofx", ofx("BANK1", "000111222", [["9", -43.17, "EXAMPLE FUEL", "20261119"]]))), [0, 1, 0]);
  assert.deepEqual(c.svc.transactions().map((t) => [t.amount, t.status]), [[43.17, "posted"]]);
});

test("statements: a bank that numbers each month's rows again (the same FITID for another charge) loses nothing", () => {
  const { svc } = harness();
  const oct = ofx("BANK1", "000111222", [["1", -20, "EXAMPLE DELI", "20261012"], ["2", -35, "EXAMPLE BOOKS", "20261014"]]);
  const nov = ofx("BANK1", "000111222", [["1", -20, "EXAMPLE DELI", "20261112"], ["2", -7, "EXAMPLE CAFE", "20261114"], ["2", -7, "EXAMPLE CAFE", "20261114"]]);
  // A file without account or bank ids at all.
  const bare = `OFXHEADER:100\n<OFX><BANKTRANLIST>\n<STMTTRN><DTPOSTED>20261115<TRNAMT>-11.00<FITID>1<NAME>EXAMPLE TACO\n<STMTTRN><DTPOSTED>20261116<TRNAMT>-11.00<NAME>EXAMPLE TACO\n<STMTTRN><DTPOSTED>20261116<TRNAMT>-11.00<NAME>EXAMPLE TACO\n</BANKTRANLIST></OFX>`;
  for (const round of [0, 1]) {
    assert.deepEqual(counts(svc.importStatement("oct.ofx", oct)), round ? [0, 0, 2] : [2, 0, 0]);
    assert.deepEqual(counts(svc.importStatement("nov.ofx", nov)), round ? [0, 0, 3] : [2, 0, 1], "the same FITID with the same row twice is one row");
    assert.deepEqual(counts(svc.importStatement("bare.ofx", bare)), round ? [0, 0, 3] : [3, 0, 0]);
  }
  assert.equal(svc.transactions({ limit: 500 }).length, 7);
});

test("statements: an account's OFX and CSV match; another card's CSV doesn't", () => {
  const { svc } = harness();
  const o = ofx("", "4111111111114321", [["77", -26.4, "EXAMPLE NOODLES", "20261112"]]);
  const mine = "Date,Description,Amount,Card No.\n11/12/2026,EXAMPLE NOODLES,26.40,4321\n11/13/2026,PAYMENT THANK YOU,-100.00,4321\n";
  const other = "Date,Description,Amount,Card No.\n11/12/2026,EXAMPLE NOODLES,26.40,8765\n11/13/2026,PAYMENT THANK YOU,-100.00,8765\n";
  assert.deepEqual(counts(svc.importStatement("card.ofx", o)), [1, 0, 0]);
  assert.deepEqual(counts(svc.importStatement("card.csv", mine)), [1, 1, 0]);
  assert.deepEqual(counts(svc.importStatement("other.csv", other)), [2, 0, 0]);
  for (const [n, f] of [["card.ofx", o], ["card.csv", mine], ["other.csv", other]]) assert.equal(svc.importStatement(n, f).added, 0);
  assert.equal(svc.transactions().length, 4);
});

test("statements: a 1.19 row read the way 1.19 read it is another charge (a same-day reversal), never turned round or dropped", () => {
  const { db, dir } = harness();
  const old = (id: string, cents: number, kind: string, ref: string, file: string) =>
    db.run(
      "INSERT INTO money_tx(id, at, cents, currency, merchant, mkey, category, kind, status, source, seen_json, ref, created_at) VALUES(?, ?, ?, 'USD', 'Example Shop', 'example shop', 'Shopping', ?, 'posted', 'statement', ?, ?, 0)",
      id, L(2026, 11, 12), cents, kind, JSON.stringify([`statement|${file}`]), ref,
    );
  // 1.19 imported a purchase from one file and its reversal (same day, words and amount) from another, both rightly.
  old("tx_buy", 900, "purchase", oldCsvRef(9, "EXAMPLE SHOP"), "acsv");
  old("tx_void", -900, "refund", oldCsvRef(-9, "EXAMPLE SHOP"), "bcsv");
  const svc = new MoneyService({ db, log: createLogger("t"), now: () => NOW, documentsDir: dir });
  const b = "Date,Description,Amount,Type\n11/12/2026,EXAMPLE SHOP,9.00,Credit\n";
  assert.deepEqual(counts(svc.importStatement("b.csv", b)), [0, 0, 1]);
  assert.deepEqual(ledger(svc), ["11/12 Example Shop -9 USD refund posted", "11/12 Example Shop 9 USD purchase posted"]);
  assert.deepEqual(counts(svc.importStatement("b.csv", b)), [0, 0, 1]);
  assert.equal(svc.transactions().length, 2);
});

test("statements: an unsigned debits file and an unsigned credits file keep a same-day reversal as two rows", () => {
  const { svc } = harness();
  const debits = csvOf("11/10/2026,EXAMPLE SHOP,9.00", "11/11/2026,EXAMPLE DELI,12.00");
  const credits = csvOf("11/10/2026,EXAMPLE SHOP,9.00");
  assert.deepEqual(counts(svc.importStatement("debits.csv", debits, undefined, "out")), [2, 0, 0]);
  assert.deepEqual(counts(svc.importStatement("credits.csv", credits, undefined, "in")), [1, 0, 0], "a one-row file in another name isn't the debits file answered again");
  const want = ["11/10 Example Shop -9 USD income posted", "11/10 Example Shop 9 USD purchase posted", "11/11 Example Deli 12 USD purchase posted"];
  assert.deepEqual(ledger(svc), want);
  for (const _ of [0, 1]) {
    assert.deepEqual(counts(svc.importStatement("debits.csv", debits, undefined, "out")), [0, 0, 2]);
    assert.deepEqual(counts(svc.importStatement("credits.csv", credits, undefined, "in")), [0, 0, 1]);
  }
  assert.deepEqual(ledger(svc), want);
});

test("statements: an exact match is taken before a hold or a tip, and a pending alert after a posted row is its own charge", async () => {
  const { svc } = harness();
  const sms = (text: string, d: number) => svc.ingest({ source: "sms", text: `Example Bank: ${text} on card ending 4321. Pending.`, receivedAt: L(2026, 11, d, 8) });
  await sms("$9.99 purchase at EXAMPLE APPS", 16);
  await sms("$1.00 purchase at EXAMPLE APPS", 18);
  await sms("$20.00 purchase at EXAMPLE GRILL", 18);
  await sms("$25.00 purchase at EXAMPLE GRILL", 19);
  assert.equal(svc.transactions().length, 4);
  // The 9.99 posted on the 18th is the 9.99 from the 16th, not the dollar beside it; the 25 is the 25, not the 20 with a tip.
  const s = "Date,Description,Amount\n11/18/2026,EXAMPLE APPS,-9.99\n11/18/2026,EXAMPLE GRILL,-25.00\n";
  assert.deepEqual(counts(svc.importStatement("s.csv", s)), [0, 2, 0]);
  assert.deepEqual(ledger(svc), ["11/16 Example Apps 9.99 USD purchase posted", "11/18 Example Apps 1 USD purchase pending", "11/18 Example Grill 20 USD purchase pending", "11/19 Example Grill 25 USD purchase posted"]);

  // A pending coffee two days after a posted one is the next coffee: it stays, and posts later on its own.
  const b = harness();
  await b.svc.ingest({ source: "sms", text: "Example Bank: $4.50 purchase at EXAMPLE COFFEE on card ending 4321. Pending.", receivedAt: L(2026, 11, 14, 8) });
  assert.deepEqual(counts(b.svc.importStatement("a.csv", csvOf("11/12/2026,EXAMPLE COFFEE,-4.50"))), [1, 0, 0]);
  assert.deepEqual(counts(b.svc.importStatement("b.csv", csvOf("11/14/2026,EXAMPLE COFFEE,-4.50"))), [0, 1, 0]);
  assert.deepEqual(ledger(b.svc), ["11/12 Example Coffee 4.5 USD purchase posted", "11/14 Example Coffee 4.5 USD purchase posted"]);
});

test("statements: a real dollar charge pending in a file isn't taken for a card check by a file that doesn't list pending rows", () => {
  const { svc } = harness();
  const h = "Date,Description,Amount,Status\n";
  assert.deepEqual(counts(svc.importStatement("a.csv", `${h}11/18/2026,EXAMPLE PARKING,-1.00,Pending\n`)), [1, 0, 0]);
  assert.deepEqual(counts(svc.importStatement("b.csv", `${h}11/19/2026,EXAMPLE PARKING,-6.00,Posted\n`)), [1, 0, 0]);
  assert.deepEqual(counts(svc.importStatement("c.csv", `${h}11/18/2026,EXAMPLE PARKING,-1.00,Posted\n11/19/2026,EXAMPLE PARKING,-6.00,Posted\n`)), [0, 1, 1]);
  assert.deepEqual(ledger(svc), ["11/18 Example Parking 1 USD purchase posted", "11/19 Example Parking 6 USD purchase posted"]);
});

test("statements: an OFX file without an account and one with it, sharing FITIDs, each import again adds nothing", () => {
  const { svc } = harness();
  const rows = (d7: string) => `<STMTTRN><DTPOSTED>${d7}<TRNAMT>9.00<FITID>2<NAME>EXAMPLE COFFEE\n<STMTTRN><DTPOSTED>20261101<TRNAMT>4.50<FITID>1<NAME>EXAMPLE COFFEE\n`;
  const bare = `OFXHEADER:100\n<OFX><STMTRS><CURDEF>EUR<BANKTRANLIST>\n${rows("20261107")}</BANKTRANLIST></STMTRS></OFX>`;
  const acct = `OFXHEADER:100\n<OFX><STMTRS><CURDEF>EUR<BANKACCTFROM><BANKID>BANK1<ACCTID>000111222</BANKACCTFROM><BANKTRANLIST>\n${rows("20261101")}</BANKTRANLIST></STMTRS></OFX>`;
  assert.deepEqual(counts(svc.importStatement("bare.ofx", bare)), [2, 0, 0]);
  // A file that names no account can't be told apart from another account's: its rows stay its own (FITID 2 a week
  // apart is another charge anyway), and neither file takes the other's ids away.
  assert.deepEqual(counts(svc.importStatement("acct.ofx", acct)), [2, 0, 0]);
  for (const _ of [0, 1]) {
    assert.deepEqual(counts(svc.importStatement("acct.ofx", acct)), [0, 0, 2]);
    assert.deepEqual(counts(svc.importStatement("bare.ofx", bare)), [0, 0, 2]);
  }
  assert.equal(svc.transactions().length, 4);
});

test("statements: an OFX month and a CSV month keep the same price at the same shop a few days apart as two charges", () => {
  for (const order of [0, 1]) {
    const { svc } = harness();
    const oct = ofx("BANK1", "000111222", [["501", -9.99, "EXAMPLE STREAMING", "20261030"], ["502", -30, "EXAMPLE GROCER", "20261028"]]);
    const nov = csvOf("11/02/2026,EXAMPLE STREAMING,-9.99", "11/05/2026,EXAMPLE DELI,-8.00");
    const files: [string, string][] = [["oct.ofx", oct], ["nov.csv", nov]];
    if (order) files.reverse();
    for (const [n, f] of files) svc.importStatement(n, f);
    assert.equal(svc.transactions({ query: "streaming" }).length, 2, `order ${order}`);
    for (const [n, f] of files) assert.equal(svc.importStatement(n, f).added, 0);
    assert.equal(svc.transactions().length, 4);
  }
});

test("statements: a 1.19 database (built with its own tables) upgrades in place and its rows still match", () => {
  const dir = tempDir("jarvis-money-");
  const db = new Db(":memory:");
  // 1.19.0's own CREATE statements (money_tx and its indexes; no money_refs).
  db.sql.exec(`
    CREATE TABLE money_tx (
      id TEXT PRIMARY KEY, at INTEGER NOT NULL, cents INTEGER NOT NULL, currency TEXT NOT NULL, merchant TEXT NOT NULL,
      mkey TEXT NOT NULL, category TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, source TEXT NOT NULL,
      seen_json TEXT NOT NULL, account TEXT, foreign_ INTEGER NOT NULL DEFAULT 0, note TEXT, receipt_id TEXT,
      tax INTEGER NOT NULL DEFAULT 0, ref TEXT, timed INTEGER NOT NULL DEFAULT 0, trial INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL);
    CREATE INDEX money_tx_at ON money_tx(at);
    CREATE INDEX money_tx_mkey ON money_tx(mkey);
    CREATE UNIQUE INDEX money_tx_ref ON money_tx(ref) WHERE ref IS NOT NULL;
  `);
  const add = (id: string, cents: number, merchant: string, ref: string, kind = "purchase", status = "posted") =>
    db.run(
      "INSERT INTO money_tx(id, at, cents, currency, merchant, mkey, category, kind, status, source, seen_json, ref, created_at) VALUES(?, ?, ?, 'USD', ?, ?, 'Other', ?, ?, 'statement', ?, ?, 0)",
      id, L(2026, 11, 12), cents, merchant, merchantKey(merchant), kind, status, JSON.stringify(["statement|old"]), ref,
    );
  // What 1.19 stored for this file: payroll read as spending (its share-of-positive-rows guess), the deli rightly.
  add("tx_pay", 220000, "Example Payroll", oldCsvRef(2200, "EXAMPLE PAYROLL"));
  add("tx_deli", 900, "Example Deli", oldCsvRef(9, "EXAMPLE DELI"));
  add("tx_ofx", 2000, "Example Books", "ofx:42");
  const svc = new MoneyService({ db, log: createLogger("t"), now: () => NOW, documentsDir: dir });
  const csv = "Date,Description,Amount,Type\n11/12/2026,EXAMPLE PAYROLL,2200.00,Direct Deposit\n11/12/2026,EXAMPLE DELI,9.00,\n";
  assert.equal(svc.importStatement("x.csv", csv).needsSign?.description, "EXAMPLE DELI", "a deposit says nothing about a plain positive amount in a file with no signs");
  // The owner says the deli was spent: payroll's guess is put right, the deli is the same row as before.
  assert.deepEqual(counts(svc.importStatement("x.csv", csv, undefined, "out")), [0, 1, 1]);
  assert.deepEqual(counts(svc.importStatement("a.ofx", ofx("BANK1", "000111222", [["42", -20, "EXAMPLE BOOKS"]]))), [0, 0, 1]);
  for (const _ of [0, 1]) {
    assert.deepEqual(counts(svc.importStatement("x.csv", csv, undefined, "out")), [0, 0, 2]);
    assert.deepEqual(counts(svc.importStatement("a.ofx", ofx("BANK1", "000111222", [["42", -20, "EXAMPLE BOOKS"]]))), [0, 0, 1]);
  }
  assert.deepEqual(ledger(svc), ["11/12 Example Books 20 USD purchase posted", "11/12 Example Deli 9 USD purchase posted", "11/12 Example Payroll -2200 USD income posted"]);
  assert.ok(db.all<{ name: string }>("PRAGMA table_info(money_refs)").some((c) => c.name === "asked"));
});

test("statements: a 1.19 ledger of a few hundred rows (CSV and OFX ids) upgrades with nothing added, lost or turned round", () => {
  const { db, dir } = harness();
  const fnv = (s: string) => {
    let h = 0x811c9dc5;
    for (const c of s) h = Math.imul(h ^ c.charCodeAt(0), 0x01000193);
    return (h >>> 0).toString(36);
  };
  const shops = ["EXAMPLE COFFEE", "EXAMPLE GROCER", "EXAMPLE FUEL", "EXAMPLE BOOKS", "EXAMPLE PAYROLL"];
  const csvRows: string[] = [];
  const ofxRows: [string, number, string, string][] = [];
  const seen = new Map<string, number>();
  let i = 0;
  // As 1.19 stored them: a bank CSV (mostly money out, so 1.19 read negative as out, rightly) and an OFX.
  for (let d = 1; d <= 28; d++)
    for (let k = 0; k < 9; k++, i++) {
      const shop = shops[(d + k) % 5];
      const v = shop === "EXAMPLE PAYROLL" ? (k === 4 ? 1500 : -(d % 4) - 3) : -(((d * 7 + k * 3) % 40) + 1.25);
      const day = `11/${String(d).padStart(2, "0")}/2026`;
      csvRows.push(`${day},${shop},${v.toFixed(2)}`);
      const amount = -v;
      const base = fnv(`${L(2026, 11, d)}|${amount}|${shop}`);
      const n = (seen.get(base) ?? 0) + 1;
      seen.set(base, n);
      const merchant = cleanMerchant(shop);
      db.run(
        "INSERT INTO money_tx(id, at, cents, currency, merchant, mkey, category, kind, status, source, seen_json, ref, created_at) VALUES(?, ?, ?, 'USD', ?, ?, 'Other', ?, 'posted', 'statement', ?, ?, 0)",
        `tx_c${i}`, L(2026, 11, d), Math.round(amount * 100), merchant, merchantKey(merchant), amount > 0 ? "purchase" : "income", JSON.stringify(["statement|bankcsv"]), `csv:${base}:${n}`,
      );
      if (k < 2) {
        ofxRows.push([`F${i}`, -(k + 2.5), `EXAMPLE TACO ${k}`, `202611${String(d).padStart(2, "0")}`]);
        db.run(
          "INSERT INTO money_tx(id, at, cents, currency, merchant, mkey, category, kind, status, source, seen_json, ref, created_at) VALUES(?, ?, ?, 'USD', ?, ?, 'Other', 'purchase', 'posted', 'statement', ?, ?, 0)",
          `tx_o${i}`, L(2026, 11, d), Math.round((k + 2.5) * 100), `Example Taco ${k}`, merchantKey(`Example Taco ${k}`), JSON.stringify(["statement|cardofx"]), `ofx:F${i}`,
        );
      }
    }
  const svc = new MoneyService({ db, log: createLogger("t"), now: () => NOW, documentsDir: dir });
  const before = ledger(svc);
  assert.equal(svc.transactions({ limit: 1000 }).length, 252 + 56);
  const csv = csvOf(...csvRows);
  const card = ofx("", "4111000000004321", ofxRows);
  assert.ok(svc.importStatement("bank.csv", csv).needsSign);
  for (const _ of [0, 1]) {
    assert.deepEqual(counts(svc.importStatement("bank.csv", csv, undefined, "in")), [0, 0, 252]);
    assert.deepEqual(counts(svc.importStatement("card.ofx", card)), [0, 0, 56]);
  }
  const all = (s: MoneyService) => s.transactions({ limit: 1000 }).map((t) => `${t.at} ${t.merchant} ${t.amount} ${t.kind}`).sort();
  assert.deepEqual(ledger(svc), before);
  assert.equal(all(svc).length, 308);
  // A December file that overlaps the last week adds only December.
  const dec = csvOf(...csvRows.slice(-63), "12/01/2026,EXAMPLE GROCER,-12.00", "12/02/2026,EXAMPLE PAYROLL,1500.00");
  assert.deepEqual(counts(svc.importStatement("bank.csv", dec, undefined, "in")), [2, 0, 63]);
});

test("the same charge from the card SMS, the bank email and the statement is one transaction", async () => {
  const { svc } = harness();
  const a = await svc.ingest({ source: "sms", text: "Example Bank: $42.17 purchase at EXAMPLE COFFEE on card ending 4321. Pending.", receivedAt: L(2026, 11, 20, 8, 30) });
  assert.equal(a.status, "added");
  const b = await svc.ingest({ source: "email", text: "Transaction alert: you made a purchase of $42.17 at Example Coffee with your card ending in 4321.", receivedAt: L(2026, 11, 20, 8, 35), sender: "alerts@bank.example.com" });
  assert.equal(b.status, "merged");
  const again = await svc.ingest({ source: "sms", text: "Example Bank: $42.17 purchase at EXAMPLE COFFEE on card ending 4321. Pending.", receivedAt: L(2026, 11, 20, 8, 30) });
  assert.equal(again.status, "duplicate");
  const csv = "Date,Description,Amount\n11/21/2026,EXAMPLE COFFEE #12 SEATTLE WA,-42.17\n11/21/2026,EXAMPLE MART,-8.00\n";
  const imp = svc.importStatement("nov.csv", csv);
  assert.deepEqual([imp.added, imp.merged], [1, 1]);
  const re = svc.importStatement("nov.csv", csv);
  assert.deepEqual([re.added, re.merged, re.skipped], [0, 0, 2]);
  const list = svc.transactions();
  assert.equal(list.length, 2);
  const coffee = list.find((t) => t.merchant === "Example Coffee")!;
  assert.equal(coffee.status, "posted");
  assert.deepEqual(coffee.seenIn.sort(), ["email", "sms", "statement"]);
});

test("a pending charge that posts with a tip merges and takes the posted amount", async () => {
  const { svc } = harness();
  await svc.ingest({ source: "notification", text: "Pending: $40.00 at Example Grill, card ending 1111", receivedAt: L(2026, 11, 19, 20) });
  const r = svc.importStatement("s.csv", "Date,Description,Amount\n11/20/2026,EXAMPLE GRILL,-48.00\n");
  assert.equal(r.merged, 1);
  const [t] = svc.transactions();
  assert.equal(t.amount, 48);
  assert.equal(t.status, "posted");
});

test("two separate alerts for the same amount are two charges, flagged as a possible duplicate", async () => {
  const { svc } = harness();
  await svc.ingest({ source: "sms", text: "Example Bank: $25.00 purchase at Example Arcade, card ending 1111.", receivedAt: L(2026, 11, 22, 9, 0) });
  const b = await svc.ingest({ source: "sms", text: "Example Bank: $25.00 purchase at Example Arcade, card ending 1111. ", receivedAt: L(2026, 11, 22, 9, 2) });
  // Same text after whitespace folding = the same message re-sent.
  assert.equal(b.status, "duplicate");
  const c = await svc.ingest({ source: "sms", text: "Example Bank: a $25.00 charge at Example Arcade was authorized, card ending 1111.", receivedAt: L(2026, 11, 22, 9, 3) });
  assert.equal(c.status, "added");
  assert.ok(c.status === "added" && c.flags.some((f) => f.kind === "duplicate"));
  assert.equal(svc.transactions().length, 2);
  // The flag is offered to the notice engine once.
  const n = svc.due(L(2026, 11, 22, 9, 5));
  assert.equal(n.filter((x) => x.key.startsWith("money:flag:")).length, 1);
  svc.markTold(n[0].key, NOW);
  assert.equal(svc.due(L(2026, 11, 22, 9, 6)).filter((x) => x.key.startsWith("money:flag:")).length, 0);
});

test("categories: rules, then the user's correction is learned for the merchant", async () => {
  const { svc } = harness();
  const a = await svc.ingest({ source: "sms", text: "$9.00 purchase at Example Grocer, card ending 1111", receivedAt: L(2026, 11, 1) });
  assert.ok(a.status === "added");
  assert.equal(a.tx.category, "Groceries");
  const b = await svc.ingest({ source: "sms", text: "$30.00 purchase at Zebra Works, card ending 1111", receivedAt: L(2026, 11, 2) });
  assert.ok(b.status === "added");
  assert.equal(b.tx.category, "Other");
  svc.updateTx(b.tx.id, { category: "Education" });
  const c = await svc.ingest({ source: "sms", text: "$31.00 purchase at ZEBRA WORKS #2, card ending 1111", receivedAt: L(2026, 11, 9) });
  assert.ok(c.status === "added");
  assert.equal(c.tx.category, "Education");
});

test("unusual charges: far above usual, new merchant with a large amount, foreign, odd hour", async () => {
  const { svc } = harness();
  for (const [d, amt] of [[1, 12], [8, 14], [15, 11], [22, 13]] as const) svc.importStatement(`o${d}.csv`, `Date,Description,Amount\n10/${String(d).padStart(2, "0")}/2026,EXAMPLE DINER,-${amt}.00\n`);
  const big = await svc.ingest({ source: "sms", text: "Example Bank: $96.00 purchase at Example Diner, card ending 1111.", receivedAt: L(2026, 11, 21, 19) });
  assert.ok(big.status === "added" && big.flags.some((f) => f.kind === "above_usual"), JSON.stringify(big));
  const fresh = await svc.ingest({ source: "sms", text: "Example Bank: $412.00 purchase at Example Electronics, card ending 1111.", receivedAt: L(2026, 11, 21, 20) });
  assert.ok(fresh.status === "added" && fresh.flags.some((f) => f.kind === "new_merchant_large"));
  const late = await svc.ingest({ source: "notification", text: "You spent £18.00 at Example Kebab with card x1111", receivedAt: L(2026, 11, 22, 3, 12) });
  assert.ok(late.status === "added");
  assert.deepEqual(late.flags.map((f) => f.kind).sort(), ["foreign", "odd_hour"]);
  assert.equal(svc.transactions({ flagged: true }).length, 3);
  assert.ok(svc.dismissFlag(late.tx.id));
  assert.equal(svc.transactions({ flagged: true }).length, 2);
});

test("free trial turning paid, and a subscription price increase", async () => {
  const { svc } = harness();
  svc.importStatement("a.csv", "Date,Description,Amount\n09/05/2026,EXAMPLE TUNES,-0.00\n10/05/2026,EXAMPLE TUNES,-0.00\n");
  const t = await svc.ingest({ source: "email", text: "Your free trial has ended. You were charged $10.99 by Example Tunes.", receivedAt: L(2026, 11, 5, 9), sender: "billing@tunes.example.com" });
  assert.ok(t.status === "added" && t.flags.some((f) => f.kind === "trial_converted"), JSON.stringify(t));
  svc.importStatement("b.csv", "Date,Description,Amount\n08/10/2026,EXAMPLE CLOUD,-5.99\n09/10/2026,EXAMPLE CLOUD,-5.99\n10/10/2026,EXAMPLE CLOUD,-5.99\n");
  assert.ok(svc.bills().some((b) => b.name === "Example Cloud" && b.cadence === "monthly"));
  const up = await svc.ingest({ source: "email", text: "Receipt: Example Cloud charged $7.99 to your card ending 1111.", receivedAt: L(2026, 11, 10, 9), sender: "receipts@cloud.example.com" });
  assert.ok(up.status === "added" && up.flags.some((f) => f.kind === "price_increase"), JSON.stringify(up));
  const bill = svc.bills().find((b) => b.name === "Example Cloud")!;
  assert.equal(bill.amount, 7.99);
  assert.equal(bill.previousAmount, 5.99);
});

test("recurring charges become bills; reminders before they're due; monthly total", () => {
  const { svc, setNow } = harness();
  svc.importStatement("s.csv", "Date,Description,Amount\n08/03/2026,EXAMPLE STREAMING,-15.99\n09/03/2026,EXAMPLE STREAMING,-15.99\n10/03/2026,EXAMPLE STREAMING,-15.99\n11/03/2026,EXAMPLE STREAMING,-15.99\n");
  svc.importStatement("y.csv", "Date,Description,Amount\n11/27/2024,EXAMPLE VPN ANNUAL,-59.00\n11/27/2025,EXAMPLE VPN ANNUAL,-59.00\n");
  const bills = svc.bills();
  const stream = bills.find((b) => b.name === "Example Streaming")!;
  assert.equal(stream.cadence, "monthly");
  assert.equal(stream.origin, "detected");
  assert.equal(new Date(stream.nextDue).getDate(), 3);
  assert.equal(new Date(stream.nextDue).getMonth(), 11);
  const vpn = bills.find((b) => b.cadence === "yearly");
  assert.ok(vpn, JSON.stringify(bills));
  // 5 days before the yearly renewal.
  const n = svc.due(L(2026, 11, 22, 10));
  const renewal = n.find((x) => x.key.includes(vpn!.id));
  assert.ok(renewal, JSON.stringify(n));
  assert.equal(renewal!.body, "Your annual Example Vpn Annual renews in 5 days for $59.00.");
  assert.equal(svc.due(L(2026, 11, 22, 7)).length, 0, "not before 9");
  // Two days before the streaming one.
  setNow(L(2026, 12, 1, 10));
  const s = svc.due(L(2026, 12, 1, 10)).find((x) => x.key.includes(stream.id));
  assert.equal(s?.body, "Example Streaming renews in 2 days for $15.99.");
  assert.equal(svc.monthlyBillsTotal(), Math.round((1599 + 5900 / 12)) / 100);
  // A removed detected bill isn't found again.
  svc.removeBill("Example Streaming");
  svc.detectBills();
  assert.ok(!svc.bills().some((b) => b.name === "Example Streaming"));
});

test("a bill the user tells: my rent is $1,200 on the 1st", () => {
  const { svc } = harness();
  const b = svc.addBill({ name: "Rent", amount: 1200, cadence: "monthly", day: 1 });
  assert.equal(b.category, "Rent & housing");
  assert.equal(new Date(b.nextDue).getMonth(), 11);
  assert.equal(new Date(b.nextDue).getDate(), 1);
  const n = svc.due(L(2026, 11, 29, 9, 30));
  assert.equal(n[0]?.body, "Rent, $1,200.00, is due in 2 days.");
  // The rent payment arriving moves it to the next month.
  svc.importStatement("r.csv", "Date,Description,Amount\n12/01/2026,EXAMPLE PROPERTY MGMT RENT,-1200.00\n");
  assert.equal(new Date(svc.bills()[0].nextDue).getMonth(), 0);
});

test("spending answers by category, merchant and month, with a chart", async () => {
  const { svc, db } = harness();
  svc.importStatement(
    "n.csv",
    "Date,Description,Amount\n10/05/2026,EXAMPLE GROCER,-80.00\n11/02/2026,EXAMPLE GROCER,-60.00\n11/04/2026,EXAMPLE TACO,-12.50\n11/06/2026,EXAMPLE CINEMA,-20.00\n11/07/2026,EXAMPLE SHOP REFUND,15.00\n11/08/2026,PAYMENT THANK YOU,500.00\n",
  );
  const s = svc.spending(L(2026, 11, 1, 0), NOW + 1, categoriesFor("food"));
  assert.equal(s.total, 72.5);
  const tools = new Map(moneyTools(svc, db).map((t) => [t.name, t]));
  const out = (await tools.get("money_spending")!.run({ category: "food", chart: true }, ctx())) as ToolResult;
  assert.match(out.text, /\$72\.50 on food this month/);
  assert.equal(out.visual?.kind, "chart");
  const mom = (await tools.get("money_spending")!.run({ compare: true }, ctx())) as ToolResult;
  assert.match(mom.text, /Oct: \$80\.00, Nov: \$77\.50/);
  assert.equal(tools.get("money_spending")!.untrusted !== undefined, true);
  const summary = svc.summary("2026-11");
  assert.equal(summary.total, 77.5);
  assert.equal(summary.months.length, 6);
});

test("tool risks: reads are safe (outside text), changes are risky", () => {
  const { svc, db } = harness();
  const t = new Map(moneyTools(svc, db).map((x) => [x.name, x]));
  for (const n of ["money_spending", "money_transactions", "money_bills"]) assert.equal(t.get(n)!.risk, "safe", n);
  for (const n of ["money_record", "money_import", "money_receipt", "money_fill_form", "money_letter"]) assert.equal(t.get(n)!.risk, "risky", n);
  for (const n of ["money_spending", "money_transactions", "money_import", "money_receipt"]) assert.ok(t.get(n)!.untrusted, n);
  // The model sees one dispatcher; the rest are hidden and reached through it.
  assert.deepEqual([...t.values()].filter((x) => !x.hidden).map((x) => x.name), ["money"]);
  assert.deepEqual(t.get("money")!.route!({ tool: "spending", args: { category: "food" } }), { name: "money_spending", args: { category: "food" } });
  assert.deepEqual(t.get("money")!.route!({ tool: "save_receipt", total: 3 }), { name: "money_receipt", args: { total: 3 } });
  assert.throws(() => t.get("money")!.route!({ tool: "transfer_funds" }), /No money tool/);
  assert.equal((t.get("money_bills")!.check!({ action: "add" }, ctx()) as { risk: string }).risk, "risky");
  assert.equal(t.get("money_bills")!.check!({ action: "list" }, ctx()), undefined);
  assert.equal((t.get("money_details")!.check!({ action: "set" }, ctx()) as { risk: string }).risk, "risky");
});

test("manual entry through the tool, and the model fallback for odd alerts", async () => {
  let asked = 0;
  const { svc, db } = harness({
    ask: async (_s, user) => {
      asked++;
      assert.ok(!/4111 1111/.test(user), "card numbers are masked before the model");
      return user.includes("Kiosk") ? '{"transaction":true,"amount":7.25,"currency":"USD","merchant":"Example Kiosk","kind":"purchase","status":"posted","date":null}' : '{"transaction":true,"amount":999,"merchant":"x","kind":"purchase"}';
    },
  });
  const tools = new Map(moneyTools(svc, db).map((t) => [t.name, t]));
  const r = (await tools.get("money_record")!.run({ text: "I spent $12 on lunch" }, ctx())) as ToolResult;
  assert.match(r.text, /Added: \$12\.00 at Lunch in Dining/);
  const odd = await svc.ingest({ source: "notification", text: "Example Kiosk • 7.25 USD • card 4111 1111 1111 1111", receivedAt: NOW });
  assert.equal(odd.status, "added");
  assert.ok(odd.status === "added" && odd.tx.merchant === "Example Kiosk");
  // A model answer whose amount isn't in the text is dropped.
  const bad = await svc.ingest({ source: "notification", text: "Example Bank: 5.00 USD heads-up for your card", receivedAt: NOW });
  assert.equal(bad.status, "ignored");
  assert.equal(asked, 2);
});

test("receipts: saved by month with a sensible name, linked to the charge", async () => {
  const { svc, dir } = harness();
  await svc.ingest({ source: "sms", text: "$23.40 purchase at Example Hardware, card ending 1111", receivedAt: L(2026, 11, 18, 15) });
  const r = svc.saveReceipt({ data: Buffer.from("fake image"), name: "IMG_0001.jpg", merchant: "Example Hardware", total: 23.4, at: L(2026, 11, 18), tax: true });
  assert.equal(r.linked, "matched");
  assert.equal(r.receipt.path, path.join(dir, "Argus", "Receipts", "2026-11", "2026-11-18 Example Hardware 23.40.jpg"));
  assert.ok(fs.existsSync(r.receipt.path));
  assert.equal(svc.transactions()[0].receiptId, r.receipt.id);
  assert.equal(svc.transactions()[0].tax, true);
  // From text only (a PDF's text): total and merchant read from it, and a new ledger entry.
  const t = svc.saveReceipt({ data: Buffer.from("%PDF"), name: "order.pdf", text: "Example Books order receipt  Nov 12, 2026  Subtotal $30.00  Tax $2.40  Total $32.40" });
  assert.equal(t.linked, "added");
  assert.equal(t.receipt.total, 32.4);
  assert.match(path.basename(t.receipt.path), /^2026-11-12 .*32\.40\.pdf$/);
  const again = svc.saveReceipt({ data: Buffer.from("fake image"), name: "IMG_0001.jpg", merchant: "Example Hardware", total: 23.4, at: L(2026, 11, 18) });
  assert.match(again.receipt.path, / \(2\)\.jpg$/);
});

test("my details refuses card and account numbers and passwords", () => {
  assert.throws(() => checkProfile([{ key: "Card number", value: "anything" }]), /doesn't keep card/);
  assert.throws(() => checkProfile([{ key: "Notes", value: "my card 4111 1111 1111 1111" }]), /card number/);
  assert.throws(() => checkProfile([{ key: "Bank", value: "GB82 WEST 1234 5698 7654 32" }]), /IBAN/);
  assert.throws(() => checkProfile([{ key: "Password", value: "hunter2" }]), /passwords/);
  const ok = checkProfile([{ key: "Name", value: "Sam Example" }, { key: "Address", value: "1 Example Street" }, { key: "Phone", value: "555-2034" }]);
  assert.equal(ok.length, 3);
  assert.equal(profileValueFor("applicant_full_name", ok), "Sam Example");
  assert.equal(profileValueFor("First Name", ok), "Sam");
  assert.equal(profileValueFor("Street Address", ok), "1 Example Street");
  const { svc } = harness();
  svc.setProfile({ fields: ok });
  assert.throws(() => svc.updateProfile({ PIN: "1234" }), /PIN/);
  assert.equal(svc.profile().fields.length, 3);
});

test("PDF forms are filled into a new draft; letters are drafted as text and PDF", async () => {
  const { PDFDocument } = await import("pdf-lib");
  const doc = await PDFDocument.create();
  const page = doc.addPage([612, 792]);
  const form = doc.getForm();
  for (const [i, n] of ["Full Name", "Address", "Card Number", "Reason"].entries()) form.createTextField(n).addToPage(page, { x: 50, y: 700 - i * 40, width: 300, height: 24 });
  form.createCheckBox("Agree").addToPage(page, { x: 50, y: 500, width: 14, height: 14 });
  const bytes = await doc.save();
  const dir = tempDir("jarvis-forms-");
  const profile = [{ key: "Name", value: "Sam Example" }, { key: "Address", value: "1 Example Street" }];
  assert.equal((await listFields(bytes)).length, 5);
  const r = await fillForm(bytes, { values: { Reason: "Moving house", Agree: "yes", "Card Number": "4111 1111 1111 1111" }, profile, outDir: dir, baseName: "application" });
  assert.equal(path.basename(r.path), "application (draft).pdf");
  assert.deepEqual(r.filled.map((f) => f.name).sort(), ["Address", "Agree", "Full Name", "Reason"]);
  assert.deepEqual(r.empty, ["Card Number"]);
  const back = await listFields(fs.readFileSync(r.path));
  assert.equal(back.find((f) => f.name === "Full Name")?.value, "Sam Example");
  assert.equal(back.find((f) => f.name === "Agree")?.value, "yes");
  const l = await draftLetter({ profile, to: "Example Water Co\n2 Example Road", subject: "Moving out", body: "Please close my account on December 31, 2026.", date: new Date(2026, 10, 22), outDir: dir, title: "Letter to Example Water" });
  assert.match(l.text, /^Sam Example\n1 Example Street\n\nNovember 22, 2026\n\nExample Water Co/);
  assert.match(l.text, /Sincerely,\n\nSam Example\n$/);
  assert.ok(fs.readFileSync(l.pdfPath).subarray(0, 4).toString() === "%PDF");
});

test("hooks: ingestTransactionText queues until the ledger runs; briefingSection", async () => {
  setActiveMoney(null);
  const early = await ingestTransactionText({ source: "email", text: "Your Example Pizza order: total $18.40 charged to card ending 1111", receivedAt: NOW });
  assert.equal(early.status, "ignored");
  assert.equal(await briefingSection(), null);
  const { svc } = harness();
  setActiveMoney(svc);
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(svc.transactions().length, 1);
  svc.addBill({ name: "Example Internet", amount: 60, cadence: "monthly", day: 24, category: "Utilities" });
  const late = await ingestTransactionText({ source: "sms", text: "$300.00 purchase at Example Jewelers, card ending 1111", receivedAt: NOW });
  assert.equal(late.status, "added");
  const b = await briefingSection();
  assert.ok(b);
  assert.equal(b.id, "money");
  assert.ok(b.lines.some((l) => /Example Internet, \$60\.00, due Tuesday/.test(l)), JSON.stringify(b.lines));
  setActiveMoney(null);
});

test("phone items: only money alerts, never codes", () => {
  assert.equal(phoneMoneyText({ key: "k", pkg: "com.example.bank", app: "Example Bank", title: "Card used", text: "$12.00 purchase at Example Cafe", postedAt: NOW }, NOW)?.sender, "com.example.bank");
  assert.equal(phoneMoneyText({ key: "k", pkg: "com.example.bank", app: "Example Bank", title: "Sign in", text: "Your code is 123456 for $0 card", postedAt: NOW }, NOW), null);
  assert.equal(phoneMoneyText({ key: "k", pkg: "com.example.chat", app: "Chat", title: "Sam", text: "see you at 5", postedAt: NOW }, NOW), null);
});

test("an entry told in chat lands where the spending questions look (live: 'food' for a lunch was stored as 'Food' and never counted)", async () => {
  const { svc, db } = harness();
  const tools = new Map(moneyTools(svc, db).map((t) => [t.name, t]));
  const said = "I spent $12 on lunch today";
  const add = (await tools.get("money_record")!.run({ action: "add", amount: 12, category: "food", kind: "purchase" }, { ...ctx(), userText: said } as ToolContext)) as ToolResult;
  assert.match(add.text, /^Added: \$12\.00 in Dining/);
  const id = add.text.match(/\[(tx_\w+)\]/)![1]!;
  const spent = (await tools.get("money_spending")!.run({ category: "food" }, ctx())) as ToolResult | string;
  assert.match(typeof spent === "string" ? spent : spent.text, /\$12\.00/);
  // No category given: the user's words settle it; a category of their own is kept.
  assert.equal(svc.addManual({ amount: 4, merchant: "", hint: "a coffee this morning" }).category, "Dining");
  assert.equal(svc.addManual({ amount: 9, merchant: "", category: "pets" }).category, "Pets");
  assert.equal(svc.addManual({ amount: 30, merchant: "", category: "gas", hint: "filled up the car" }).category, "Fuel");
  // "Delete tx_…": a search by id finds it.
  const found = (await tools.get("money_transactions")!.run({ query: id }, ctx())) as ToolResult | string;
  assert.match(typeof found === "string" ? found : found.text, new RegExp(id));
});

// ───────────── budgets ─────────────

test("budgets: set, change, list and remove; 'food' counts Groceries + Dining; refunds subtract", async () => {
  const { svc, db } = harness();
  svc.addManual({ amount: 120, merchant: "Example Bistro", category: "Dining", at: L(2026, 11, 3) });
  svc.addManual({ amount: 80, merchant: "Example Grocer", category: "Groceries", at: L(2026, 11, 4) });
  svc.addManual({ amount: 30, merchant: "Example Bistro", category: "Dining", kind: "refund", at: L(2026, 11, 5) });
  svc.addManual({ amount: 500, merchant: "Example Bistro", category: "Dining", at: L(2026, 10, 20) }); // last month
  svc.addManual({ amount: 900, merchant: "Payroll", kind: "income", at: L(2026, 11, 6) });
  const dining = svc.setBudget("eating out", 300);
  assert.equal(dining.name, "Dining");
  assert.deepEqual(dining.categories, ["Dining"]);
  assert.equal(dining.spent, 90, "the refund subtracts; last month and income don't count");
  const food = svc.setBudget("food", 400);
  assert.equal(food.name, "Food");
  assert.deepEqual(food.categories, ["Groceries", "Dining"]);
  assert.equal(food.spent, 170);
  assert.equal(svc.setBudget("pets", 50).name, "Pets", "a category of the user's own");
  assert.throws(() => svc.setBudget("income", 100), /aren't spending/);
  assert.throws(() => svc.setBudget("dining", 0), /how much/);
  // Setting it again changes it (by the same name, whatever word was used).
  assert.equal(svc.setBudget("Dining", 250).limit, 250);
  assert.deepEqual(
    svc.budgets().map((b) => [b.name, b.limit]),
    [
      ["Dining", 250],
      ["Food", 400],
      ["Pets", 50],
    ],
  );
  assert.equal(svc.budgets("2026-10").find((b) => b.name === "Dining")!.spent, 500, "another month");
  // Through the tool.
  const t = new Map(moneyTools(svc, db).map((x) => [x.name, x]));
  const run = async (a: Record<string, unknown>) => {
    const r = (await t.get("money_budgets")!.run(a, ctx())) as ToolResult | string;
    return typeof r === "string" ? r : r.text;
  };
  assert.match(await run({ action: "set", category: "groceries", amount: 200 }), /^Budget set: Groceries, \$200\.00 a month\. Spent so far this month: \$80\.00 \(40%\), \$120\.00 left\./);
  assert.match(await run({ action: "set", category: "food", amount: 150 }), /Food \(Groceries \+ Dining\), \$150\.00 a month.*\$20\.00 over/);
  const list = await run({});
  assert.match(list, /- Dining: \$90 of \$250 this month \(36%\)\. \$160 left\./);
  assert.match(list, /- Food: \$170 of \$150 this month \(113%, over\)\. \$20 over\. Counts Groceries \+ Dining\./);
  assert.match(await run({ action: "remove", category: "eating out" }), /Stopped the Dining budget/);
  await assert.rejects(async () => t.get("money_budgets")!.run({ action: "remove", category: "travel" }, ctx()), /No budget for "travel"/);
  assert.deepEqual(
    svc.budgets().map((b) => b.name),
    ["Food", "Groceries", "Pets"],
  );
  // Risks and the dispatcher.
  assert.equal(t.get("money_budgets")!.risk, "safe");
  assert.equal(t.get("money_budgets")!.check!({ action: "list" }, ctx()), undefined);
  assert.equal((t.get("money_budgets")!.check!({ action: "set" }, ctx()) as { risk: string }).risk, "risky");
  assert.equal((t.get("money_budgets")!.check!({ action: "remove" }, ctx()) as { risk: string }).risk, "risky");
  assert.deepEqual(t.get("money")!.route!({ tool: "budget", args: { action: "list" } }), { name: "money_budgets", args: { action: "list" } });
});

test("budget notices: once at 80% and once at 100% per category and month, after 9, kept across a restart", () => {
  const { svc, db, setNow } = harness();
  setNow(L(2026, 11, 2, 10));
  svc.setBudget("dining", 300);
  const budgetNotices = (s: MoneyService, at: number) => s.due(at).filter((n) => n.key.startsWith("money:budget:"));
  const give = (s: MoneyService, at: number) => {
    const n = budgetNotices(s, at);
    for (const x of n) s.markTold(x.key, at);
    return n;
  };
  svc.addManual({ amount: 200, merchant: "Example Bistro", category: "Dining", at: L(2026, 11, 3) });
  setNow(L(2026, 11, 3, 10));
  assert.deepEqual(give(svc, L(2026, 11, 3, 10)), [], "67%: nothing");
  svc.addManual({ amount: 45, merchant: "Example Taco", category: "Dining", at: L(2026, 11, 4, 7) });
  setNow(L(2026, 11, 4, 7, 30));
  assert.deepEqual(budgetNotices(svc, L(2026, 11, 4, 7, 30)), [], "not before 9");
  setNow(L(2026, 11, 4, 9, 5));
  const at80 = give(svc, L(2026, 11, 4, 9, 5));
  assert.equal(at80.length, 1);
  assert.equal(at80[0]!.key, "money:budget:dining:2026-11:80");
  assert.equal(at80[0]!.body, "You've spent $245 of your $300 Dining budget this month (82%).");
  assert.equal(at80[0]!.source, "money");
  assert.equal(at80[0]!.importance, 3);
  assert.equal(at80[0]!.expiresAt, L(2026, 12, 1, 0), "gone when the month is");
  svc.addManual({ amount: 20, merchant: "Example Cafe", category: "Dining", at: L(2026, 11, 5) });
  setNow(L(2026, 11, 5, 10));
  assert.deepEqual(give(svc, L(2026, 11, 5, 10)), [], "the 80% one isn't repeated");
  // A restart: the told keys are in the database.
  let t2 = L(2026, 11, 6, 10);
  const again = new MoneyService({ db, log: createLogger("t"), now: () => t2 });
  assert.deepEqual(give(again, t2), []);
  again.addManual({ amount: 60, merchant: "Example Bistro", category: "Dining", at: L(2026, 11, 6, 9) });
  const at100 = give(again, t2);
  assert.deepEqual(
    at100.map((n) => [n.key, n.title, n.importance]),
    [["money:budget:dining:2026-11:100", "Over budget", 4]],
  );
  assert.equal(at100[0]!.body, "You're over your Dining budget: $325 of $300 this month.");
  t2 = L(2026, 11, 20, 10);
  assert.deepEqual(give(again, t2), [], "once a month");
  // Raising the limit doesn't bring back a notice already given this month.
  again.setBudget("dining", 400);
  t2 = L(2026, 11, 21, 10);
  assert.deepEqual(give(again, t2), []);
  // December starts over.
  const dec = new MoneyService({ db, log: createLogger("t"), now: () => L(2026, 12, 10, 10) });
  dec.addManual({ amount: 330, merchant: "Example Bistro", category: "Dining", at: L(2026, 12, 9) });
  assert.deepEqual(
    give(dec, L(2026, 12, 10, 10)).map((n) => n.key),
    ["money:budget:dining:2026-12:80"],
  );
});

test("budget notices: a jump past 100% gives only that one; a budget set past a threshold says so in the reply, not a notice", () => {
  const { svc, setNow } = harness();
  const keys = (at: number) => svc
    .due(at)
    .filter((x) => x.key.startsWith("money:budget:"))
    .map((x) => x.key);
  setNow(L(2026, 11, 10, 10));
  svc.setBudget("groceries", 100);
  svc.addManual({ amount: 130, merchant: "Example Grocer", category: "Groceries", at: L(2026, 11, 10, 9) });
  assert.deepEqual(keys(L(2026, 11, 10, 10)), ["money:budget:groceries:2026-11:100"]);
  svc.markTold("money:budget:groceries:2026-11:100", L(2026, 11, 10, 10));
  setNow(L(2026, 11, 11, 10));
  svc.setBudget("groceries", 150); // now 87%: the 80% one went with the 100% one
  assert.deepEqual(keys(L(2026, 11, 11, 10)), []);
  // Set at 90% already: no notice a minute later; crossing 100% later still tells.
  svc.addManual({ amount: 45, merchant: "Example Fuel", category: "Fuel", at: L(2026, 11, 10, 9) });
  svc.setBudget("fuel", 50);
  assert.deepEqual(keys(L(2026, 11, 11, 10, 1)), []);
  svc.addManual({ amount: 10, merchant: "Example Fuel", category: "Fuel", at: L(2026, 11, 11, 9) });
  assert.deepEqual(keys(L(2026, 11, 11, 10, 2)), ["money:budget:fuel:2026-11:100"]);
});

test("briefing: budgets at 75% or more, fullest first, at most three; over budget ranks the section up", async () => {
  const { svc } = harness();
  const set: [string, number, number][] = [
    ["Dining", 300, 240],
    ["Groceries", 400, 100],
    ["Fuel", 100, 130],
    ["Shopping", 200, 150],
    ["Health", 100, 95],
  ];
  for (const [cat, limit, spent] of set) {
    svc.setBudget(cat, limit);
    svc.addManual({ amount: spent, merchant: "", category: cat, at: L(2026, 11, 5) });
  }
  setActiveMoney(svc);
  try {
    const b = await briefingSection();
    assert.ok(b);
    assert.deepEqual(b.lines, ["Fuel: $130 of $100 this month (130%, over).", "Health: $95 of $100 this month (95%).", "Dining: $240 of $300 this month (80%)."]);
    assert.equal(b.priority, 70);
    svc.removeBudget("fuel");
    const c = await briefingSection();
    assert.equal(c!.priority, 40);
    assert.deepEqual(c!.lines, ["Health: $95 of $100 this month (95%).", "Dining: $240 of $300 this month (80%).", "Shopping: $150 of $200 this month (75%)."]);
  } finally {
    setActiveMoney(null);
  }
});

// ───────────── statements as banks export them (a real-core run, 2026-12-15) ─────────────

test("statements: a card paid from checking isn't spending; a card's Return and credits are refunds, its Fee a fee", () => {
  const checking =
    "Details,Posting Date,Description,Amount,Type,Balance,Check or Slip #,\n" +
    "DEBIT,11/26/2026,EXAMPLE BANK CREDIT CRD AUTOPAY PPD ID: 0000000001,-820.00,ACH_DEBIT,100.00,,\n" +
    "DEBIT,11/18/2026,CAPITAL ONE DES:CRCARDPMT ID:XXXXX0000 INDN:SAMPLE USER,-410.55,ACH_DEBIT,920.00,,\n" +
    "DEBIT,11/17/2026,AMEX EPAYMENT ACH PMT,-99.00,ACH_DEBIT,1330.55,,\n" +
    "DEBIT,11/16/2026,EXAMPLE POWER AUTOPAY,-60.00,ACH_DEBIT,1429.55,,\n" +
    "DEBIT,11/15/2026,EXAMPLE AUTO LOAN PMT,-300.00,ACH_DEBIT,1489.55,,\n" +
    "DEBIT,11/14/2026,EXAMPLE DELI,-12.79,DEBIT_CARD,1789.55,,\n";
  const c = parseCsvStatement(checking);
  assert.ok("rows" in c);
  assert.deepEqual(c.rows.map((r) => [r.kind, r.amount]), [["payment", 820], ["payment", 410.55], ["payment", 99], ["purchase", 60], ["purchase", 300], ["purchase", 12.79]]);
  const card = "Transaction Date,Post Date,Description,Category,Type,Amount,Memo\n" + "10/12/2026,10/13/2026,EXAMPLE OUTFITTERS,Shopping,Return,24.15,\n" + "10/10/2026,10/11/2026,EXAMPLE OUTFITTERS,Shopping,Sale,-80.00,\n" + "10/20/2026,10/20/2026,FOREIGN TRANSACTION FEE,Fees & Adjustments,Fee,-2.85,\n" + "10/21/2026,10/21/2026,Payment Thank You-Mobile,,Payment,500.00,\n";
  const k = parseCsvStatement(card);
  assert.ok("rows" in k);
  assert.deepEqual(k.rows.map((r) => [r.kind, r.amount]), [["refund", -24.15], ["purchase", 80], ["fee", 2.85], ["payment", 500]]);
  const capOne = "Transaction Date,Posted Date,Card No.,Description,Category,Debit,Credit\n" + "2026-10-18,2026-10-18,0000,EXAMPLE CARD MOBILE PYMT,Payment/Credit,,410.55\n" + "2026-11-09,2026-11-09,0000,EXAMPLE BOOKS,Merchandise,,45.00\n" + "2026-11-05,2026-11-05,0000,EXAMPLE BOOKS,Merchandise,60.00,\n";
  const o = parseCsvStatement(capOne);
  assert.ok("rows" in o);
  assert.deepEqual(o.rows.map((r) => [r.kind, r.amount]), [["payment", 410.55], ["refund", -45], ["purchase", 60]]);
  const qfx = `OFXHEADER:100\n<OFX><CREDITCARDMSGSRSV1><CCSTMTTRNRS><CCSTMTRS><CURDEF>USD<CCACCTFROM><ACCTID>0000</CCACCTFROM><BANKTRANLIST>\n<STMTTRN><TRNTYPE>CREDIT<DTPOSTED>20261109<TRNAMT>45.00<FITID>1<NAME>EXAMPLE BOOKS</STMTTRN>\n<STMTTRN><TRNTYPE>DEBIT<DTPOSTED>20261105<TRNAMT>-60.00<FITID>2<NAME>EXAMPLE BOOKS</STMTTRN>\n</BANKTRANLIST></CCSTMTRS></CCSTMTTRNRS></CREDITCARDMSGSRSV1></OFX>`;
  const q = parseOfx(qfx);
  assert.ok("rows" in q);
  assert.deepEqual(q.rows.map((r) => [r.kind, r.amount]), [["refund", -45], ["purchase", 60]]);
  // A checking account's money in from a shop name stays income (it may be a person's or an employer's).
  const bank = parseOfx(`OFXHEADER:100\n<OFX><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>1<ACCTID>2</BANKACCTFROM><BANKTRANLIST>\n<STMTTRN><DTPOSTED>20261109<TRNAMT>45.00<FITID>1<NAME>EXAMPLE BOOKS</STMTTRN>\n</BANKTRANLIST></STMTRS></OFX>`);
  assert.ok("rows" in bank);
  assert.equal(bank.rows[0].kind, "income");

  // In the ledger: November's spending is the books and the deli, less the refund; no card payment counted twice.
  const { svc } = harness();
  svc.importStatement("checking.csv", checking);
  svc.importStatement("capone.csv", capOne);
  const [from, to] = svc.monthRange("2026-11");
  assert.equal(svc.spending(from, to).total, 60 + 300 + 12.79 + 60 - 45);
});

test("statements: spending in another currency isn't added into the home currency's total", async () => {
  const { svc, db } = harness();
  svc.importStatement("usd.csv", "Date,Description,Amount\n11/10/2026,EXAMPLE DELI,-20.00\n11/11/2026,EXAMPLE BOOKS,-30.00\n");
  svc.importStatement("eur.csv", "Date,Description,Amount,Currency\n11/12/2026,EXAMPLE BAKERY PARIS,-100.00,EUR\n");
  const [from, to] = svc.monthRange("2026-11");
  const s = svc.spending(from, to);
  assert.equal(s.total, 50);
  assert.equal(s.currency, "USD");
  assert.deepEqual(s.others, [{ currency: "EUR", amount: 100 }]);
  assert.equal(svc.summary("2026-11").total, 50);
  const tool = moneyTools(svc, db).find((t) => t.name === "money_spending")!;
  const out = (await tool.run({ period: "November 2026" } as never, ctx())) as string | ToolResult;
  const text = typeof out === "string" ? out : out.text;
  assert.match(text, /\$50\.00/);
  assert.match(text, /€100\.00|EUR/);
  assert.doesNotMatch(text, /\$150/);
  // A month with nothing at home: the foreign sum itself, not "$0.00 … By category: .".
  svc.importStatement("eur2.csv", "Date,Description,Amount,Currency\n09/12/2026,EXAMPLE BAKERY PARIS,-12.00,EUR\n");
  const sep = (await tool.run({ period: "September 2026" } as never, ctx())) as string | ToolResult;
  assert.match(typeof sep === "string" ? sep : sep.text, /^Spent €12\.00 .*\(1 transaction\), nothing in USD\.$/);
});

test("statements: a card's fee or interest named after its issuer is a fee or spending, never a card payment", () => {
  const card = "Transaction Date,Description,Type,Amount\n11/10/2026,EXAMPLE DELI,Sale,-20.00\n11/11/2026,DISCOVER LATE PAYMENT FEE,Fee,-39.00\n";
  const bank = "Date,Description,Amount\n11/11/2026,AMEX LATE PAYMENT FEE,-39.00\n11/12/2026,EXAMPLE DELI,-5.00\n";
  for (const csv of [card, bank]) {
    const r = parseCsvStatement(csv);
    assert.ok("rows" in r);
    assert.notEqual(r.rows.find((x) => x.amount === 39)!.kind, "payment");
  }
});

test("statements: a UTF-16 export read as UTF-8 (what the desktop's File.text() does with it) still imports", () => {
  const csv = "Date\tDescription\tAmount\r\n11/10/2026\tEXAMPLE DELI\t-20.00\r\n11/11/2026\tEXAMPLE CAFÉ\t-7.50\r\n";
  const le = Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(csv, "utf16le")]);
  const be = Buffer.from(le);
  be.swap16();
  for (const bytes of [le, be]) {
    const asDesktop = new TextDecoder("utf-8").decode(bytes);
    const { svc } = harness();
    const r = svc.importStatement("export.txt", asDesktop);
    assert.deepEqual([r.added, r.errors], [2, 0]);
    assert.deepEqual(svc.transactions().map((t) => t.amount).sort(), [20, 7.5].sort());
  }
});

test("a big statement reads each merchant's history once, in one transaction, and flags as before", () => {
  const { svc, db } = harness();
  const shops = ["EXAMPLE DELI", "EXAMPLE FUEL", "EXAMPLE BOOKS", "EXAMPLE GROCER"];
  const lines = ["Date,Description,Amount"];
  for (let i = 0; i < 2000; i++) lines.push(`${String(1 + (i % 12)).padStart(2, "0")}/${String(1 + (i % 28)).padStart(2, "0")}/2025,${shops[i % 4]},-${(5 + ((i * 7) % 40)).toFixed(2)}`);
  // One charge far above the usual at a shop seen often before it: flagged however the history is read.
  lines.push("12/30/2025,EXAMPLE DELI,-900.00");
  const reads: string[] = [];
  const begins: string[] = [];
  const all = db.all.bind(db);
  db.all = ((q: string, ...p: never[]) => {
    if (/FROM money_tx WHERE mkey = \?/.test(q)) reads.push(q);
    return all(q, ...p);
  }) as typeof db.all;
  const exec = (db as unknown as { sql: { exec: (s: string) => void } }).sql;
  const ex = exec.exec.bind(exec);
  exec.exec = (s: string) => {
    if (/^(BEGIN|COMMIT)/.test(s)) begins.push(s);
    return ex(s);
  };
  const r = svc.importStatement("big.csv", lines.join("\n"));
  assert.equal(r.added, 2001);
  assert.ok(reads.length <= shops.length, `the merchants' history was read ${reads.length} times`);
  assert.ok(begins.length <= 4, `${begins.length} transactions`);
  assert.ok(db.get("SELECT 1 FROM money_flags WHERE kind = 'above_usual' AND text LIKE '$900.00%'"));
});
