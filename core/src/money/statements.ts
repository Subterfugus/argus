/**
 * Bank and card statement files: CSV (the common export layouts, or a column mapping the user gives) and
 * OFX/QFX (SGML or XML). Pure: text in, rows out. Statement text is outside text; nothing here runs it.
 *
 * Which way the money went is never guessed from how many amounts are positive: it comes from debit/credit
 * columns, a debit/credit type, a card issuer's own "payment, thank you" row, or the user (`positive`). A file
 * that has none of those and has positive amounts comes back as `needsSign`.
 */
import crypto from "node:crypto";
import { cleanMerchant, kindOf, maskDigits } from "./parse.ts";
import type { MoneyTxKind } from "@jarvis/protocol";

export interface StatementRow {
  at: number;
  /** Positive = money out. */
  amount: number;
  merchant: string;
  description: string;
  kind: MoneyTxKind;
  /**
   * The row's id, the same on every import of it: "ofx2:<account>:<FITID>" or "csv2:<account>:<hash>:<n>", where
   * <account> is "-" when the file doesn't say.
   */
  ref: string;
  /** Ids older versions gave this row, without its account and currency: only to find what an older import stored. */
  legacy?: string[];
  /** The ids it has when read with the opposite sign: an earlier import that had the direction wrong is corrected. */
  flipped?: string[];
  /** An OFX row's id for when another charge already has its FITID (a bank that reuses them across files). */
  alt?: string;
  /** Its direction is only the user's answer to "spent or received?": the file didn't say. */
  asked?: boolean;
  status: "pending" | "posted";
  /** Only when the file says so. */
  currency?: string;
  /** The card's "…1234" (a bank account's digits aren't a card's, so those only go in the ref). */
  account?: string;
}

/** What a positive number in a file's single amount column means: money out (spending) or money in. */
export type PositiveMeans = "out" | "in";

/** A row to ask the user about: the amount as the file has it, with its sign. */
export interface SignSample {
  description: string;
  amount: number;
  at: number;
}

export interface ColumnMapping {
  date: string;
  /** One signed amount column, or a debit and a credit column. */
  amount?: string;
  debit?: string;
  credit?: string;
  description: string;
}

export type StatementResult = { rows: StatementRow[]; errors: number; format: "csv" | "ofx" } | { needsMapping: string[]; format: "csv" } | { needsSign: SignSample; format: "csv" };

/** RFC 4180-ish CSV: quoted fields, doubled quotes, commas/semicolons/tabs (sniffed from the first line). */
export function parseCsv(text: string): string[][] {
  const t = text.replace(/^﻿/, "");
  const first = t.split(/\r?\n/, 1)[0] ?? "";
  const delim = [",", ";", "\t", "|"].map((d) => [d, first.split(d).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows: string[][] = [];
  let row: string[] = [];
  let f = "";
  let q = false;
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"') {
        if (t[i + 1] === '"') {
          f += '"';
          i++;
        } else q = false;
      } else f += c;
    } else if (c === '"' && f === "") q = true;
    else if (c === delim) {
      row.push(f);
      f = "";
    } else if (c === "\n" || c === "\r") {
      if (c === "\r" && t[i + 1] === "\n") i++;
      row.push(f);
      f = "";
      if (row.some((x) => x.trim())) rows.push(row);
      row = [];
    } else f += c;
  }
  row.push(f);
  if (row.some((x) => x.trim())) rows.push(row);
  return rows.map((r) => r.map((x) => x.trim()));
}

