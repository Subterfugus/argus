/**
 * Stock analysis (core/src/markets) on recorded responses (fixtures/markets, see markets-fixtures.ts): parsing,
 * every computed metric (several checked by hand against the raw fixture), the reverse DCF, the bull/bear rules,
 * each source failing on its own, name → ticker, the ETF path, the widget size cap and the model's text.
 */
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import type { StocksVisual, StockVisual } from "@jarvis/protocol";
import { beta, bullBear, cagr, closeAt, dcfValue, DCF, impliedGrowth, maxDrawdown, median, sma, volatility, type CaseInput, type PriceFacts } from "../src/markets/analysis.ts";
import { analyze, capStock, compareRows, relevantNews, stockText, stockVisual, VISUAL_MAX_BYTES } from "../src/markets/build.ts";
import { cleanQuery, groupPeers, looksLikeTicker, MarketData } from "../src/markets/data.ts";
import { parseCik, parseSubmissions, SEC_HEADERS } from "../src/markets/sec.ts";
import { runAnalysis, splitSymbols, stockAnalysisTool, STOCK_TOOL } from "../src/markets/tool.ts";
import { cookieHeader, majorCurrency, parseChart, parseFundamentals, parseSearch, pickQuote } from "../src/markets/yahoo.ts";
import { LOCAL_GATEWAY_TOOLS, gpuToolSet } from "../src/providers/budget.ts";
import { LIVE_KINDS } from "../src/providers/claim-guard.ts";
import { ERRAND_TOOLS } from "../src/errands.ts";
import { ToolError } from "../src/tools/types.ts";
import { FIXTURES, fixtureAt, fixtureFetch } from "./markets-fixtures.ts";

const AT = fixtureAt();
const fx = (name: string) => JSON.parse(fs.readFileSync(path.join(FIXTURES, name), "utf8")).json;
const data = (o: Parameters<typeof fixtureFetch>[0] = {}) => new MarketData({ fetch: fixtureFetch(o), now: () => AT });
const near = (a: number | undefined, b: number, tol = 1e-6) => assert.ok(a !== undefined && Math.abs(a - b) <= tol, `${a} ≉ ${b}`);
const bytes = (v: unknown) => Buffer.byteLength(JSON.stringify(v));

test("headlines: ones naming the company first, tagged-only ones just fill a short list, nothing unrelated", () => {
  const h = (title: string, time: number, tickers: string[] = []) => ({ title, time, tickers, url: `https://example.com/${time}` });
  const report = (news: ReturnType<typeof h>[]) => ({ name: "NVIDIA Corporation", symbol: "NVDA", snap: { news } }) as unknown as Parameters<typeof relevantNews>[0];
  const named = [h("Nvidia beats estimates", 5), h("Why NVDA fell today", 4), h("Nvidia's new chip", 3)];
  const passing = h("$10,000 in GE Vernova on its first day", 9, ["NVDA", "GEV"]);
  const other = h("K-beauty investor day", 8);
  assert.deepEqual(relevantNews(report([passing, other, ...named]), 5).map((x) => x.time), [5, 4, 3]);
  assert.deepEqual(relevantNews(report([passing, other, named[0]!]), 5).map((x) => x.time), [5, 9]);
  assert.deepEqual(relevantNews(report([other]), 5), []);
});

// ───────────── parsing ─────────────

test("chart: price, previous close, bars without nulls, dividends", () => {
  const c = parseChart(fx("chart-nvda-1d.json"))!;
  assert.equal(c.symbol, "NVDA");
  assert.equal(c.currency, "USD");
  assert.equal(c.zone, "America/New_York");
  assert.ok(c.price! > 0 && c.prevClose! > 0);
  assert.ok(c.bars.t.length > 20 && c.bars.t.length === c.bars.c.length);
  assert.ok(c.bars.c.every((x) => x > 0));
  const w = parseChart(fx("chart-ko-5y.json"))!;
  assert.ok(w.dividends.length >= 15, "five years of quarterly dividends");
  assert.ok(w.dividends.every((d, i) => i === 0 || d.t > w.dividends[i - 1]!.t));
  assert.equal(parseChart({ chart: { result: null, error: { description: "No data" } } }), undefined);
});

