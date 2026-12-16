/**
 * Fetching for stock analysis: every request goes through the watchers' guarded fetch (public hosts only, size
 * and time limits), is cached in memory (prices 60 s, daily history 10 min, headlines 15 min, fundamentals and
 * filings 6 h), and fails on its own: a snapshot keeps whatever parts arrived and names the ones that didn't.
 */
import { ToolError } from "../tools/types.ts";
import type { Logger } from "../util/log.ts";
import type { FetchedText, WatcherFetch } from "../watchers/types.ts";
import { defaultFetch } from "../watchers/util.ts";
import { cikSearchUrl, parseCik, parseSubmissions, SEC_HEADERS, submissionsUrl, type Filing } from "./sec.ts";
import {
  chartUrl,
  cookieHeader,
  CRUMB_COOKIE_URL,
  CRUMB_URL,
  fundamentalsUrl,
  parseChart,
  parseFundamentals,
  parseQuoteSummary,
  parseRecs,
  parseSearch,
  pickQuote,
  quoteSummaryUrl,
  recsUrl,
  searchUrl,
  type ChartData,
  type ChartRange,
  type Fundamentals,
  type Headline,
  type SearchQuote,
  type Summary,
} from "./yahoo.ts";

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;
export const TTL = { quote: 60 * SEC, history: 10 * MIN, news: 15 * MIN, slow: 6 * HOUR, failed: 30 * SEC };
const FETCH_TIMEOUT = 10_000;
const MAX_ENTRIES = 300;
/**
 * Response text kept at most (UTF-16, so ~2 bytes a character). A 5-year chart or a fundamentals reply is 0.1-1 MB;
 * expired entries are dropped on every request, so this only bounds a burst of different symbols.
 */
const MAX_CACHED_CHARS = 4 * 1024 * 1024;

export interface MarketDeps {
  fetch?: WatcherFetch;
  now?: () => number;
  log?: Logger;
}

/** The parts of a snapshot, named as they are in "missing". */
export type Part = "price history" | "intraday prices" | "fundamentals" | "headlines" | "peers" | "filings" | "earnings date and analyst targets" | "S&P 500 comparison";

export interface Snapshot {
  query: string;
  symbol: string;
  quote?: SearchQuote;
  type: "equity" | "etf" | "fund" | "index" | "crypto" | "other";
  charts: Partial<Record<ChartRange, ChartData>>;
  spy: Partial<Record<ChartRange, ChartData>>;
  fund?: Fundamentals;
  summary?: Summary;
  filings?: { filings: Filing[]; form4: number };
  news: Headline[];
  peers?: { symbol: string; fund: Fundamentals }[];
  missing: Part[];
  /** Epoch ms the snapshot was taken. */
  at: number;
}

/** Well-known industry groups, for peers when Yahoo's "people also watch" list would be noise. */
export const PEER_GROUPS: string[][] = [
  ["AAPL", "MSFT", "GOOGL", "AMZN", "META"],
  ["NVDA", "AMD", "AVGO", "INTC", "QCOM", "TSM", "MU", "ARM", "TXN", "MRVL"],
  ["ORCL", "CRM", "ADBE", "NOW", "SAP", "INTU", "PLTR", "SNOW"],
  ["TSLA", "GM", "F", "TM", "RIVN", "LCID", "STLA"],
  ["KO", "PEP", "KDP", "MNST"],
  ["PG", "CL", "KMB", "UL"],
  ["WMT", "COST", "TGT"],
  ["HD", "LOW"],
  ["JPM", "BAC", "WFC", "C", "GS", "MS"],
  ["V", "MA", "PYPL", "AXP"],
  ["LLY", "NVO", "JNJ", "PFE", "MRK", "ABBV", "BMY"],
  ["XOM", "CVX", "COP", "SHEL", "BP"],
  ["NFLX", "DIS", "WBD", "SPOT"],
  ["DAL", "UAL", "AAL", "LUV"],
  ["MCD", "SBUX", "CMG", "YUM"],
  ["T", "VZ", "TMUS"],
  ["BA", "LMT", "RTX", "NOC", "GD"],
  ["SHOP", "BABA", "MELI", "EBAY", "AMZN"],
  ["SNAP", "PINS", "META", "GOOGL"],
];

