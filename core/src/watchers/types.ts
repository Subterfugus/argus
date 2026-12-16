/**
 * Watchers: things tracked over time (a product's price, a news topic, a stock, a parcel, a flight) that raise a
 * notice when something happens. This file is the shared vocabulary: what the service needs from the core, what
 * a kind's check returns, and the plain views handed to the UI and the briefing.
 */
import type { Db } from "../db.ts";
import type { Logger } from "../util/log.ts";

export type WatcherKind = "price" | "news" | "quote" | "package" | "flight";
export const WATCHER_KINDS: readonly WatcherKind[] = ["price", "news", "quote", "package", "flight"];
export type WatcherStatus = "active" | "paused" | "done" | "failing";

export interface WatcherNotice {
  key: string;
  title: string;
  body: string;
  speech: string;
  urgent: boolean;
  expiresAt?: number;
  url?: string;
}

export interface FetchedText {
  status: number;
  url: string;
  contentType: string;
  text: string;
  /** Set-Cookie headers of the final response, when it sent any. */
  setCookie?: string[];
}

export interface WatcherFetchOpts {
  timeoutMs?: number;
  maxBytes?: number;
  signal?: AbortSignal;
  headers?: Record<string, string>;
}

export type WatcherFetch = (url: string, opts?: WatcherFetchOpts) => Promise<FetchedText>;

export interface WatcherDeps {
  db: Db;
  log: Logger;
  clock?: () => number;
  /** Defaults to guardedFetch (never reaches this PC or the home network). */
  fetch?: WatcherFetch;
  /** Hand a notice to the notice engine. "held" = try again later (the service keeps it and re-offers it each tick until it expires, default 12 h).
   *  In core the engine's raise() judges and holds it itself, so the answer there is always "delivered" (handed over). */
  raise: (n: WatcherNotice) => "delivered" | "held" | "dropped";
  /** Optional model fallback for price extraction. */
  askModel?: (prompt: string, signal: AbortSignal) => Promise<string>;
  emit?: (list: WatcherView[]) => void;
}

/** A plain object for the UI. */
export interface WatcherView {
  id: string;
  kind: WatcherKind;
  label: string;
  status: WatcherStatus;
  /** What is watched: the URL, topic, symbol, tracking number or flight. */
  target: string;
  lastValue?: string;
  lastChecked?: number;
  nextAt: number;
  fails: number;
  note?: string;
  /** Where to look (product page, carrier tracking page, news search). */
  url?: string;
  /** The last time it found something (what it told the user). */
  lastHit?: { at: number; title: string };
}

export interface WatcherHit {
  id: string;
  watcherId: string;
  kind: WatcherKind;
  at: number;
  title: string;
  body: string;
  url?: string;
}

/** Something worth a notice, from one check. `event` makes the notice key (`watch:<id>:<event>`), so it must be the
 *  same string every time the same thing is seen. */
export interface WatchEvent {
  event: string;
  title: string;
  body: string;
  speech: string;
  urgent: boolean;
  url?: string;
}

export interface CheckCtx {
  id: string;
  label: string;
  now: number;
  signal: AbortSignal;
  fetch: WatcherFetch;
  askModel?: (prompt: string, signal: AbortSignal) => Promise<string>;
}

export interface CheckOutcome<St> {
  state: St;
  /** Shown in lists ("$39.99", "in transit"). */
  value?: string;
  /** Why it looks the way it does ("the carrier's site needs a browser: open the link"). */
  note?: string;
  events: WatchEvent[];
  /** Overrides the regular interval for the next check. */
  nextInMs?: number;
  /** Nothing left to watch (delivered days ago, flight landed). */
  done?: boolean;
  /** A better label found by the check (the product's name), used when the user gave none. */
  label?: string;
  /** The check didn't work but that is normal for this source (a carrier page that needs JavaScript): no backoff. */
  soft?: boolean;
}

export interface Created<Sp, St> {
  spec: Sp;
  state: St;
  label: string;
  intervalMs: number;
  /** Normalised target, to spot the same thing watched twice. */
  target: string;
  /** Said back when it's created (a carrier guess, "best effort"). */
  note?: string;
}

/** One kind of watcher. */
export interface WatcherKindImpl<Sp, St> {
  kind: WatcherKind;
  defaultIntervalMs: number;
  create(target: string, opts: WatchOptions, now: number): Created<Sp, St>;
  check(ctx: CheckCtx, spec: Sp, state: St): Promise<CheckOutcome<St>>;
  /** Where to look, for the UI and notices. */
  url?(spec: Sp): string | undefined;
  /** One status line for the briefing when it is worth saying (out for delivery, flying today). */
  briefStatus?(label: string, spec: Sp, state: St, now: number): string | undefined;
}

export interface WatchOptions {
  label?: string;
  targetPrice?: number;
  /** price: what to notify about (default the price). */
  notify?: "price" | "in_stock";
  above?: number;
  below?: number;
  movePct?: number;
  /** Flight date, YYYY-MM-DD. */
  date?: string;
  intervalMs?: number;
}
