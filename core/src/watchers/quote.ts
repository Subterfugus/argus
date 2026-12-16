/**
 * Quote watcher: a stock, ETF or coin, with a notice when it crosses a level the user set (once per crossing,
 * re-armed after it crosses back) or makes a big move in a day (once per day per direction).
 *
 * Keyless sources only. Stocks and ETFs: Yahoo's chart API, with Stooq's CSV as the fallback (Stooq answered 404
 * for every symbol when tried on 2026-11-22; kept in case it comes back, a 404 just falls through). Coins:
 * Coinbase's spot price, with CoinGecko for the 24 h change (and the price, when Coinbase fails). Markets are shut
 * at weekends, so a stock isn't fetched then once its last price is known.
 */
import { majorCurrency } from "../markets/yahoo.ts";
import { ToolError } from "../tools/types.ts";
import type { CheckCtx, CheckOutcome, WatchEvent, WatcherKindImpl } from "./types.ts";
import { clean, dayIn, getJson, HOUR, MINUTE, money, pct, weekdayIn } from "./util.ts";

export interface QuoteSpec {
  symbol: string;
  asset: "stock" | "crypto";
  /** CoinGecko id, for coins. */
  coinId?: string;
  above?: number;
  below?: number;
  movePct: number;
}

export interface QuoteState {
  price?: number;
  prevClose?: number;
  changePct?: number;
  currency?: string;
  name?: string;
  /** Currently past the level (no notice until it comes back and crosses again). */
  isAbove?: boolean;
  isBelow?: boolean;
  /** How many times each level was crossed: part of the notice key, so a later crossing is a new notice. */
  aboveHits?: number;
  belowHits?: number;
  /** Day (YYYY-MM-DD) of the last big-move notice, per direction. */
  moveUp?: string;
  moveDown?: string;
  source?: string;
}

const COINS: Record<string, string> = {
  BTC: "bitcoin",
  ETH: "ethereum",
  SOL: "solana",
  XRP: "ripple",
  DOGE: "dogecoin",
  ADA: "cardano",
  LTC: "litecoin",
  DOT: "polkadot",
  AVAX: "avalanche-2",
  LINK: "chainlink",
  BNB: "binancecoin",
  SHIB: "shiba-inu",
  TRX: "tron",
  XLM: "stellar",
  BCH: "bitcoin-cash",
  ATOM: "cosmos",
  UNI: "uniswap",
  POL: "polygon-ecosystem-token",
  MATIC: "matic-network",
  USDC: "usd-coin",
  USDT: "tether",
  XMR: "monero",
  ETC: "ethereum-classic",
  NEAR: "near",
  APT: "aptos",
  SUI: "sui",
  PEPE: "pepe",
  ARB: "arbitrum",
};
const COIN_NAMES: Record<string, string> = Object.fromEntries(Object.entries(COINS).map(([sym, id]) => [id.replace(/-\d+$/, ""), sym]));
Object.assign(COIN_NAMES, { ether: "ETH", "bitcoin cash": "BCH", polygon: "POL", doge: "DOGE", "shiba inu": "SHIB" });

/** "bitcoin", "BTC-USD", "$aapl", "BRK.B" → the symbol and whether it's a coin. */
export function parseSymbol(raw: string): { symbol: string; asset: "stock" | "crypto"; coinId?: string } {
  const t = raw.trim().replace(/^\$/, "");
  const low = t.toLowerCase();
  if (COIN_NAMES[low]) return { symbol: COIN_NAMES[low], asset: "crypto", coinId: COINS[COIN_NAMES[low]] };
  const u = t.toUpperCase().replace(/\s+/g, "");
  const pair = /^([A-Z0-9]{2,6})[-/](USD|USDT|USDC)$/.exec(u);
  if (pair && COINS[pair[1]]) return { symbol: pair[1], asset: "crypto", coinId: COINS[pair[1]] };
  if (COINS[u]) return { symbol: u, asset: "crypto", coinId: COINS[u] };
  if (/^\^?[A-Z][A-Z0-9]{0,6}([.-][A-Z]{1,2})?(=F|=X)?$/.test(u)) return { symbol: u.replace(/\.(?=[A-Z]{1,2}$)/, "-"), asset: "stock" };
  throw new ToolError(`"${raw}" doesn't look like a stock, ETF or coin symbol (e.g. AAPL, VOO, BTC).`);
}

interface Quote {
  price: number;
  prevClose?: number;
  changePct?: number;
  currency: string;
  name?: string;
  source: string;
}

type YahooChart = {
  chart?: {
    result?: {
      meta?: Record<string, unknown>;
      timestamp?: number[];
      indicators?: { quote?: { close?: (number | null)[] }[] };
    }[];
    error?: { description?: string } | null;
  };
};

