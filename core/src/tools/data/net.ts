/**
 * Polite JSON fetching for the free, keyless public data services the visual tools use
 * (Nominatim, Overpass, OSRM, Wikipedia). Every request:
 *   - identifies itself with a descriptive User-Agent (required by the OSM and Wikimedia policies),
 *   - is throttled per host (Nominatim: max 1 request/second; others more lenient),
 *   - has a timeout and honours the tool's abort signal,
 *   - is cached in memory for a while, so repeated questions don't hit the services again.
 */
import { ToolError } from "../types.ts";
import { fetchText, friendlyFetchError } from "../web/http.ts";
import { guardedFetch } from "../web/guard.ts";

export const JARVIS_UA = "Argus/1.1 (personal desktop assistant; single user, low volume)";

/** Minimum gap between requests to the same host (ms). Unknown hosts: 250 ms. */
const HOST_GAP: Record<string, number> = {
  "nominatim.openstreetmap.org": 1100, // policy: absolute max 1 req/s
  "overpass-api.de": 1000, // shared instance; heavy users get 429s / 502 "at capacity"
  "overpass.private.coffee": 1000, // community mirror, used only as a fallback
  "router.project-osrm.org": 1000, // demo server: "reasonable" use only, max 1 req/s
  "routing.openstreetmap.de": 1000, // FOSSGIS: max 1 req/s, no heavy use
};

const lastAt = new Map<string, Promise<number>>();

/** Resolves when this host may be contacted again; serializes requests per host. */
async function throttle(host: string, signal?: AbortSignal): Promise<void> {
  const gap = HOST_GAP[host] ?? 250;
  const prev = lastAt.get(host) ?? Promise.resolve(0);
  let release!: (t: number) => void;
  const mine = new Promise<number>((r) => (release = r));
  lastAt.set(
    host,
    prev.then(() => mine),
  );
  const prevAt = await prev;
  const wait = prevAt + gap - Date.now();
  try {
    if (wait > 0) {
      await new Promise<void>((res, rej) => {
        const t = setTimeout(res, wait);
        signal?.addEventListener(
          "abort",
          () => {
            clearTimeout(t);
            rej(new ToolError("Cancelled."));
          },
          { once: true },
        );
      });
    }
  } finally {
    release(Date.now());
  }
}

interface CacheEntry {
  at: number;
  ttl: number;
  value: unknown;
}
const cache = new Map<string, CacheEntry>();
const CACHE_MAX = 200;

function cacheGet<T>(key: string): T | undefined {
  const e = cache.get(key);
  if (!e) return undefined;
  if (Date.now() - e.at > e.ttl) {
    cache.delete(key);
    return undefined;
  }
  // LRU: re-insert to mark as recently used
  cache.delete(key);
  cache.set(key, e);
  return e.value as T;
}

function cacheSet(key: string, value: unknown, ttl: number) {
  cache.set(key, { at: Date.now(), ttl, value });
  while (cache.size > CACHE_MAX) cache.delete(cache.keys().next().value!);
}

/** Test hook. */
export function clearDataCache() {
  cache.clear();
}

export interface JsonFetchOpts {
  method?: "GET" | "POST";
  body?: string | URLSearchParams;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Cache lifetime in ms (0 = don't cache). */
  ttlMs?: number;
  /** Human name for errors, e.g. "OpenStreetMap search". */
  service: string;
  /** Statuses that are a valid (non-error) answer, e.g. 404 for "no such article". */
  okStatuses?: number[];
}

export interface JsonResponse<T> {
  status: number;
  data: T;
}

/** Fetch JSON politely. Throws ToolError with a readable message on failure. */
export async function fetchJson<T>(url: string, o: JsonFetchOpts): Promise<JsonResponse<T>> {
  const key = `${o.method ?? "GET"} ${url} ${o.body ? String(o.body) : ""}`;
  if (o.ttlMs) {
    const hit = cacheGet<JsonResponse<T>>(key);
    if (hit) return hit;
  }
  const host = new URL(url).hostname;
  await throttle(host, o.signal);
  const timeoutMs = o.timeoutMs ?? 15_000;
  let r;
  try {
    r = await fetchText(url, {
      method: o.method,
      body: o.body,
      timeoutMs,
      signal: o.signal,
      maxBytes: 4 * 1024 * 1024,
      headers: {
        "User-Agent": JARVIS_UA,
        Accept: "application/json",
        ...(o.body instanceof URLSearchParams ? { "Content-Type": "application/x-www-form-urlencoded" } : {}),
      },
    });
  } catch (e) {
    if (e instanceof ToolError) throw e;
    throw friendlyFetchError(e, url, timeoutMs);
  }
  if (r.status === 429) throw new ToolError(`${o.service} is rate-limiting requests right now; try again in a minute.`);
  if (r.status === 502 || r.status === 503 || r.status === 504) throw new ToolError(`${o.service} is busy (HTTP ${r.status}); try again shortly.`);
  if (r.status >= 400 && !o.okStatuses?.includes(r.status)) throw new ToolError(`${o.service} returned HTTP ${r.status}.`);
  let data: T;
  try {
    data = JSON.parse(r.text) as T;
  } catch {
    throw new ToolError(`${o.service} returned an unreadable response.`);
  }
  const out = { status: r.status, data };
  if (o.ttlMs) cacheSet(key, out, o.ttlMs);
  return out;
}

/** Image hosts the desktop CSP allows directly (img-src). Keep in sync with desktop/src-tauri/tauri.conf.json. */
export const DIRECT_IMAGE_HOSTS = /^(upload|thumb)\.wikimedia\.org$/;
const IMAGE_MAX_BYTES = 350 * 1024;

/**
 * Card images from other hosts are downloaded once by core and embedded as a data: URL, so the
 * desktop CSP can stay tight and the card still shows its picture offline. Returns undefined when the
 * image can't be fetched, is too big, or isn't a raster image — the card then simply has no image.
 */
export async function displayableImage(url: string, signal?: AbortSignal): Promise<string | undefined> {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return undefined;
  }
  if (u.protocol !== "https:") return undefined;
  if (DIRECT_IMAGE_HOSTS.test(u.hostname)) return u.toString();
  try {
    await throttle(u.hostname, signal);
    // The model picked this URL: never one on this PC or the home network (guard.ts), redirects checked too.
    const res = await guardedFetch(u.toString(), {
      binary: true,
      timeoutMs: 8000,
      maxBytes: IMAGE_MAX_BYTES + 1,
      signal,
      headers: { "User-Agent": JARVIS_UA, Accept: "image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.8" },
    });
    const type = res.contentType.split(";")[0].trim().toLowerCase();
    if (res.status < 200 || res.status >= 300 || !/^image\/(png|jpeg|webp|gif|avif)$/.test(type)) return undefined;
    if (res.truncated) return undefined;
    const buf = res.body;
    if (!buf.byteLength || buf.byteLength > IMAGE_MAX_BYTES) return undefined;
    return `data:${type};base64,${Buffer.from(buf).toString("base64")}`;
  } catch {
    return undefined;
  }
}