test("chart: London's pence, Johannesburg's cents and Tel Aviv's agorot become pounds, rand and shekels", () => {
  const lse = { chart: { result: [{ meta: { symbol: "VOD.L", currency: "GBp", regularMarketPrice: 72.5, previousClose: 71.9, fiftyTwoWeekHigh: 80, fiftyTwoWeekLow: 60, exchangeTimezoneName: "Europe/London" }, timestamp: [1, 2], indicators: { quote: [{ close: [70, 71.9] }] }, events: { dividends: { "1": { date: 1, amount: 4.5 } } } }] } };
  const c = parseChart(lse)!;
  assert.equal(c.currency, "GBP");
  assert.equal(c.minorUnits, 100);
  assert.equal(c.price, 0.725);
  assert.ok(Math.abs(c.prevClose! - 0.719) < 1e-9);
  assert.deepEqual(c.bars.c.map((x) => Math.round(x * 1e6) / 1e6), [0.7, 0.719]);
  assert.equal(c.high52, 0.8);
  assert.equal(c.dividends[0]!.amount, 0.045);
  assert.deepEqual(majorCurrency("GBX"), { currency: "GBP", divisor: 100 });
  assert.deepEqual(majorCurrency("ZAc"), { currency: "ZAR", divisor: 100 });
  assert.deepEqual(majorCurrency("ILA"), { currency: "ILS", divisor: 100 });
  assert.deepEqual(majorCurrency("GBP"), { currency: "GBP", divisor: 1 });
  assert.deepEqual(majorCurrency("usd"), { currency: "USD", divisor: 1 });
  assert.deepEqual(majorCurrency(undefined), { currency: "USD", divisor: 1 });
  assert.equal(parseChart(fx("chart-nvda-1d.json"))!.minorUnits, undefined);
});

test("search: a company name resolves to its US listing; an exact symbol wins", () => {
  const s = parseSearch(fx("search-nvidia.json"));
  assert.equal(pickQuote("Nvidia", s.quotes)?.symbol, "NVDA");
  assert.equal(pickQuote("nvda", s.quotes)?.symbol, "NVDA");
  // Futures and foreign listings are passed over for a bare name.
  assert.equal(pickQuote("x", [{ symbol: "SNVDA=F", type: "FUTURE" }, { symbol: "NVDA.TO", type: "EQUITY", exchangeCode: "TOR" }, { symbol: "NVDA", type: "EQUITY", exchangeCode: "NMS" }])?.symbol, "NVDA");
  assert.equal(pickQuote("NVDA.TO", [{ symbol: "NVDA", type: "EQUITY", exchangeCode: "NMS" }, { symbol: "NVDA.TO", type: "EQUITY", exchangeCode: "TOR" }])?.symbol, "NVDA.TO");
  assert.ok(s.news.length > 0 && s.news.every((n) => n.url.startsWith("https://")));
});

test("fundamentals: series by type, sorted, with the reporting currency", () => {
  const f = parseFundamentals(fx("fund-nvda.json"));
  assert.equal(f.currency, "USD");
  assert.ok(f.annualTotalRevenue!.length >= 3);
  assert.ok(f.annualTotalRevenue!.every((p, i, a) => i === 0 || p.date > a[i - 1]!.date));
  assert.ok(f.trailingPeRatio!.length > 0);
});

