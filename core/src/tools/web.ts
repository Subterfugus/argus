/**
 * Web tools: web_search (Brave Search API when the user adds a key, else DuckDuckGo HTML), fetch_page
 * (readable text), weather (Open-Meteo), news (RSS). No dependencies.
 */
import { defineTool, ToolError, type ToolContext, type ToolDef } from "./types.ts";
import { truncate } from "../util/misc.ts";
import { fetchText, friendlyFetchError } from "./web/http.ts";
import { guardedFetch, privateDestination } from "./web/guard.ts";
import { decodeEntities, extractReadable, isDdgAnomaly, parseDdgHtml, type SearchResult } from "./web/html.ts";
import { fmtAge, parseFeed } from "./web/rss.ts";
import { isForum, outletOf, PAGE_NOTE, SEARCH_NOTE } from "./web/sources.ts";
import { forecastUrl, formatDays, formatForecast, MAX_FORECAST_DAYS, pickPlace, placeLabel, weatherWidget, type Forecast, type GeoPlace } from "./web/weather.ts";
import { alertsLine, nwsAlerts } from "./web/alerts.ts";
import { awayPlace, placeName } from "./web/here.ts";
import { parseWhen, today } from "../calendar/when.ts";
import { addDays, systemZone, type Ymd } from "../calendar/zone.ts";

export { parseDdgHtml, extractReadable, decodeEntities } from "./web/html.ts";
export { parseFeed } from "./web/rss.ts";
export { wmoDescription } from "./web/weather.ts";

// ───────────────────────────── web_search ─────────────────────────────

/** Numbered results, each with its outlet (for citing; forums marked), then how to cite and check them. */
export function formatResults(query: string, results: SearchResult[]): string {
  return (
    `Web results for "${query}":\n` +
    results
      .map((r, i) => {
        const outlet = outletOf(r.url);
        return `${i + 1}. ${r.title}${outlet ? ` (${outlet}${isForum(r.url) ? ", a forum: opinions, not facts" : ""})` : ""}\n   ${r.url}${r.snippet ? `\n   ${truncate(r.snippet, 300)}` : ""}`;
      })
      .join("\n") +
    `\n${SEARCH_NOTE}`
  );
}

/** fetch_page's result: title, outlet and URL first (what a citation needs), then the text. */
export function formatPage(p: { title: string; url: string; text: string; partial?: boolean }): string {
  const outlet = outletOf(p.url);
  return `${p.title ? `Title: ${p.title}` : "Untitled page"}${outlet ? `\nSource: ${outlet}` : ""}\nURL: ${p.url}${p.partial ? " (page over 2 MB, only the start was read)" : ""}\n${PAGE_NOTE}\n\n${p.text}`;
}

/**
 * JSON as fetch_page shows it: every object's plain fields (strings, numbers, true/false, null) before its nested
 * objects and lists, so a short read gets them. GitHub's release JSON puts `published_at` after a 20-line `author`
 * block, and a 1,500-character read lost it. Not JSON: the text as it came.
 */
export function jsonForReading(raw: string): string {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return raw;
  }
  const order = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(order);
    if (!v || typeof v !== "object") return v;
    const entries = Object.entries(v as Record<string, unknown>);
    const plain = entries.filter(([, x]) => x === null || typeof x !== "object");
    const nested = entries.filter(([, x]) => x !== null && typeof x === "object").map(([k, x]) => [k, order(x)] as const);
    return Object.fromEntries([...plain, ...nested]);
  };
  return JSON.stringify(order(value), null, 1);
}

// Engines. A turn Claude answers searches with Claude's own WebSearch and never gets this tool (providers/claude.ts).
// Everything else comes here: Claude's search asked through a quick Haiku request when Claude is signed in and the
// caller can wait (`thorough`: ~10 s a search, measured 2026-11-29, against ~1 s for the others), then Brave Search
// (when the user has added an API key), then DuckDuckGo's HTML page. DDG shows a bot check when searches come back
// to back, so they are spaced out, a bot check pauses DDG for a while instead of hammering it, and recent results
// are cached.

class RateLimited extends Error {}

