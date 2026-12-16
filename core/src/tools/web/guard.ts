/**
 * Fetching a URL the model (or a page, or a feed) chose, without reaching this PC or the home network.
 *
 * A prompt-injected page can ask the model to fetch http://192.168.1.1/… or http://127.0.0.1:<port>/… and send
 * what it read elsewhere. So every connection made here goes to an address checked first: loopback, private
 * (RFC 1918), link-local, CGNAT / Tailscale (100.64.0.0/10), unique-local and link-local IPv6, IPv4 inside IPv6
 * (mapped, NAT64, 6to4) and names like *.local are refused unless the user approved that host for this call.
 * The address that was checked is the one connected to (the socket's DNS lookup is answered from the check),
 * so a DNS answer that changes between the check and the connect (rebinding) can't slip through. Redirects are
 * followed by hand, at most 5, and each hop is checked the same way.
 */
import dns from "node:dns";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import zlib from "node:zlib";
import { ToolError } from "../types.ts";
import { BROWSER_UA, decodeBody, friendlyFetchError, type FetchOpts, type FetchResult } from "./http.ts";

export const MAX_REDIRECTS = 5;

function v4Bytes(ip: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const b = m.slice(1).map(Number);
  return b.every((x) => x <= 255) ? b : null;
}

/** 16 bytes of an IPv6 address (with an optional dotted IPv4 tail), or null. */
function v6Bytes(ip: string): number[] | null {
  let s = ip.replace(/%.*$/, "").toLowerCase(); // zone id (fe80::1%eth0)
  let tail: number[] = [];
  const v4 = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(s);
  if (v4) {
    const b = v4Bytes(v4[1]);
    if (!b) return null;
    tail = b;
    s = s.slice(0, -v4[1].length) + "0:0";
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const part = (h: string) => (h ? h.split(":") : []);
  const head = part(halves[0]!);
  const rest = halves.length === 2 ? part(halves[1]!) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? head.length !== 8 : fill < 0) return null;
  const groups = [...head, ...new Array(halves.length === 2 ? fill : 0).fill("0"), ...rest];
  const out: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return null;
    const n = parseInt(g, 16);
    out.push(n >> 8, n & 255);
  }
  if (tail.length) out.splice(12, 4, ...tail);
  return out.length === 16 ? out : null;
}

/** Why an IPv4 address (its four bytes) is this PC or a private network; undefined = public. Exported for the property tests. */
export function v4Private(b: number[]): string | undefined {
  const [a, c] = [b[0]!, b[1]!];
  if (a === 127) return "this PC (loopback)";
  if (a === 10 || (a === 172 && c >= 16 && c <= 31) || (a === 192 && c === 168)) return "your home network";
  if (a === 169 && c === 254) return "a link-local address";
  if (a === 100 && c >= 64 && c <= 127) return "a Tailscale or carrier-grade NAT address";
  if (a === 0) return "an unroutable address";
  if (a >= 224) return "a multicast or reserved address";
  if ((a === 192 && c === 0 && b[2] === 0) || (a === 198 && (c === 18 || c === 19))) return "a reserved address";
  return undefined;
}

/** Why connecting to this IP would reach this PC or a private network (undefined = a public address). */
export function privateAddress(ip: string): string | undefined {
  const raw = ip.replace(/^\[|\]$/g, "");
  const b4 = v4Bytes(raw);
  if (b4) return v4Private(b4);
  const b = v6Bytes(raw);
  if (!b) return net.isIP(raw) ? "an address I can't check" : undefined;
  const zero = (from: number, to: number) => b.slice(from, to).every((x) => x === 0);
  if (zero(0, 15) && (b[15] === 0 || b[15] === 1)) return b[15] === 1 ? "this PC (loopback)" : "an unroutable address";
  // IPv4 inside IPv6: mapped (::ffff:a.b.c.d), compatible (::a.b.c.d), NAT64 (64:ff9b::/96), 6to4 (2002:AABB:CCDD::).
  if (zero(0, 10) && ((b[10] === 0xff && b[11] === 0xff) || (b[10] === 0 && b[11] === 0))) return v4Private(b.slice(12));
  if (b[0] === 0 && b[1] === 0x64 && b[2] === 0xff && b[3] === 0x9b) return v4Private(b.slice(12));
  if (b[0] === 0x20 && b[1] === 0x02) return v4Private(b.slice(2, 6));
  if ((b[0]! & 0xfe) === 0xfc) return "your home network (unique-local IPv6)";
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0x80) return "a link-local address";
  if (b[0] === 0xfe && (b[1]! & 0xc0) === 0xc0) return "a site-local address";
  if (b[0] === 0xff) return "a multicast address";
  return undefined;
}

