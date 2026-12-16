/**
 * fetch wrapper: browser-like UA, timeout + caller abort, response size cap, charset-aware decoding.
 */
import { ToolError } from "../types.ts";

export const BROWSER_UA =
  "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

export interface FetchOpts {
  method?: "GET" | "POST";
  body?: string | URLSearchParams;
  headers?: Record<string, string>;
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
}

export interface FetchResult {
  status: number;
  url: string;
  contentType: string;
  text: string;
  truncated: boolean;
  bytes: number;
}

function charsetOf(contentType: string, head: Uint8Array): string {
  const m = /charset=["']?([\w-]+)/i.exec(contentType);
  if (m) return m[1].toLowerCase();
  // <meta charset="x"> or <meta http-equiv content="text/html; charset=x"> or <?xml encoding="x"?>
  const sniff = new TextDecoder("latin1").decode(head.subarray(0, 2048));
  const mm = /<meta[^>]+charset=["']?([\w-]+)/i.exec(sniff) ?? /<\?xml[^>]+encoding=["']([\w-]+)/i.exec(sniff);
  return mm ? mm[1].toLowerCase() : "utf-8";
}

/** A response body as text, by its declared (or sniffed) charset. */
export function decodeBody(buf: Uint8Array, contentType: string): string {
  return decode(buf, charsetOf(contentType, buf));
}

function decode(buf: Uint8Array, charset: string): string {
  try {
    return new TextDecoder(charset).decode(buf);
  } catch {
    return new TextDecoder("utf-8").decode(buf);
  }
}

export function friendlyFetchError(e: unknown, url: string, timeoutMs: number): ToolError {
  const err = e as Error & { cause?: { code?: string; message?: string } };
  if (err?.name === "TimeoutError") return new ToolError(`${new URL(url).hostname} didn't respond within ${Math.round(timeoutMs / 1000)} s.`);
  if (err?.name === "AbortError") return new ToolError("Cancelled.");
  const code = err?.cause?.code;
  const host = (() => {
    try {
      return new URL(url).hostname;
    } catch {
      return url;
    }
  })();
  if (code === "ENOTFOUND" || code === "EAI_AGAIN") return new ToolError(`Couldn't resolve ${host} (no internet, or the site doesn't exist).`);
  if (code === "ECONNREFUSED") return new ToolError(`${host} refused the connection.`);
  if (code === "ECONNRESET") return new ToolError(`${host} reset the connection.`);
  if (code && /CERT|SSL|TLS/i.test(code)) return new ToolError(`${host} has an invalid HTTPS certificate.`);
  return new ToolError(`Request to ${host} failed: ${err?.cause?.message ?? err?.message ?? String(e)}`);
}

export async function fetchText(url: string, opts: FetchOpts = {}): Promise<FetchResult> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const maxBytes = opts.maxBytes ?? 2 * 1024 * 1024;
  const signals = [AbortSignal.timeout(timeoutMs)];
  if (opts.signal) signals.push(opts.signal);
  const signal = AbortSignal.any(signals);
  let res: Response;
  try {
    res = await fetch(url, {
      method: opts.method ?? "GET",
      body: opts.body,
      redirect: "follow",
      signal,
      headers: {
        "User-Agent": BROWSER_UA,
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        "Accept-Language": "en-US,en;q=0.9",
        ...opts.headers,
      },
    });
  } catch (e) {
    throw friendlyFetchError(e, url, timeoutMs);
  }
  const contentType = res.headers.get("content-type") ?? "";
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  let truncated = false;
  try {
    if (res.body) {
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (bytes + value.byteLength > maxBytes) {
          chunks.push(value.subarray(0, maxBytes - bytes));
          bytes = maxBytes;
          truncated = true;
          await reader.cancel().catch(() => {});
          break;
        }
        chunks.push(value);
        bytes += value.byteLength;
      }
    }
  } catch (e) {
    throw friendlyFetchError(e, url, timeoutMs);
  }
  const buf = new Uint8Array(bytes);
  let off = 0;
  for (const c of chunks) {
    buf.set(c, off);
    off += c.byteLength;
  }
  const text = decode(buf, charsetOf(contentType, buf));
  return { status: res.status, url: res.url || url, contentType, text, truncated, bytes };
}