/** Claude's search as an engine (core provides it; absent in tests and without a Claude sign-in). */
export type ClaudeSearch = (query: string, n: number, signal?: AbortSignal) => Promise<SearchResult[] | null>;
let claudeSearch: ClaudeSearch | null = null;
let claudeDownUntil = 0;
const CLAUDE_SEARCH_MS = 25_000;
const CLAUDE_RETRY_MS = 3 * 60_000;
export function setClaudeSearch(fn: ClaudeSearch | null): void {
  claudeSearch = fn;
  claudeDownUntil = 0;
}

/** What a model wrote when asked for results as JSON → results (bad rows dropped). Null when it isn't a list. */
export function parseSearchJson(text: string, n: number): SearchResult[] | null {
  const t = text.trim().replace(/^```(?:json)?\s*|\s*```$/g, "");
  const from = t.indexOf("[");
  const to = t.lastIndexOf("]");
  if (from < 0 || to <= from) return null;
  let rows: unknown;
  try {
    rows = JSON.parse(t.slice(from, to + 1));
  } catch {
    return null;
  }
  if (!Array.isArray(rows)) return null;
  const out: SearchResult[] = [];
  for (const r of rows) {
    if (!r || typeof r !== "object") continue;
    const { title, url, snippet } = r as Record<string, unknown>;
    if (typeof title !== "string" || typeof url !== "string" || !/^https?:\/\/[^\s]+$/i.test(url.trim())) continue;
    out.push({ title: truncate(title.replace(/\s+/g, " ").trim(), 200), url: url.trim(), snippet: typeof snippet === "string" ? truncate(snippet.replace(/\s+/g, " ").trim(), 400) : "" });
    if (out.length >= n) break;
  }
  return out;
}

/** Claude's search, or null when it isn't there, is resting after a failure, or didn't answer in time. */
async function viaClaude(query: string, n: number, signal?: AbortSignal): Promise<SearchResult[] | null> {
  const fn = claudeSearch;
  if (!fn || Date.now() < claudeDownUntil) return null;
  const limit = AbortSignal.timeout(CLAUDE_SEARCH_MS);
  try {
    const results = await fn(query, n, signal ? AbortSignal.any([signal, limit]) : limit);
    if (results) return results;
  } catch {
    if (signal?.aborted) throw new ToolError("Cancelled.");
  }
  claudeDownUntil = Date.now() + CLAUDE_RETRY_MS;
  return null;
}

let braveKey: string | null = null;
export function setBraveKey(key: string | null): void {
  braveKey = key?.trim() || null;
  cache.clear();
  blockedUntil.brave = 0;
}
export function searchEngine(): "brave" | "duckduckgo" {
  return braveKey ? "brave" : "duckduckgo";
}
/** Whether Claude's search is what a search that can wait uses now. */
export function claudeSearchOn(): boolean {
  return !!claudeSearch && Date.now() >= claudeDownUntil;
}

const CACHE_MS = 10 * 60_000;
const cache = new Map<string, { at: number; results: SearchResult[] }>();
const GAP_MS = { duckduckgo: 2_500, brave: 1_100 };
const nextSlot = { duckduckgo: 0, brave: 0 };
const blockedUntil = { duckduckgo: 0, brave: 0 };
const DDG_COOLDOWN_MS = 90_000;

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new ToolError("Cancelled."));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new ToolError("Cancelled."));
      },
      { once: true },
    );
  });
}

/** Waits for this engine's next free slot (requests are serialized with a minimum gap). */
async function takeSlot(engine: "duckduckgo" | "brave", signal?: AbortSignal): Promise<void> {
  const now = Date.now();
  if (now < blockedUntil[engine]) throw new RateLimited(engine);
  const at = Math.max(now, nextSlot[engine]);
  nextSlot[engine] = at + GAP_MS[engine];
  if (at > now) await sleep(at - now, signal);
}

