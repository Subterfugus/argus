/**
 * The numbers behind a stock analysis, computed here rather than by the model: returns against the S&P 500,
 * trend, risk, the financial record, multiples against the stock's own past and its peers, a reverse DCF, and
 * the bull and bear points that follow from them by rule (each one quoting the figure it rests on).
 */
import { latest, type Bars, type ChartData, type Fundamentals, type FundType, type Point } from "./yahoo.ts";

const DAY = 86400;

// ───────────── price ─────────────

/** The last close at or before a time (unix seconds), else undefined. */
export function closeAt(b: Bars, t: number): number | undefined {
  let lo = 0;
  let hi = b.t.length - 1;
  if (hi < 0 || b.t[0]! > t) return undefined;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (b.t[mid]! <= t) lo = mid;
    else hi = mid - 1;
  }
  return b.c[lo];
}

/** Percent change from the close at `from` to `price`. */
export function retSince(b: Bars, from: number, price: number): number | undefined {
  const base = closeAt(b, from) ?? (b.t.length && b.t[0]! - from < 10 * DAY ? b.c[0] : undefined);
  return base ? (price / base - 1) * 100 : undefined;
}

export type ReturnKey = "1M" | "6M" | "YTD" | "1Y" | "5Y";
export const RETURN_KEYS: ReturnKey[] = ["1M", "6M", "YTD", "1Y", "5Y"];

/** Jan 1 of this year in the exchange's zone (unix seconds, at 00:00 UTC of that day: daily bars open later). */
export function yearStart(nowSec: number, zone: string): number {
  const y = Number(new Intl.DateTimeFormat("en-US", { timeZone: zone, year: "numeric" }).format(nowSec * 1000));
  return Date.UTC(y, 0, 1) / 1000 - 1;
}

export function since(key: ReturnKey, nowSec: number, zone: string): number {
  const d = new Date(nowSec * 1000);
  const back = (months: number) => {
    const x = new Date(d);
    x.setUTCMonth(x.getUTCMonth() - months);
    return Math.floor(x.getTime() / 1000);
  };
  switch (key) {
    case "1M":
      return back(1);
    case "6M":
      return back(6);
    case "1Y":
      return back(12);
    case "5Y":
      return back(60);
    case "YTD":
      return yearStart(nowSec, zone);
  }
}

/** 1M/6M/YTD/1Y from the daily bars, 5Y from the weekly ones. YTD's base is last year's final close. */
export function returns(daily: Bars | undefined, weekly: Bars | undefined, price: number, nowSec: number, zone: string): Partial<Record<ReturnKey, number>> {
  const out: Partial<Record<ReturnKey, number>> = {};
  for (const k of RETURN_KEYS) {
    const bars = k === "5Y" ? weekly : daily;
    if (!bars?.t.length) continue;
    const from = since(k, nowSec, zone);
    // Only when the history reaches back that far (a 2-year-old listing has no 5-year return).
    if (bars.t[0]! > from + 7 * DAY) continue;
    const r = retSince(bars, from, price);
    if (r !== undefined) out[k] = r;
  }
  return out;
}

export function sma(c: number[], n: number): number | undefined {
  if (c.length < n) return undefined;
  let s = 0;
  for (let i = c.length - n; i < c.length; i++) s += c[i]!;
  return s / n;
}

const logReturns = (c: number[]) => c.slice(1).map((x, i) => Math.log(x / c[i]!));

/** Annualised volatility of daily closes, in percent. */
export function volatility(c: number[]): number | undefined {
  const r = logReturns(c);
  if (r.length < 20) return undefined;
  const m = r.reduce((a, b) => a + b, 0) / r.length;
  const v = r.reduce((a, b) => a + (b - m) ** 2, 0) / (r.length - 1);
  return Math.sqrt(v * 252) * 100;
}

/** Largest peak-to-trough fall, as a negative percent (0 when it only rose). */
export function maxDrawdown(c: number[]): number | undefined {
  if (c.length < 2) return undefined;
  let peak = c[0]!;
  let worst = 0;
  for (const x of c) {
    if (x > peak) peak = x;
    worst = Math.min(worst, x / peak - 1);
  }
  return worst * 100;
}

