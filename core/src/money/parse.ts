/**
 * Rules-first parsing of money text: card and bank alerts (SMS, app notifications, emails), receipts, and the
 * user's own "I spent $12 on lunch". Pure functions; the model fallback lives in service.ts.
 *
 * Nothing here keeps a card or account number: any run of 6+ digits is masked to its last four (maskDigits), and
 * an account is only ever "…1234".
 */
import type { MoneyTxKind, MoneyTxSource } from "@jarvis/protocol";

export interface ParsedTx {
  /** Positive = money out. */
  amount: number;
  currency: string;
  merchant: string;
  kind: MoneyTxKind;
  status: "pending" | "posted";
  at: number;
  account?: string;
  foreign?: boolean;
  /** The text said "free trial" (a trial starting or ending). */
  trial?: boolean;
}

const SYMBOL: Record<string, string> = { $: "USD", "£": "GBP", "€": "EUR", "¥": "JPY", "₹": "INR" };
const CODES = "USD|GBP|EUR|CAD|AUD|NZD|JPY|INR|CHF|MXN|SEK|NOK|DKK";
const NUM = String.raw`(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)`;
const AMOUNT_RES: RegExp[] = [
  // "US$12.50", "CA$ 5", "A$9.99"
  new RegExp(String.raw`\b(US|CA|C|A|AU|NZ)\$\s?${NUM}`, "i"),
  // "$12.50", "£4", "€1,200.00", "-$5.00"
  new RegExp(String.raw`(-)?([$£\u20AC¥\u20B9])\s?${NUM}`),
  // "USD 12.50", "EUR12"
  new RegExp(String.raw`\b(${CODES})\s?${NUM}\b`),
  // "12.50 USD"
  new RegExp(String.raw`\b${NUM}\s?(${CODES})\b`),
];
const PREFIX_CODE: Record<string, string> = { US: "USD", CA: "CAD", C: "CAD", A: "AUD", AU: "AUD", NZ: "NZD" };

const toNum = (s: string) => Number(s.replace(/,/g, ""));

/** The first money amount in the text. */
export function findAmount(text: string, home = "USD"): { amount: number; currency: string; index: number } | null {
  let best: { amount: number; currency: string; index: number } | null = null;
  const take = (amount: number, currency: string, index: number) => {
    if (!Number.isFinite(amount) || amount <= 0 || amount > 10_000_000) return;
    if (!best || index < best.index) best = { amount, currency, index };
  };
  for (const [i, re] of AMOUNT_RES.entries()) {
    const m = re.exec(text);
    if (!m) continue;
    if (i === 0) take(toNum(m[2]), PREFIX_CODE[m[1].toUpperCase()] ?? home, m.index);
    else if (i === 1) take(toNum(m[3]), m[2] === "$" ? (home === "CAD" || home === "AUD" || home === "NZD" ? home : "USD") : SYMBOL[m[2]], m.index);
    else if (i === 2) take(toNum(m[2]), m[1].toUpperCase(), m.index);
    else take(toNum(m[1]), m[2].toUpperCase(), m.index);
  }
  return best;
}

/** Card / account numbers, codes: every run of 6+ digits (with spaces or dashes) keeps only its last four. */
export function maskDigits(text: string): string {
  return text.replace(/\b\d(?:[ -]?\d){5,}\b/g, (m) => {
    const d = m.replace(/\D/g, "");
    return `…${d.slice(-4)}`;
  });
}

