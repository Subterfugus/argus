/**
 * Yahoo Finance's keyless endpoints, parsed into plain shapes: the chart API (prices, dividends), search (name →
 * symbol, sector, headlines), the fundamentals time series (statements and multiples, no crumb needed), the
 * "people also watch" list, and quoteSummary (earnings date, analyst targets), which needs a cookie + crumb and is
 * best effort only. Everything here is pure parsing plus URL building; fetching and caching live in data.ts.
 */

export const YAHOO_CHART = "https://query1.finance.yahoo.com/v8/finance/chart/";

export type ChartRange = "1d" | "5d" | "1y" | "5y";
const INTERVAL: Record<ChartRange, string> = { "1d": "5m", "5d": "30m", "1y": "1d", "5y": "1wk" };

export function chartUrl(sym: string, range: ChartRange): string {
  return `${YAHOO_CHART}${encodeURIComponent(sym)}?range=${range}&interval=${INTERVAL[range]}&includePrePost=false${range === "5y" ? "&events=div%2Csplit" : ""}`;
}

export const searchUrl = (q: string) => `https://query1.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(q)}&quotesCount=6&newsCount=8&enableFuzzyQuery=false`;
export const recsUrl = (sym: string) => `https://query2.finance.yahoo.com/v6/finance/recommendationsbysymbol/${encodeURIComponent(sym)}`;

/** The fundamentals series asked for (annual statements, the latest quarters, trailing figures and multiples). */
export const FUND_TYPES = [
  "annualTotalRevenue",
  "annualNetIncome",
  "annualFreeCashFlow",
  "annualDilutedEPS",
  "annualGrossProfit",
  "annualOperatingIncome",
  "annualEBITDA",
  "annualTotalDebt",
  "annualCashCashEquivalentsAndShortTermInvestments",
  "annualDilutedAverageShares",
  "annualOrdinarySharesNumber",
  "annualCashDividendsPaid",
  "quarterlyTotalDebt",
  "quarterlyCashCashEquivalentsAndShortTermInvestments",
  "quarterlyOrdinarySharesNumber",
  "quarterlyPeRatio",
  "quarterlyPsRatio",
  "quarterlyEnterprisesValueEBITDARatio",
  "trailingTotalRevenue",
  "trailingNetIncome",
  "trailingFreeCashFlow",
  "trailingDilutedEPS",
  "trailingEBITDA",
  "trailingGrossProfit",
  "trailingOperatingIncome",
  "trailingPeRatio",
  "trailingForwardPeRatio",
  "trailingPsRatio",
  "trailingPbRatio",
  "trailingPegRatio",
  "trailingEnterprisesValueEBITDARatio",
  "trailingMarketCap",
  "trailingEnterpriseValue",
] as const;
export type FundType = (typeof FUND_TYPES)[number];

/** Six years back to now: Yahoo returns the last four fiscal years and five quarters whatever the window. */
export function fundamentalsUrl(sym: string, nowMs: number): string {
  const p2 = Math.floor(nowMs / 1000 / 86400) * 86400 + 86400;
  const p1 = p2 - 6 * 366 * 86400;
  return `https://query2.finance.yahoo.com/ws/fundamentals-timeseries/v1/finance/timeseries/${encodeURIComponent(sym)}?type=${FUND_TYPES.join(",")}&period1=${p1}&period2=${p2}`;
}

export const CRUMB_COOKIE_URL = "https://fc.yahoo.com/";
export const CRUMB_URL = "https://query2.finance.yahoo.com/v1/test/getcrumb";
export const quoteSummaryUrl = (sym: string, crumb: string) =>
  `https://query2.finance.yahoo.com/v10/finance/quoteSummary/${encodeURIComponent(sym)}?modules=calendarEvents%2CfinancialData%2CsummaryDetail&crumb=${encodeURIComponent(crumb)}`;

// ───────────── chart ─────────────

export interface Bars {
  /** Unix seconds. */
  t: number[];
  c: number[];
}