const dayKey = (t: number) => Math.floor(t / DAY);

/** Beta against a benchmark from daily closes matched by calendar day. */
export function beta(stock: Bars, bench: Bars): number | undefined {
  const m = new Map<number, number>();
  bench.t.forEach((t, i) => m.set(dayKey(t), bench.c[i]!));
  const pairs: [number, number][] = [];
  stock.t.forEach((t, i) => {
    const b = m.get(dayKey(t));
    if (b !== undefined) pairs.push([stock.c[i]!, b]);
  });
  if (pairs.length < 40) return undefined;
  const rs: number[] = [];
  const rb: number[] = [];
  for (let i = 1; i < pairs.length; i++) {
    rs.push(pairs[i]![0] / pairs[i - 1]![0] - 1);
    rb.push(pairs[i]![1] / pairs[i - 1]![1] - 1);
  }
  const ms = rs.reduce((a, b) => a + b, 0) / rs.length;
  const mb = rb.reduce((a, b) => a + b, 0) / rb.length;
  let cov = 0;
  let vb = 0;
  for (let i = 0; i < rs.length; i++) {
    cov += (rs[i]! - ms) * (rb[i]! - mb);
    vb += (rb[i]! - mb) ** 2;
  }
  return vb > 0 ? cov / vb : undefined;
}

/** Dividends paid over the last 12 months per share, and the yield at this price. */
export function trailingDividend(c: ChartData | undefined, price: number, nowSec: number): { perShare: number; yieldPct: number } | undefined {
  const paid = (c?.dividends ?? []).filter((d) => d.t > nowSec - 365 * DAY);
  const per = paid.reduce((a, d) => a + d.amount, 0);
  return per > 0 && price > 0 ? { perShare: per, yieldPct: (per / price) * 100 } : undefined;
}

export interface PriceFacts {
  price: number;
  returns: Partial<Record<ReturnKey, number>>;
  bench: Partial<Record<ReturnKey, number>>;
  high52?: number;
  low52?: number;
  /** Where the price sits in the 52-week range, 0..100. */
  rangePos?: number;
  sma50?: number;
  sma200?: number;
  trend?: "up" | "down" | "mixed";
  vol?: number;
  drawdown?: number;
  beta?: number;
  dividend?: { perShare: number; yieldPct: number };
}

export function priceFacts(o: { price: number; daily?: ChartData; weekly?: ChartData; spyDaily?: ChartData; spyWeekly?: ChartData; spyPrice?: number; meta?: ChartData; nowSec: number }): PriceFacts {
  const zone = o.meta?.zone ?? o.daily?.zone ?? "America/New_York";
  const d = o.daily?.bars;
  const closes = d?.c ?? [];
  const year = d ? { t: d.t.filter((t) => t >= o.nowSec - 366 * DAY), c: d.c.filter((_, i) => d.t[i]! >= o.nowSec - 366 * DAY) } : undefined;
  let hi = o.meta?.high52 ?? o.daily?.high52;
  let lo = o.meta?.low52 ?? o.daily?.low52;
  if ((hi === undefined || lo === undefined) && year?.c.length) {
    hi = Math.max(...year.c, o.price);
    lo = Math.min(...year.c, o.price);
  }
  const s50 = sma(closes, 50);
  const s200 = sma(closes, 200);
  const trend = s50 !== undefined && s200 !== undefined ? (o.price > s50 && s50 > s200 ? "up" : o.price < s50 && s50 < s200 ? "down" : "mixed") : undefined;
  const spyPrice = o.spyPrice ?? o.spyDaily?.price;
  return {
    price: o.price,
    returns: returns(d, o.weekly?.bars, o.price, o.nowSec, zone),
    bench: spyPrice ? returns(o.spyDaily?.bars, o.spyWeekly?.bars, spyPrice, o.nowSec, zone) : {},
    high52: hi,
    low52: lo,
    rangePos: hi !== undefined && lo !== undefined && hi > lo ? Math.max(0, Math.min(100, ((o.price - lo) / (hi - lo)) * 100)) : undefined,
    sma50: s50,
    sma200: s200,
    trend,
    vol: year ? volatility(year.c) : undefined,
    drawdown: year ? maxDrawdown(year.c) : undefined,
    beta: year && o.spyDaily ? beta(year, o.spyDaily.bars) : undefined,
    dividend: trailingDividend(o.weekly, o.price, o.nowSec),
  };
}