/** "card ending in 1234", "acct x1234", "*1234" → "…1234". */
export function findAccount(text: string): string | undefined {
  const m =
    /\b(?:card|acct|account|a\/c|debit|credit)\b[^.\n]{0,24}?(?:ending(?: in)?|end(?:ing)?|x+|\*+|#|…|\.{2,}|no\.?)\s*(\d{4})\b/i.exec(text) ??
    /(?:ending(?: in)?|[x*…])\s?(\d{4})\b/i.exec(text);
  return m ? `…${m[1]}` : undefined;
}

const REFUND = /\b(refund(?:ed)?|reversal|reversed|returned|credit(?:ed)? (?:back|to your)|chargeback|money back)\b/i;
const INCOME = /\b(direct deposit|deposit(?:ed)?|payroll|salary|paycheck|received (?:a |an )?(?:payment|transfer)? ?from|you received|incoming transfer)\b/i;
const PAYMENT = /\b(thank you for your payment|payment (?:received|posted|of .* (?:received|posted))|autopay (?:payment )?(?:of|was)|card payment)\b/i;
const TRANSFER = /\b(transfer(?:red)? (?:to|from)|sent to|zelle|wire)\b/i;
const FEE = /\b(fee|interest charge(?:d)?|overdraft|late charge|finance charge)\b/i;
const PURCHASE = /\b(purchase|purchased|spent|spend|charged?|transaction|authori[sz](?:ed|ation)|used (?:at|for|online)|debit(?:ed)?|paid|payment to|withdrawal|order (?:total|confirmed)|receipt|you paid|amount|total)\b/i;
const PENDING = /\b(pending|authori[sz](?:ed|ation)|on hold|hold placed|processing)\b/i;
const POSTED = /\b(posted|cleared|settled|completed)\b/i;
const FOREIGN = /\b(foreign transaction|international (?:transaction|purchase)|outside (?:the )?(?:US|UK|country)|cross[- ]border)\b/i;
const TRIAL = /\bfree trial\b|\btrial (?:ends|ended|period)\b/i;
/** One-time codes and sign-in messages: never transactions (and never stored). */
const CODE_MSG = /\b(one[- ]?time (?:pass)?code|verification code|security code|otp|passcode|sign[- ]?in code|log[- ]?in code|2fa|your code is|code:\s*\d)/i;

/** Text that looks like a sign-in or verification code (skipped entirely). */
export const isCodeMessage = (text: string) => CODE_MSG.test(text);

const STOP = String.raw`(?=\s+(?:on|for|with|using|via|was|has|is|card|acct|account|ending|at\s+\d|from your|to your|exceeds|has been|approved|declined|pending|posted|authori[sz]ed)\b|[.,;!\n(]|\s+-\s|\s+\d{1,2}[/:]\d|\s*$)`;
const MERCHANT_RES: RegExp[] = [
  new RegExp(String.raw`\b(?:merchant|payee|vendor|store|description)\s*[:=]\s*([^\n.,;]{2,50})`, "i"),
  new RegExp(String.raw`\b(?:at|@)\s+([A-Za-z0-9][A-Za-z0-9&'*#./ -]{1,45}?)${STOP}`, "i"),
  new RegExp(String.raw`\bpayment to\s+([A-Za-z0-9][A-Za-z0-9&'*#./ -]{1,45}?)${STOP}`, "i"),
  new RegExp(String.raw`\b(?:refund|credit|reversal) from\s+([A-Za-z0-9][A-Za-z0-9&'*#./ -]{1,45}?)${STOP}`, "i"),
  new RegExp(String.raw`\b(?:from|by)\s+([A-Za-z0-9][A-Za-z0-9&'*#./ -]{1,45}?)${STOP}`, "i"),
  new RegExp(String.raw`\bto\s+([A-Za-z0-9][A-Za-z0-9&'*#./ -]{1,45}?)${STOP}`, "i"),
  new RegExp(String.raw`\b([A-Z][A-Za-z0-9&'.-]*(?:\s+[A-Z][A-Za-z0-9&'.-]*){0,3})\s+(?:charged|billed)\b`),
  new RegExp(String.raw`\b(?:your|an?)\s+([A-Z][A-Za-z0-9&' -]{1,30}?)\s+(?:order|receipt|subscription|purchase)\b`),
];
const NOT_MERCHANT = /^(your|you|the|a|an|card|account|acct|us|me|bank|online|store|merchant|checking|savings|\d+|this|that|it)$/i;

/** Tidy a merchant from a message or a statement row ("SQ *EXAMPLE COFFEE #1234 SEATTLE WA" → "Example Coffee"). */
export function cleanMerchant(raw: string): string {
  let t = raw
    .replace(/…\d{4}/g, " ")
    .replace(/^(?:(?:pos|debit|dbt|visa|mc|purchase|recurring|card|point of sale|ach|pending|checkcard|ppd|web|authorized on)\b[\s:-]*)+/gi, "")
    .replace(/^(?:sq|tst|sp|py|pp|paypal|ddr|in|cke|pos|gglpay|apl\s?pay|google)\s?\*\s?/i, "")
    .replace(/\b(?:\d{2}\/\d{2}(?:\/\d{2,4})?)\b/g, " ")
    .replace(/[#*]\s?\w*\d\w*/g, " ")
    .replace(/\b(?:store|str|no)\.?\s?\d+\b/gi, " ")
    .replace(/\b[A-Z]{2}\s*\d{5}\b/g, " ")
    // A trailing "SEATTLE WA" / "Portland OR" (city and US state) on card descriptions.
    .replace(/\s+(?:[A-Z]{3,}|[A-Z][a-z]+)\s+(?:AL|AK|AZ|AR|CA|CO|CT|DE|FL|GA|HI|ID|IL|IN|IA|KS|KY|LA|ME|MD|MA|MI|MN|MS|MO|MT|NE|NV|NH|NJ|NM|NY|NC|ND|OH|OK|OR|PA|RI|SC|SD|TN|TX|UT|VT|VA|WA|WV|WI|WY)\s*$/, "")
    .replace(/\d{4,}/g, " ")
    .replace(/[^\p{L}\p{N}&'. +-]/gu, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/^[-. ]+|[-. ]+$/g, "");
  if (!t) return "";
  if (t === t.toUpperCase() || t === t.toLowerCase()) t = t.toLowerCase().replace(/(^|[\s&-])(\p{L})/gu, (_m, a: string, b: string) => a + b.toUpperCase());
  return t.slice(0, 60);
}

/**
 * The key a merchant is matched by: lower case, no store numbers or punctuation, the first three words
 * ("Example Coffee Co #12" and "EXAMPLE COFFEE" both → "example coffee").
 */
export function merchantKey(name: string): string {
  const w = cleanMerchant(name)
    .toLowerCase()
    .replace(/\b(inc|llc|ltd|co|corp|company|the|com|www|online|store|stores|usa|us)\b/g, " ")
    .replace(/[^a-z0-9& ]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  return w.slice(0, 3).join(" ");
}

const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** A date in the text ("on 11/20", "Nov 20, 2026", "2026-11-20", "20 Nov"), as local noon; null when none. */
export function findDate(text: string, ref: number): number | null {
  const refD = new Date(ref);
  const mk = (y: number, mo: number, d: number) => {
    if (mo < 0 || mo > 11 || d < 1 || d > 31) return null;
    let t = new Date(y, mo, d, 12).getTime();
    // A date without a year that would be in the future (Dec 31 seen on Jan 2) is last year's.
    if (t > ref + 2 * 86400_000) t = new Date(y - 1, mo, d, 12).getTime();
    return t;
  };
  let m = /\b(20\d{2})-(\d{2})-(\d{2})\b/.exec(text);
  if (m) return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 12).getTime();
  m = /\b(\d{1,2})\/(\d{1,2})(?:\/(\d{2,4}))?\b/.exec(text);
  if (m) {
    const y = m[3] ? (m[3].length === 2 ? 2000 + Number(m[3]) : Number(m[3])) : refD.getFullYear();
    const r = mk(y, Number(m[1]) - 1, Number(m[2]));
    if (r !== null) return m[3] ? new Date(y, Number(m[1]) - 1, Number(m[2]), 12).getTime() : r;
  }
  m = new RegExp(String.raw`\b(${MONTHS.join("|")})[a-z]*\.?\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s+(20\d{2}))?\b`, "i").exec(text);
  if (m) {
    const mo = MONTHS.indexOf(m[1].slice(0, 3).toLowerCase());
    return m[3] ? new Date(Number(m[3]), mo, Number(m[2]), 12).getTime() : mk(refD.getFullYear(), mo, Number(m[2]));
  }
  m = new RegExp(String.raw`\b(\d{1,2})(?:st|nd|rd|th)?\s+(${MONTHS.join("|")})[a-z]*\.?(?:,?\s+(20\d{2}))?\b`, "i").exec(text);
  if (m) {
    const mo = MONTHS.indexOf(m[2].slice(0, 3).toLowerCase());
    return m[3] ? new Date(Number(m[3]), mo, Number(m[1]), 12).getTime() : mk(refD.getFullYear(), mo, Number(m[1]));
  }
  return null;
}

function findMerchant(text: string): string {
  // Look after the amount first (most alerts read "$12.50 at Example Coffee"), then anywhere.
  for (const re of MERCHANT_RES) {
    const m = re.exec(text);
    if (!m) continue;
    const c = cleanMerchant(m[1]);
    if (c.length >= 2 && !NOT_MERCHANT.test(c) && !/^\d/.test(c) && !/^(your|the|my|our)\b/i.test(c)) return c;
  }
  return "";
}

/** What kind of transaction a message describes (null = not one). */
export function kindOf(text: string): MoneyTxKind | null {
  if (REFUND.test(text)) return "refund";
  if (PAYMENT.test(text)) return "payment";
  if (INCOME.test(text)) return "income";
  if (FEE.test(text) && !PURCHASE.test(text.replace(FEE, ""))) return "fee";
  if (TRANSFER.test(text)) return "transfer";
  if (PURCHASE.test(text)) return "purchase";
  return null;
}

/** Sign by kind: spending is positive, refunds and income negative, a card payment and transfers positive (out). */
export function signed(amount: number, kind: MoneyTxKind): number {
  const a = Math.abs(amount);
  return kind === "refund" || kind === "income" ? -a : a;
}

export interface ParseOpts {
  source: MoneyTxSource;
  receivedAt: number;
  home?: string;
}

/**
 * A card/bank alert or receipt → a transaction, by rules. Null when it isn't clearly one (the caller may ask
 * the model). Declined charges and verification codes are never transactions.
 */
export function parseAlert(rawText: string, o: ParseOpts): ParsedTx | null {
  const text = maskDigits(rawText.replace(/\s+/g, " ").trim()).slice(0, 2000);
  if (!text || isCodeMessage(text)) return null;
  if (/\b(declined|was not approved|couldn'?t be processed|failed)\b/i.test(text)) return null;
  const home = (o.home ?? "USD").toUpperCase();
  const amt = findAmount(text, home);
  if (!amt) return null;
  // "Pending: $40.00 at Example Grill, card ending 1111": a card and a place = a purchase.
  const kind = kindOf(text) ?? (/\bat\s+[A-Za-z]/.test(text) && /\b(card|acct|account)\b/i.test(text) ? "purchase" : null);
  if (!kind) return null;
  // Balances and limits alone ("your balance is $1,203.44") aren't transactions.
  if (/\b(balance|available credit|credit limit|minimum (payment )?due|statement (is ready|balance))\b/i.test(text) && !/\b(purchase|spent|charged|transaction|refund|deposit|payment to)\b/i.test(text)) return null;
  const merchant = findMerchant(text.slice(Math.max(0, amt.index - 80)));
  const status = o.source === "statement" || o.source === "manual" ? "posted" : POSTED.test(text) ? "posted" : PENDING.test(text) || o.source === "sms" || o.source === "notification" ? "pending" : "posted";
  const at = findDate(text, o.receivedAt) ?? o.receivedAt;
  const out: ParsedTx = { amount: signed(amt.amount, kind), currency: amt.currency, merchant, kind, status, at: Math.abs(at - o.receivedAt) < 36 * 3600_000 ? o.receivedAt : at };
  const acct = findAccount(text);
  if (acct) out.account = acct;
  if (FOREIGN.test(text) || amt.currency !== home) out.foreign = true;
  if (TRIAL.test(text)) out.trial = true;
  return out;
}

/** Worth asking the model about: an amount and some money word, but the rules couldn't read it. */
export function looksLikeMoney(text: string, home = "USD"): boolean {
  if (isCodeMessage(text)) return false;
  return !!findAmount(text, home) && /\b(card|account|acct|bank|paid|pay|charge|purchase|spent|order|receipt|total|refund|deposit|bill|invoice|subscription|renew)/i.test(text);
}

/**
 * The user's own words: "I spent $12 on lunch", "paid 40 for gas at Example Fuel", "got a $20 refund from
 * Example Shop". Null when there's no amount.
 */
export function parseManual(text: string, now: number, home = "USD"): ParsedTx | null {
  const t = text.replace(/\s+/g, " ").trim();
  const amt = findAmount(t, home) ?? (() => {
    const m = /\b(?:spent|paid|cost|was|for|of)\s+(\d+(?:\.\d{1,2})?)\b/i.exec(t);
    return m ? { amount: Number(m[1]), currency: home, index: m.index } : null;
  })();
  if (!amt) return null;
  const kind: MoneyTxKind = REFUND.test(t) ? "refund" : /\b(got paid|earned|income|received)\b/i.test(t) ? "income" : "purchase";
  let merchant = "";
  const at = /\b(?:at|from)\s+([A-Za-z0-9][A-Za-z0-9&' .-]{1,40}?)(?=\s+(?:on|for|yesterday|today|this|last)\b|[.,!]|$)/i.exec(t);
  const on = /\bon\s+(?:a\s+|an\s+|some\s+|the\s+)?([A-Za-z][A-Za-z &'-]{1,30}?)(?=\s+(?:at|from|yesterday|today|this|last)\b|[.,!]|$)/i.exec(t);
  if (at) merchant = cleanMerchant(at[1]);
  const what = on?.[1]?.trim() ?? "";
  let when = now;
  if (/\byesterday\b/i.test(t)) when = now - 86400_000;
  else when = findDate(t, now) ?? now;
  const out: ParsedTx = { amount: signed(amt.amount, kind), currency: amt.currency, merchant: merchant || (what ? what.charAt(0).toUpperCase() + what.slice(1) : ""), kind, status: "posted", at: when };
  return out;
}