export function parseYahoo(j: YahooChart): Quote | undefined {
  const r = j.chart?.result?.[0];
  const m = r?.meta;
  const price = typeof m?.regularMarketPrice === "number" ? m.regularMarketPrice : undefined;
  if (!m || !price) return undefined;
  const zone = typeof m.exchangeTimezoneName === "string" ? m.exchangeTimezoneName : "America/New_York";
  let prev = typeof m.previousClose === "number" ? m.previousClose : undefined;
  if (prev === undefined) {
    // chartPreviousClose is the close before the whole range (5 days back), so take the last daily bar before today's.
    const ts = r.timestamp ?? [];
    const closes = r.indicators?.quote?.[0]?.close ?? [];
    const bars = ts.map((t, i) => ({ day: dayIn(t * 1000, zone), c: closes[i] })).filter((b): b is { day: string; c: number } => typeof b.c === "number");
    const marketDay = typeof m.regularMarketTime === "number" ? dayIn(m.regularMarketTime * 1000, zone) : undefined;
    const before = bars.filter((b) => b.day !== marketDay);
    prev = before.length ? before[before.length - 1].c : typeof m.chartPreviousClose === "number" ? m.chartPreviousClose : undefined;
  }
  // London in pence, Johannesburg in cents: the main currency (markets/yahoo.ts majorCurrency).
  const { currency, divisor } = majorCurrency(typeof m.currency === "string" ? m.currency : undefined);
  return {
    price: price / divisor,
    prevClose: prev !== undefined ? prev / divisor : undefined,
    changePct: prev ? ((price - prev) / prev) * 100 : undefined,
    currency,
    name: typeof m.shortName === "string" ? m.shortName : typeof m.longName === "string" ? m.longName : undefined,
    source: "Yahoo Finance",
  };
}

/** Symbol,Date,Time,Open,High,Low,Close,Volume — no previous close, so no daily change. */
export function parseStooq(csv: string): Quote | undefined {
  const lines = csv.trim().split(/\r?\n/);
  if (lines.length < 2) return undefined;
  const head = lines[0].toLowerCase().split(",");
  const row = lines[1].split(",");
  const close = Number(row[head.indexOf("close")]);
  if (!Number.isFinite(close) || close <= 0) return undefined;
  return { price: close, currency: "USD", source: "Stooq" };
}

async function stockQuote(ctx: CheckCtx, sym: string): Promise<Quote> {
  let why = "";
  try {
    const q = parseYahoo(await getJson<YahooChart>(ctx, `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?range=5d&interval=1d`));
    if (q) return q;
    why = "Yahoo had no price for it";
  } catch (e) {
    why = (e as Error).message;
  }
  if (!sym.startsWith("^") && !sym.includes("=")) {
    try {
      const r = await ctx.fetch(`https://stooq.com/q/l/?s=${encodeURIComponent(sym.toLowerCase().replace(/-/g, "."))}.us&f=sd2t2ohlcv&h&e=csv`, { signal: ctx.signal });
      const q = r.status < 400 ? parseStooq(r.text) : undefined;
      if (q) return q;
    } catch {}
  }
  throw new Error(`Couldn't get a quote for ${sym}: ${why}.`);
}

async function coinQuote(ctx: CheckCtx, sym: string, id: string | undefined): Promise<Quote> {
  let spot: number | undefined;
  try {
    const j = await getJson<{ data?: { amount?: string } }>(ctx, `https://api.coinbase.com/v2/prices/${encodeURIComponent(sym)}-USD/spot`);
    const n = Number(j.data?.amount);
    if (n > 0) spot = n;
  } catch {}
  let gecko: { usd?: number; usd_24h_change?: number } | undefined;
  if (id) {
    try {
      gecko = (await getJson<Record<string, { usd?: number; usd_24h_change?: number }>>(ctx, `https://api.coingecko.com/api/v3/simple/price?ids=${encodeURIComponent(id)}&vs_currencies=usd&include_24hr_change=true`))[id];
    } catch {}
  }
  const price = spot ?? (gecko?.usd && gecko.usd > 0 ? gecko.usd : undefined);
  if (!price) throw new Error(`Couldn't get a price for ${sym} from Coinbase or CoinGecko.`);
  const changePct = typeof gecko?.usd_24h_change === "number" ? gecko.usd_24h_change : undefined;
  return { price, changePct, prevClose: changePct !== undefined ? price / (1 + changePct / 100) : undefined, currency: "USD", source: spot ? "Coinbase" : "CoinGecko" };
}

const NY = "America/New_York";

