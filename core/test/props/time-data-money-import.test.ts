/**
 * Properties of statement imports (synthetic files: made-up merchants and amounts): a statement imported again adds
 * nothing and changes nothing, whatever was imported before it, and the answer to "spent or received?" decides only
 * the rows the file doesn't explain.
 */
process.env.TZ = "America/New_York";
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { Db } from "../../src/db.ts";
import { MoneyService } from "../../src/money/service.ts";
import fs from "node:fs";
import path from "node:path";
import { parseCsvStatement, parseStatement } from "../../src/money/statements.ts";
import { createLogger } from "../../src/util/log.ts";
import { tempDir } from "../tmp-dirs.ts";

const NOW = new Date(2026, 11, 1, 10).getTime();
const MERCHANTS = ["EXAMPLE COFFEE", "EXAMPLE DELI", "EXAMPLE FUEL", "EXAMPLE PAYROLL", "REFUND EXAMPLE SHOP", "EXAMPLE BOOKS"];
const AMOUNTS = ["4.50", "12.00", "1.00", "43.17", "2200.00", "9.00"];

interface Row {
  day: number;
  merchant: string;
  amount: string;
  neg: boolean;
  pending: boolean;
  currency: string;
  type: string;
  fitid: string;
}
const rowArb: fc.Arbitrary<Row> = fc.record({
  day: fc.integer({ min: 1, max: 12 }),
  merchant: fc.constantFrom(...MERCHANTS),
  amount: fc.constantFrom(...AMOUNTS),
  neg: fc.boolean(),
  pending: fc.boolean(),
  currency: fc.constantFrom("USD", "EUR"),
  type: fc.constantFrom("", "", "Sale", "Credit", "Payment"),
  fitid: fc.constantFrom("1", "2", "3", "0", ""),
});
interface File {
  kind: "csv" | "ofx";
  rows: Row[];
  status: boolean;
  currency: boolean;
  type: boolean;
  account: string;
  answer: "out" | "in";
}
const fileArb: fc.Arbitrary<File> = fc.record({
  kind: fc.constantFrom("csv", "csv", "ofx"),
  rows: fc.array(rowArb, { minLength: 1, maxLength: 8 }),
  status: fc.boolean(),
  currency: fc.boolean(),
  type: fc.boolean(),
  account: fc.constantFrom("", "000111222", "000333444"),
  answer: fc.constantFrom("out", "in"),
});

function text(f: File): string {
  if (f.kind === "ofx") {
    const body = f.rows.map((r) => `<STMTTRN><TRNTYPE>OTHER<DTPOSTED>202611${String(r.day).padStart(2, "0")}<TRNAMT>${r.neg ? "-" : ""}${r.amount}${r.fitid ? `<FITID>${r.fitid}` : ""}<NAME>${r.merchant}\n`).join("");
    const acct = f.account ? `<BANKACCTFROM><BANKID>BANK1<ACCTID>${f.account}</BANKACCTFROM>` : "";
    return `OFXHEADER:100\n<OFX><STMTRS><CURDEF>${f.currency ? "EUR" : "USD"}${acct}<BANKTRANLIST>\n${body}</BANKTRANLIST></STMTRS></OFX>`;
  }
  const head = ["Date", "Description", "Amount", ...(f.status ? ["Status"] : []), ...(f.currency ? ["Currency"] : []), ...(f.type ? ["Type"] : []), ...(f.account ? ["Account Number"] : [])];
  const lines = f.rows.map((r) =>
    [`11/${String(r.day).padStart(2, "0")}/2026`, r.merchant, `${r.neg ? "-" : ""}${r.amount}`, ...(f.status ? [r.pending ? "Pending" : "Posted"] : []), ...(f.currency ? [r.currency] : []), ...(f.type ? [r.type] : []), ...(f.account ? [f.account] : [])].join(","),
  );
  return `${head.join(",")}\n${lines.join("\n")}\n`;
}

const ledger = (svc: MoneyService) =>
  svc
    .transactions({ limit: 1000 })
    .map((t) => `${t.id} ${t.at} ${t.amount} ${t.currency} ${t.kind} ${t.status}`)
    .sort();

