/**
 * Pure checks over the ledger: recurring charges (bills and subscriptions found from history) and unusual
 * charges. The service feeds them rows and turns the results into bills, flags and notices.
 */
import type { MoneyBill, MoneyFlagKind } from "@jarvis/protocol";

const DAY = 86400_000;

export interface TxLite {
  id: string;
  at: number;
  cents: number;
  mkey: string;
  merchant: string;
  category: string;
  kind: string;
  currency: string;
  foreign: boolean;
  /** The time of day is real (an alert as it came in), not a statement's date. */
  timed: boolean;
  trial: boolean;
}

export type Cadence = MoneyBill["cadence"];
const PERIOD: Record<Cadence, [number, number, number]> = {
  // [typical days, min, max]
  weekly: [7, 6, 8],
  monthly: [30.4, 26, 35],
  quarterly: [91, 84, 98],
  yearly: [365, 350, 380],
};

/** The next due date after `last` for a cadence: the same day of the month for monthly ones. */
export function nextAfter(last: number, cadence: Cadence, day?: number): number {
  const d = new Date(last);
  const base = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  if (cadence === "weekly") return base.getTime() + 7 * DAY;
  const months = cadence === "monthly" ? 1 : cadence === "quarterly" ? 3 : 12;
  const want = day ?? d.getDate();
  const y = base.getFullYear();
  const m = base.getMonth() + months;
  const last_ = new Date(y, m + 1, 0).getDate();
  return new Date(y, m, Math.min(want, last_)).getTime();
}

/** The first due date on or after `from` for "on the 1st" (monthly/quarterly), a weekday (weekly), or month+day (yearly). */
export function firstDue(from: number, cadence: Cadence, day: number, month?: number): number {
  const f = new Date(from);
  const today = new Date(f.getFullYear(), f.getMonth(), f.getDate()).getTime();
  if (cadence === "weekly") {
    const wd = ((day % 7) + 7) % 7;
    const add = (wd - new Date(today).getDay() + 7) % 7;
    return today + add * DAY;
  }
  if (cadence === "yearly") {
    const mo = Math.max(1, Math.min(12, month ?? f.getMonth() + 1)) - 1;
    for (const y of [f.getFullYear(), f.getFullYear() + 1]) {
      const t = new Date(y, mo, Math.min(day, new Date(y, mo + 1, 0).getDate())).getTime();
      if (t >= today) return t;
    }
  }
  for (let i = 0; i < 4; i++) {
    const y = f.getFullYear();
    const m = f.getMonth() + i;
    const t = new Date(y, m, Math.min(day, new Date(y, m + 1, 0).getDate())).getTime();
    if (t >= today) return t;
  }
  return today;
}

export interface Recurring {
  mkey: string;
  merchant: string;
  category: string;
  cadence: Cadence;
  cents: number;
  prevCents?: number;
  lastAt: number;
  nextDue: number;
  currency: string;
}

const median = (xs: number[]) => {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  return n ? (n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2) : 0;
};

/** Merchants charged on a steady rhythm with steady amounts, still going (the last charge within ~1.6 periods). */
export function findRecurring(txs: TxLite[], now: number): Recurring[] {
  const groups = new Map<string, TxLite[]>();
  for (const t of txs) {
    if (t.kind !== "purchase" || t.cents <= 0 || !t.mkey) continue;
    (groups.get(t.mkey) ?? groups.set(t.mkey, []).get(t.mkey)!).push(t);
  }
  const out: Recurring[] = [];
  for (const [mkey, raw] of groups) {
    const g = [...raw].sort((a, b) => a.at - b.at);
    // One charge per day counts (a merge miss shouldn't look weekly).
    const xs = g.filter((t, i) => i === 0 || t.at - g[i - 1].at > 2 * DAY);
    if (xs.length < 2) continue;
    const gaps = xs.slice(1).map((t, i) => (t.at - xs[i].at) / DAY);
    const gap = median(gaps);
    const cadence = (Object.keys(PERIOD) as Cadence[]).find((c) => gap >= PERIOD[c][1] && gap <= PERIOD[c][2]);
    if (!cadence) continue;
    const need = cadence === "yearly" ? 2 : cadence === "quarterly" ? 2 : 3;
    if (xs.length < need) continue;
    const [, lo, hi] = PERIOD[cadence];
    const steady = gaps.filter((d) => d >= lo && d <= hi).length;
    if (steady < Math.max(1, gaps.length - 1)) continue;
    const amounts = xs.map((t) => t.cents);
    const med = median(amounts);
    const close = amounts.filter((a) => Math.abs(a - med) <= Math.max(100, med * 0.25)).length;
    if (close < amounts.length - 1) continue;
    const last = xs[xs.length - 1];
    if (now - last.at > PERIOD[cadence][0] * 1.6 * DAY) continue;
    const prev = xs[xs.length - 2];
    const r: Recurring = { mkey, merchant: last.merchant, category: last.category, cadence, cents: last.cents, lastAt: last.at, nextDue: nextAfter(last.at, cadence), currency: last.currency };
    if (prev && last.cents > prev.cents * 1.01 + 10) r.prevCents = prev.cents;
    out.push(r);
  }
  return out;
}

