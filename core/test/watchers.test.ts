import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { availabilityOf, extractPrice, fromJsonLd, fromMeta, fromMicrodata, isBotWall, isDrop, normalizeUrl, parseModelPrice, priceKind, type PriceState } from "../src/watchers/price.ts";
import { clusterStories, isSignificant, newsKind, newsUrl, queryWords, similarity, type NewsState } from "../src/watchers/news.ts";
import { parseStooq, parseSymbol, parseYahoo, quoteKind, type QuoteState } from "../src/watchers/quote.ts";
import { advances, detectCarrier, findTrackingNumbers, labelFromText, packageKind, statusFromText, trackingUrl, type PackageState } from "../src/watchers/package.ts";
import { flightKind, parseAdsbdb, parseFlight, parseFlightDate, parseLive, type FlightState } from "../src/watchers/flight.ts";
import { clean, localDay, localMidnight, money, parseAmount } from "../src/watchers/util.ts";
import { parseFeed } from "../src/tools/web/rss.ts";
import type { CheckCtx, FetchedText, WatcherFetch } from "../src/watchers/types.ts";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "watchers");
const read = (f: string) => fs.readFileSync(path.join(FIX, f), "utf8");

/** Fetch answered from a table of URL patterns (no network). */
function fakeFetch(routes: [RegExp, FetchedText | string | (() => FetchedText | string)][]): WatcherFetch & { calls: string[] } {
  const calls: string[] = [];
  const f = (async (url: string) => {
    calls.push(url);
    for (const [re, r] of routes) {
      if (!re.test(url)) continue;
      const v = typeof r === "function" ? r() : r;
      return typeof v === "string" ? { status: 200, url, contentType: "text/html", text: v } : { ...v, url };
    }
    throw new Error(`no route for ${url}`);
  }) as WatcherFetch & { calls: string[] };
  f.calls = calls;
  return f;
}

const ctxOf = (fetch: WatcherFetch, now: number, label = "Thing", askModel?: CheckCtx["askModel"]): CheckCtx => ({ id: "w_t", label, now, signal: new AbortController().signal, fetch, ...(askModel ? { askModel } : {}) });

/** Mon 23 Nov 2026, 10:00 New York. */
const MON = Date.parse("2026-11-23T15:00:00Z");

// ───────────────────────────── price ─────────────────────────────

test("price: JSON-LD Product with an offers array", () => {
  const p = fromJsonLd(read("product-jsonld.html"));
  assert.deepEqual(p, { price: 49.99, currency: "USD", name: "Example Kettle 1.7 L", via: "json-ld", inStock: true });
});

test("price: JSON-LD @graph with an AggregateOffer and a European number", () => {
  const p = fromJsonLd(read("product-graph.html"));
  assert.equal(p?.price, 1299);
  assert.equal(p?.currency, "EUR");
  assert.equal(p?.name, "Example Desk Lamp");
});

test("price: meta tags, then microdata", () => {
  assert.deepEqual(fromMeta(read("product-meta.html")), { price: 129, currency: "GBP", via: "meta" });
  assert.equal(fromJsonLd(read("product-meta.html")), undefined);
  const m = fromMicrodata(read("product-microdata.html"));
  assert.equal(m?.price, 1049.5);
  assert.equal(m?.currency, "USD");
});

test("price: no markup falls back to the model, given a short excerpt", async () => {
  const html = read("product-none.html");
  assert.equal(await extractPrice(html), undefined, "no model, no price");
  let prompt = "";
  const p = await extractPrice(html, {
    signal: new AbortController().signal,
    askModel: async (q) => {
      prompt = q;
      return "34.99 USD";
    },
  });
  assert.equal(p?.price, 34.99);
  assert.equal(p?.via, "model");
  assert.equal(p?.name, "Example Blender");
  assert.ok(prompt.includes("Example Blender Pro") && prompt.length < 3600);
  assert.deepEqual(parseModelPrice("$1,299.00"), { price: 1299, currency: "USD" });
  assert.deepEqual(parseModelPrice("Price: £45"), { price: 45, currency: "GBP" });
  assert.equal(parseModelPrice("NONE"), undefined);
});

