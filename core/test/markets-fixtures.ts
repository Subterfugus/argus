/**
 * Recorded market responses (core/test/fixtures/markets, made by scripts/stock-fixtures.ts) served by URL, so the
 * stock analysis runs offline on real data. A URL with no fixture answers 404, like a source that is down.
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { FetchedText, WatcherFetch } from "../src/watchers/types.ts";

export const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "markets");

const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/** The fixture file a request is kept in (undefined: not one we record). */
export function fixtureKey(url: string): string | undefined {
  const u = new URL(url);
  let m: RegExpExecArray | null;
  if ((m = /\/v8\/finance\/chart\/([^/?]+)/.exec(u.pathname))) return `chart-${slug(decodeURIComponent(m[1]!))}-${u.searchParams.get("range")}.json`;
  if (u.pathname.endsWith("/v1/finance/search")) return `search-${slug(u.searchParams.get("q") ?? "")}.json`;
  if ((m = /\/timeseries\/([^/?]+)/.exec(u.pathname))) return `fund-${slug(decodeURIComponent(m[1]!))}.json`;
  if ((m = /recommendationsbysymbol\/([^/?]+)/.exec(u.pathname))) return `recs-${slug(decodeURIComponent(m[1]!))}.json`;
  if (u.hostname === "fc.yahoo.com") return "cookie.json";
  if (u.pathname.endsWith("/getcrumb")) return "crumb.json";
  if ((m = /quoteSummary\/([^/?]+)/.exec(u.pathname))) return `summary-${slug(decodeURIComponent(m[1]!))}.json`;
  if (u.hostname === "efts.sec.gov") return `sec-cik-${slug(u.searchParams.get("keysTyped") ?? "")}.json`;
  if ((m = /submissions\/CIK(\d+)\.json/.exec(u.pathname))) return `sec-sub-${m[1]}.json`;
  return undefined;
}

export interface Fixture {
  status: number;
  json?: unknown;
  text?: string;
  setCookie?: string[];
}

/** When the fixtures were recorded (epoch ms): the clock the tests run at. */
export const fixtureAt = (): number => JSON.parse(fs.readFileSync(path.join(FIXTURES, "meta.json"), "utf8")).at;

/** A fetch that answers from the fixtures. `down` = URL substrings that fail (a source being down). */
export function fixtureFetch(o: { down?: (string | RegExp)[]; log?: string[]; dir?: string } = {}): WatcherFetch {
  return async (url): Promise<FetchedText> => {
    o.log?.push(url);
    if (o.down?.some((d) => (typeof d === "string" ? url.includes(d) : d.test(url)))) throw new Error(`${new URL(url).hostname} didn't respond`);
    const key = fixtureKey(url);
    const file = key && path.join(o.dir ?? FIXTURES, key);
    if (!file || !fs.existsSync(file)) return { status: 404, url, contentType: "text/plain", text: "Not found" };
    const f = JSON.parse(fs.readFileSync(file, "utf8")) as Fixture;
    return { status: f.status, url, contentType: "application/json", text: f.text ?? JSON.stringify(f.json), ...(f.setCookie ? { setCookie: f.setCookie } : {}) };
  };
}