export const quoteKind: WatcherKindImpl<QuoteSpec, QuoteState> = {
  kind: "quote",
  defaultIntervalMs: 15 * MINUTE,
  create(target, opts) {
    const s = parseSymbol(target);
    for (const [k, v] of [["above", opts.above], ["below", opts.below], ["move", opts.movePct]] as const) if (v !== undefined && !(v > 0)) throw new ToolError(`The ${k} level has to be above zero.`);
    if (opts.above && opts.below && opts.below >= opts.above) throw new ToolError("The lower level has to be under the upper one.");
    const spec: QuoteSpec = { ...s, movePct: opts.movePct ?? (s.asset === "crypto" ? 5 : 3), ...(opts.above ? { above: opts.above } : {}), ...(opts.below ? { below: opts.below } : {}) };
    return { spec, state: {}, label: opts.label?.trim() || s.symbol, intervalMs: opts.intervalMs ?? quoteKind.defaultIntervalMs, target: `${s.asset}:${s.symbol}` };
  },
  url: (s) => (s.asset === "crypto" ? `https://www.coinbase.com/price/${s.coinId ?? s.symbol.toLowerCase()}` : `https://finance.yahoo.com/quote/${encodeURIComponent(s.symbol)}`),
  briefStatus(label, spec, st) {
    if (!st.price) return undefined;
    const near = (lvl: number | undefined) => lvl !== undefined && Math.abs(st.price! - lvl) / lvl <= 0.02;
    const cur = st.currency ?? "USD";
    if (near(spec.above) && !st.isAbove) return `${label} is at ${money(st.price, cur)}, close to your ${money(spec.above!, cur)} mark.`;
    if (near(spec.below) && !st.isBelow) return `${label} is at ${money(st.price, cur)}, close to your ${money(spec.below!, cur)} floor.`;
    return undefined;
  },
  async check(ctx, spec, state): Promise<CheckOutcome<QuoteState>> {
    const wd = weekdayIn(ctx.now, NY);
    if (spec.asset === "stock" && state.price !== undefined && (wd === 0 || wd === 6)) {
      return { state, value: fmtValue(state), events: [], nextInMs: 3 * HOUR, note: "Markets are closed for the weekend." };
    }
    const q = spec.asset === "crypto" ? await coinQuote(ctx, spec.symbol, spec.coinId) : await stockQuote(ctx, spec.symbol);
    const name = clean(q.name, 60) || state.name;
    const st: QuoteState = { ...state, price: q.price, prevClose: q.prevClose, changePct: q.changePct, currency: q.currency, name, source: q.source };
    const who = ctx.label === spec.symbol && name ? `${spec.symbol} (${name})` : ctx.label;
    const cur = q.currency;
    const p = q.price;
    const events: WatchEvent[] = [];
    // Levels: notice on crossing; re-armed once it is 0.5% back on the other side (no flapping on a level).
    if (spec.above !== undefined) {
      if (!state.isAbove && p >= spec.above) {
        st.isAbove = true;
        st.aboveHits = (state.aboveHits ?? 0) + 1;
        events.push({ event: `above:${spec.above}:${st.aboveHits}`, title: `${spec.symbol} above ${money(spec.above, cur)}`, body: `${who} is at ${money(p, cur)}, above your ${money(spec.above, cur)} mark.`, speech: `${spokenSym(spec)} is above ${money(spec.above, cur)}, at ${money(p, cur)}.`, urgent: false });
      } else if (state.isAbove && p < spec.above * 0.995) st.isAbove = false;
    }
    if (spec.below !== undefined) {
      if (!state.isBelow && p <= spec.below) {
        st.isBelow = true;
        st.belowHits = (state.belowHits ?? 0) + 1;
        events.push({ event: `below:${spec.below}:${st.belowHits}`, title: `${spec.symbol} below ${money(spec.below, cur)}`, body: `${who} is at ${money(p, cur)}, below your ${money(spec.below, cur)} floor.`, speech: `${spokenSym(spec)} fell below ${money(spec.below, cur)}, to ${money(p, cur)}.`, urgent: false });
      } else if (state.isBelow && p > spec.below * 1.005) st.isBelow = false;
    }
    const ch = q.changePct;
    if (ch !== undefined && Math.abs(ch) >= spec.movePct) {
      const day = dayIn(ctx.now, spec.asset === "crypto" ? "UTC" : NY);
      const up = ch > 0;
      if ((up ? state.moveUp : state.moveDown) !== day) {
        if (up) st.moveUp = day;
        else st.moveDown = day;
        const span = spec.asset === "crypto" ? "in 24 hours" : "today";
        events.push({
          event: `move-${up ? "up" : "down"}:${day}`,
          title: `${spec.symbol} ${pct(ch)} ${span}`,
          body: `${who} is ${up ? "up" : "down"} ${Math.abs(ch).toFixed(1)}% ${span}, at ${money(p, cur)}${q.prevClose ? ` (from ${money(q.prevClose, cur)})` : ""}.`,
          speech: `${spokenSym(spec)} is ${up ? "up" : "down"} ${Math.abs(ch).toFixed(1)} percent ${span}, at ${money(p, cur)}.`,
          urgent: false,
        });
      }
    }
    return { state: st, value: fmtValue(st), events };
  },
};

const spokenSym = (s: QuoteSpec) => (s.asset === "crypto" && s.coinId ? s.coinId.replace(/-\d+$/, "").replace(/-/g, " ").replace(/^./, (c) => c.toUpperCase()) : s.symbol.split("").join(" "));

function fmtValue(st: QuoteState): string | undefined {
  if (st.price === undefined) return undefined;
  return `${money(st.price, st.currency ?? "USD")}${st.changePct !== undefined ? ` (${pct(st.changePct)})` : ""}`;
}