// ───────────── financials ─────────────

export interface FinYear {
  label: string;
  /** YYYY-MM-DD the year (or the trailing 12 months) ended. */
  end: string;
  revenue?: number;
  netIncome?: number;
  fcf?: number;
  grossProfit?: number;
  operatingIncome?: number;
  eps?: number;
}

/** Fiscal years by end date, named for the calendar year they end in (NVIDIA's year to Jan 2026 is FY2026). */
export function finYears(f: Fundamentals): FinYear[] {
  const keys: [keyof FinYear, FundType][] = [
    ["revenue", "annualTotalRevenue"],
    ["netIncome", "annualNetIncome"],
    ["fcf", "annualFreeCashFlow"],
    ["grossProfit", "annualGrossProfit"],
    ["operatingIncome", "annualOperatingIncome"],
    ["eps", "annualDilutedEPS"],
  ];
  const byEnd = new Map<string, FinYear>();
  for (const [k, t] of keys)
    for (const p of f[t] ?? []) {
      const y = byEnd.get(p.date) ?? { label: `FY${p.date.slice(0, 4)}`, end: p.date };
      (y as unknown as Record<string, unknown>)[k] = p.value;
      byEnd.set(p.date, y);
    }
  return [...byEnd.values()].filter((y) => y.revenue !== undefined).sort((a, b) => a.end.localeCompare(b.end));
}

/** The trailing twelve months, when Yahoo has them and they end after the last fiscal year. */
export function ttm(f: Fundamentals, years: FinYear[]): FinYear | undefined {
  const rev = latest(f, "trailingTotalRevenue");
  if (!rev) return undefined;
  const last = years[years.length - 1];
  if (last && rev.date <= last.end) return undefined;
  return {
    label: "TTM",
    end: rev.date,
    revenue: rev.value,
    netIncome: latest(f, "trailingNetIncome")?.value,
    fcf: latest(f, "trailingFreeCashFlow")?.value,
    grossProfit: latest(f, "trailingGrossProfit")?.value,
    operatingIncome: latest(f, "trailingOperatingIncome")?.value,
    eps: latest(f, "trailingDilutedEPS")?.value,
  };
}

/** Compound annual growth between two values `years` apart (undefined when either isn't positive). */
export function cagr(from: number | undefined, to: number | undefined, years: number): number | undefined {
  if (!from || !to || from <= 0 || to <= 0 || years <= 0) return undefined;
  return ((to / from) ** (1 / years) - 1) * 100;
}

const yearsBetween = (a: string, b: string) => Math.round(((Date.parse(b) - Date.parse(a)) / (365.25 * DAY * 1000)) * 4) / 4;

export interface FinFacts {
  years: FinYear[];
  ttm?: FinYear;
  revenueCagr?: { pct: number; years: number; from: FinYear; to: FinYear };
  revenueGrowth?: number;
  margins: { gross?: number; operating?: number; net?: number; fcf?: number; basis: string };
  /** Net margin of the last two fiscal years (for "margins are slipping"). */
  lastNetMargin?: number;
  prevNetMargin?: number;
  cash?: number;
  debt?: number;
  shares?: number;
  sharesChange?: { pct: number; years: number };
  ebitda?: number;
}

const pctOf = (a?: number, b?: number) => (a !== undefined && b ? (a / b) * 100 : undefined);