test("price: amounts, money, drops, bot walls, URLs", () => {
  assert.equal(parseAmount("1,299.00"), 1299);
  assert.equal(parseAmount("39,99 €"), 39.99);
  assert.equal(parseAmount("1.299.000"), 1299000);
  assert.equal(parseAmount("free"), undefined);
  assert.equal(money(39.99), "$39.99");
  assert.equal(money(1299, "EUR"), "€1,299.00");
  assert.ok(isDrop(49.99, 48.99));
  assert.ok(isDrop(10, 9.85), "1.5%");
  assert.ok(!isDrop(10, 9.95), "0.5% and under a unit");
  assert.ok(!isDrop(10, 11));
  assert.ok(isBotWall(403, ""));
  assert.ok(isBotWall(200, read("bot-wall.html")));
  assert.ok(!isBotWall(200, read("product-jsonld.html")));
  assert.equal(normalizeUrl("https://shop.example.com/p/x?utm_source=a&color=red#reviews"), "https://shop.example.com/p/x?color=red");
  assert.throws(() => normalizeUrl("kettle"), /link/);
});

test("price: drop and target notices", async () => {
  const c = priceKind.create("https://shop.example.com/p/example-kettle", { targetPrice: 40 }, MON);
  let html = read("product-jsonld.html");
  const fetch = fakeFetch([[/shop\.example\.com/, () => html]]);
  let st: PriceState = c.state;
  const first = await priceKind.check(ctxOf(fetch, MON, c.label), c.spec, st);
  assert.equal(first.events.length, 0, "first reading is just recorded");
  assert.equal(first.value, "$49.99");
  assert.equal(first.label, "Example Kettle 1.7 L");
  st = first.state;
  html = html.replace("49.99", "44.99");
  const drop = await priceKind.check(ctxOf(fetch, MON, "Example Kettle"), c.spec, st);
  assert.equal(drop.events.length, 0, "with a target, a drop that doesn't reach it isn't news");
  assert.equal(drop.value, "$44.99");
  st = drop.state;
  html = html.replace("44.99", "39.99");
  const hit = await priceKind.check(ctxOf(fetch, MON, "Example Kettle"), c.spec, st);
  assert.equal(hit.events[0].event, "target:1:3999");
  assert.equal(hit.events[0].body, "The Example Kettle 1.7 L is down to $39.99 from $44.99 (your target was $40.00).");
  st = hit.state;
  const again = await priceKind.check(ctxOf(fetch, MON, "Example Kettle"), c.spec, st);
  assert.equal(again.events.length, 0, "still at target: no repeat");
  html = read("bot-wall.html");
  await assert.rejects(priceKind.check(ctxOf(fetch, MON), c.spec, again.state), /turned the check away/);
});

test("price without a target: only a new low by 3%; variant swings, cents and model-read prices stay quiet", async () => {
  const c = priceKind.create("https://shop.example.com/p/example-kettle", {}, MON);
  let html = read("product-jsonld.html");
  const fetch = fakeFetch([[/shop\.example\.com/, () => html]]);
  const at = async (price: string, st: PriceState) => {
    html = read("product-jsonld.html").replace("49.99", price);
    return priceKind.check(ctxOf(fetch, MON, "Example Kettle"), c.spec, st);
  };
  let r = await at("49.99", c.state);
  assert.equal(r.events.length, 0);
  r = await at("48.99", r.state);
  assert.equal(r.events.length, 0, "2% under the lowest: not yet");
  r = await at("54.99", r.state);
  r = await at("49.50", r.state);
  assert.equal(r.events.length, 0, "a variant swinging back down isn't a new low");
  r = await at("47.00", r.state);
  assert.equal(r.events.length, 1, "4% under the lowest seen (48.99)");
  assert.equal(r.events[0].body, "The Example Kettle 1.7 L is down to $47.00 from $49.50 (the lowest before was $48.99).");
  assert.equal(r.state.low, 47);
  // A page with no price markup: a model reads it, and that's never a notice nor the new "lowest".
  const plain = "<html><title>Kettle</title><body>Now only $30.00!</body></html>";
  const ctx = { ...ctxOf(fakeFetch([[/shop\.example\.com/, () => plain]]), MON, "Example Kettle"), askModel: async () => "30.00 USD" };
  const g = await priceKind.check(ctx, c.spec, r.state);
  assert.equal(g.events.length, 0);
  assert.equal(g.state.low, 47);
  assert.match(g.note!, /read by a model/);
});