export interface ChartData {
  symbol: string;
  /** The main currency (GBP for a London stock Yahoo quotes in pence). */
  currency: string;
  /** Set when Yahoo quoted in minor units (pence, cents): what prices here were divided by. */
  minorUnits?: number;
  exchange?: string;
  instrument?: string;
  name?: string;
  price?: number;
  prevClose?: number;
  /** Unix seconds of the last price. */
  marketTime?: number;
  zone: string;
  high52?: number;
  low52?: number;
  /** pre / regular / post windows of the current session (unix seconds). */
  periods?: { pre?: [number, number]; regular?: [number, number]; post?: [number, number] };
  bars: Bars;
  /** Dividends paid (5y chart with events): unix seconds and amount. */
  dividends: { t: number; amount: number }[];
}

type Obj = Record<string, unknown>;
const num = (v: unknown): number | undefined => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown): string | undefined => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const obj = (v: unknown): Obj | undefined => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : undefined);

function span(p: unknown): [number, number] | undefined {
  const o = obj(p);
  const s = num(o?.start);
  const e = num(o?.end);
  return s !== undefined && e !== undefined ? [s, e] : undefined;
}

/** A chart response → its meta and the bars that have a close (Yahoo leaves nulls for missing minutes). */
export function parseChart(j: unknown): ChartData | undefined {
  const r = obj((obj(obj(j)?.chart)?.result as unknown[] | undefined)?.[0]);
  const m = obj(r?.meta);
  if (!r || !m) return undefined;
  const ts = (Array.isArray(r.timestamp) ? r.timestamp : []) as unknown[];
  const q = obj(((obj(r.indicators)?.quote as unknown[] | undefined) ?? [])[0]);
  const adj = obj(((obj(r.indicators)?.adjclose as unknown[] | undefined) ?? [])[0]);
  void adj; // closes are split-adjusted already; dividends are handled apart, so the plain close is used
  const closes = (Array.isArray(q?.close) ? q.close : []) as unknown[];
  const bars: Bars = { t: [], c: [] };
  ts.forEach((t, i) => {
    const c = num(closes[i]);
    const tt = num(t);
    if (c !== undefined && c > 0 && tt !== undefined) {
      bars.t.push(tt);
      bars.c.push(c);
    }
  });
  const divs = obj(obj(r.events)?.dividends);
  const dividends = divs
    ? Object.values(divs)
        .map((d) => ({ t: num(obj(d)?.date) ?? 0, amount: num(obj(d)?.amount) ?? 0 }))
        .filter((d) => d.t > 0 && d.amount > 0)
        .sort((a, b) => a.t - b.t)
    : [];
  const ctp = obj(m.currentTradingPeriod);
  // London quotes in pence, Johannesburg in cents, Tel Aviv in agorot: everything here is in the main currency.
  const { currency, divisor } = majorCurrency(str(m.currency));
  const d = (n: number | undefined) => (n === undefined || divisor === 1 ? n : n / divisor);
  if (divisor !== 1) {
    bars.c = bars.c.map((c) => c / divisor);
    for (const x of dividends) x.amount /= divisor;
  }
  return {
    symbol: str(m.symbol) ?? "",
    currency,
    ...(divisor !== 1 ? { minorUnits: divisor } : {}),
    exchange: str(m.fullExchangeName) ?? str(m.exchangeName),
    instrument: str(m.instrumentType),
    name: str(m.longName) ?? str(m.shortName),
    price: d(num(m.regularMarketPrice)),
    prevClose: d(num(m.previousClose) ?? num(m.chartPreviousClose)),
    marketTime: num(m.regularMarketTime),
    zone: str(m.exchangeTimezoneName) ?? "America/New_York",
    high52: d(num(m.fiftyTwoWeekHigh)),
    low52: d(num(m.fiftyTwoWeekLow)),
    periods: ctp ? { pre: span(ctp.pre), regular: span(ctp.regular), post: span(ctp.post) } : undefined,
    bars,
    dividends,
  };
}