const norm = (h: string) => h.toLowerCase().replace(/[^a-z]/g, "");
const DATE_H = ["transactiondate", "date", "transdate", "posteddate", "postingdate", "bookingdate", "valuedate", "dateposted", "completeddate", "starteddate"];
const DESC_H = ["description", "merchant", "payee", "name", "details", "transactiondescription", "memo", "narrative", "reference", "originaldescription"];
const AMOUNT_H = ["amount", "transactionamount", "amountusd", "amountgbp", "amounteur", "value", "netamount"];
const DEBIT_H = ["debit", "debitamount", "withdrawal", "withdrawals", "moneyout", "paidout", "outflow", "charges"];
const CREDIT_H = ["credit", "creditamount", "deposit", "deposits", "moneyin", "paidin", "inflow", "payments"];
const TYPE_H = ["debitcredit", "creditdebit", "debitorcredit", "drcr", "crdr", "creditdebitindicator", "debitcreditindicator", "direction", "type", "transactiontype"];
const CURRENCY_H = ["currency", "currencycode", "transactioncurrency", "ccy"];
const CARD_H = ["cardno", "cardnumber", "card", "cardending", "cardlastfour"];
const ACCOUNT_H = ["accountnumber", "accountno", "accountid", "account", "accountname"];
const STATUS_H = ["status", "state"];

const pick = (headers: string[], names: string[]) => {
  const n = headers.map(norm);
  for (const want of names) {
    const i = n.indexOf(want);
    if (i >= 0) return i;
  }
  return -1;
};

/** "(12.50)", "-12.50", "12.50-", "$1,200.00", "1.200,00" → number; NaN when empty. */
export function parseMoney(s: string): number {
  let t = s.trim();
  if (!t) return NaN;
  let neg = false;
  if (/^\(.*\)$/.test(t)) {
    neg = true;
    t = t.slice(1, -1);
  }
  if (/-$/.test(t)) {
    neg = true;
    t = t.slice(0, -1);
  }
  if (/^[-−]/.test(t.replace(/^[^\d-−]+/, ""))) neg = !neg;
  // "N/A" has no number in it, and "1.23E+05" is a spreadsheet's rounding of one: neither is an amount to keep.
  if (!/\d/.test(t) || /\d\s*e\s*[+-]?\d/i.test(t)) return NaN;
  t = t.replace(/[^\d.,]/g, "");
  if (/,\d{2}$/.test(t) && !/\.\d{2}$/.test(t)) t = t.replace(/\./g, "").replace(",", ".");
  else t = t.replace(/,/g, "");
  const n = Number(t);
  return Number.isFinite(n) ? (neg ? -n : n) : NaN;
}

/** Noon on that day here; NaN for a day that doesn't exist (13/13, 02/30), which Date would roll into another. */
function localNoon(y: number, month: number, day: number): number {
  const d = new Date(y, month - 1, day, 12);
  return d.getFullYear() === y && d.getMonth() === month - 1 && d.getDate() === day ? d.getTime() : NaN;
}

/** "11/20/2026", "2026-11-20", "20/11/2026" (when the day can't be a month), "Nov 20, 2026", "20 Nov 2026", "20261120". */
export function parseDate(s: string, dayFirst = false): number {
  const t = s.trim();
  let m = /^(\d{4})-?(\d{2})-?(\d{2})/.exec(t);
  if (m) return localNoon(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2,4})/.exec(t);
  if (m) {
    let a = Number(m[1]);
    let b = Number(m[2]);
    const y = m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3]);
    if (dayFirst || a > 12) [a, b] = [b, a];
    return localNoon(y, a, b);
  }
  const d = Date.parse(t);
  if (Number.isFinite(d)) {
    const x = new Date(d);
    return new Date(x.getFullYear(), x.getMonth(), x.getDate(), 12).getTime();
  }
  return NaN;
}

/** A row for a billion or more is a misread column (an account number, a reference), not a charge. */
const MAX_AMOUNT = 1e9;

const sha = (s: string, n: number) => crypto.createHash("sha256").update(s).digest("hex").slice(0, n);

/**
 * Which account a ref belongs to: a short hash and the last four digits. The hash is cut so short on purpose (it
 * tells one person's accounts apart, but a card number can't be worked out from it).
 */