test("price notify in_stock: a notice when it comes back, not on the first reading", async () => {
  const c = priceKind.create("https://shop.example.com/p/example-kettle", { notify: "in_stock" }, MON);
  assert.equal(c.spec.notify, "in_stock");
  const out = read("product-jsonld.html").replace("https://schema.org/InStock", "https://schema.org/OutOfStock");
  let html = out;
  const fetch = fakeFetch([[/shop\.example\.com/, () => html]]);
  const first = await priceKind.check(ctxOf(fetch, MON, "Example Kettle"), c.spec, c.state);
  assert.equal(first.events.length, 0);
  assert.equal(first.value, "$49.99, out of stock");
  assert.equal(first.state.inStock, false);
  html = read("product-jsonld.html").replace("49.99", "39.99");
  const back = await priceKind.check(ctxOf(fetch, MON, "Example Kettle"), c.spec, first.state);
  assert.equal(back.events.length, 1, "back in stock (and the price drop alone isn't a notice in this mode)");
  assert.equal(back.events[0].title, "Example Kettle 1.7 L is back in stock");
  assert.equal(back.events[0].body, "The Example Kettle 1.7 L is back in stock, at $39.99.");
  const still = await priceKind.check(ctxOf(fetch, MON, "Example Kettle"), c.spec, back.state);
  assert.equal(still.events.length, 0, "still in stock: nothing new");
  assert.equal(availabilityOf("http://schema.org/InStock"), true);
  assert.equal(availabilityOf("oos"), false);
  assert.equal(availabilityOf("PreOrder"), false);
  assert.equal(availabilityOf("in stock"), true);
  assert.equal(availabilityOf("maybe"), undefined);
});

test("price: page text is cleaned before it goes into a notice", () => {
  assert.equal(clean("**Buy** <b>now</b>\u0007 [link](x)\n# Title"), "Buy now link(x) Title");
  assert.equal(clean("a".repeat(200), 10).length, 10);
});

// ───────────────────────────── news ─────────────────────────────

test("news: the URL and the feed shape", () => {
  assert.equal(newsUrl("acme robotics"), "https://news.google.com/rss/search?q=acme+robotics+when%3A2d&hl=en-US&gl=US&ceid=US:en");
  const items = parseFeed(read("news-2.xml")).items;
  assert.equal(items.length, 8);
  assert.equal(items[0].title, "Acme Robotics recalls 10,000 home robots over battery fires");
  assert.equal(items[0].source, "Example Times");
});

test("news: near-identical titles across outlets are one story", () => {
  assert.ok(similarity("Acme Robotics recalls 10,000 home robots over battery fires", "Acme Robotics recalls home robots after battery fire reports") >= 0.5);
  assert.ok(similarity("Acme Robotics recalls home robots", "Robot lawnmower deals this week") < 0.3);
  const stories = clusterStories(parseFeed(read("news-2.xml")).items);
  const recall = stories.find((s) => /recalls/.test(s.title))!;
  assert.deepEqual(recall.sources, ["Example Times", "Daily Example", "Example Wire"]);
  assert.deepEqual(queryWords('"acme robotics" when:2d'), ["acme", "robotics"]);
  assert.ok(isSignificant(recall, ["acme", "robotics"]));
  assert.ok(!isSignificant(stories.find((s) => /lawnmower/.test(s.title))!, ["acme", "robotics"]));
  assert.ok(isSignificant(stories.find((s) => /office/.test(s.title))!, ["acme", "robotics"]), "names the whole topic");
  assert.ok(!isSignificant(stories.find((s) => /office/.test(s.title))!, ["acme"]), "a one-word topic needs coverage");
});