test("SEC: CIK by exact ticker, filings with what an 8-K is about, Form 4s counted", () => {
  assert.equal(parseCik(fx("sec-cik-nvda.json"), "NVDA"), "1045810");
  assert.equal(parseCik(fx("sec-cik-nvda.json"), "NVDX"), undefined);
  const s = parseSubmissions(fx("sec-sub-0001045810.json"), AT);
  assert.ok(s.filings.length > 0 && s.filings.length <= 6);
  assert.ok(s.filings.every((f) => /^https:\/\/www\.sec\.gov\/Archives\/edgar\/data\/1045810\/\d{18}\//.test(f.url)));
  assert.ok(s.filings.some((f) => f.form === "8-K" && f.what));
  assert.ok(s.form4 > 0);
  assert.ok(!s.filings.some((f) => f.form === "4" || f.form === "144"));
});

test("cookie header from Set-Cookie", () => {
  assert.equal(cookieHeader(["A3=d=abc&S=x; Expires=Thu; Domain=.yahoo.com; Path=/", "B=1; Path=/"]), "A3=d=abc&S=x; B=1");
  assert.equal(cookieHeader([]), undefined);
});

// ───────────── metrics, by hand ─────────────

test("metrics on small series", () => {
  const b = { t: [100, 200, 300], c: [10, 11, 12] };
  assert.equal(closeAt(b, 250), 11);
  assert.equal(closeAt(b, 300), 12);
  assert.equal(closeAt(b, 50), undefined);
  assert.equal(sma([1, 2, 3, 4], 2), 3.5);
  assert.equal(sma([1], 2), undefined);
  near(maxDrawdown([100, 120, 90, 130, 117])!, -25);
  assert.equal(maxDrawdown([1, 2, 3]), 0);
  // Constant growth has no volatility; alternating ±1% daily ≈ 1% × √252.
  near(volatility(Array.from({ length: 60 }, (_, i) => 100 * 1.01 ** i))!, 0, 1e-9);
  const alt = [100];
  for (let i = 1; i < 120; i++) alt.push(alt[i - 1]! * (i % 2 ? 1.01 : 1 / 1.01));
  near(volatility(alt)!, Math.log(1.01) * Math.sqrt(252) * 100 * Math.sqrt(119 / 118), 0.01);
  near(cagr(27, 216, 3)!, 100, 1e-9);
  assert.equal(cagr(-1, 5, 2), undefined);
  assert.equal(median([3, 1, 2]), 2);
  assert.equal(median([4, 1, 3, 2]), 2.5);
});

test("beta: a stock that moves exactly twice the benchmark has beta 2", () => {
  const t = Array.from({ length: 80 }, (_, i) => 1_700_000_000 + i * 86400);
  const m = [100];
  const s = [50];
  for (let i = 1; i < 80; i++) {
    const r = Math.sin(i) / 100;
    m.push(m[i - 1]! * (1 + r));
    s.push(s[i - 1]! * (1 + 2 * r));
  }
  near(beta({ t, c: s }, { t, c: m })!, 2, 1e-9);
  assert.equal(beta({ t: t.slice(0, 10), c: s.slice(0, 10) }, { t, c: m }), undefined);
});

test("reverse DCF: the value of a flat cash flow, and growth recovered from a value", () => {
  let pv = 0;
  for (let y = 1; y <= 10; y++) pv += 100 / 1.09 ** y;
  pv += (100 * 1.03) / (0.09 - 0.03) / 1.09 ** 10;
  near(dcfValue(100, 0), pv, 1e-6);
  near(impliedGrowth(100, pv)!, 0, 1e-6);
  near(impliedGrowth(100, dcfValue(100, 0.12))!, 12, 1e-6);
  assert.equal(impliedGrowth(-5, 1000), undefined);
  assert.equal(impliedGrowth(100, 0), undefined);
  assert.equal(DCF.discount, 0.09);
});

test("NVDA on the fixtures: returns, range, averages, financials and multiples match the raw data", async () => {
  const snap = await data().snapshot("NVDA");
  const r = analyze(snap);
  const d1 = parseChart(fx("chart-nvda-1d.json"))!;
  const daily = parseChart(fx("chart-nvda-1y.json"))!;
  assert.equal(r.price, d1.price);
  near(r.changePct!, (d1.price! / d1.prevClose! - 1) * 100);
  // 1Y: the last daily close at or before a year ago (scanned here by hand).
  const yearAgo = new Date(AT);
  yearAgo.setUTCMonth(yearAgo.getUTCMonth() - 12);
  let base = daily.bars.c[0]!;
  for (let i = 0; i < daily.bars.t.length; i++) if (daily.bars.t[i]! * 1000 <= yearAgo.getTime()) base = daily.bars.c[i]!;
  near(r.pf.returns["1Y"]!, (r.price / base - 1) * 100);
  // 50-day average: the mean of the last 50 daily closes.
  const last50 = daily.bars.c.slice(-50);
  near(r.pf.sma50!, last50.reduce((a, b) => a + b, 0) / 50);
  assert.equal(r.pf.high52, d1.high52);
  near(r.pf.rangePos!, ((r.price - d1.low52!) / (d1.high52! - d1.low52!)) * 100);
  // Revenue CAGR from the first to the last fiscal year in the fixture.
  const rev = parseFundamentals(fx("fund-nvda.json")).annualTotalRevenue!;
  const yrs = (Date.parse(rev[rev.length - 1]!.date) - Date.parse(rev[0]!.date)) / (365.25 * 86400_000);
  near(r.fin!.revenueCagr!.pct, ((rev[rev.length - 1]!.value / rev[0]!.value) ** (1 / (Math.round(yrs * 4) / 4)) - 1) * 100);
  // Market cap = latest share count × price; P/E = price ÷ trailing EPS; FCF yield = trailing FCF ÷ market cap.
  const f = parseFundamentals(fx("fund-nvda.json"));
  const shares = f.quarterlyOrdinarySharesNumber!.at(-1)!.value;
  near(r.val!.marketCap!, shares * r.price, 1);
  near(r.val!.pe.now!, r.price / f.trailingDilutedEPS!.at(-1)!.value);
  near(r.val!.fcfYield!, (f.trailingFreeCashFlow!.at(-1)!.value / (shares * r.price)) * 100);
  assert.ok(r.val!.pe.median! > 0 && r.val!.pe.low! <= r.val!.pe.median! && r.val!.pe.median! <= r.val!.pe.high!);
  assert.match(r.val!.historyNote!, /FY20\d\d–FY20\d\d year ends and the last \d quarters/);
  assert.ok(r.implied !== undefined && r.implied > -50 && r.implied < 150);
  // Reverse DCF holds: the implied growth prices the enterprise value.
  near(dcfValue(r.fin!.ttm!.fcf!, r.implied! / 100) / r.val!.ev!, 1, 1e-6);
  assert.deepEqual(r.peers?.symbols, groupPeers("NVDA"));
  assert.deepEqual(r.missing, []);
});

test("KO: the dividend is the last 12 months of payments, the yield at today's price", async () => {
  const r = analyze(await data().snapshot("KO"));
  const w = parseChart(fx("chart-ko-5y.json"))!;
  const per = w.dividends.filter((d) => d.t > AT / 1000 - 365 * 86400).reduce((a, d) => a + d.amount, 0);
  near(r.pf.dividend!.perShare, per);
  near(r.pf.dividend!.yieldPct, (per / r.price) * 100);
  assert.ok(r.snap.summary?.earningsDate, "earnings date through the crumb");
});

// ───────────── bull and bear ─────────────

const flat: PriceFacts = { price: 100, returns: {}, bench: {} };

test("bull/bear rules: each point fires on its number and quotes it", () => {
  const base: CaseInput = { name: "X", currency: "USD", price: flat, equity: true };
  const growth = bullBear({
    ...base,
    fin: { years: [], margins: { net: 40, fcf: 30, basis: "TTM" }, revenueCagr: { pct: 50, years: 3, from: { label: "FY2022", end: "2022-12-31", revenue: 1e9 }, to: { label: "FY2025", end: "2025-12-31", revenue: 3.375e9 } }, cash: 9e9, debt: 1e9 },
  });
  assert.ok(growth.bull.some((b) => b.includes("50% a year") && b.includes("$1B") && b.includes("$3.38B")));
  assert.ok(growth.bull.some((b) => b.includes("40% net margin")));
  assert.ok(growth.bull.some((b) => b.startsWith("Net cash of $8B")));
  const losses = bullBear({ ...base, fin: { years: [], margins: { net: -20, fcf: -15, basis: "TTM" } } });
  assert.ok(losses.bear.some((b) => b.startsWith("Loss-making: −20%")));
  assert.ok(losses.bear.some((b) => b.startsWith("Burning cash")));
  const rich = bullBear({ ...base, val: { pe: { now: 60, median: 30, low: 20, high: 40, history: [] }, ps: { history: [] }, evEbitda: { history: [] }, historyNote: "FY2022–FY2025 year ends" }, implied: 25 });
  assert.ok(rich.bear.some((b) => b.includes("60×") && b.includes("median of 30×")));
  assert.ok(rich.bear.some((b) => b.includes("~25%") && b.includes("reverse DCF")));
  assert.ok(rich.bear.some((b) => b.startsWith("A rich price: 60×")));
  const risky = bullBear({ ...base, price: { ...flat, returns: { "1Y": -30 }, bench: { "1Y": 10 }, drawdown: -45, vol: 70, beta: 2 } });
  assert.ok(risky.bear.some((b) => b.includes("−30%") && b.includes("+10%")));
  assert.ok(risky.bear.some((b) => b.includes("45%")));
  // Every point carries a figure; at most five a side.
  for (const c of [growth, losses, rich, risky]) {
    assert.ok(c.bull.length <= 5 && c.bear.length <= 5);
    for (const p of [...c.bull, ...c.bear]) assert.match(p, /\d/);
  }
});

test("bull/bear on real data: NVDA cheap against its past, RIVN loss-making and diluting", async () => {
  const nv = analyze(await data().snapshot("NVDA"));
  assert.ok(nv.case.bull.some((b) => b.startsWith("Cheaper than its own past: P/E")));
  assert.ok(nv.case.bear.some((b) => b.startsWith("Lagged the S&P 500")));
  const rv = analyze(await data().snapshot("RIVN"));
  assert.ok(rv.case.bear.some((b) => b.startsWith("Loss-making")));
  assert.ok(rv.case.bear.some((b) => b.startsWith("Dilution")));
  assert.equal(rv.val?.pe.now, undefined, "no P/E for a loss");
  assert.equal(rv.val?.evEbitda.now, undefined, "no EV/EBITDA for negative EBITDA");
  assert.equal(rv.implied, undefined, "no reverse DCF on negative free cash flow");
  assert.match(stockText(rv, "overview", false), /Reverse DCF: not computed/);
});

// ───────────── sources failing ─────────────

test("each source down on its own: the rest still arrives and the gap is named", async () => {
  const cases: [string, (string | RegExp)[], string][] = [
    ["fundamentals", ["/timeseries/NVDA"], "fundamentals"],
    ["filings", ["sec.gov"], "filings"],
    ["crumb", ["fc.yahoo.com"], "earnings date and analyst targets"],
    ["peers", ["/timeseries/AMD", "/timeseries/AVGO", "/timeseries/INTC"], "peers"],
    ["benchmark", ["/chart/SPY"], "S&P 500 comparison"],
    ["intraday", [/chart\/NVDA\?range=1d/, /chart\/NVDA\?range=5d/], "intraday prices"],
    ["history", [/chart\/NVDA\?range=5y/], "price history"],
  ];
  for (const [what, down, part] of cases) {
    const r = await runAnalysis(data({ down }), ["NVDA"], "overview", false);
    const v = r.visual as StockVisual;
    assert.ok(v.missing?.includes(part), `${what}: ${v.missing}`);
    assert.match(r.text, new RegExp(`Not available this time: [^\\n]*${part}`), what);
    assert.ok(v.price > 0, what);
    if (what === "fundamentals") assert.equal(v.financials, undefined);
    if (what === "benchmark") assert.ok(!v.benchmark && v.series.every((s) => !s.b));
    if (what === "intraday") assert.ok(!v.series.some((s) => s.range === "1D"));
  }
});

test("search down: a ticker still works without headlines; a name can't be resolved", async () => {
  const r = await runAnalysis(data({ down: ["/v1/finance/search"] }), ["NVDA"], "overview", false);
  assert.ok((r.visual as StockVisual).missing?.includes("headlines"));
  await assert.rejects(runAnalysis(data({ down: ["/v1/finance/search"] }), ["Nvidia"], "overview", false), ToolError);
});

test("no prices at all is an error; one failed symbol in a compare is named", async () => {
  await assert.rejects(runAnalysis(data({ down: ["/chart/NVDA"] }), ["NVDA"], "overview", false), /Couldn't get prices for NVDA/);
  const r = await runAnalysis(data({ down: ["/chart/AMD"] }), ["Nvidia", "AMD"], "overview", false);
  assert.equal(r.visual.kind, "stock");
  assert.match(r.text, /Couldn't get AMD/);
});

test("name → ticker: Nvidia is NVDA; cleanup of what people say", async () => {
  assert.equal((await data().resolve("Nvidia")).symbol, "NVDA");
  assert.equal(cleanQuery("Tesla stock"), "Tesla");
  assert.equal(cleanQuery("shares of Apple"), "Apple");
  assert.equal(cleanQuery("$amd"), "amd");
  assert.equal(cleanQuery("AMD's"), "AMD");
  assert.ok(looksLikeTicker("NVDA") && looksLikeTicker("BRK.B") && looksLikeTicker("$amd"));
  assert.ok(!looksLikeTicker("Nvidia") && !looksLikeTicker("coca cola"));
  assert.deepEqual(splitSymbols("Nvidia and AMD"), ["Nvidia", "AMD"]);
  assert.deepEqual(splitSymbols("NVDA vs AMD, intc"), ["NVDA", "AMD", "intc"]);
  assert.deepEqual(splitSymbols(["NVDA", "nvda"]), ["NVDA"]);
  await assert.rejects(runAnalysis(data(), ["A", "B", "C", "D", "E"], "overview", false), /Up to 4/);
});

test("ETF: price data only, no fundamentals fetched, said in the caption and the text", async () => {
  const log: string[] = [];
  const r = await runAnalysis(data({ log }), ["SPY"], "overview", false);
  const v = r.visual as StockVisual;
  assert.equal(v.type, "etf");
  assert.equal(v.financials, undefined);
  assert.equal(v.valuation, undefined);
  assert.equal(v.benchmark, undefined, "no S&P 500 overlay on the S&P 500 itself");
  assert.match(v.caption!, /ETFs have no company financials/);
  assert.match(r.text, /ETF: no company financials/);
  assert.match(r.text, /how risky it has been/);
  assert.doesNotMatch(r.text, /bull and the bear case/);
  assert.ok(!log.some((u) => u.includes("/timeseries/")), "no fundamentals request for an ETF");
  assert.ok(!log.some((u) => u.includes("sec.gov")));
  assert.ok(v.returns?.some((x) => x.label === "1Y"));
});

// ───────────── widgets ─────────────

test("widgets: every range, under the size cap, compare marks the best per row", async () => {
  for (const q of [["NVDA"], ["KO"], ["RIVN"], ["AAPL"], ["SPY"]]) {
    const v = (await runAnalysis(data(), q, "overview", false)).visual as StockVisual;
    assert.ok(bytes(v) <= VISUAL_MAX_BYTES, `${q}: ${bytes(v)} bytes`);
    assert.deepEqual(v.series.map((s) => s.range), ["1D", "5D", "1Y", "5Y"]);
    for (const s of v.series) {
      assert.equal(s.t.length, s.c.length);
      if (s.b) assert.equal(s.b.length, s.c.length);
      assert.ok(s.t.every((x, i) => i === 0 || x >= s.t[i - 1]!), `${q} ${s.range} offsets rise`);
    }
    assert.ok(v.series.find((s) => s.range === "1D")!.prevClose! > 0);
    assert.ok(v.stats.length >= 6);
  }
  const cmp = (await runAnalysis(data(), ["NVDA", "AMD", "KO", "RIVN"], "overview", false)).visual as StocksVisual;
  assert.equal(cmp.kind, "stocks");
  assert.ok(bytes(cmp) <= VISUAL_MAX_BYTES, `compare: ${bytes(cmp)} bytes`);
  assert.equal(cmp.items.length, 4);
  for (const s of cmp.series) assert.ok(s.lines.length === 4 && s.lines.every((l) => l.length === s.t.length));
  const pe = cmp.metrics.find((m) => m.label === "P/E")!;
  assert.equal(pe.values[3], null, "RIVN has no P/E");
  const peNums = pe.values.map((x) => (x ? Number(x.replace("×", "")) : Infinity));
  assert.equal(pe.best, peNums.indexOf(Math.min(...peNums)));
  assert.equal(cmp.metrics.find((m) => m.label === "Beta")!.best, undefined, "beta has no better side");
  // A tie has no winner.
  const tie = compareRows([analyze(await data().snapshot("AMD")), analyze(await data().snapshot("RIVN"))]).find((m) => m.label === "Dividend yield");
  assert.equal(tie?.best, undefined);
});

test("size cap: a bloated widget is thinned under the cap", async () => {
  const v = stockVisual(analyze(await data().snapshot("NVDA")));
  const long = v.series.map((s) => ({ ...s, t: [...s.t, ...s.t.map((x) => x + 1e5), ...s.t.map((x) => x + 2e5)], c: [...s.c, ...s.c, ...s.c], ...(s.b ? { b: [...s.b, ...s.b, ...s.b] } : {}) }));
  const fat: StockVisual = { ...v, series: long };
  assert.ok(bytes(fat) > VISUAL_MAX_BYTES);
  const thin = capStock(fat);
  assert.ok(bytes(thin) <= VISUAL_MAX_BYTES, `${bytes(thin)}`);
  assert.ok(thin.series.every((s) => s.t.length === s.c.length));
});

// ───────────── the tool ─────────────

test("tool: safe, untrusted headlines, short description that points alerts to watch", () => {
  const t = stockAnalysisTool(data());
  assert.equal(t.name, STOCK_TOOL);
  assert.equal(t.risk, "safe");
  assert.equal(t.untrusted, "news headlines");
  assert.ok(t.description.length < 450);
  assert.match(t.description, /use watch/);
  assert.match(t.label({ symbols: "Nvidia, AMD" }), /Comparing Nvidia, AMD/);
});

test("tool text: facts with sources and time, the rules for answering, the voice variant", async () => {
  const typed = await runAnalysis(data(), ["NVDA"], "valuation", false);
  assert.match(typed.text, /^NVIDIA Corporation \(NVDA; .*As of Nov \d+, 2026/);
  assert.match(typed.text, /every number you state must come from this result/);
  assert.match(typed.text, /15 minutes delayed/);
  assert.match(typed.text, /not financial advice/);
  assert.match(typed.text, /Sources: Yahoo Finance/);
  assert.match(typed.text, /lead with that/);
  assert.ok(typed.text.indexOf("Valuation:") < typed.text.indexOf("Returns:"), "valuation first when asked about");
  assert.match(typed.text, /Headlines \(outside text/);
  const spoken = await runAnalysis(data(), ["NVDA"], "overview", true);
  assert.match(spoken.text, /4-6 spoken sentences, company names rather than tickers/);
  assert.match(spoken.text, /on screen/);
  const cmp = await runAnalysis(data(), ["Nvidia", "AMD"], "overview", false);
  assert.match(cmp.text, /^Comparing NVIDIA Corporation \(NVDA\), Advanced Micro Devices/);
  assert.match(cmp.text, /P\/E: NVDA [\d.]+× \(best\), AMD/);
  assert.ok(typed.text.length < 6000 && cmp.text.length < 6000);
});

test("cache: a second analysis within a minute fetches nothing new", async () => {
  const log: string[] = [];
  const d = data({ log });
  await runAnalysis(d, ["NVDA"], "overview", false);
  const n = log.length;
  await runAnalysis(d, ["NVDA"], "overview", false);
  assert.equal(log.length, n);
});

test("SEC requests name the software only, never a person", async () => {
  const seen: Record<string, string>[] = [];
  const inner = fixtureFetch();
  const d = new MarketData({
    now: () => AT,
    fetch: (url, opts) => {
      if (url.includes("sec.gov")) seen.push(opts?.headers ?? {});
      return inner(url, opts);
    },
  });
  await d.snapshot("NVDA");
  assert.ok(seen.length >= 2);
  for (const h of seen) {
    assert.equal(h["User-Agent"], SEC_HEADERS["User-Agent"]);
    assert.doesNotMatch(h["User-Agent"]!, /@|\.com/);
  }
});

test("wiring: the local model reaches it through more_tools; the price guard counts it as a lookup; errands may use it", () => {
  assert.ok(STOCK_TOOL in LOCAL_GATEWAY_TOOLS);
  const spec = { name: STOCK_TOOL, description: "x", parameters: { type: "object" as const, properties: { symbols: { type: "string" as const } }, required: ["symbols"] }, risk: "safe" as const };
  const gpu = gpuToolSet([spec]);
  assert.equal(gpu.length, 1);
  assert.match(gpu[0]!.description, /stock_analysis\(symbols, …\)|stock_analysis\(symbols\)/);
  assert.ok(LIVE_KINDS.find((k) => k.name === "price")!.sources.test("stock_analysis"));
  assert.ok(ERRAND_TOOLS.has("stock_analysis"));
});

test("cache: expired answers are dropped on the next request, and the text kept stays under its budget", async () => {
  let now = 1_000_000;
  const big = "x".repeat(1_500_000);
  const d = new MarketData({ now: () => now, fetch: async (url) => ({ status: 200, url, contentType: "application/json", text: JSON.stringify({ pad: big, url }) }) });
  const cache = (d as unknown as { cache: Map<string, { chars: number }> }).cache;
  const json = (u: string, ttl: number) => (d as unknown as { json(u: string, t: number): Promise<unknown> }).json(u, ttl);
  await json("https://example.test/a", 60_000);
  now += 61_000;
  await json("https://example.test/b", 60_000);
  assert.deepEqual([...cache.keys()], ["https://example.test/b"], "a's answer expired and went at once");
  await json("https://example.test/c", 600_000);
  await json("https://example.test/d", 600_000);
  await new Promise((r) => setImmediate(r));
  const chars = [...cache.values()].reduce((n, v) => n + v.chars, 0);
  assert.ok(chars <= 4 * 1024 * 1024, `kept ${chars} chars`);
  assert.ok(cache.has("https://example.test/d"), "the newest is kept");
  assert.ok(!cache.has("https://example.test/b"), "the oldest went first");
});