export function finFacts(f: Fundamentals): FinFacts {
  const years = finYears(f);
  const t = ttm(f, years);
  const first = years[0];
  const last = years[years.length - 1];
  const span = first && last && first !== last ? yearsBetween(first.end, last.end) : 0;
  const g = first && last ? cagr(first.revenue, last.revenue, span) : undefined;
  const prev = years[years.length - 2];
  const basis = t ?? last;
  const sh = f.annualOrdinarySharesNumber ?? f.annualDilutedAverageShares;
  const shNow = latest(f, "quarterlyOrdinarySharesNumber") ?? (sh ? sh[sh.length - 1] : undefined);
  const sharesChange = sh && sh.length >= 2 && shNow ? { pct: (shNow.value / sh[0]!.value - 1) * 100, years: yearsBetween(sh[0]!.date, shNow.date) } : undefined;
  return {
    years,
    ttm: t,
    revenueCagr: g !== undefined && first && last ? { pct: g, years: span, from: first, to: last } : undefined,
    revenueGrowth: prev && last ? pctOf((last.revenue ?? 0) - (prev.revenue ?? 0), prev.revenue) : undefined,
    margins: {
      gross: pctOf(basis?.grossProfit, basis?.revenue),
      operating: pctOf(basis?.operatingIncome, basis?.revenue),
      net: pctOf(basis?.netIncome, basis?.revenue),
      fcf: pctOf(basis?.fcf, basis?.revenue),
      basis: basis?.label ?? "",
    },
    lastNetMargin: pctOf(last?.netIncome, last?.revenue),
    prevNetMargin: pctOf(prev?.netIncome, prev?.revenue),
    cash: (latest(f, "quarterlyCashCashEquivalentsAndShortTermInvestments") ?? latest(f, "annualCashCashEquivalentsAndShortTermInvestments"))?.value,
    debt: (latest(f, "quarterlyTotalDebt") ?? latest(f, "annualTotalDebt"))?.value,
    shares: shNow?.value,
    sharesChange,
    ebitda: (latest(f, "trailingEBITDA") ?? latest(f, "annualEBITDA"))?.value,
  };
}

// ───────────── valuation ─────────────

export interface Multiple {
  now?: number;
  /** Past values (fiscal-year ends and the last quarters). */
  history: Point[];
  low?: number;
  median?: number;
  high?: number;
}

export interface Valuation {
  marketCap?: number;
  ev?: number;
  pe: Multiple;
  forwardPe?: number;
  ps: Multiple;
  evEbitda: Multiple;
  pb?: number;
  peg?: number;
  fcfYield?: number;
  /** "FY2023–FY2026 and the last 4 quarters". */
  historyNote?: string;
}

export function median(xs: number[]): number | undefined {
  const s = xs.filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
  if (!s.length) return undefined;
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1]! + s[m]!) / 2;
}

function multiple(now: number | undefined, history: Point[]): Multiple {
  const v = history.map((p) => p.value).filter((x) => x > 0 && x < 2000);
  return { now, history, low: v.length >= 2 ? Math.min(...v) : undefined, median: v.length >= 2 ? median(v) : undefined, high: v.length >= 2 ? Math.max(...v) : undefined };
}

const toSec = (date: string) => Date.parse(`${date}T21:00:00Z`) / 1000;