test("news: the first check is silent, then one notice for the most covered new story", async () => {
  const c = newsKind.create("Acme Robotics", {}, MON);
  let xml = read("news-1.xml");
  const fetch = fakeFetch([[/news\.google\.com\/rss/, () => ({ status: 200, url: "", contentType: "application/xml", text: xml })]]);
  const first = await newsKind.check(ctxOf(fetch, MON, "Acme Robotics"), c.spec, c.state);
  assert.equal(first.events.length, 0);
  assert.equal((first.state as NewsState).primed, true);
  const same = await newsKind.check(ctxOf(fetch, MON, "Acme Robotics"), c.spec, first.state);
  assert.equal(same.events.length, 0, "nothing new");
  xml = read("news-2.xml");
  const second = await newsKind.check(ctxOf(fetch, MON, "Acme Robotics"), c.spec, same.state);
  assert.equal(second.events.length, 1);
  const ev = second.events[0];
  assert.match(ev.event, /^story:[0-9a-f]{10}$/);
  assert.match(ev.body, /^New on Acme Robotics: "Acme Robotics recalls 10,000 home robots over battery fires"\. Covered by 3 outlets \(Example Times, Daily Example, Example Wire\)\. Also new: "Acme Robotics opens a new office in Example City"\.$/);
  assert.doesNotMatch(ev.body, /lawnmower/);
  assert.ok(ev.url?.startsWith("https://news.google.com/rss/articles/"));
  const third = await newsKind.check(ctxOf(fetch, MON, "Acme Robotics"), c.spec, second.state);
  assert.equal(third.events.length, 0, "seen now");
});

// ───────────────────────────── quote ─────────────────────────────

test("quote: symbols", () => {
  assert.deepEqual(parseSymbol("bitcoin"), { symbol: "BTC", asset: "crypto", coinId: "bitcoin" });
  assert.deepEqual(parseSymbol("eth-usd"), { symbol: "ETH", asset: "crypto", coinId: "ethereum" });
  assert.deepEqual(parseSymbol("$aapl"), { symbol: "AAPL", asset: "stock" });
  assert.deepEqual(parseSymbol("BRK.B"), { symbol: "BRK-B", asset: "stock" });
  assert.deepEqual(parseSymbol("^GSPC"), { symbol: "^GSPC", asset: "stock" });
  assert.throws(() => parseSymbol("the market please"), /symbol/);
});

test("quote: Yahoo's chart (previous close from the daily bars, not chartPreviousClose) and Stooq's CSV", () => {
  const q = parseYahoo(JSON.parse(read("yahoo-aapl.json")))!;
  assert.equal(q.price, 342.56);
  assert.equal(q.currency, "USD");
  assert.equal(q.name, "Apple Inc.");
  assert.ok(Math.abs(q.prevClose! - 349.21) < 0.01, String(q.prevClose));
  assert.ok(Math.abs(q.changePct! - -1.904) < 0.01);
  assert.equal(parseStooq(read("stooq-aapl.csv"))?.price, 342.56);
  // A London stock: Yahoo says pence (GBp); the watcher speaks pounds.
  const lse = parseYahoo({ chart: { result: [{ meta: { currency: "GBp", regularMarketPrice: 1234, previousClose: 1200, shortName: "Shell" } }] } })!;
  assert.deepEqual([lse.price, lse.prevClose, lse.currency], [12.34, 12, "GBP"]);
  assert.ok(Math.abs(lse.changePct! - 2.833) < 0.01);
  assert.equal(parseStooq("<html>404</html>"), undefined);
});

const yahoo = (price: number, prev: number) => JSON.stringify({ chart: { result: [{ meta: { regularMarketPrice: price, previousClose: prev, currency: "USD", shortName: "Example Corp" } }], error: null } });

test("quote: Yahoo falls back to Stooq", async () => {
  const c = quoteKind.create("AAPL", {}, MON);
  const fetch = fakeFetch([
    [/yahoo/, { status: 429, url: "", contentType: "text/plain", text: "Too Many Requests" }],
    [/stooq/, { status: 200, url: "", contentType: "text/csv", text: read("stooq-aapl.csv") }],
  ]);
  const r = await quoteKind.check(ctxOf(fetch, MON, "AAPL"), c.spec, c.state);
  assert.equal((r.state as QuoteState).source, "Stooq");
  assert.equal(r.value, "$342.56");
});