test("a statement imported again adds nothing and changes no amount, direction, currency or status, whatever came before", () => {
  const dir = tempDir("jarvis-money-props-");
  fc.assert(
    fc.property(fc.array(fileArb, { minLength: 0, maxLength: 3 }), fileArb, (before, file) => {
      const svc = new MoneyService({ db: new Db(":memory:"), log: createLogger("t"), now: () => NOW, documentsDir: dir });
      const load = (f: File, name: string) => {
        const t = text(f);
        const r = svc.importStatement(name, t);
        return r.needsSign ? svc.importStatement(name, t, undefined, f.answer) : r;
      };
      before.forEach((f, i) => load(f, `before${i}.${f.kind}`));
      load(file, `file.${file.kind}`);
      const after = ledger(svc);
      const again = load(file, `file.${file.kind}`);
      assert.equal(again.added, 0, "added on the second import");
      assert.deepEqual(ledger(svc), after);
    }),
    { numRuns: 400 },
  );
});

test("the answer only turns the rows the file doesn't explain; a file that explains every row never asks", () => {
  fc.assert(
    fc.property(fileArb, (f) => {
      if (f.kind !== "csv") return;
      const t = text(f);
      const asked = parseCsvStatement(t);
      const out = parseCsvStatement(t, undefined, "out");
      const into = parseCsvStatement(t, undefined, "in");
      assert.ok("rows" in out && "rows" in into);
      if ("rows" in asked) {
        // It didn't ask: the answer changes nothing.
        assert.deepEqual(out.rows.map((r) => r.amount), asked.rows.map((r) => r.amount));
        assert.deepEqual(into.rows.map((r) => r.amount), asked.rows.map((r) => r.amount));
      } else {
        assert.ok("needsSign" in asked);
        // Same rows either way, each the same size; a row turns round only between the two answers.
        assert.equal(out.rows.length, into.rows.length);
        out.rows.forEach((r, i) => assert.equal(Math.abs(r.amount), Math.abs(into.rows[i].amount)));
        assert.ok(out.rows.some((r, i) => r.amount !== into.rows[i].amount), "an answer that changes nothing shouldn't have been asked for");
      }
    }),
    { numRuns: 600 },
  );
});

// One account's real charges, [day in November, merchant, dollars out (negative = money in)], seen through any mix of
// files, alerts, receipts and the owner's own entries, edits and deletes.
const CHARGES: [number, string, number][] = [
  [3, "EXAMPLE COFFEE", 4.5],
  [3, "EXAMPLE COFFEE", 4.5],
  [4, "EXAMPLE COFFEE", 4.5],
  [5, "EXAMPLE FUEL", 45.17],
  [6, "EXAMPLE GRILL", 40],
  [7, "EXAMPLE SHOP", -19.99],
  [8, "EXAMPLE PAYROLL", -2200],
  [9, "EXAMPLE STREAMING", 9.99],
  [10, "EXAMPLE SHOP", 19.99],
];
type Layout = "typed" | "asked" | "ofx" | "askedcard";
type Op =
  | { t: "import"; rows: number[]; layout: Layout; name: string; answer: "out" | "in"; pending: number[] }
  | { t: "alert"; i: number; tip: boolean; posted: boolean }
  | { t: "manual"; i: number }
  | { t: "receipt"; i: number }
  | { t: "edit"; k: number }
  | { t: "delete"; k: number };
const idx = CHARGES.map((_, i) => i);
const opArb: fc.Arbitrary<Op> = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.record({
      t: fc.constant("import" as const),
      rows: fc.subarray(idx, { minLength: 1 }),
      layout: fc.constantFrom<Layout>("typed", "asked", "ofx", "askedcard"),
      // "transactions (1).csv" is the same file to the ledger as "transactions.csv" (a second download).
      name: fc.constantFrom("transactions.csv", "transactions (1).csv", "oct.csv", "nov.csv"),
      answer: fc.constantFrom("out" as const, "in" as const),
      pending: fc.subarray(idx),
    }),
  },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("alert" as const), i: fc.nat(CHARGES.length - 1), tip: fc.boolean(), posted: fc.boolean() }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("manual" as const), i: fc.nat(CHARGES.length - 1) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("receipt" as const), i: fc.nat(CHARGES.length - 1) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("edit" as const), k: fc.nat(40) }) },
  { weight: 1, arbitrary: fc.record({ t: fc.constant("delete" as const), k: fc.nat(40) }) },
);