export function groupPeers(sym: string, n = 3): string[] | undefined {
  const g = PEER_GROUPS.find((x) => x.includes(sym));
  return g ? g.filter((s) => s !== sym).slice(0, n) : undefined;
}

const TYPES: Record<string, Snapshot["type"]> = { EQUITY: "equity", ETF: "etf", MUTUALFUND: "fund", INDEX: "index", CRYPTOCURRENCY: "crypto" };

/** A plain ticker the user typed ("NVDA", "$amd", "BRK.B", "^GSPC"): used as is if the search can't be reached. */
export const looksLikeTicker = (q: string) => /^\$?\^?[A-Za-z]{1,5}([.-][A-Za-z]{1,2})?(-USD)?$/.test(q.trim()) && (q.trim() === q.trim().toUpperCase() || q.trim().startsWith("$"));

/** "Tesla stock", "shares of Apple", "AMD's" → what to search for. */
export function cleanQuery(q: string): string {
  return q
    .trim()
    .replace(/^\$/, "")
    .replace(/['’]s$/i, "")
    .replace(/^(?:shares? of|stock of|the)\s+/i, "")
    .replace(/\s+(?:stock|shares?|share price|inc\.?|corp\.?|corporation|company|plc|ltd\.?)$/i, "")
    .trim();
}

export class MarketData {
  private readonly fetchImpl: WatcherFetch;
  readonly now: () => number;
  private readonly log?: Logger;
  private readonly cache = new Map<string, { at: number; ttl: number; p: Promise<FetchedText>; chars: number }>();
  private crumbP?: { at: number; p: Promise<{ cookie: string; crumb: string } | undefined> };

  constructor(d: MarketDeps = {}) {
    this.fetchImpl = d.fetch ?? defaultFetch;
    this.now = d.now ?? Date.now;
    this.log = d.log;
  }

  /** GET with the cache; a failed request is forgotten quickly so the next ask tries again. */
  private get(url: string, ttl: number, headers?: Record<string, string>, signal?: AbortSignal): Promise<FetchedText> {
    const now = this.now();
    const hit = this.cache.get(url);
    if (hit && now - hit.at < hit.ttl) return hit.p;
    // Expired answers go now, not when the map passes MAX_ENTRIES (each can hold up to 3 MB of text).
    for (const [k, v] of this.cache) if (now - v.at >= v.ttl) this.cache.delete(k);
    const p = this.fetchImpl(url, { timeoutMs: FETCH_TIMEOUT, maxBytes: 3 * 1024 * 1024, signal, headers: { Accept: "application/json", ...headers } }).then((r) => {
      if (r.status >= 400) throw new Error(`${new URL(url).hostname} returned HTTP ${r.status}`);
      return r;
    });
    const entry = { at: now, ttl, p, chars: 0 };
    this.cache.set(url, entry);
    p.then(
      (r) => {
        entry.chars = r.text.length;
        this.trim();
      },
      () => {
        const e = this.cache.get(url);
        if (e?.p === p) this.cache.set(url, { at: now, ttl: TTL.failed, p, chars: 0 });
      },
    );
    while (this.cache.size > MAX_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
    return p;
  }

  /** Oldest answers out until the text kept fits MAX_CACHED_CHARS (the newest is always kept). */
  private trim(): void {
    let total = 0;
    for (const v of this.cache.values()) total += v.chars;
    for (const [k, v] of this.cache) {
      if (total <= MAX_CACHED_CHARS || this.cache.size <= 1) break;
      if (!v.chars) continue; // still on its way (or failed): holds no text
      total -= v.chars;
      this.cache.delete(k);
    }
  }

  private async json(url: string, ttl: number, headers?: Record<string, string>, signal?: AbortSignal): Promise<unknown> {
    const r = await this.get(url, ttl, headers, signal);
    try {
      return JSON.parse(r.text);
    } catch {
      throw new Error(`${new URL(url).hostname} sent something that isn't JSON`);
    }
  }

  async chart(sym: string, range: ChartRange, signal?: AbortSignal): Promise<ChartData> {
    const c = parseChart(await this.json(chartUrl(sym, range), range === "1d" || range === "5d" ? TTL.quote : TTL.history, undefined, signal));
    if (!c || (!c.bars.t.length && c.price === undefined)) throw new Error(`no ${range} prices for ${sym}`);
    return c;
  }

  async search(q: string, signal?: AbortSignal) {
    return parseSearch(await this.json(searchUrl(q), TTL.news, undefined, signal));
  }

  async fundamentals(sym: string, signal?: AbortSignal): Promise<Fundamentals> {
    // The URL's window moves daily, so it is a stable cache key within a day.
    return parseFundamentals(await this.json(fundamentalsUrl(sym, this.now()), TTL.slow, undefined, signal));
  }

  async recs(sym: string, signal?: AbortSignal): Promise<string[]> {
    return parseRecs(await this.json(recsUrl(sym), TTL.slow, undefined, signal));
  }

  /** Yahoo's cookie + crumb (needed only for quoteSummary). Remembered 6 h; a failure is remembered 10 min. */
  private crumb(signal?: AbortSignal): Promise<{ cookie: string; crumb: string } | undefined> {
    const now = this.now();
    if (this.crumbP && now - this.crumbP.at < TTL.slow) return this.crumbP.p;
    const p = (async () => {
      const r = await this.fetchImpl(CRUMB_COOKIE_URL, { timeoutMs: FETCH_TIMEOUT, signal });
      const cookie = cookieHeader(r.setCookie);
      if (!cookie) return undefined;
      const c = await this.fetchImpl(CRUMB_URL, { timeoutMs: FETCH_TIMEOUT, signal, headers: { Cookie: cookie, Accept: "text/plain" } });
      const crumb = c.text.trim();
      return c.status < 400 && crumb && crumb.length < 40 && !/[\s<{]/.test(crumb) ? { cookie, crumb } : undefined;
    })().catch(() => undefined);
    this.crumbP = { at: now, p };
    void p.then((v) => {
      if (!v && this.crumbP?.p === p) this.crumbP = { at: now - TTL.slow + 10 * MIN, p };
    });
    return p;
  }

  async summary(sym: string, signal?: AbortSignal): Promise<Summary | undefined> {
    const c = await this.crumb(signal);
    if (!c) throw new Error("Yahoo's session cookie wasn't given");
    try {
      return parseQuoteSummary(await this.json(quoteSummaryUrl(sym, c.crumb), TTL.slow, { Cookie: c.cookie }, signal), Math.floor(this.now() / 1000));
    } catch (e) {
      // A crumb Yahoo no longer accepts: get a new one next time.
      if (/HTTP 40[13]/.test((e as Error).message)) this.crumbP = undefined;
      throw e;
    }
  }

  async filings(sym: string, signal?: AbortSignal): Promise<{ filings: Filing[]; form4: number }> {
    const cik = parseCik(await this.json(cikSearchUrl(sym), TTL.slow, SEC_HEADERS, signal), sym);
    if (!cik) throw new Error(`EDGAR has no company with the ticker ${sym}`);
    return parseSubmissions(await this.json(submissionsUrl(cik), TTL.slow, SEC_HEADERS, signal), this.now());
  }

  /** A query ("Nvidia", "NVDA", "$amd") → the listing and the search's headlines about it. */
  async resolve(query: string, signal?: AbortSignal): Promise<{ symbol: string; quote?: SearchQuote; news: Headline[]; searchFailed?: boolean }> {
    const q = cleanQuery(query);
    if (!q) throw new ToolError("Say which stock: a ticker like NVDA or a company name.");
    let res: { quotes: SearchQuote[]; news: Headline[] };
    try {
      res = await this.search(q, signal);
    } catch (e) {
      if (looksLikeTicker(q)) return { symbol: q.replace(/^\$/, "").toUpperCase().replace(/\.(?=[A-Z]{1,2}$)/, "-"), news: [], searchFailed: true };
      throw new ToolError(`Couldn't look up "${q}" on Yahoo Finance (${(e as Error).message}). Try its ticker symbol.`);
    }
    const pick = pickQuote(q, res.quotes);
    if (!pick) {
      if (looksLikeTicker(q)) return { symbol: q.replace(/^\$/, "").toUpperCase(), news: res.news };
      throw new ToolError(`Couldn't find a stock or fund called "${q}". Try its ticker symbol.`);
    }
    return { symbol: pick.symbol, quote: pick, news: res.news };
  }

  /** Everything about one symbol, each part on its own (a failed part is named in `missing`). */
  async snapshot(query: string, opts: { peers?: boolean; filings?: boolean; signal?: AbortSignal } = {}): Promise<Snapshot> {
    const signal = opts.signal;
    const r = await this.resolve(query, signal);
    const sym = r.symbol;
    const type = TYPES[(r.quote?.type ?? "").toUpperCase()] ?? (r.searchFailed ? "equity" : "other");
    const missing = new Set<Part>();
    const settle = <T>(p: Promise<T>, part: Part | null): Promise<T | undefined> =>
      p.catch((e) => {
        if (part) missing.add(part);
        this.log?.debug?.("markets: a part failed", { sym, part, error: (e as Error).message });
        return undefined;
      });
    const ranges: ChartRange[] = ["1d", "5d", "1y", "5y"];
    const charts = ranges.map((rg) => settle(this.chart(sym, rg, signal), null));
    const spy = ranges.map((rg) => settle(this.chart("SPY", rg, signal), null));
    const equity = type === "equity";
    const fund = equity ? settle(this.fundamentals(sym, signal), "fundamentals") : Promise.resolve(undefined);
    const summary = equity || type === "etf" ? settle(this.summary(sym, signal), "earnings date and analyst targets") : Promise.resolve(undefined);
    const filings = equity && opts.filings !== false ? settle(this.filings(sym, signal), "filings") : Promise.resolve(undefined);
    const peers =
      equity && opts.peers !== false
        ? settle(
            (async () => {
              let list = groupPeers(sym);
              if (!list) list = (await this.recs(sym, signal)).filter((s) => s !== sym && !s.includes("=") && !s.startsWith("^")).slice(0, 3);
              const got = await Promise.all(list.map((p) => this.fundamentals(p, signal).then((f) => ({ symbol: p, fund: f })).catch(() => undefined)));
              const ok = got.filter((g): g is { symbol: string; fund: Fundamentals } => !!g && !!g.fund.trailingPeRatio?.length);
              if (!ok.length) throw new Error("no peer figures");
              return ok;
            })(),
            "peers",
          )
        : Promise.resolve(undefined);
    const [c1d, c5d, c1y, c5y] = await Promise.all(charts);
    const [s1d, s5d, s1y, s5y] = await Promise.all(spy);
    if (!c1d && !c1y && !c5y && !c5d) throw new ToolError(`Couldn't get prices for ${sym} from Yahoo Finance just now.`);
    if (!c1y || !c5y) missing.add("price history");
    if (!c1d || !c5d) missing.add("intraday prices");
    if (sym !== "SPY" && (!s1y || !s5y)) missing.add("S&P 500 comparison");
    const f = await fund;
    if (f && !f.annualTotalRevenue?.length && !f.trailingPeRatio?.length) missing.add("fundamentals");
    const news = r.news.length ? r.news : [];
    if (r.searchFailed) missing.add("headlines");
    // Analysts' targets come in the quote's own units (pence for London): the same divisor as the prices.
    let sum = await summary;
    const minor = (c1d ?? c5d ?? c1y ?? c5y)?.minorUnits;
    if (sum && minor) {
      const k = minor;
      sum = { ...sum, ...(sum.targetMean !== undefined ? { targetMean: sum.targetMean / k } : {}), ...(sum.targetLow !== undefined ? { targetLow: sum.targetLow / k } : {}), ...(sum.targetHigh !== undefined ? { targetHigh: sum.targetHigh / k } : {}) };
    }
    const snap: Snapshot = {
      query,
      symbol: sym,
      quote: r.quote,
      type,
      charts: { "1d": c1d, "5d": c5d, "1y": c1y, "5y": c5y },
      spy: { "1d": s1d, "5d": s5d, "1y": s1y, "5y": s5y },
      fund: f && (f.annualTotalRevenue?.length || f.trailingPeRatio?.length) ? f : undefined,
      summary: sum,
      filings: await filings,
      news,
      peers: await peers,
      missing: [...missing],
      at: this.now(),
    };
    return snap;
  }
}