function scopeOf(institution: string, account: string): string {
  const acct = account.toLowerCase().replace(/[\s-]+/g, "");
  if (!acct) return "-";
  const digits = acct.replace(/\D/g, "");
  return `${sha(`${institution.toLowerCase().trim()}|${acct}`, 6)}.${digits.length >= 4 ? digits.slice(-4) : ""}`;
}

/** The nth time `base` turns up in a file: the same row twice (two equal coffees on one day) is two transactions. */
function nth(base: string, seen: Map<string, number>): number {
  const n = (seen.get(base) ?? 0) + 1;
  seen.set(base, n);
  return n;
}

/** The CSV row id of older versions (32-bit FNV-1a over date, signed amount and description). */
function legacyHash(parts: string[]): string {
  let h = 0x811c9dc5;
  const s = parts.join("|");
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return (h >>> 0).toString(36);
}

/** A type column's word, or null when it doesn't say which way the money went ("Payment", "Transfer", "POS"). */
function typeDirection(raw: string): PositiveMeans | null {
  const t = raw.toLowerCase().replace(/[^a-z]+/g, " ").replace(/\bcredit card\b/g, " ").trim();
  if (/^(d|out|outgoing|money out|paid out)$/.test(t)) return "out";
  if (/^(c|in|incoming|money in|paid in)$/.test(t)) return "in";
  const out = /\b(debit|dr|withdrawals?|purchase|sale)\b/.test(t);
  const into = /\b(credit|cr|deposit|refund|return)\b/.test(t);
  return out === into ? null : out ? "out" : "in";
}

/** Types that only say it in a file whose amounts have no signs at all. */
const unsignedTypeDirection = (raw: string): PositiveMeans | null => (/^\s*payment\s*$/i.test(raw) ? "in" : /\bfees?\b/i.test(raw) ? "out" : null);

/** What a card issuer writes when the card is paid: always money in. */
const CARD_PAID = /\bpayment\b.*\bthank you\b|\bthank you\b.*\bpayment\b|\bpayment received\b/i;

const AMOUNT_CURRENCY: Record<string, string> = { amountusd: "USD", amountgbp: "GBP", amounteur: "EUR" };

/** The currency a CSV row names: its own column, the amount's heading, or a £ or € in the amount ("$" could be several). */
function csvCurrency(column: string, heading: string, amount: string): string | undefined {
  const c = column.trim().toUpperCase();
  if (/^[A-Z]{3}$/.test(c)) return c;
  return AMOUNT_CURRENCY[norm(heading)] ?? (amount.includes("£") ? "GBP" : amount.includes("€") ? "EUR" : undefined);
}

/** "Account,Example Checking ...6789" above the header: the last four digits. */
function preambleAccount(rows: string[][]): string {
  for (const r of rows) {
    const line = r.join(" ");
    const m = /\b(?:account|acct|card)\b/i.test(line) && /(?:[.*x•]{2,}|…|\bending(?: in)?)\s*(\d{4})\b/i.exec(line);
    if (m) return m[1];
  }
  return "";
}

/**
 * A CSV statement. Unknown headers without a mapping: `needsMapping` lists them for the user to pick. One amount
 * column and nothing that says which sign is spending: `needsSign` has a row to ask about; call again with
 * `positive`. A file with only negative amounts is read the usual way (negative = money out).
 */