const mdy = (d: number) => `11/${String(d).padStart(2, "0")}/2026`;
function statementFile(op: Extract<Op, { t: "import" }>): { name: string; text: string } {
  if (op.layout === "ofx") {
    const body = op.rows.map((i) => `<STMTTRN><TRNTYPE>OTHER<DTPOSTED>202611${String(CHARGES[i][0]).padStart(2, "0")}<TRNAMT>${(-CHARGES[i][2]).toFixed(2)}<FITID>F${i}<NAME>${CHARGES[i][1]}\n`).join("");
    return { name: op.name.replace(/\.csv$/, ".ofx"), text: `OFXHEADER:100\n<OFX><STMTRS><CURDEF>USD<BANKACCTFROM><BANKID>B1<ACCTID>000111222</BANKACCTFROM><BANKTRANLIST>\n${body}</BANKTRANLIST></STMTRS></OFX>` };
  }
  if (op.layout === "typed") {
    const st = (i: number) => (op.pending.includes(i) ? "Pending" : "Posted");
    return { name: op.name, text: `Date,Description,Amount,Type,Status\n${op.rows.map((i) => `${mdy(CHARGES[i][0])},${CHARGES[i][1]},${(-CHARGES[i][2]).toFixed(2)},${CHARGES[i][2] > 0 ? "Debit" : "Credit"},${st(i)}`).join("\n")}\n` };
  }
  // A bank's sign (negative = out) or a card's (positive = out), nothing saying which: the owner is asked.
  const sign = op.layout === "askedcard" ? 1 : -1;
  return { name: op.name, text: `Date,Description,Amount\n${op.rows.map((i) => `${mdy(CHARGES[i][0])},${CHARGES[i][1]},${(sign * CHARGES[i][2]).toFixed(2)}`).join("\n")}\n` };
}

type TxSnap = { id: string; cents: number; kind: string; source: string; seen_json: string; status: string };
const snapshot = (db: Db): TxSnap[] => db.all<TxSnap>("SELECT id, cents, kind, source, seen_json, status FROM money_tx");

/**
 * `correct`: the owner answers "spent or received?" rightly every time; else any way, file by file.
 * Always: an import never deletes or turns round a row the owner added, one an alert or a receipt brought, or one a
 * file said the direction of (and that row's amount changes only when a pending charge posts).
 * With right answers also: a row the owner edited is never deleted or turned round, and a row the owner deleted never
 * comes back the other way round.
 */