/** Multiples now (from today's price) and at each past fiscal-year end and quarter end. */
export function valuation(f: Fundamentals, fin: FinFacts, price: number, weekly: Bars | undefined): Valuation {
  const shares = fin.shares;
  const mcap = shares ? shares * price : latest(f, "trailingMarketCap")?.value;
  const netDebt = fin.debt !== undefined || fin.cash !== undefined ? (fin.debt ?? 0) - (fin.cash ?? 0) : undefined;
  const ev = mcap !== undefined && netDebt !== undefined ? mcap + netDebt : latest(f, "trailingEnterpriseValue")?.value;
  const basis = fin.ttm ?? fin.years[fin.years.length - 1];
  const eps = latest(f, "trailingDilutedEPS")?.value ?? basis?.eps;
  const peNow = eps && eps > 0 ? price / eps : eps !== undefined && eps <= 0 ? undefined : latest(f, "trailingPeRatio")?.value;
  const psNow = mcap && basis?.revenue ? mcap / basis.revenue : latest(f, "trailingPsRatio")?.value;
  // No multiple of a loss: negative EBITDA leaves EV/EBITDA empty.
  const yahooEvEb = latest(f, "trailingEnterprisesValueEBITDARatio")?.value;
  const evebNow = fin.ebitda !== undefined && fin.ebitda <= 0 ? undefined : ev && fin.ebitda ? ev / fin.ebitda : yahooEvEb !== undefined && yahooEvEb > 0 ? yahooEvEb : undefined;

  // Past values: the fiscal-year ends (price that week ÷ that year's figures), then the quarterly ratios Yahoo has.
  const peH: Point[] = [];
  const psH: Point[] = [];
  const avgShares = new Map((f.annualDilutedAverageShares ?? []).map((p) => [p.date, p.value]));
  for (const y of fin.years) {
    const px = weekly ? closeAt(weekly, toSec(y.end)) : undefined;
    if (!px || !weekly || weekly.t[0]! > toSec(y.end)) continue;
    if (y.eps && y.eps > 0) peH.push({ date: y.end, value: px / y.eps });
    const sh = avgShares.get(y.end);
    if (sh && y.revenue) psH.push({ date: y.end, value: (px * sh) / y.revenue });
  }
  const q = (k: FundType) => (f[k] ?? []).filter((p) => !fin.years.some((y) => y.end === p.date));
  const peHist = [...peH, ...q("quarterlyPeRatio")].sort((a, b) => a.date.localeCompare(b.date));
  const psHist = [...psH, ...q("quarterlyPsRatio")].sort((a, b) => a.date.localeCompare(b.date));
  const evHist = [...(f.quarterlyEnterprisesValueEBITDARatio ?? [])];
  const fyN = peH.length || psH.length;
  const qN = Math.max(q("quarterlyPeRatio").length, q("quarterlyPsRatio").length);
  const yrs = fin.years.filter((y) => peH.some((p) => p.date === y.end) || psH.some((p) => p.date === y.end));
  const historyNote =
    fyN || qN
      ? [yrs.length ? (yrs.length > 1 ? `${yrs[0]!.label}–${yrs[yrs.length - 1]!.label} year ends` : `${yrs[0]!.label} year end`) : "", qN ? `the last ${qN} quarter${qN === 1 ? "" : "s"}` : ""].filter(Boolean).join(" and ")
      : undefined;
  return {
    marketCap: mcap,
    ev,
    pe: multiple(peNow, peHist),
    forwardPe: latest(f, "trailingForwardPeRatio")?.value,
    ps: multiple(psNow, psHist),
    evEbitda: multiple(evebNow, evHist),
    pb: latest(f, "trailingPbRatio")?.value,
    peg: latest(f, "trailingPegRatio")?.value,
    fcfYield: mcap && basis?.fcf !== undefined ? (basis.fcf / mcap) * 100 : undefined,
    historyNote,
  };
}

// ───────────── reverse DCF ─────────────

export const DCF = { discount: 0.09, terminal: 0.03, years: 10 };

/** Enterprise value of `fcf` growing at `g` for 10 years, then at the terminal rate, discounted at 9%. */
export function dcfValue(fcf: number, g: number, o = DCF): number {
  let v = 0;
  let cf = fcf;
  for (let y = 1; y <= o.years; y++) {
    cf *= 1 + g;
    v += cf / (1 + o.discount) ** y;
  }
  const tv = (cf * (1 + o.terminal)) / (o.discount - o.terminal);
  return v + tv / (1 + o.discount) ** o.years;
}

/** The yearly FCF growth for 10 years that makes the DCF value equal today's enterprise value (percent). */
export function impliedGrowth(fcf: number | undefined, ev: number | undefined, o = DCF): number | undefined {
  if (!fcf || !ev || fcf <= 0 || ev <= 0) return undefined;
  let lo = -0.5;
  let hi = 1.5;
  if (dcfValue(fcf, hi, o) < ev) return undefined; // beyond 150% a year: not a meaningful answer
  if (dcfValue(fcf, lo, o) > ev) return lo * 100;
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (dcfValue(fcf, mid, o) < ev) lo = mid;
    else hi = mid;
  }
  return ((lo + hi) / 2) * 100;
}