test("quote: a level is crossed once, re-armed after it crosses back", async () => {
  const c = quoteKind.create("EXMP", { above: 100, below: 80 }, MON);
  let price = 95;
  const fetch = fakeFetch([[/yahoo/, () => yahoo(price, price)]]);
  let st: QuoteState = c.state;
  const keys: string[] = [];
  for (const p of [95, 101, 102, 99.8, 99, 101, 79, 78, 85, 79.5]) {
    price = p;
    const r = await quoteKind.check(ctxOf(fetch, MON, "EXMP"), c.spec, st);
    st = r.state;
    keys.push(...r.events.map((e) => e.event));
  }
  assert.deepEqual(keys, ["above:100:1", "above:100:2", "below:80:1", "below:80:2"]);
});

test("quote: a big daily move notifies once a day per direction", async () => {
  const c = quoteKind.create("EXMP", {}, MON);
  assert.equal(c.spec.movePct, 3);
  let [price, prev] = [104, 100];
  const fetch = fakeFetch([[/yahoo/, () => yahoo(price, prev)]]);
  const a = await quoteKind.check(ctxOf(fetch, MON, "EXMP"), c.spec, c.state);
  assert.deepEqual(a.events.map((e) => e.event), ["move-up:2026-11-23"]);
  assert.match(a.events[0].body, /EXMP \(Example Corp\) is up 4\.0% today, at \$104\.00 \(from \$100\.00\)\./);
  price = 105;
  const b = await quoteKind.check(ctxOf(fetch, MON + 3600_000, "EXMP"), c.spec, a.state);
  assert.equal(b.events.length, 0);
  price = 96;
  const d = await quoteKind.check(ctxOf(fetch, MON + 7200_000, "EXMP"), c.spec, b.state);
  assert.deepEqual(d.events.map((e) => e.event), ["move-down:2026-11-23"]);
  price = 104;
  const e = await quoteKind.check(ctxOf(fetch, MON + 86400_000, "EXMP"), c.spec, d.state);
  assert.deepEqual(e.events.map((x) => x.event), ["move-up:2026-11-24"]);
});

test("quote: stocks aren't fetched at the weekend once a price is known", async () => {
  const c = quoteKind.create("EXMP", {}, MON);
  const fetch = fakeFetch([[/yahoo/, () => yahoo(100, 100)]]);
  const sat = Date.parse("2026-11-28T15:00:00Z");
  const a = await quoteKind.check(ctxOf(fetch, sat, "EXMP"), c.spec, c.state);
  assert.equal(fetch.calls.length, 1, "no price yet: fetched");
  const b = await quoteKind.check(ctxOf(fetch, sat, "EXMP"), c.spec, a.state);
  assert.equal(fetch.calls.length, 1);
  assert.equal(b.nextInMs, 3 * 3600_000);
});

test("quote: crypto from Coinbase with CoinGecko's 24 h change", async () => {
  const c = quoteKind.create("bitcoin", { above: 60000 }, MON);
  assert.equal(c.spec.movePct, 5);
  let gecko = read("coingecko-btc.json");
  const fetch = fakeFetch([
    [/coinbase/, { status: 200, url: "", contentType: "application/json", text: read("coinbase-btc.json") }],
    [/coingecko/, () => ({ status: 200, url: "", contentType: "application/json", text: gecko })],
  ]);
  const r = await quoteKind.check(ctxOf(fetch, MON, "BTC"), c.spec, c.state);
  assert.equal((r.state as QuoteState).price, 60541.205);
  assert.equal(r.value, "$60,541.21 (+0.4%)");
  assert.deepEqual(r.events.map((e) => e.event), ["above:60000:1"]);
  assert.match(r.events[0].speech, /^Bitcoin is above \$60,000\.00/);
  gecko = JSON.stringify({ bitcoin: { usd: 60500, usd_24h_change: -7.2 } });
  const m = await quoteKind.check(ctxOf(fetch, MON + 60_000, "BTC"), c.spec, r.state);
  assert.deepEqual(m.events.map((e) => e.event), ["move-down:2026-11-23"]);
  assert.match(m.events[0].body, /down 7\.2% in 24 hours/);
});

// ───────────────────────────── package ─────────────────────────────