/**
 * Yahoo's currency for a quote → the main currency and what to divide by. London prices are in pence ("GBp", also
 * written GBX), Johannesburg's in cents ("ZAc") and Tel Aviv's in agorot ("ILA"); read as pounds they were 100×
 * too high. Upper-casing first turned "GBp" into "GBP", which hid it.
 */
export function majorCurrency(raw: string | undefined): { currency: string; divisor: number } {
  const c = (raw ?? "").trim();
  if (!c) return { currency: "USD", divisor: 1 };
  if (c === "GBp" || /^GBX$/i.test(c)) return { currency: "GBP", divisor: 100 };
  if (c === "ZAc" || /^ZAC$/i.test(c)) return { currency: "ZAR", divisor: 100 };
  if (/^ILA$/i.test(c) || c === "ILs") return { currency: "ILS", divisor: 100 };
  return { currency: c.toUpperCase(), divisor: 1 };
}

/** Where the market is now, from the session windows the chart reports. */
export function marketState(c: ChartData, nowSec: number): "pre" | "open" | "post" | "closed" {
  const p = c.periods;
  const inside = (w?: [number, number]) => !!w && nowSec >= w[0] && nowSec < w[1];
  if (inside(p?.regular)) return "open";
  if (inside(p?.pre)) return "pre";
  if (inside(p?.post)) return "post";
  return "closed";
}

// ───────────── search ─────────────

export interface SearchQuote {
  symbol: string;
  name?: string;
  type?: string;
  exchange?: string;
  exchangeCode?: string;
  sector?: string;
  industry?: string;
}
export interface Headline {
  title: string;
  outlet?: string;
  url: string;
  /** Unix seconds. */
  time?: number;
  tickers: string[];
}