// ───────────── bull and bear ─────────────

export interface Peers {
  symbols: string[];
  pe: (number | null)[];
  ps: (number | null)[];
  evEbitda: (number | null)[];
  fcfYield: (number | null)[];
}

export interface Case {
  bull: string[];
  bear: string[];
}

export interface CaseInput {
  name: string;
  currency: string;
  price: PriceFacts;
  fin?: FinFacts;
  val?: Valuation;
  implied?: number;
  peers?: Peers;
  targetMean?: number;
  analysts?: number;
  equity: boolean;
}

const p1 = (n: number) => `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(Math.abs(n) < 10 ? 1 : 0)}%`;
const pc = (n: number) => `${n < 0 ? "−" : ""}${Math.abs(n).toFixed(Math.abs(n) < 10 ? 1 : 0)}%`;
const x1 = (n: number) => `${n.toFixed(n < 10 ? 1 : 0)}×`;

const BIG_UNITS: [number, string][] = [
  [1e12, "T"],
  [1e9, "B"],
  [1e6, "M"],
  [1e3, "K"],
  [1, ""],
];

/** "$1.2T", "$61B", "£850M". */
export function bigMoney(n: number, currency = "USD"): string {
  const sym = ({ USD: "$", GBP: "£", EUR: "€", JPY: "¥", CAD: "C$", AUD: "A$" } as Record<string, string>)[currency] ?? "";
  const a = Math.abs(n);
  let k = BIG_UNITS.findIndex(([x]) => a >= x);
  if (k < 0) k = BIG_UNITS.length - 1;
  // 999.7B rounds to "1000": that's $1T (it read "$1000B").
  if (k > 0 && Math.round(a / BIG_UNITS[k]![0]) >= 1000) k--;
  const [d, u] = BIG_UNITS[k]!;
  const v = a / d;
  const s = `${v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2).replace(/\.0+$|(\.\d*?)0+$/, "$1")}${u}`;
  return `${n < 0 ? "−" : ""}${sym}${s}${sym ? "" : ` ${currency}`}`;
}

export function money(n: number, currency = "USD"): string {
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, maximumFractionDigits: n >= 1000 ? 0 : 2 }).format(n);
  } catch {
    return `${n.toFixed(2)} ${currency}`;
  }
}