async function ddgSearch(query: string, n: number, signal?: AbortSignal): Promise<SearchResult[]> {
  await takeSlot("duckduckgo", signal);
  const res = await fetchText("https://html.duckduckgo.com/html/", {
    method: "POST",
    body: new URLSearchParams({ q: query, kl: "us-en" }),
    headers: { "Content-Type": "application/x-www-form-urlencoded", Referer: "https://html.duckduckgo.com/", Origin: "https://html.duckduckgo.com" },
    timeoutMs: 15_000,
    signal,
  });
  if (isDdgAnomaly(res.text) || res.status === 202 || res.status === 429 || res.status === 403) {
    blockedUntil.duckduckgo = Date.now() + DDG_COOLDOWN_MS;
    throw new RateLimited("duckduckgo");
  }
  if (res.status >= 400) throw new ToolError(`DuckDuckGo returned HTTP ${res.status}.`);
  const results = parseDdgHtml(res.text).slice(0, n);
  if (!results.length && !(/No\s+results\./i.test(res.text) || /class="no-results/i.test(res.text))) {
    throw new ToolError("Search returned a page I couldn't parse (DuckDuckGo may have changed its layout).");
  }
  return results;
}

const stripTags = (s: string) => decodeEntities(s.replace(/<[^>]*>/g, "")).replace(/\s+/g, " ").trim();

/** Parses a Brave Search API web response. */
export function parseBrave(json: unknown, n: number): SearchResult[] {
  const results = (json as { web?: { results?: { title?: string; url?: string; description?: string }[] } })?.web?.results ?? [];
  return results
    .filter((r) => typeof r.url === "string" && /^https?:/i.test(r.url))
    .slice(0, n)
    .map((r) => ({ title: stripTags(r.title ?? r.url!), url: r.url!, snippet: stripTags(r.description ?? "") }));
}

export async function braveSearch(query: string, n: number, key: string, signal?: AbortSignal): Promise<SearchResult[]> {
  await takeSlot("brave", signal);
  const url = `https://api.search.brave.com/res/v1/web/search?${new URLSearchParams({ q: query, count: String(n), safesearch: "moderate" })}`;
  const res = await fetchText(url, { headers: { Accept: "application/json", "X-Subscription-Token": key }, timeoutMs: 15_000, signal });
  if (res.status === 401 || res.status === 403 || res.status === 422) throw new ToolError("Brave Search didn't accept the API key. Check it in Settings → System → Web search.");
  if (res.status === 429) {
    blockedUntil.brave = Date.now() + 5_000;
    throw new RateLimited("brave");
  }
  if (res.status >= 400) throw new ToolError(`Brave Search returned HTTP ${res.status}.`);
  try {
    return parseBrave(JSON.parse(res.text), n);
  } catch {
    throw new ToolError("Brave Search sent a response I couldn't read.");
  }
}

/**
 * web_search's engines for core's own use. Fact-check wants an answer in a second or two: Brave when a key is set,
 * else DuckDuckGo. `thorough` asks Claude's search first.
 */
export async function searchWeb(query: string, n: number, signal?: AbortSignal, opts: { thorough?: boolean } = {}): Promise<SearchResult[]> {
  if (opts.thorough) {
    const viaC = await viaClaude(query, n, signal);
    if (viaC) return viaC;
  }
  const brave = braveKey;
  const engines: (() => Promise<SearchResult[]>)[] = brave ? [() => braveSearch(query, n, brave, signal), () => ddgSearch(query, n, signal)] : [() => ddgSearch(query, n, signal)];
  for (const run of engines) {
    try {
      return await run();
    } catch (e) {
      if (!(e instanceof RateLimited)) throw e;
    }
  }
  throw new ToolError("Web search is rate-limited right now.");
}

const webSearch = defineTool<{ query: string; max_results?: number }>({
  name: "web_search",
  description:
    "Search the web for current information or pages to read: title, URL and snippet per result (fetch_page reads one). One good query beats several similar ones.",
  parameters: {
    type: "object",
    properties: {
      query: { type: "string" },
      max_results: { type: "integer", description: "Default 5, max 10." },
    },
    required: ["query"],
  },
  risk: "safe",
  untrusted: "web search results",
  label: (a) => `Searching the web for "${truncate(String(a.query ?? ""), 40)}"`,
  timeoutMs: 40_000,
  async run(a, ctx) {
    const query = String(a.query ?? "").trim();
    if (!query) throw new ToolError("Empty search query.");
    const n = Math.max(1, Math.min(10, Math.round(a.max_results ?? 5)));
    const key = `${query.toLowerCase().replace(/\s+/g, " ")}|${n}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < CACHE_MS) return hit.results.length ? formatResults(query, hit.results) : `No web results for "${query}".`;

    // A typed request can wait for the better search; a spoken one (and the briefing) can't.
    const better = ctx.voice ? null : await viaClaude(query, n, ctx.signal);
    if (better?.length) {
      if (cache.size > 200) cache.delete(cache.keys().next().value!);
      cache.set(key, { at: Date.now(), results: better });
      return formatResults(query, better);
    }

    const brave = braveKey;
    const engines: (() => Promise<SearchResult[]>)[] = brave
      ? [() => braveSearch(query, n, brave, ctx.signal), () => ddgSearch(query, n, ctx.signal)]
      : [() => ddgSearch(query, n, ctx.signal)];
    let results: SearchResult[] | null = null;
    for (const run of engines) {
      try {
        results = await run();
        break;
      } catch (e) {
        if (!(e instanceof RateLimited)) throw e;
      }
    }
    if (!results) {
      const wait = Math.max(5, Math.ceil((blockedUntil.duckduckgo - Date.now()) / 1000));
      throw new ToolError(
        brave
          ? `Brave Search and DuckDuckGo are both rate-limiting right now. Try again in about ${wait} seconds, or fetch_page a known site directly.`
          : `DuckDuckGo is rate-limiting searches right now (about ${wait} seconds left). Don't retry the search before then; answer from what you know or fetch_page a known site directly. A Brave Search API key (Settings → System → Web search) avoids this.`,
      );
    }
    if (cache.size > 200) cache.delete(cache.keys().next().value!);
    cache.set(key, { at: Date.now(), results });
    return results.length ? formatResults(query, results) : `No web results for "${query}".`;
  },
});