test("package: carrier by number format", () => {
  const table: [string, string, boolean][] = [
    ["1Z999AA10123456784", "UPS", true],
    ["9361 2898 7870 0317 6337 95", "USPS", true],
    ["9400 1118 9922 3197 4284 90", "USPS", false], // check digit doesn't fit
    ["9205590164917312751089", "USPS", true],
    ["EE123456785US", "USPS", true],
    ["EA123456789US", "USPS", false],
    ["RR123456785GB", "Royal Mail", true],
    ["123456789012", "FedEx", true],
    ["123456789012345", "FedEx", false], // an order number: the check digit doesn't fit
    ["123456789012343", "FedEx", true],
    ["449044304137821", "FedEx", true],
    ["986578788855", "FedEx", true],
    ["986578788856", "FedEx", false],
    ["9612019059803563050071", "FedEx", true],
    ["61299998765432101231", "FedEx", false],
    ["1234567891", "DHL", false],
    ["TBA123456789000", "Amazon", true],
    ["LX123456789DE", "Postal service", false],
    ["ABCDEFGH1", "Unknown carrier", false],
  ];
  for (const [n, carrier, sure] of table) {
    const d = detectCarrier(n);
    assert.equal(d.carrier, carrier, n);
    assert.equal(d.sure, sure, n);
  }
  assert.equal(trackingUrl("UPS", "1Z999AA10123456784"), "https://www.ups.com/track?tracknum=1Z999AA10123456784");
  assert.match(packageKind.create("1z999aa1012345678 4", {}, MON).note!, /^Carrier: UPS\./);
  assert.match(packageKind.create("1234567890", {}, MON).note!, /^Best guess at the carrier: DHL\./);
  assert.throws(() => packageKind.create("12", {}, MON), /tracking number/);
});

test("package: status words", () => {
  assert.equal(statusFromText("Your package was delivered at 2:14 PM"), "delivered");
  assert.equal(statusFromText("Delivered"), "delivered");
  assert.equal(statusFromText("It will be delivered tomorrow. In transit."), "in_transit");
  assert.equal(statusFromText("Expected to be delivered by Friday"), "unknown");
  assert.equal(statusFromText("Out for delivery"), "out_for_delivery");
  assert.equal(statusFromText("Delivery exception: address issue"), "exception");
  assert.equal(statusFromText("Shipping label created, awaiting item"), "label_created");
  assert.ok(advances("in_transit", "delivered"));
  assert.ok(!advances("delivered", "in_transit"), "never goes back");
  assert.ok(advances("in_transit", "exception"));
  assert.ok(!advances("in_transit", "unknown"));
});

test("package: the carrier page says delivered; a blocked page is a soft unknown", async () => {
  const c = packageKind.create("1Z999AA10123456784", { label: "Example Kettle" }, MON);
  let page: FetchedText = { status: 200, url: "", contentType: "text/html", text: read("carrier-transit.html") };
  const fetch = fakeFetch([[/ups\.com/, () => page]]);
  const t = await packageKind.check(ctxOf(fetch, MON, "Example Kettle"), c.spec, c.state);
  assert.equal((t.state as PackageState).status, "in_transit");
  assert.deepEqual(t.events.map((e) => e.event), ["status:in_transit"]);
  page = { ...page, text: read("carrier-delivered.html") };
  const d = await packageKind.check(ctxOf(fetch, MON + 3600_000, "Example Kettle"), c.spec, t.state);
  assert.deepEqual(d.events.map((e) => e.event), ["status:delivered"]);
  assert.equal(d.events[0].body, "The Example Kettle package was delivered.");
  assert.equal(d.events[0].urgent, false);
  const later = await packageKind.check(ctxOf(fetch, MON + 3 * 86400_000 + 3600_000, "Example Kettle"), c.spec, d.state);
  assert.equal(later.done, true, "done 3 days after delivery");

  page = { status: 403, url: "", contentType: "text/html", text: read("carrier-blocked.html") };
  let st = c.state;
  for (let i = 1; i <= 3; i++) {
    const b = await packageKind.check(ctxOf(fetch, MON, "Example Kettle"), c.spec, st);
    assert.equal(b.soft, true);
    assert.equal(b.events.length, 0);
    assert.equal(b.value, "status unknown");
    assert.match(b.note!, /needs a browser.*Open the link to see it: https:\/\/www\.ups\.com\/track\?tracknum=1Z999AA10123456784/);
    assert.equal(b.nextInMs, i >= 3 ? 12 * 3600_000 : undefined);
    st = b.state;
  }
  // A page without the number (a JavaScript shell) isn't read for status words.
  page = { status: 200, url: "", contentType: "text/html", text: "<html><body>Track your package. Delivered fast.</body></html>" };
  const shell = await packageKind.check(ctxOf(fetch, MON, "Example Kettle"), c.spec, c.state);
  assert.equal(shell.soft, true);
  // Fetch errors are soft too.
  const dead = await packageKind.check(ctxOf(fakeFetch([]), MON, "x"), c.spec, c.state);
  assert.equal(dead.soft, true);
});