export interface FlagHit {
  kind: MoneyFlagKind;
  text: string;
}

export interface FlagOpts {
  home: string;
  /** A first charge at a new merchant from this many cents is flagged. */
  largeNewCents: number;
  /** The ledger's oldest transaction (new-merchant checks need ~30 days of history first). */
  oldestAt: number;
  /** An active bill for this merchant, if any. */
  bill?: { cents: number; name: string; cadence: Cadence };
}

/** One formatter per currency: making one for every charge was a tenth of a big statement import. */
const formatters = new Map<string, Intl.NumberFormat>();
export const fmtMoney = (cents: number, currency = "USD") => {
  try {
    let f = formatters.get(currency);
    if (!f) formatters.set(currency, (f = new Intl.NumberFormat("en-US", { style: "currency", currency })));
    return f.format(cents / 100);
  } catch {
    return `${currency} ${(cents / 100).toFixed(2)}`;
  }
};

/** Why a new charge is unusual, from the charges before it at the same merchant (`history`, any order) and nearby. */
export function checkCharge(t: TxLite, history: TxLite[], o: FlagOpts): FlagHit[] {
  if (t.cents <= 0 || (t.kind !== "purchase" && t.kind !== "fee")) return [];
  const hits: FlagHit[] = [];
  const amt = fmtMoney(t.cents, t.currency);
  const where = t.merchant ? ` at ${t.merchant}` : "";
  const before = history.filter((h) => h.id !== t.id && h.mkey === t.mkey && h.at < t.at && h.cents > 0);
  // Duplicate: the same amount at the same merchant within a day (alerts already merged across sources).
  const dup = history.find((h) => h.id !== t.id && h.mkey === t.mkey && !!t.mkey && h.cents === t.cents && Math.abs(h.at - t.at) < DAY);
  if (dup) hits.push({ kind: "duplicate", text: `${amt}${where} twice within a day. One may be a duplicate charge.` });
  if (t.mkey && !before.length && t.cents >= o.largeNewCents && t.at - o.oldestAt >= 30 * DAY)
    hits.push({ kind: "new_merchant_large", text: `${amt}${where}, a merchant you haven't paid before.` });
  if (before.length >= 3) {
    const med = median(before.map((h) => h.cents));
    if (t.cents > Math.max(med * 3, med + 5000)) hits.push({ kind: "above_usual", text: `${amt}${where}, far above the usual ${fmtMoney(med, t.currency)}.` });
  }
  if (t.foreign || (t.currency && t.currency !== o.home)) hits.push({ kind: "foreign", text: `${amt}${where} was a foreign charge.` });
  if (t.timed) {
    const h = new Date(t.at).getHours();
    if (h >= 1 && h < 5) hits.push({ kind: "odd_hour", text: `${amt}${where} at ${new Date(t.at).toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" })}.` });
  }
  const trialBefore = before.length > 0 && before.every((h) => h.cents <= 100 || h.trial);
  if ((trialBefore || (t.trial && !before.some((h) => h.cents > 100))) && t.cents > 100)
    hits.push({ kind: "trial_converted", text: `${t.merchant || "A free trial"} started charging: ${amt}.` });
  else if (o.bill && t.cents > o.bill.cents * 1.01 + 10) hits.push({ kind: "price_increase", text: `${o.bill.name} went up from ${fmtMoney(o.bill.cents, t.currency)} to ${amt}.` });
  return hits;
}