// ───────────────────────────── fetch_page ─────────────────────────────

/** fetch_page's URL, checked: http(s) only. */
function pageUrl(rawUrl: unknown): URL {
  let raw = String(rawUrl ?? "").trim();
  if (/^www\./i.test(raw)) raw = "https://" + raw;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ToolError(`Not a valid URL: ${raw}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new ToolError("Only http and https URLs can be fetched.");
  return url;
}

/** The host on this PC or the home network that a call's card asked about (fetch_page check → run, per call). */
const askedPrivate = new WeakMap<object, string>();

const fetchPage = defineTool<{ url: string; max_chars?: number }>({
  name: "fetch_page",
  description:
    "Read a web page (or plain text, JSON, RSS) as clean text. Use after web_search or for a link the user gives.",
  parameters: {
    type: "object",
    properties: {
      url: { type: "string" },
      max_chars: { type: "integer", description: "Default 6000, max 40000." },
    },
    required: ["url"],
  },
  risk: "safe",
  untrusted: "a web page",
  // A page on this PC or the home network (a router, a local service) is fetched only when the user approves it.
  async check(a) {
    const url = pageUrl(a.url);
    const why = await privateDestination(url);
    if (!why) return undefined;
    askedPrivate.set(a, url.hostname.replace(/^\[|\]$/g, "").toLowerCase());
    return { ask: `${url.hostname} is ${why}, not the public web.`, risk: "risky" };
  },
  confirm: (a) => ({ title: `Read ${truncate(String(a.url ?? ""), 80)}?`, detail: String(a.url ?? "") }),
  label: (a) => {
    try {
      return `Reading ${new URL(String(a.url)).hostname}`;
    } catch {
      return "Reading web page";
    }
  },
  timeoutMs: 30_000,
  async run(a, ctx) {
    const url = pageUrl(a.url);
    const maxChars = Math.max(500, Math.min(40_000, Math.round(a.max_chars ?? 6000)));
    const host = ctx.approved ? askedPrivate.get(a) : undefined;
    const res = await guardedFetch(url.toString(), { timeoutMs: 20_000, maxBytes: 2 * 1024 * 1024, signal: ctx.signal, ...(host ? { allowPrivate: new Set([host]) } : {}) });
    if (res.status >= 400) throw new ToolError(`${url.hostname} returned HTTP ${res.status}${res.status === 403 || res.status === 429 ? " (the site is blocking automated access)" : ""}.`);
    const ct = res.contentType.toLowerCase();
    if (/application\/pdf|^image\/|^audio\/|^video\/|octet-stream|zip|msword|officedocument/.test(ct)) {
      throw new ToolError(`That URL is a ${ct.split(";")[0]} file, not a web page; its text can't be extracted here.`);
    }
    const head = res.text.slice(0, 500).trimStart();
    let title = "";
    let text: string;
    if (/rss|atom/.test(ct) || /^(<\?xml[^>]*>\s*)?<(rss|feed)[\s>]/i.test(head)) {
      const feed = parseFeed(res.text);
      title = feed.title ?? "";
      text = feed.items.map((i) => `- ${i.title}${i.published ? ` (${fmtAge(i.published)})` : ""}${i.link ? ` ${i.link}` : ""}`).join("\n");
    } else if (/html|xhtml/.test(ct) || (!ct && /^<(!doctype|html)/i.test(head)) || /^<!doctype html|^<html/i.test(head)) {
      const r = extractReadable(res.text);
      title = r.title;
      text = r.text;
      if (text.length < 200 && r.description) text = `${r.description}\n${text}`.trim();
      if (!text) text = "(No readable text found — the page may need JavaScript to render.)";
    } else if (/json/.test(ct)) {
      text = jsonForReading(res.text);
    } else {
      text = res.text;
    }
    const total = text.length;
    if (total > maxChars) {
      text = text.slice(0, maxChars);
      const nl = text.lastIndexOf("\n");
      if (nl > maxChars * 0.7) text = text.slice(0, nl);
      text += `\n[… truncated; ${total - text.length} more chars]`;
    }
    return formatPage({ title, url: res.url !== url.toString() ? res.url : url.toString(), text, partial: res.truncated });
  },
});

