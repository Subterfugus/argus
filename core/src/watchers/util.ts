/**
 * Small helpers shared by the watcher kinds: the default (guarded) fetch, JSON fetching, money formatting, and
 * cleaning text that came from a web page before it goes into a notice or a model's context.
 */
import { createHash } from "node:crypto";
import { guardedFetch } from "../tools/web/guard.ts";
import { truncate } from "../util/misc.ts";
import type { CheckCtx, WatcherFetch } from "./types.ts";

export const FETCH_TIMEOUT_MS = 15_000;
export const FETCH_MAX_BYTES = 2 * 1024 * 1024;

/** guardedFetch with the watchers' limits. Never passes allowPrivate: a watcher only ever reads public sites. */
export const defaultFetch: WatcherFetch = async (url, opts = {}) => {
  const r = await guardedFetch(url, {
    timeoutMs: opts.timeoutMs ?? FETCH_TIMEOUT_MS,
    maxBytes: opts.maxBytes ?? FETCH_MAX_BYTES,
    signal: opts.signal,
    headers: opts.headers,
  });
  return { status: r.status, url: r.url, contentType: r.contentType, text: r.text, ...(r.setCookie ? { setCookie: r.setCookie } : {}) };
};

const host = (url: string) => {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
};

/** GET a JSON API; throws on HTTP errors and bad JSON. */
export async function getJson<T = unknown>(ctx: CheckCtx, url: string): Promise<T> {
  const r = await ctx.fetch(url, { signal: ctx.signal, headers: { Accept: "application/json" } });
  if (r.status >= 400) throw new Error(`${host(url)} returned HTTP ${r.status}.`);
  try {
    return JSON.parse(r.text) as T;
  } catch {
    throw new Error(`${host(url)} sent something that isn't JSON.`);
  }
}

/**
 * Page-derived text made safe for a notice: no control characters, no markdown or HTML, one line, short. It is
 * still outside text (tools that show it set `untrusted`), this only keeps it from looking like instructions.
 */
export function clean(s: unknown, max = 120): string {
  if (typeof s !== "string") return "";
  const t = s
    .replace(/<[^>]*>/g, " ")
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ")
    .replace(/[*_`#>|[\]{}~\\]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return truncate(t, max);
}

const SYMBOLS: Record<string, string> = { $: "USD", "£": "GBP", "€": "EUR", "¥": "JPY", "₹": "INR", "₩": "KRW" };
export const currencyOf = (s: string | undefined): string | undefined => {
  if (!s) return undefined;
  const t = s.trim();
  if (SYMBOLS[t]) return SYMBOLS[t];
  const u = t.toUpperCase();
  return /^[A-Z]{3}$/.test(u) ? u : undefined;
};

/** $39.99, £1,299.00, 0.000012 BTC-ish amounts keep their precision. */
export function money(n: number, currency = "USD"): string {
  const digits = Math.abs(n) >= 1 || n === 0 ? 2 : Math.min(8, 2 + Math.ceil(-Math.log10(Math.abs(n))) + 2);
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency, minimumFractionDigits: 2, maximumFractionDigits: digits }).format(n);
  } catch {
    return `${n.toFixed(digits)} ${currency}`;
  }
}

/** "1,299.00", "1.299,00", "1'299.00" (Swiss), "49", "$ 39.99" → a number (undefined when there is none). */
export function parseAmount(raw: unknown): number | undefined {
  if (typeof raw === "number") return Number.isFinite(raw) && raw > 0 ? raw : undefined;
  if (typeof raw !== "string") return undefined;
  // An apostrophe between digits groups thousands (de-CH writes 1’299.00): it read as 1 before.
  const m = /\d(?:[\d.,\s]|['’](?=\d))*/.exec(raw.replace(/ /g, " "));
  if (!m) return undefined;
  let s = m[0].replace(/[\s'’]+/g, "").replace(/[.,]$/, "");
  const lastDot = s.lastIndexOf(".");
  const lastComma = s.lastIndexOf(",");
  if (lastDot >= 0 && lastComma >= 0) {
    // The later separator is the decimal one.
    s = lastComma > lastDot ? s.replace(/\./g, "").replace(",", ".") : s.replace(/,/g, "");
  } else if (lastComma >= 0) {
    // "39,99" is a decimal comma; "1,299" is thousands.
    s = /,\d{1,2}$/.test(s) && (s.match(/,/g) ?? []).length === 1 ? s.replace(",", ".") : s.replace(/,/g, "");
  } else if ((s.match(/\./g) ?? []).length > 1) {
    s = s.replace(/\./g, ""); // 1.299.000
  }
  const n = Number(s);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export const shortHash = (s: string): string => createHash("sha1").update(s).digest("hex").slice(0, 10);

/** The calendar day (YYYY-MM-DD) in a time zone. */
export function dayIn(ms: number, zone: string): string {
  try {
    return new Intl.DateTimeFormat("en-CA", { timeZone: zone, year: "numeric", month: "2-digit", day: "2-digit" }).format(ms);
  } catch {
    return new Date(ms).toISOString().slice(0, 10);
  }
}

/** Day of the week (0 = Sunday) in a time zone. */
export function weekdayIn(ms: number, zone: string): number {
  const w = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "short" }).format(ms);
  return ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"].indexOf(w);
}

/** The local calendar day (this PC's zone), YYYY-MM-DD. */
export function localDay(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Local midnight of a YYYY-MM-DD day. */
export function localMidnight(day: string): number {
  const [y, m, d] = day.split("-").map(Number);
  return new Date(y, m - 1, d).getTime();
}

export const pct = (n: number): string => `${n >= 0 ? "+" : "−"}${Math.abs(n).toFixed(Math.abs(n) < 10 ? 1 : 0)}%`;
export const HOUR = 3600_000;
export const MINUTE = 60_000;