/** Names that only mean something on this PC or the local network (single labels go to LLMNR/NetBIOS). */
export function privateName(host: string): string | undefined {
  const h = host.toLowerCase().replace(/\.$/, "");
  if (net.isIP(h.replace(/^\[|\]$/g, ""))) return undefined;
  if (h === "localhost" || h.endsWith(".localhost")) return "this PC (localhost)";
  if (!h.includes(".")) return "a name on your local network";
  if (/\.(local|internal|lan|home|home\.arpa|localdomain|corp|intranet|private)$/.test(h)) return "a name on your local network";
  return undefined;
}

/** A URL hostname that is refused before any lookup: a local name, or a private IP literal. Undefined = check its DNS answer. */
export function hostRefusal(hostname: string): string | undefined {
  const host = hostname.replace(/^\[|\]$/g, "").toLowerCase();
  return privateName(host) ?? (net.isIP(host) ? privateAddress(host) : undefined);
}

type Addr = { address: string; family: number };

async function resolve(host: string): Promise<Addr[]> {
  const h = host.replace(/^\[|\]$/g, "");
  const fam = net.isIP(h);
  if (fam) return [{ address: h, family: fam }];
  return guardDeps.lookup(h);
}

/**
 * Where this URL's host points, when that is this PC or a private network: the reason (shown on the card).
 * Undefined for a public host, or one that doesn't resolve (fetching it fails on its own).
 */
export async function privateDestination(url: URL): Promise<string | undefined> {
  const byName = privateName(url.hostname);
  if (byName) return byName;
  let addrs: Addr[];
  try {
    addrs = await resolve(url.hostname);
  } catch {
    return undefined;
  }
  for (const a of addrs) {
    const why = privateAddress(a.address);
    if (why) return `${why}, ${a.address}`;
  }
  return undefined;
}

export class BlockedDestination extends ToolError {}

export interface GuardedFetchOpts extends FetchOpts {
  /** Hostnames (lower case) the user approved reaching on this PC or the home network, for this call. */
  allowPrivate?: ReadonlySet<string>;
  /** Response body kept as bytes (images); text decoding is skipped. */
  binary?: boolean;
}

function blocked(host: string, why: string): BlockedDestination {
  return new BlockedDestination(`${host} is ${why}. Pages on this PC or your home network are only opened when you ask for that one on purpose (and approve it).`);
}

/** A DNS lookup for the socket that only ever answers with checked addresses (pins the connection to them). */
function checkedLookup(host: string, allow: boolean): net.LookupFunction {
  return (hostname, options, callback) => {
    const cb = callback as (err: NodeJS.ErrnoException | null, address: string | Addr[], family?: number) => void;
    resolve(hostname)
      .then((addrs) => {
        if (!allow) {
          for (const a of addrs) {
            const why = privateAddress(a.address);
            if (why) throw blocked(host, `${why}, ${a.address}`);
          }
        }
        const want = typeof options === "object" && options?.family ? Number(options.family) : 0;
        const pool = want ? addrs.filter((a) => a.family === want) : addrs;
        if (!pool.length) throw Object.assign(new Error(`No address for ${hostname}`), { code: "ENOTFOUND" });
        if (typeof options === "object" && options?.all) cb(null, pool);
        else cb(null, pool[0]!.address, pool[0]!.family);
      })
      .catch((e) => cb(e as NodeJS.ErrnoException, ""));
  };
}

export interface Hop {
  status: number;
  location?: string;
  contentType: string;
  body: Uint8Array;
  truncated: boolean;
  /** The response's Set-Cookie headers (a caller that needs a session cookie, e.g. Yahoo's crumb). */
  setCookie?: string[];
}