function deletionSafety(correct: boolean, runs: number): void {
  const dir = tempDir("jarvis-money-safety-");
  fc.assert(
    fc.property(fc.array(opArb, { minLength: 1, maxLength: 12 }), (ops) => {
      const db = new Db(":memory:");
      const svc = new MoneyService({ db, log: createLogger("t"), now: () => NOW, documentsDir: fs.mkdtempSync(path.join(dir, "r")) });
      const edited = new Set<string>();
      const deleted = new Map<string, number>(); // a statement row's ref → the sign its transaction had when deleted
      const stated = new Set<string>(); // transactions a file said the direction of
      const why = JSON.stringify(ops);
      for (const op of ops) {
        const before = snapshot(db);
        if (op.t === "import") {
          const f = statementFile(op);
          const answer = correct ? (op.layout === "askedcard" ? "out" : "in") : op.answer;
          let r = svc.importStatement(f.name, f.text);
          if (r.needsSign) r = svc.importStatement(f.name, f.text, undefined, answer);
          const after = new Map(snapshot(db).map((x) => [x.id, x]));
          for (const b of before) {
            const alerted = (JSON.parse(b.seen_json) as string[]).some((s) => !s.startsWith("statement|"));
            if (!(b.source === "manual" || alerted || stated.has(b.id) || (correct && edited.has(b.id)))) continue;
            const a = after.get(b.id);
            const what = `${b.source} row ${b.cents}${edited.has(b.id) ? " (edited)" : ""}${stated.has(b.id) ? " (stated)" : ""}`;
            assert.ok(a, `${what} deleted by importing ${f.name}: ${why}`);
            assert.equal(Math.sign(a.cents), Math.sign(b.cents), `${what} turned round by ${f.name}: ${why}`);
            assert.equal(a.kind, b.kind, `kind of ${what} changed by ${f.name}: ${why}`);
            if (stated.has(b.id) && a.cents !== b.cents) assert.ok(b.status === "pending" && a.status === "posted", `${what} became ${a.cents} (${b.status} → ${a.status}): ${why}`);
          }
          const parsed = parseStatement(f.name, f.text, undefined, answer);
          assert.ok("rows" in parsed);
          for (const row of parsed.rows) {
            const txOf = (ref: string) => db.get<{ id: string; cents: number }>("SELECT t.id, t.cents FROM money_refs r JOIN money_tx t ON t.id = r.tx_id WHERE r.ref = ?", ref);
            for (const ref of [row.ref, ...(row.flipped ?? [])]) {
              const t = txOf(ref);
              if (correct && t && deleted.has(ref)) assert.equal(Math.sign(t.cents), deleted.get(ref), `a deleted row came back as ${t.cents}: ${why}`);
            }
            const tx = txOf(row.ref);
            if (!row.asked && tx) stated.add(tx.id);
          }
        } else if (op.t === "alert") {
          const [d, m, dollars] = CHARGES[op.i];
          const amt = op.tip ? Math.round(Math.abs(dollars) * 118) / 100 : Math.abs(dollars);
          const text =
            dollars < 0
              ? `Refund of $${amt.toFixed(2)} from ${m} posted to your card ending 4321`
              : op.posted
                ? `Transaction alert: you made a purchase of $${amt.toFixed(2)} at ${m} with your card ending in 4321.`
                : `Example Bank: $${Math.abs(dollars).toFixed(2)} purchase at ${m} on card ending 4321. Pending.`;
          void svc.ingest({ source: op.posted || dollars < 0 ? "email" : "sms", text, receivedAt: new Date(2026, 10, d, 9).getTime(), sender: "alerts@bank.example.com" });
        } else if (op.t === "receipt") {
          const [d, m, dollars] = CHARGES[op.i];
          if (dollars > 0) svc.saveReceipt({ data: Buffer.from("x"), name: "r.jpg", merchant: m, total: dollars, at: new Date(2026, 10, d, 12).getTime() });
        } else if (op.t === "manual") {
          const [d, m, dollars] = CHARGES[op.i];
          svc.addManual({ amount: Math.abs(dollars), merchant: m, at: new Date(2026, 10, d, 13).getTime(), kind: dollars < 0 ? "refund" : "purchase" });
        } else if (before.length) {
          const id = before.sort((a, b) => a.id.localeCompare(b.id))[op.k % before.length].id;
          if (op.t === "edit") {
            svc.updateTx(id, { note: "mine" });
            edited.add(id);
          } else {
            const sign = Math.sign(before.find((x) => x.id === id)!.cents);
            for (const { ref } of db.all<{ ref: string }>("SELECT ref FROM money_refs WHERE tx_id = ?", id)) deleted.set(ref, sign);
            stated.delete(id);
            svc.updateTx(id, { delete: true });
          }
        }
      }
    }),
    { numRuns: runs },
  );
}

test("whatever the answers, an import never deletes or turns round an alert's, a receipt's, the owner's or a file-stated row", () => {
  deletionSafety(false, 300);
});

test("with right answers, an import never deletes or turns round an edited row, and a deleted row never comes back the other way", () => {
  deletionSafety(true, 300);
});