// ───────────────────────────── weather ─────────────────────────────

async function geocode(q: string, signal: AbortSignal): Promise<GeoPlace | null> {
  const search = async (name: string) => {
    const u = `https://geocoding-api.open-meteo.com/v1/search?${new URLSearchParams({ name, count: "10", language: "en", format: "json" })}`;
    const r = await fetchText(u, { timeoutMs: 10_000, signal, headers: { Accept: "application/json" } });
    if (r.status >= 400) throw new ToolError(`The geocoding service returned HTTP ${r.status}.`);
    return ((JSON.parse(r.text) as { results?: Parameters<typeof pickPlace>[1] }).results ?? []);
  };
  const city = q.split(",")[0].trim();
  let results = await search(city);
  let query = q;
  if (!results.length && city.includes(" ")) {
    // "Austin Texas" → name "Austin", qualifier "Texas"
    const words = city.split(/\s+/);
    for (let k = words.length - 1; k >= 1 && !results.length; k--) {
      results = await search(words.slice(0, k).join(" "));
      query = `${words.slice(0, k).join(" ")}, ${words.slice(k).join(" ")}${q.includes(",") ? "," + q.split(",").slice(1).join(",") : ""}`;
    }
  }
  return pickPlace(query, results);
}

/** The asked-for days as "YYYY-MM-DD" (a day, or a span of up to 7 like "this weekend"); throws when it can't say. */
export function forecastDates(text: string, now: number, zone: string): string[] {
  const w = parseWhen(text, now, zone, { datesOnly: true });
  const list: Ymd[] = w.date ? [w.date] : w.range && w.range.days <= 7 ? Array.from({ length: w.range.days }, (_, k) => addDays(w.range!.from, k)) : [];
  if (!list.length) throw new ToolError(`Couldn't read "${text}" as a day. Give one like "saturday" or "Dec 3".`);
  const t0 = today(now, zone);
  const ahead = (d: Ymd) => Math.round((Date.UTC(d.y, d.m - 1, d.d) - Date.UTC(t0.y, t0.m - 1, t0.d)) / 86400_000);
  const days = list.filter((d) => ahead(d) >= 0);
  if (!days.length) throw new ToolError(`${text} has already passed; the weather tool only forecasts.`);
  const last = addDays(t0, MAX_FORECAST_DAYS - 1);
  const within = days.filter((d) => ahead(d) < MAX_FORECAST_DAYS);
  if (!within.length) throw new ToolError(`Forecasts reach ${MAX_FORECAST_DAYS} days ahead (to ${ymdText(last)}); ${text} is ${ahead(days[0]!)} days away. Say so; never guess.`);
  return within.map(ymdText);
}
const ymdText = (d: Ymd) => `${d.y}-${String(d.m).padStart(2, "0")}-${String(d.d).padStart(2, "0")}`;