export function parseSearch(j: unknown): { quotes: SearchQuote[]; news: Headline[] } {
  const o = obj(j);
  const quotes = ((Array.isArray(o?.quotes) ? o.quotes : []) as unknown[])
    .map(obj)
    .filter((q): q is Obj => !!q && !!str(q.symbol))
    .map((q) => ({
      symbol: str(q.symbol)!,
      name: str(q.longname) ?? str(q.shortname),
      type: str(q.quoteType),
      exchange: str(q.exchDisp),
      exchangeCode: str(q.exchange),
      sector: str(q.sectorDisp) ?? str(q.sector),
      industry: str(q.industryDisp) ?? str(q.industry),
    }));
  const news = ((Array.isArray(o?.news) ? o.news : []) as unknown[])
    .map(obj)
    .filter((n): n is Obj => !!n && !!str(n.title) && /^https:\/\//.test(str(n.link) ?? ""))
    .map((n) => ({
      title: str(n.title)!,
      outlet: str(n.publisher),
      url: str(n.link)!,
      time: num(n.providerPublishTime),
      tickers: ((Array.isArray(n.relatedTickers) ? n.relatedTickers : []) as unknown[]).filter((t): t is string => typeof t === "string"),
    }));
  return { quotes, news };
}

/** US listings first: a bare "Nvidia" means NVDA on Nasdaq, not NVDA.TO. */
const US_EXCHANGES = new Set(["NMS", "NGM", "NCM", "NYQ", "ASE", "PCX", "BTS", "NAS", "NYS", "PNK", "OQX", "OEM", "OQB"]);
const USABLE = new Set(["EQUITY", "ETF", "MUTUALFUND", "INDEX", "CRYPTOCURRENCY"]);

/** The listing a query means: the exact symbol when it is one, else the best usable match (US listings first). */
export function pickQuote(query: string, quotes: SearchQuote[]): SearchQuote | undefined {
  const q = query.trim().replace(/^\$/, "").toUpperCase();
  const usable = quotes.filter((x) => USABLE.has((x.type ?? "").toUpperCase()));
  const exact = usable.find((x) => x.symbol.toUpperCase() === q || x.symbol.toUpperCase() === q.replace(/\./g, "-"));
  if (exact) return exact;
  // A name: the first US equity or fund, else the first usable listing.
  return usable.find((x) => US_EXCHANGES.has(x.exchangeCode ?? "") && !x.symbol.includes(".")) ?? usable[0];
}

// ───────────── fundamentals ─────────────

export interface Point {
  /** YYYY-MM-DD */
  date: string;
  value: number;
}
export type Fundamentals = Partial<Record<FundType, Point[]>> & { currency?: string };

export function parseFundamentals(j: unknown): Fundamentals {
  const out: Fundamentals = {};
  const res = (obj(obj(j)?.timeseries)?.result ?? []) as unknown[];
  for (const r of res.map(obj)) {
    const type = (((obj(r?.meta)?.type as unknown[] | undefined) ?? [])[0] ?? "") as string;
    if (!(FUND_TYPES as readonly string[]).includes(type)) continue;
    const arr = ((r?.[type] as unknown[] | undefined) ?? []).map(obj);
    const pts: Point[] = [];
    for (const p of arr) {
      const v = num(obj(p?.reportedValue)?.raw);
      const d = str(p?.asOfDate);
      if (v !== undefined && d) pts.push({ date: d, value: v });
      const cur = str(p?.currencyCode);
      if (cur && !out.currency && !/Ratio$/.test(type)) out.currency = cur.toUpperCase();
    }
    pts.sort((a, b) => a.date.localeCompare(b.date));
    if (pts.length) out[type as FundType] = pts;
  }
  return out;
}

export const latest = (f: Fundamentals, k: FundType): Point | undefined => f[k]?.[f[k]!.length - 1];

// ───────────── recommendations, quoteSummary ─────────────

export function parseRecs(j: unknown): string[] {
  const r = obj(((obj(obj(j)?.finance)?.result as unknown[] | undefined) ?? [])[0]);
  return ((r?.recommendedSymbols as unknown[] | undefined) ?? []).map((x) => str(obj(x)?.symbol)).filter((s): s is string => !!s);
}

export interface Summary {
  /** Unix seconds. */
  earningsDate?: number;
  earningsEstimate?: boolean;
  targetMean?: number;
  targetLow?: number;
  targetHigh?: number;
  analysts?: number;
  recommendation?: string;
  dividendYield?: number;
  payoutRatio?: number;
}

export function parseQuoteSummary(j: unknown, nowSec: number): Summary | undefined {
  const r = obj(((obj(obj(j)?.quoteSummary)?.result as unknown[] | undefined) ?? [])[0]);
  if (!r) return undefined;
  const raw = (v: unknown) => num(obj(v)?.raw) ?? num(v);
  const cal = obj(obj(r.calendarEvents)?.earnings);
  const dates = ((cal?.earningsDate as unknown[] | undefined) ?? []).map(raw).filter((d): d is number => d !== undefined && d > nowSec - 86400);
  const fin = obj(r.financialData);
  const sd = obj(r.summaryDetail);
  const s: Summary = {
    earningsDate: dates.length ? Math.min(...dates) : undefined,
    earningsEstimate: cal?.isEarningsDateEstimate === true,
    targetMean: raw(fin?.targetMeanPrice),
    targetLow: raw(fin?.targetLowPrice),
    targetHigh: raw(fin?.targetHighPrice),
    analysts: raw(fin?.numberOfAnalystOpinions),
    recommendation: str(fin?.recommendationKey)?.replace(/_/g, " "),
    dividendYield: raw(sd?.dividendYield),
    payoutRatio: raw(sd?.payoutRatio),
  };
  return s;
}

/** "A3=d=...; Expires=..." headers → a Cookie header value. */
export function cookieHeader(setCookie: string[] | undefined): string | undefined {
  const parts = (setCookie ?? []).map((c) => c.split(";")[0]!.trim()).filter((c) => /^[^=\s]+=/.test(c));
  return parts.length ? parts.join("; ") : undefined;
}
