/**
 * Records the stock-analysis test fixtures from the real endpoints (core/test/fixtures/markets), trimmed to what
 * the parsers read. Yahoo's session cookie and crumb are replaced by stand-ins; nothing personal is sent or kept.
 *   cd core; node --experimental-transform-types --no-warnings scripts/stock-fixtures.ts
 * Then it writes the desktop mock's widgets (desktop/dev/mock-stock.json) from those fixtures:
 *   ... scripts/stock-fixtures.ts --mock-only      (just the mock widgets, from the fixtures already there)
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { defaultFetch } from "../src/watchers/util.ts";
import type { WatcherFetch } from "../src/watchers/types.ts";
import { MarketData } from "../src/markets/data.ts";
import { runAnalysis } from "../src/markets/tool.ts";
import { fixtureKey, FIXTURES, type Fixture } from "../test/markets-fixtures.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const MOCK_OUT = path.join(here, "..", "..", "desktop", "dev", "mock-stock.json");

type Obj = Record<string, any>;
const r4 = (x: unknown) => (typeof x === "number" ? Math.round(x * 10000) / 10000 : x);

function trim(key: string, j: Obj): unknown {
  if (key.startsWith("chart-")) {
    const r = j.chart?.result?.[0];
    if (!r) return j;
    const q = r.indicators?.quote?.[0] ?? {};
    const keep = ["currency", "symbol", "exchangeName", "fullExchangeName", "instrumentType", "regularMarketTime", "exchangeTimezoneName", "regularMarketPrice", "fiftyTwoWeekHigh", "fiftyTwoWeekLow", "longName", "shortName", "chartPreviousClose", "previousClose", "currentTradingPeriod"];
    const meta = Object.fromEntries(Object.entries(r.meta ?? {}).filter(([k]) => keep.includes(k)));
    return { chart: { result: [{ meta, timestamp: r.timestamp, indicators: { quote: [{ close: (q.close ?? []).map(r4) }] }, ...(r.events?.dividends ? { events: { dividends: r.events.dividends } } : {}) }], error: null } };
  }
  if (key.startsWith("search-")) {
    return {
      quotes: (j.quotes ?? []).slice(0, 6).map((q: Obj) => ({ symbol: q.symbol, shortname: q.shortname, longname: q.longname, quoteType: q.quoteType, exchange: q.exchange, exchDisp: q.exchDisp, sectorDisp: q.sectorDisp, industryDisp: q.industryDisp })),
      news: (j.news ?? []).slice(0, 8).map((n: Obj) => ({ title: n.title, publisher: n.publisher, link: n.link, providerPublishTime: n.providerPublishTime, relatedTickers: n.relatedTickers })),
    };
  }
  if (key.startsWith("fund-")) {
    return {
      timeseries: {
        result: (j.timeseries?.result ?? []).map((x: Obj) => {
          const t = x.meta?.type?.[0];
          return { meta: { type: [t] }, ...(x[t] ? { [t]: x[t].map((p: Obj | null) => (p ? { asOfDate: p.asOfDate, currencyCode: p.currencyCode, reportedValue: { raw: p.reportedValue?.raw } } : null)) } : {}) };
        }),
      },
    };
  }
  if (key.startsWith("summary-")) {
    const r = j.quoteSummary?.result?.[0] ?? {};
    const raw = (o: Obj | undefined, ks: string[]) => Object.fromEntries(ks.filter((k) => o?.[k] !== undefined).map((k) => [k, o![k]]));
    return {
      quoteSummary: {
        result: [
          {
            calendarEvents: { earnings: raw(r.calendarEvents?.earnings, ["earningsDate", "isEarningsDateEstimate"]) },
            financialData: raw(r.financialData, ["targetMeanPrice", "targetLowPrice", "targetHighPrice", "numberOfAnalystOpinions", "recommendationKey"]),
            summaryDetail: raw(r.summaryDetail, ["dividendYield", "payoutRatio"]),
          },
        ],
        error: null,
      },
    };
  }
  if (key.startsWith("sec-cik-")) return { hits: { hits: (j.hits?.hits ?? []).slice(0, 5).map((h: Obj) => ({ _id: h._id, _source: { entity: h._source?.entity, tickers: h._source?.tickers } })) } };
  if (key.startsWith("sec-sub-")) {
    const rc = j.filings?.recent ?? {};
    const n = 80;
    const cols = ["accessionNumber", "filingDate", "form", "items", "primaryDocument"];
    return { cik: j.cik, name: j.name, tickers: j.tickers, fiscalYearEnd: j.fiscalYearEnd, filings: { recent: Object.fromEntries(cols.map((c) => [c, (rc[c] ?? []).slice(0, n)])) } };
  }
  return j;
}

function recorder(): WatcherFetch {
  fs.mkdirSync(FIXTURES, { recursive: true });
  return async (url, opts) => {
    const r = await defaultFetch(url, opts);
    const key = fixtureKey(url);
    if (key) {
      let f: Fixture;
      if (key === "cookie.json") f = { status: r.status, text: "", setCookie: r.setCookie?.length ? ["A3=d=TESTCOOKIE; Max-Age=31557600; Domain=.yahoo.com; Path=/"] : [] };
      else if (key === "crumb.json") f = { status: r.status, text: r.status < 400 ? "TESTCRUMB" : "" };
      else {
        try {
          f = { status: r.status, json: trim(key, JSON.parse(r.text)) };
        } catch {
          f = { status: r.status, text: r.text.slice(0, 200) };
        }
      }
      fs.writeFileSync(path.join(FIXTURES, key), JSON.stringify(f));
    }
    return r;
  };
}

const mockOnly = process.argv.includes("--mock-only");
if (!mockOnly) {
  const data = new MarketData({ fetch: recorder() });
  const at = Date.now();
  for (const q of [["NVDA"], ["Nvidia", "AMD"], ["KO"], ["SPY"], ["RIVN"], ["AAPL"]]) {
    const r = await runAnalysis(data, q, "overview", false);
    console.log(q.join(" + "), "→", r.reports.map((x) => `${x.symbol} missing: ${x.missing.join(", ") || "none"}`).join("; "));
  }
  fs.writeFileSync(path.join(FIXTURES, "meta.json"), JSON.stringify({ at, note: "Recorded by scripts/stock-fixtures.ts" }));
  const files = fs.readdirSync(FIXTURES);
  console.log(`${files.length} fixtures, ${Math.round(files.reduce((a, f) => a + fs.statSync(path.join(FIXTURES, f)).size, 0) / 1024)} KB`);
}

// The desktop mock's widgets, from the fixtures (offline, deterministic).
const { fixtureFetch, fixtureAt } = await import("../test/markets-fixtures.ts");
const AT = fixtureAt();
const fx = new MarketData({ fetch: fixtureFetch(), now: () => AT });
const one = await runAnalysis(fx, ["NVDA"], "overview", false);
const etf = await runAnalysis(fx, ["SPY"], "overview", false);
const ko = await runAnalysis(fx, ["KO"], "overview", false);
const cmp = await runAnalysis(fx, ["NVDA", "AMD"], "overview", false);
fs.writeFileSync(MOCK_OUT, JSON.stringify({ stock: one.visual, etf: etf.visual, dividend: ko.visual, stocks: cmp.visual }));
console.log(`mock widgets → ${MOCK_OUT} (${Math.round(fs.statSync(MOCK_OUT).size / 1024)} KB)`);