export function parseCsvStatement(text: string, mapping?: ColumnMapping, positive?: PositiveMeans): StatementResult {
  const all = parseCsv(text);
  // Some banks put a few lines of account info above the header: the header is the first row with a date column.
  let hi = all.findIndex((r) => pick(r, DATE_H) >= 0 && (pick(r, DESC_H) >= 0 || pick(r, AMOUNT_H) >= 0));
  if (mapping) hi = all.findIndex((r) => r.includes(mapping.date));
  if (hi < 0) return { needsMapping: (all[0] ?? []).filter(Boolean).slice(0, 30), format: "csv" };
  const headers = all[hi];
  const idx = (name: string | undefined) => (name ? headers.indexOf(name) : -1);
  const di = mapping ? idx(mapping.date) : pick(headers, DATE_H);
  const desc = mapping ? idx(mapping.description) : pick(headers, DESC_H);
  const ai = mapping ? idx(mapping.amount) : pick(headers, AMOUNT_H);
  const dbi = mapping ? idx(mapping.debit) : pick(headers, DEBIT_H);
  const cri = mapping ? idx(mapping.credit) : pick(headers, CREDIT_H);
  const types = headers.map((h, i) => [TYPE_H.indexOf(norm(h)), i] as const).filter(([k, i]) => k >= 0 && i !== desc).sort((a, b) => a[0] - b[0]).map(([, i]) => i);
  const cur = pick(headers, CURRENCY_H);
  const card = pick(headers, CARD_H);
  const acct = pick(headers, ACCOUNT_H);
  const above = preambleAccount(all.slice(0, hi));
  const si = pick(headers, STATUS_H);
  if (di < 0 || desc < 0 || (ai < 0 && dbi < 0 && cri < 0)) return { needsMapping: headers.filter(Boolean).slice(0, 30), format: "csv" };
  const body = all.slice(hi + 1);
  // Day-first dates when any row's first number can't be a month.
  const dayFirst = body.some((r) => {
    const m = /^(\d{1,2})[/.-](\d{1,2})[/.-]/.exec(r[di] ?? "");
    return !!m && Number(m[1]) > 12;
  });
  interface Raw {
    at: number;
    description: string;
    /** As the file has it (a debit or credit column's number without its sign). */
    v: number;
    dir: PositiveMeans | null;
    /** From the single amount column, where an earlier import may have had the direction wrong. */
    single: boolean;
    /** "20.00 CR": the mark stands in for a sign, so the row doesn't show what the file's signs mean. */
    marked: boolean;
    type: string;
    row: string[];
  }
  const raws: Raw[] = [];
  let errors = 0;
  for (const r of body) {
    const at = parseDate(r[di] ?? "", dayFirst);
    const description = maskDigits(r[desc] ?? "");
    let v = NaN;
    let dir: PositiveMeans | null = null;
    let single = false;
    let marked = false;
    // Separate debit and credit columns say it outright, so they win over an amount column beside them.
    if (ai < 0 || (dbi >= 0 && cri >= 0)) {
      const d = parseMoney(dbi >= 0 ? (r[dbi] ?? "") : "");
      const c = parseMoney(cri >= 0 ? (r[cri] ?? "") : "");
      if (Number.isFinite(d) && d !== 0) [v, dir] = [Math.abs(d), "out"];
      else if (Number.isFinite(c) && c !== 0) [v, dir] = [Math.abs(c), "in"];
    }
    if (!dir && ai >= 0) {
      const cell = r[ai] ?? "";
      single = true;
      v = parseMoney(cell);
      // "12.50 CR" or "+ $12.50" (written plus: money in), then the type column, then a card payment's own words.
      dir = /\d\s*cr\.?$/i.test(cell) || /^\s*\+/.test(cell) ? "in" : /\d\s*dr\.?$/i.test(cell) ? "out" : null;
      marked = !!dir;
      for (const i of types) dir ??= typeDirection(r[i] ?? "");
      if (!dir && CARD_PAID.test(description)) dir = "in";
    }
    if (!Number.isFinite(v) || Math.abs(v) >= MAX_AMOUNT || !Number.isFinite(at) || !description) {
      errors++;
      continue;
    }
    raws.push({ at, description, v, dir, single, marked, type: types.map((i) => r[i] ?? "").find(Boolean) ?? "", row: r });
  }

  // What positive means for the rows that don't say: what the rows that do say agree on, else the user's answer. Those
  // only count in a file with signs: "Debit 12.00, Credit 20.00" says nothing about a third row's plain 5.00. The file
  // wins over `positive`, so an answer the model made up can't turn a file that says round.
  const signs = raws.filter((r) => r.single && r.v !== 0);
  const signed = signs.some((r) => r.v < 0);
  const known = new Set(signs.filter((r) => r.dir && !r.marked).map((r): PositiveMeans => ((r.dir === "out") === r.v > 0 ? "out" : "in")));
  // A running balance isn't used: it goes up with spending on a card (what's owed) and down on a bank account, and a
  // file doesn't say which it is.
  if (!signed) for (const r of signs) r.dir ??= unsignedTypeDirection(r.type);
  const open = signs.filter((r) => !r.dir);
  // Only negative amounts left to read: the usual way (negative = money out), as good as the file saying it.
  const fromFile = signed && known.size === 1 ? [...known][0] : !known.size && open.every((r) => r.v < 0 && !unsignedTypeDirection(r.type)) ? "in" : undefined;
  const means = fromFile ?? positive;
  // Rows whose direction is only that answer: the ledger remembers it, so a later answer the other way replaces them.
  const answered = !fromFile && !!positive;
  if (!means && open.length) {
    const ask = open.find((r) => r.v > 0) ?? open[0];
    return { needsSign: { description: ask.description.slice(0, 80), amount: ask.v, at: ask.at }, format: "csv" };
  }

  // How 1.19 read a row of this file (its type words, else "most amounts positive = spending"). An older row the other
  // way round is 1.19's misreading of this one only when 1.19 would have read this row that way; else it's another
  // charge (a reversal on the same day with the same words) and stays as it is.
  const ti119 = pick(headers, ["type", "transactiontype", "debitcredit", "drcr", "creditdebitindicator"]);
  const amounts119 = ai >= 0 ? body.map((r) => parseMoney(r[ai] ?? "")).filter(Number.isFinite) : [];
  const positiveOut119 = amounts119.filter((a) => a > 0).length > amounts119.length * 0.7;
  const out119 = (r: string[], v: number) => {
    const t = ti119 >= 0 ? (r[ti119] ?? "").toLowerCase() : "";
    return /^(debit|dr|d|withdrawal|purchase|sale)$/.test(t) ? true : /^(credit|cr|c|deposit|refund|return|payment)$/.test(t) ? false : positiveOut119 ? v > 0 : v < 0;
  };

  // A card's statement: a card-number or card-member column, or the card issuers' "Sale" type.
  const isCard = card >= 0 || headers.some((h) => norm(h) === "cardmember") || raws.some((r) => /^\s*sale\s*$/i.test(r.type));
  const rows: StatementRow[] = [];
  const seen = new Map<string, number>();
  const seenLegacy = new Map<string, number>();
  for (const { at, description, v, dir, single, type, row: r } of raws) {
    const out = dir ? dir === "out" : v > 0 === (means === "out");
    const amount = out ? Math.abs(v) : -Math.abs(v);
    const currency = csvCurrency(cur >= 0 ? (r[cur] ?? "") : "", ai >= 0 ? headers[ai] : "", ai >= 0 ? (r[ai] ?? "") : "");
    const cardId = card >= 0 ? (r[card] ?? "") : "";
    const scope = scopeOf("", cardId || (acct >= 0 ? (r[acct] ?? "") : "") || above);
    // The file's own date, not the time it's read as (which moves with the PC's time zone).
    const d = new Date(at);
    const id = (a: number) => `csv2:${scope}:${sha([`${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`, a, description, currency ?? ""].join("|"), 16)}`;
    const old = (a: number) => `csv:${legacyHash([String(at), String(a), description])}`;
    const n = nth(id(amount), seen);
    const m = nth(old(amount), seenLegacy);
    const row = toRow(at, amount, description, `${id(amount)}:${n}`, si >= 0 && /pending/i.test(r[si] ?? "") ? "pending" : "posted", currency, { type, card: isCard });
    row.legacy = [`${old(amount)}:${m}`];
    if (single) row.flipped = [`${id(-amount)}:${n}`, ...(out119(r, v) !== out ? [`${old(-amount)}:${m}`] : [])];
    if (single && !dir && answered) row.asked = true;
    const last4 = /(\d{4})\D*$/.exec(cardId)?.[1];
    if (last4) row.account = `…${last4}`;
    rows.push(row);
  }
  return { rows, errors, format: "csv" };
}

/**
 * Money out of a bank account that pays a credit card: the card words ("CREDIT CRD AUTOPAY", "CRCARDPMT"), or a card
 * issuer with a payment word ("AMEX EPAYMENT", "DISCOVER E-PAYMENT"). Not a loan or mortgage paid to a bank that also
 * issues cards, and not the UK's "CARD PAYMENT TO <shop>" (a debit-card purchase).
 */
const CARD_PAID_OUT = /\bcrcardpmt\b|(?:\bcredit\s*(?:card|crd)\b|\bcr\s*crd\b|\bcc\b|\b(?:amex|american express|discover|barclaycard|apple\s?card|capital one|citi|citicard|synchrony)\b).*\b(?:pmt|pymt|payment|autopay|e-?pay(?:ment)?)\b/i;
const LOAN = /\b(?:loan|mortgage|auto\s*(?:pmt|payment|finance))\b/i;

/** What the statement says about a row besides its words: its type column, and whether it is a card's statement. */
interface RowHint {
  type?: string;
  card?: boolean;
}

function toRow(at: number, amount: number, description: string, ref: string, status: "pending" | "posted", currency?: string, hint: RowHint = {}): StatementRow {
  const k = kindOf(description);
  const type = (hint.type ?? "").toLowerCase().replace(/[^a-z]+/g, " ");
  let kind: MoneyTxKind;
  // A type column's "Return" is a refund on any account; money back on a card that isn't its payment is a merchant's
  // credit (a refund) whatever its words, where on a bank account it may be someone paying the owner.
  if (amount < 0)
    kind =
      k === "refund" || /\b(?:return|refund)s?\b/.test(type)
        ? "refund"
        : k === "payment" || /\b(?:payment|pymt)\b/i.test(description)
          ? "payment"
          : k === "transfer"
            ? "transfer"
            : hint.card && k !== "income"
              ? "refund"
              : "income";
  else kind = !hint.card && CARD_PAID_OUT.test(description) && !LOAN.test(description) && !/\b(?:fee|interest)\b/i.test(description) ? "payment" : k === "fee" || /\bfees?\b/.test(type) ? "fee" : k === "transfer" ? "transfer" : "purchase";
  // A card payment shows as money in on the card and money out from checking: neither is spending.
  if (kind === "payment") amount = Math.abs(amount);
  const row: StatementRow = { at, amount: Math.round(amount * 100) / 100, merchant: cleanMerchant(description) || description.slice(0, 60), description: description.slice(0, 200), kind, ref, status };
  if (currency) row.currency = currency;
  return row;
}

const ofxTag = (b: string, name: string) => new RegExp(String.raw`<${name}>\s*([^<\r\n]*)`, "i").exec(b)?.[1]?.trim() ?? "";

/**
 * OFX 1.x (SGML, tags often unclosed) and OFX 2 (XML); QFX is OFX. A file can hold several accounts' statements, and
 * a FITID is only unique within one account, so each statement's rows carry its bank and account in their ref.
 */
export function parseOfx(text: string): StatementResult {
  const rows: StatementRow[] = [];
  let errors = 0;
  const [head, ...parts] = text.split(/<(?=(?:CC)?STMTRS>)/i);
  const fi = ofxTag(head, "FID") || ofxTag(head, "ORG");
  // The rows each ref was given to, and how often a row without a FITID was seen, across the whole file.
  const given = new Map<string, string>();
  const seen = new Map<string, number>();
  for (const part of parts.length ? parts : [head]) {
    const [top, ...blocks] = part.split(/<STMTTRN>/i);
    const currency = (ofxTag(top, "CURDEF") || ofxTag(text, "CURDEF")).slice(0, 3).toUpperCase();
    const isCard = /^CCSTMTRS>/i.test(part);
    const acctId = ofxTag(top, "ACCTID");
    const scope = scopeOf(ofxTag(top, "BANKID") || fi, acctId);
    for (const raw of blocks) {
      const b = raw.split(/<\/STMTTRN>/i)[0];
      const dt = ofxTag(b, "DTPOSTED") || ofxTag(b, "DTUSER");
      const amt = Number((ofxTag(b, "TRNAMT") || "x").replace(/,/g, ""));
      const name = maskDigits(ofxTag(b, "NAME") || ofxTag(b, "PAYEE") || ofxTag(b, "MEMO"));
      const memo = maskDigits(ofxTag(b, "MEMO"));
      const fitid = ofxTag(b, "FITID").slice(0, 80);
      const m = /^(\d{4})(\d{2})(\d{2})/.exec(dt);
      const at = m ? localNoon(Number(m[1]), Number(m[2]), Number(m[3])) : NaN;
      if (!m || !Number.isFinite(at) || !Number.isFinite(amt) || Math.abs(amt) >= MAX_AMOUNT || !name) {
        errors++;
        continue;
      }
      const desc = memo && memo !== name && !name.includes(memo) ? `${name} ${memo}` : name;
      // <CURRENCY> means this amount is in another currency (<ORIGCURRENCY> that it was already converted).
      const other = /<CURRENCY>[\s\S]*?<CURSYM>\s*([A-Z]{3})/i.exec(b)?.[1]?.toUpperCase();
      const content = `${m[0]}|${amt}|${name}`;
      let ref: string;
      let alt: string | undefined;
      if (fitid) {
        const plain = `ofx2:${scope}:${fitid}`;
        // A bank that reuses a FITID within an account ("0" on every row, or the same numbers again next month): the
        // row itself tells them apart. In one file that's seen here; across files the ledger sees it (`alt`).
        alt = `${plain}:${sha(content, 12)}`;
        if (!given.has(plain)) given.set(plain, content);
        ref = given.get(plain) === content ? plain : alt;
      } else {
        const base = `ofx2:${scope}:~${sha(content, 16)}`;
        ref = `${base}:${nth(base, seen)}`;
      }
      const row = toRow(at, -amt, desc, ref, "posted", other ?? (/^[A-Z]{3}$/.test(currency) ? currency : undefined), { card: isCard });
      row.legacy = [fitid ? `ofx:${fitid}` : `ofx:${dt}:${amt}:${name.slice(0, 40)}`];
      if (alt && alt !== ref) row.alt = alt;
      const last4 = isCard ? /(\d{4})$/.exec(acctId)?.[1] : undefined;
      if (last4) row.account = `…${last4}`;
      rows.push(row);
    }
  }
  return { rows, errors, format: "ofx" };
}

/**
 * A UTF-16 file (Excel's "Unicode text", some banks' exports) read as UTF-8, as the desktop's File.text() reads it:
 * every other character a NUL and the byte-order mark two U+FFFD. Back to its text; a non-ASCII letter stays U+FFFD.
 */
export function undoUtf16(text: string): string {
  const head = text.slice(0, 4000);
  const nuls = head.length - head.replaceAll("\u0000", "").length;
  if (nuls < head.length / 4) return text;
  return text.replaceAll("\u0000", "").replace(/^[\uFFFD\uFEFF]+/, "");
}

/** Pick by content: OFX/QFX headers or tags, else CSV. */
export function parseStatement(name: string, raw: string, mapping?: ColumnMapping, positive?: PositiveMeans): StatementResult {
  const text = undoUtf16(raw);
  if (/\.(ofx|qfx)$/i.test(name) || /<OFX>|OFXHEADER:/i.test(text.slice(0, 2000))) return parseOfx(text);
  return parseCsvStatement(text, mapping, positive);
}
