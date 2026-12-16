/**
 * Calls to Gmail / Graph with one access token: a 401 refreshes the token once and tries again; a 429 or 503
 * waits for Retry-After (at most MAX_WAIT_MS, at most twice) and tries again; anything else becomes a MailError
 * with a plain message. Every request times out after TIMEOUT_MS.
 */
import { MailError } from "./types.ts";

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface ApiDeps {
  fetch: FetchLike;
  /** An access token; `force` = the last one was refused, get a new one. */
  token(force?: boolean): Promise<string>;
  sleep?: (ms: number) => Promise<void>;
}

export const TIMEOUT_MS = 20_000;
/** Wait at most this long for a rate limit before giving up for now. */
export const MAX_WAIT_MS = 20_000;
const RETRIES_429 = 2;

const realSleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/** Retry-After as ms (seconds or an HTTP date); undefined when absent. */
export function retryAfterMs(h: string | null, now = Date.now()): number | undefined {
  if (!h) return undefined;
  const s = Number(h);
  if (Number.isFinite(s)) return Math.max(0, s * 1000);
  const t = Date.parse(h);
  return Number.isFinite(t) ? Math.max(0, t - now) : undefined;
}

/** The provider's own error text, if the body has one (Google: error.message; Graph: error.message). */
function errorText(body: string): string {
  try {
    const j = JSON.parse(body) as { error?: { message?: string } | string; error_description?: string };
    if (typeof j.error === "object" && j.error?.message) return j.error.message;
    if (j.error_description) return j.error_description;
    if (typeof j.error === "string") return j.error;
  } catch {}
  return body.slice(0, 200);
}

export function friendlyStatus(status: number, detail: string): string {
  if (status === 401) return "The account's sign-in was refused. Reconnect it in Settings → Email & calendars.";
  if (status === 403) return `The account didn't allow that (${detail || "forbidden"}).`;
  if (status === 404) return "That message or event doesn't exist any more.";
  if (status === 429) return "The mail service is rate-limiting Argus. Try again in a minute.";
  if (status >= 500) return "The mail service had a problem. Try again in a few minutes.";
  return detail || `The mail service answered with an error (${status}).`;
}

export interface ApiOpts {
  body?: unknown;
  /** Send `body` as-is (a string) with this content type. */
  contentType?: string;
  headers?: Record<string, string>;
}

/** One API call. Returns the parsed JSON (null for an empty body). Throws MailError. */
export async function api(d: ApiDeps, method: string, url: string, o: ApiOpts = {}): Promise<any> {
  const sleep = d.sleep ?? realSleep;
  let refreshed = false;
  let waits = 0;
  for (;;) {
    const token = await d.token(false);
    const headers: Record<string, string> = { authorization: `Bearer ${token}`, accept: "application/json", ...o.headers };
    let body: string | undefined;
    if (o.body !== undefined) {
      body = typeof o.body === "string" ? o.body : JSON.stringify(o.body);
      headers["content-type"] = o.contentType ?? "application/json";
    }
    let res: Response;
    try {
      res = await d.fetch(url, { method, headers, body, signal: AbortSignal.timeout(TIMEOUT_MS) });
    } catch (e) {
      const m = e instanceof Error ? e.message : String(e);
      throw new MailError(/abort|timeout/i.test(m) ? "The mail service took too long to answer." : "Couldn't reach the mail service. Check the internet connection.");
    }
    if (res.status === 401 && !refreshed) {
      refreshed = true;
      await d.token(true);
      continue;
    }
    if ((res.status === 429 || res.status === 503) && waits < RETRIES_429) {
      const wait = retryAfterMs(res.headers.get("retry-after")) ?? 2000 * (waits + 1);
      if (wait <= MAX_WAIT_MS) {
        waits++;
        await sleep(wait);
        continue;
      }
      throw new MailError(friendlyStatus(429, ""), 429, wait);
    }
    const text = await res.text();
    if (!res.ok) throw new MailError(friendlyStatus(res.status, errorText(text)), res.status, retryAfterMs(res.headers.get("retry-after")));
    if (!text.trim()) return null;
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  }
}

/** Run `f` over `items`, at most `n` at a time, keeping order. */
export async function mapLimit<T, R>(items: T[], n: number, f: (t: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(n, items.length) }, async () => {
    while (i < items.length) {
      const k = i++;
      out[k] = await f(items[k]);
    }
  });
  await Promise.all(workers);
  return out;
}