/** Bull and bear points by rule, strongest first, at most 5 each. Every one names its number. */
export function bullBear(i: CaseInput): Case {
  const bull: [number, string][] = [];
  const bear: [number, string][] = [];
  const { price: p, fin, val } = i;
  const cur = i.currency;

  // Growth and profitability.
  if (fin?.revenueCagr) {
    const g = fin.revenueCagr;
    const span = `${g.from.label}–${g.to.label}`;
    if (g.pct >= 15) bull.push([g.pct >= 30 ? 9 : 7, `Revenue grew ${pc(g.pct)} a year, ${bigMoney(g.from.revenue!, cur)} to ${bigMoney(g.to.revenue!, cur)} (${span}).`]);
    else if (g.pct < 0) bear.push([7, `Revenue shrank ${pc(-g.pct)} a year, ${bigMoney(g.from.revenue!, cur)} to ${bigMoney(g.to.revenue!, cur)} (${span}).`]);
    else if (g.pct < 4) bear.push([3, `Slow growth: revenue up ${pc(g.pct)} a year (${span}).`]);
  }
  if (fin?.revenueGrowth !== undefined && fin.revenueGrowth < -3 && !(fin.revenueCagr && fin.revenueCagr.pct < 0)) bear.push([6, `Revenue fell ${pc(-fin.revenueGrowth)} in the latest fiscal year.`]);
  const m = fin?.margins;
  if (m?.net !== undefined) {
    if (m.net >= 20) bull.push([m.net >= 35 ? 8 : 6, `Very profitable: ${pc(m.net)} net margin (${m.basis}).`]);
    else if (m.net < 0) bear.push([8, `Loss-making: ${pc(m.net)} net margin (${m.basis}).`]);
  }
  if (fin?.lastNetMargin !== undefined && fin.prevNetMargin !== undefined && fin.lastNetMargin < fin.prevNetMargin - 5)
    bear.push([5, `Margins are slipping: net margin ${pc(fin.lastNetMargin)} in ${fin.years[fin.years.length - 1]!.label}, from ${pc(fin.prevNetMargin)} the year before.`]);
  if (m?.fcf !== undefined) {
    if (m.fcf >= 20) bull.push([5, `Strong cash generation: free cash flow is ${pc(m.fcf)} of revenue.`]);
    else if (m.fcf < 0) bear.push([7, `Burning cash: free cash flow is ${pc(m.fcf)} of revenue (${m.basis}).`]);
  }
  if (fin?.cash !== undefined && fin.debt !== undefined) {
    const net = fin.cash - fin.debt;
    if (net > 0 && fin.cash >= 1.5 * fin.debt) bull.push([4, `Net cash of ${bigMoney(net, cur)} (cash ${bigMoney(fin.cash, cur)}, debt ${bigMoney(fin.debt, cur)}).`]);
    else if (fin.ebitda && fin.ebitda > 0 && -net / fin.ebitda > 3) bear.push([6, `Heavy debt: net debt of ${bigMoney(-net, cur)} is ${x1(-net / fin.ebitda)} EBITDA.`]);
  }
  if (fin?.sharesChange && fin.sharesChange.years >= 1) {
    const s = fin.sharesChange;
    if (s.pct <= -2) bull.push([3, `Buybacks: share count down ${pc(-s.pct)} in about ${Math.round(s.years)} years.`]);
    else if (s.pct >= 4) bear.push([4, `Dilution: share count up ${pc(s.pct)} in about ${Math.round(s.years)} years.`]);
  }

  // Valuation.
  const pe = val?.pe;
  if (pe?.now !== undefined && pe.median !== undefined) {
    if (pe.now < pe.median * 0.8) bull.push([7, `Cheaper than its own past: P/E ${x1(pe.now)} against a median of ${x1(pe.median)} (${val!.historyNote}).`]);
    else if (pe.now > pe.median * 1.25) bear.push([6, `Dearer than its own past: P/E ${x1(pe.now)} against a median of ${x1(pe.median)} (${val!.historyNote}).`]);
  }
  // Sales multiple against its own past, when earnings didn't already say it (or there are none).
  const ps = val?.ps;
  const peSaid = pe?.now !== undefined && pe.median !== undefined && (pe.now < pe.median * 0.8 || pe.now > pe.median * 1.25);
  if (!peSaid && ps?.now !== undefined && ps.median !== undefined) {
    if (ps.now > ps.median * 1.25) bear.push([5, `Dearer than its own past: ${x1(ps.now)} sales against a median of ${x1(ps.median)} (${val!.historyNote}).`]);
    else if (ps.now < ps.median * 0.75) bull.push([5, `Cheaper than its own past: ${x1(ps.now)} sales against a median of ${x1(ps.median)} (${val!.historyNote}).`]);
  }
  const peerPe = i.peers ? median(i.peers.pe.filter((x): x is number => x !== null && x > 0)) : undefined;
  if (pe?.now !== undefined && peerPe !== undefined) {
    if (pe.now < peerPe * 0.75) bull.push([6, `P/E ${x1(pe.now)} is below its peers' median of ${x1(peerPe)} (${i.peers!.symbols.join(", ")}).`]);
    else if (pe.now > peerPe * 1.4) bear.push([5, `P/E ${x1(pe.now)} is well above its peers' median of ${x1(peerPe)} (${i.peers!.symbols.join(", ")}).`]);
  }
  if (pe?.now !== undefined && pe.now > 45) bear.push([6, `A rich price: ${x1(pe.now)} trailing earnings.`]);
  else if (val?.ps.now !== undefined && val.ps.now > 15) bear.push([5, `A rich price: ${x1(val.ps.now)} sales.`]);
  if (val?.peg !== undefined && val.peg > 0 && val.peg < 1) bull.push([4, `PEG ratio of ${val.peg.toFixed(2)}: the P/E is low for the expected growth.`]);
  if (val?.fcfYield !== undefined && val.fcfYield >= 5) bull.push([5, `Free-cash-flow yield of ${pc(val.fcfYield)} at today's price.`]);
  if (i.implied !== undefined) {
    const hist = fin?.revenueCagr?.pct;
    if (i.implied >= 20) bear.push([7, `The price assumes ~${pc(i.implied)} free-cash-flow growth a year for 10 years (reverse DCF).`]);
    else if (hist !== undefined && i.implied >= 8 && i.implied > hist + 5) bear.push([6, `The price assumes ~${pc(i.implied)} free-cash-flow growth a year for 10 years, faster than the ${pc(hist)} a year revenue grew so far (reverse DCF).`]);
    else if (hist !== undefined && i.implied < hist - 5 && i.implied < 12) bull.push([6, `The price assumes only ~${pc(i.implied)} free-cash-flow growth a year for 10 years, against ${pc(hist)} revenue growth so far (reverse DCF).`]);
  }
  if (p.dividend && p.dividend.yieldPct >= 2.5) bull.push([4, `Pays a ${pc(p.dividend.yieldPct)} dividend yield (${money(p.dividend.perShare, cur)} a share over the last year).`]);
  if (i.targetMean && i.analysts && i.analysts >= 3) {
    const up = (i.targetMean / p.price - 1) * 100;
    if (up >= 15) bull.push([3, `Analysts' mean target of ${money(i.targetMean, cur)} is ${pc(up)} above the price (${i.analysts} analysts).`]);
    else if (up <= -5) bear.push([3, `Analysts' mean target of ${money(i.targetMean, cur)} is ${pc(-up)} below the price (${i.analysts} analysts).`]);
  }

  // Price action and risk.
  const r1 = p.returns["1Y"];
  const b1 = p.bench["1Y"];
  if (r1 !== undefined && b1 !== undefined) {
    if (r1 - b1 >= 10) bull.push([5, `Beat the S&P 500 over the year: ${p1(r1)} against ${p1(b1)}.`]);
    else if (r1 - b1 <= -10) bear.push([5, `Lagged the S&P 500 over the year: ${p1(r1)} against ${p1(b1)}.`]);
  }
  if (p.trend === "up" && p.sma200) bull.push([4, `Uptrend: the price is above its 50-day (${money(p.sma50!, cur)}) and 200-day (${money(p.sma200, cur)}) averages.`]);
  else if (p.trend === "down" && p.sma200) bear.push([4, `Downtrend: the price is below its 50-day (${money(p.sma50!, cur)}) and 200-day (${money(p.sma200, cur)}) averages.`]);
  if (p.drawdown !== undefined && p.drawdown <= -30) bear.push([5, `Big swings: it fell ${pc(-p.drawdown)} from a peak within the last year.`]);
  if (p.vol !== undefined && p.vol >= 50) bear.push([4, `Volatile: ${pc(p.vol)} annualised volatility.`]);
  if (p.beta !== undefined && p.beta >= 1.5) bear.push([3, `Moves ${p.beta.toFixed(1)}× as much as the market (beta).`]);
  else if (p.beta !== undefined && p.beta <= 0.7 && p.vol !== undefined && p.vol < 25) bull.push([3, `Steady: ${pc(p.vol)} volatility, and it hardly moves with the market (beta ${p.beta.toFixed(2).replace("-", "−")}).`]);
  if (p.rangePos !== undefined && p.low52 !== undefined && p.high52 !== undefined) {
    if (p.rangePos <= 15) bear.push([3, `Near its 52-week low of ${money(p.low52, cur)} (high ${money(p.high52, cur)}).`]);
    else if (p.rangePos >= 90 && i.equity) bull.push([2, `Near its 52-week high of ${money(p.high52, cur)}: momentum is with it.`]);
  }

  const top = (xs: [number, string][]) =>
    xs
      .map((x, k) => [x[0], k, x[1]] as const)
      .sort((a, b) => b[0] - a[0] || a[1] - b[1])
      .slice(0, 5)
      .map((x) => x[2]);
  return { bull: top(bull), bear: top(bear) };
}