/** Weather for "here": home, or where the phone is when the turn came from it (or a paired PC) and it's far from home. */
async function herePlace(ctx: ToolContext): Promise<{ lat: number; lon: number; label: string; name: string }> {
  const home = ctx.settings().location;
  const fromDevice = /^(phone|pc)-/.test(ctx.source ?? "");
  const away = fromDevice || !home ? await awayPlace(ctx.services, home, ctx.signal) : null;
  if (away) return away;
  if (!home) throw new ToolError("No location given and no home location is set in settings. Ask the user which city.");
  return { lat: home.lat, lon: home.lon, label: home.name, name: home.name };
}

const weather = defineTool<{ location?: string; date?: string }>({
  name: "weather",
  description:
    "Live weather: now, the next days (any day up to 16 ahead with date), alerts, and a chat widget. Call it for every weather question (rain, cold, what to wear): you can't know the weather without it.",
  parameters: {
    type: "object",
    properties: {
      location: { type: "string", description: "A city (\"Austin, TX\") or \"lat,lon\". Omit for where the user is." },
      date: { type: "string", description: "A later day (\"saturday\", \"dec 3\", \"this weekend\")." },
    },
  },
  risk: "safe",
  label: (a) => (a.location ? `Checking the weather in ${a.location}` : "Checking the weather"),
  timeoutMs: 25_000,
  async run(a, ctx) {
    const s = ctx.settings();
    const units = s.units === "imperial" ? "imperial" : "metric";
    const dates = a.date && String(a.date).trim() && !/^(now|today|right now|currently)$/i.test(String(a.date).trim()) ? forecastDates(String(a.date), Date.now(), systemZone()) : [];
    let label: string;
    let name: string;
    let lat: number;
    let lon: number;
    const loc = String(a.location ?? "").trim();
    const ll = /^\s*(-?\d+(?:\.\d+)?)\s*,\s*(-?\d+(?:\.\d+)?)\s*$/.exec(loc);
    if (ll) {
      lat = Number(ll[1]);
      lon = Number(ll[2]);
      if (Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new ToolError("Coordinates out of range.");
      name = label = (await placeName({ lat, lon }, ctx.signal)) ?? `${lat.toFixed(2)}, ${lon.toFixed(2)}`;
    } else if (loc && !/^(here|home|my location|current location|local)$/i.test(loc)) {
      let place: GeoPlace | null;
      try {
        place = await geocode(loc, ctx.signal);
      } catch (e) {
        if (e instanceof ToolError) throw e;
        throw friendlyFetchError(e, "https://geocoding-api.open-meteo.com", 10_000);
      }
      if (!place) throw new ToolError(`I couldn't find a place called "${loc}".`);
      lat = place.lat;
      lon = place.lon;
      name = label = placeLabel(place);
    } else if (/^home$/i.test(loc)) {
      if (!s.location) throw new ToolError("No home location is set in settings. Ask the user which city.");
      ({ lat, lon } = s.location);
      name = label = s.location.name;
    } else {
      ({ lat, lon, label, name } = await herePlace(ctx));
    }
    const days = dates.length ? MAX_FORECAST_DAYS : 4;
    const alertsP = nwsAlerts({ lat, lon }, ctx.signal);
    const r = await fetchText(forecastUrl(lat, lon, units, days), { timeoutMs: 12_000, signal: ctx.signal, headers: { Accept: "application/json" } });
    if (r.status >= 400) {
      let reason = "";
      try {
        reason = (JSON.parse(r.text) as { reason?: string }).reason ?? "";
      } catch {}
      throw new ToolError(`The weather service returned HTTP ${r.status}${reason ? `: ${reason}` : ""}.`);
    }
    let f: Forecast;
    try {
      f = JSON.parse(r.text) as Forecast;
    } catch {
      throw new ToolError("The weather service returned an unreadable response.");
    }
    const alerts = (await alertsP) ?? [];
    const asked = dates.length ? formatDays(label, f, units, dates) : "";
    const text = [asked, formatForecast(label, f, units), alertsLine(alerts)].filter(Boolean).join("\n");
    const visual = weatherWidget(name, f, units, { dates, alerts });
    return visual ? { text, visual } : text;
  },
});

// ───────────────────────────── news ─────────────────────────────

export const NEWS_FEEDS: Record<string, string> = {
  top: "https://feeds.bbci.co.uk/news/rss.xml",
  world: "https://feeds.bbci.co.uk/news/world/rss.xml",
  us: "https://feeds.bbci.co.uk/news/world/us_and_canada/rss.xml",
  uk: "https://feeds.bbci.co.uk/news/uk/rss.xml",
  business: "https://feeds.bbci.co.uk/news/business/rss.xml",
  technology: "https://feeds.bbci.co.uk/news/technology/rss.xml",
  science: "https://feeds.bbci.co.uk/news/science_and_environment/rss.xml",
  health: "https://feeds.bbci.co.uk/news/health/rss.xml",
  entertainment: "https://feeds.bbci.co.uk/news/entertainment_and_arts/rss.xml",
  politics: "https://feeds.bbci.co.uk/news/politics/rss.xml",
  sports: "https://feeds.bbci.co.uk/sport/rss.xml",
};

const news = defineTool<{ topic?: string; query?: string; count?: number }>({
  name: "news",
  description:
    "News headlines by topic, or recent news about anything with query. Returns headlines with source and age; fetch_page a link for details.",
  parameters: {
    type: "object",
    properties: {
      topic: { type: "string", enum: Object.keys(NEWS_FEEDS), description: "Default top. Ignored when query is given." },
      query: { type: "string" },
      count: { type: "integer", description: "Default 6, max 15." },
    },
  },
  risk: "safe",
  untrusted: "news headlines",
  label: (a) => (a.query ? `Checking news about ${truncate(String(a.query), 30)}` : `Getting ${a.topic && a.topic !== "top" ? a.topic + " " : ""}headlines`),
  timeoutMs: 25_000,
  async run(a, ctx) {
    const count = Math.max(1, Math.min(15, Math.round(a.count ?? 6)));
    const query = String(a.query ?? "").trim();
    const topic = a.topic && NEWS_FEEDS[a.topic] ? a.topic : "top";
    const url = query
      ? `https://news.google.com/rss/search?${new URLSearchParams({ q: `${query} when:7d`, hl: "en-US", gl: "US", ceid: "US:en" })}`
      : NEWS_FEEDS[topic];
    const res = await fetchText(url, { timeoutMs: 12_000, signal: ctx.signal, headers: { Accept: "application/rss+xml, application/xml, text/xml, */*" } });
    if (res.status >= 400) throw new ToolError(`The news feed returned HTTP ${res.status}.`);
    let items = parseFeed(res.text).items;
    if (query) items.sort((x, y) => (y.published ?? 0) - (x.published ?? 0));
    items = items.slice(0, count);
    if (!items.length) return query ? `No recent news found about "${query}".` : "The news feed is empty right now.";
    const head = query ? `Recent news about "${query}":` : `${topic === "top" ? "Top" : topic[0].toUpperCase() + topic.slice(1)} headlines (BBC):`;
    return (
      head +
      "\n" +
      items
        .map((i, k) => {
          const meta = [i.source, fmtAge(i.published)].filter(Boolean).join(", ");
          // Google News links are JS redirects that fetch_page can't follow, so only direct feed links are listed.
          return `${k + 1}. ${i.title}${meta ? ` (${meta})` : ""}${i.link && !query ? `\n   ${i.link}` : ""}`;
        })
        .join("\n") +
      `\nHeadlines only: name the outlet when you pass one on${query ? "" : " (BBC)"}, and fetch_page a link before giving details.`
    );
  },
});

export const webTools: ToolDef[] = [webSearch, fetchPage, weather, news] as ToolDef[];