function requestOnce(url: URL, opts: GuardedFetchOpts, signal: AbortSignal, maxBytes: number): Promise<Hop> {
  const host = url.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  const allow = !!opts.allowPrivate?.has(host);
  if (!allow) {
    const why = hostRefusal(host);
    if (why) return Promise.reject(blocked(host, why));
  }
  const lib = url.protocol === "https:" ? https : http;
  const body = opts.body === undefined ? undefined : String(opts.body);
  return new Promise<Hop>((resolveHop, reject) => {
    const req = lib.request(
      url,
      {
        method: opts.method ?? "GET",
        signal,
        lookup: checkedLookup(host, allow),
        agent: false,
        headers: {
          "User-Agent": BROWSER_UA,
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "en-US,en;q=0.9",
          "Accept-Encoding": "gzip, deflate, br",
          ...(body !== undefined ? { "Content-Length": String(Buffer.byteLength(body)) } : {}),
          ...opts.headers,
        },
      },
      (res) => {
        const status = res.statusCode ?? 0;
        const location = typeof res.headers.location === "string" ? res.headers.location : undefined;
        const contentType = String(res.headers["content-type"] ?? "");
        const setCookie = res.headers["set-cookie"]?.length ? res.headers["set-cookie"] : undefined;
        if (status >= 300 && status < 400 && location) {
          res.resume();
          resolveHop({ status, location, contentType, body: new Uint8Array(), truncated: false });
          return;
        }
        const enc = String(res.headers["content-encoding"] ?? "").toLowerCase();
        const stream: NodeJS.ReadableStream =
          enc === "gzip" || enc === "x-gzip" ? res.pipe(zlib.createGunzip()) : enc === "deflate" ? res.pipe(zlib.createInflate()) : enc === "br" ? res.pipe(zlib.createBrotliDecompress()) : res;
        const chunks: Buffer[] = [];
        let bytes = 0;
        let truncated = false;
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          resolveHop({ status, contentType, body: new Uint8Array(Buffer.concat(chunks)), truncated, ...(setCookie ? { setCookie } : {}) });
        };
        stream.on("data", (d: Buffer) => {
          if (done) return;
          if (bytes + d.byteLength > maxBytes) {
            chunks.push(d.subarray(0, maxBytes - bytes));
            bytes = maxBytes;
            truncated = true;
            finish();
            res.destroy();
            return;
          }
          chunks.push(d);
          bytes += d.byteLength;
        });
        stream.on("end", finish);
        stream.on("error", (e) => (done ? undefined : ((done = true), reject(e))));
        res.on("error", (e) => (done ? undefined : ((done = true), reject(e))));
      },
    );
    req.on("error", reject);
    req.end(body);
  });
}

/** Seams for tests: the DNS lookup and the one-request transport. */
export const guardDeps = {
  lookup: (host: string): Promise<Addr[]> => dns.promises.lookup(host, { all: true, verbatim: true }),
  request: requestOnce,
};

/** fetchText for a URL from the model or a page: checked destination, pinned address, redirects by hand. */
export async function guardedFetch(rawUrl: string, opts: GuardedFetchOpts = {}): Promise<FetchResult & { body: Uint8Array; setCookie?: string[] }> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
  const signal = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(opts.signal ? [opts.signal] : [])]);
  let url = new URL(rawUrl);
  let method = opts.method;
  let body = opts.body;
  for (let hop = 0; ; hop++) {
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new ToolError(`A redirect went to a ${url.protocol} link, which isn't fetched.`);
    let r: Hop;
    try {
      r = await guardDeps.request(url, { ...opts, method, body }, signal, maxBytes);
    } catch (e) {
      if (e instanceof ToolError) throw e;
      if (signal.aborted && !opts.signal?.aborted) throw new ToolError(`${url.hostname} didn't respond within ${Math.round(timeoutMs / 1000)} s.`);
      throw friendlyFetchError(e, url.toString(), timeoutMs);
    }
    if (r.location) {
      if (hop >= MAX_REDIRECTS) throw new ToolError(`${url.hostname} redirected more than ${MAX_REDIRECTS} times.`);
      url = new URL(r.location, url);
      // 303 (and 301/302 after a POST, as browsers do) continue as a GET without the body.
      if (r.status === 303 || ((r.status === 301 || r.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
      }
      continue;
    }
    const text = opts.binary ? "" : decodeBody(r.body, r.contentType);
    return { status: r.status, url: url.toString(), contentType: r.contentType, text, truncated: r.truncated, bytes: r.body.byteLength, body: r.body, ...(r.setCookie ? { setCookie: r.setCookie } : {}) };
  }
}
