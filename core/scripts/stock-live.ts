/**
 * Live smoke test of stock_analysis's data layer against the real endpoints (Yahoo Finance, SEC EDGAR); no model,
 * no running Argus. Prints the text the model would get, the widget's size and what came back missing.
 *   cd core; node --experimental-transform-types --no-warnings scripts/stock-live.ts            NVDA, AMD+NVDA, SPY
 *   ... scripts/stock-live.ts "Nvidia" "AMD,NVDA" SPY --voice                                 your own list
 * Exits 1 when a case throws, a widget is over the cap, or a stock comes back without a price chart.
 */
import { MarketData } from "../src/markets/data.ts";
import { VISUAL_MAX_BYTES } from "../src/markets/build.ts";
import { runAnalysis, splitSymbols } from "../src/markets/tool.ts";

const args = process.argv.slice(2);
const voice = args.includes("--voice");
const cases = args.filter((a) => !a.startsWith("--"));
const list = cases.length ? cases : ["NVDA", "AMD, NVDA", "SPY"];

const data = new MarketData();
let bad = 0;
for (const q of list) {
  const t0 = Date.now();
  try {
    const r = await runAnalysis(data, splitSymbols(q), "overview", voice);
    const ms = Date.now() - t0;
    const size = Buffer.byteLength(JSON.stringify(r.visual));
    const v = r.visual as { kind: string; series?: unknown[]; missing?: string[] };
    console.log(`\n===== ${q} → ${v.kind}, ${(size / 1024).toFixed(1)} KB widget, ${r.text.length} chars text, ${ms} ms${v.missing?.length ? `, missing: ${v.missing.join(", ")}` : ""}`);
    console.log(r.text);
    if (size > VISUAL_MAX_BYTES) { console.log(`!! widget over the ${VISUAL_MAX_BYTES} byte cap`); bad++; }
    if (!v.series?.length) { console.log("!! no price series"); bad++; }
  } catch (e) {
    console.log(`\n===== ${q} FAILED after ${Date.now() - t0} ms: ${(e as Error).message}`);
    bad++;
  }
}
// The cache: asking again within a minute fetches nothing.
const t1 = Date.now();
await runAnalysis(data, ["NVDA"], "overview", voice);
console.log(`\nNVDA again from the cache: ${Date.now() - t1} ms`);
process.exit(bad ? 1 : 0);