test("package: tracking numbers and labels in shipping text", () => {
  assert.deepEqual(findTrackingNumbers("Your UPS package 1Z999AA10123456784 was delivered"), [{ number: "1Z999AA10123456784", carrier: "UPS" }]);
  assert.deepEqual(findTrackingNumbers("USPS: tracking 9361 2898 7870 0317 6337 95 is out for delivery"), [{ number: "9361289878700317633795", carrier: "USPS" }]);
  assert.deepEqual(findTrackingNumbers("USPS: tracking 9400 1118 9922 3197 4284 90 is out for delivery"), [], "a USPS-looking number whose check digit doesn't fit");
  // Order confirmations: "order" alone isn't shipping talk, and a labelled order number never counts.
  assert.deepEqual(findTrackingNumbers("Thanks for your order 123456789012345. We'll email you when it ships."), []);
  assert.deepEqual(findTrackingNumbers("Thanks for your order! Order #123456789012 has shipped."), [], "a 12-digit order number that happens to pass FedEx's check");
  assert.deepEqual(findTrackingNumbers("Your order has shipped. FedEx tracking 986578788855."), [{ number: "986578788855", carrier: "FedEx" }]);
  // FedEx SmartPost's 20 digits carry their check with SmartPost's "92" in front (it was rejected as a typo).
  assert.deepEqual(findTrackingNumbers("Shipped with FedEx SmartPost, tracking 61299998820821171811"), [{ number: "61299998820821171811", carrier: "FedEx" }]);
  assert.deepEqual(findTrackingNumbers("Shipped with FedEx SmartPost, tracking 61299998820821171815"), [], "a wrong check digit still fails");
  assert.deepEqual(findTrackingNumbers("Call 555-201-2345 about your delivery"), [], "a phone number isn't one");
  assert.deepEqual(findTrackingNumbers("Your delivery code is 1234567890"), [], "10 digits needs DHL named");
  assert.equal(findTrackingNumbers("DHL Express 1234567891 in transit")[0]?.carrier, "DHL");
  assert.deepEqual(findTrackingNumbers("DHL Express 1234567890 in transit"), [], "DHL's mod-7 check");
  assert.deepEqual(findTrackingNumbers("Meeting at 1Z999AA10123456784"), [], "no shipping words");
  assert.equal(labelFromText("Your Example Kettle order has shipped!"), "Example Kettle");
  assert.equal(labelFromText("Your UPS package was delivered"), undefined);
});

// ───────────────────────────── flight ─────────────────────────────

test("flight: numbers, dates and adsbdb's route", () => {
  assert.deepEqual(parseFlight("BA 117"), { flight: "BA 117", iata: "BA117", icao: "BAW117" });
  assert.deepEqual(parseFlight("ua2402"), { flight: "UA 2402", iata: "UA2402", icao: "UAL2402" });
  assert.deepEqual(parseFlight("BAW0117"), { flight: "BA 117", icao: "BAW117", iata: "BA117" });
  assert.deepEqual(parseFlight("U2 8001"), { flight: "U2 8001", iata: "U28001", icao: "EZY8001" });
  assert.deepEqual(parseFlight("ZZ 12"), { flight: "ZZ 12", iata: "ZZ12" });
  assert.deepEqual(parseFlight("EZY92AL"), { flight: "EZY92AL", icao: "EZY92AL" }, "a callsign with letters stays a callsign");
  assert.throws(() => parseFlight("flight to Paris"), /flight number/);
  assert.equal(parseFlightDate("tomorrow", MON), localDay(MON + 86400_000));
  assert.equal(parseFlightDate("2026-12-01", MON), "2026-12-01");
  assert.equal(parseFlightDate("Dec 1", MON), "2026-12-01");
  assert.deepEqual(parseAdsbdb(JSON.parse(read("adsbdb-baw117.json"))), {
    callsign: "BAW117",
    airline: "British Airways",
    from: "London Heathrow (LHR)",
    to: "John F Kennedy (JFK)",
  });
  assert.equal(parseAdsbdb({ response: "unknown callsign" }), undefined);
  assert.deepEqual(parseLive(JSON.parse(read("adsblol-air.json"))), { state: "air", alt: 37000 });
  assert.deepEqual(parseLive(JSON.parse(read("adsblol-ground.json"))), { state: "ground" });
  assert.deepEqual(parseLive(JSON.parse(read("adsblol-none.json"))), { state: "none" });
});

test("flight: not airborne yet → in the air → landed, then done", async () => {
  const day = localDay(MON);
  const t0 = localMidnight(day) + 9 * 3600_000;
  const c = flightKind.create("BA 117", {}, t0);
  assert.equal(c.spec.date, day);
  assert.match(c.note!, /no schedules, gates or delays/);
  let live = "adsblol-none.json";
  const fetch = fakeFetch([
    [/adsbdb/, { status: 200, url: "", contentType: "application/json", text: read("adsbdb-baw117.json") }],
    [/adsb\.lol/, () => ({ status: 200, url: "", contentType: "application/json", text: read(live) })],
  ]);
  const step = async (st: FlightState, at: number) => flightKind.check(ctxOf(fetch, at, "BA 117"), c.spec, st);
  const a = await step(c.state, t0);
  assert.equal(a.value, "not airborne yet");
  assert.equal(a.nextInMs, 10 * 60_000, "the day of the flight: every 10 minutes");
  live = "adsblol-air.json";
  const b = await step(a.state, t0 + 3600_000);
  assert.deepEqual(b.events.map((e) => e.event), [`departed:${day}`]);
  assert.equal(b.events[0].body, "BA 117 (London Heathrow (LHR) → John F Kennedy (JFK)) has taken off and is at 37,000 ft.");
  live = "adsblol-none.json";
  const gap = await step(b.state, t0 + 3 * 3600_000);
  assert.equal(gap.events.length, 0, "gone at cruise: over the ocean, still flying");
  assert.equal(gap.value, "in the air (out of tracking range)");
  live = "adsblol-ground.json";
  const land = await step(gap.state, t0 + 8 * 3600_000);
  assert.deepEqual(land.events.map((e) => e.event), [`landed:${day}`]);
  assert.equal(land.events[0].body, "BA 117 has landed at John F Kennedy (JFK).");
  const done = await step(land.state, t0 + 21 * 3600_000);
  assert.equal(done.done, true);
  assert.equal(fetch.calls.filter((u) => /adsbdb/.test(u)).length, 1, "route looked up once");
});

test("flight: gone low down counts as probably landed; a flight never seen is done after its day", async () => {
  const t0 = localMidnight(localDay(MON)) + 9 * 3600_000;
  const c = flightKind.create("UA2402", {}, t0);
  const fetch = fakeFetch([
    [/adsbdb/, { status: 404, url: "", contentType: "application/json", text: '{"response":"unknown callsign"}' }],
    [/adsb\.lol/, { status: 200, url: "", contentType: "application/json", text: read("adsblol-none.json") }],
  ]);
  const st: FlightState = { phase: "air", routeTried: true, lastAlt: 3000, lastSeenAt: t0, airborneAt: t0 - 3600_000 };
  const r = await flightKind.check(ctxOf(fetch, t0 + 600_000, "UA 2402"), c.spec, st);
  assert.equal(r.events[0].body, "UA 2402 has probably landed.");
  assert.equal(r.value, "landed (probably)");
  const never = await flightKind.check(ctxOf(fetch, t0 + 2 * 86400_000, "UA 2402"), c.spec, c.state);
  assert.equal(never.done, true);
  const tomorrow = flightKind.create("UA2402", { date: "tomorrow" }, t0);
  const early = await flightKind.check(ctxOf(fetch, t0, "UA 2402"), tomorrow.spec, tomorrow.state);
  assert.equal(early.nextInMs, 3600_000, "before the day: hourly");
  assert.throws(() => flightKind.create("UA2402", { date: "2026-01-01" }, t0), /in the past/);
});
