/**
 * The watcher service: keeps the watchers, checks the due ones on a one-minute tick (one check at a time, a few
 * per tick), and turns what a check found into notices for the notice engine.
 *
 * A failing source backs off (interval × 2^fails, at most a day) and after 8 failures in a row the watcher is
 * marked failing and tried once a day, with one notice saying so. Notice keys are stable per event
 * (`watch:<id>:<event>`), so the engine's dedupe works and a notice it held back can be offered again unchanged
 * on later ticks until it expires. Everything a check reads comes from outside (web pages, feeds), so the text
 * kept from it is short and cleaned, and tools that show it mark it untrusted.
 */
import type { Logger } from "../util/log.ts";
import { errMsg, shortId, truncate } from "../util/misc.ts";
import { ToolError } from "../tools/types.ts";
import { flightKind, type FlightSpec } from "./flight.ts";
import { newsKind, type NewsSpec } from "./news.ts";
import { advances, findTrackingNumbers, labelFromText, packageKind, statusEvent, statusFromText, STATUS_TEXT, trackingUrl, type PackageSpec, type PackageState } from "./package.ts";
import { priceKind, type PriceSpec } from "./price.ts";
import { quoteKind, type QuoteSpec } from "./quote.ts";
import { WatcherStore, type StoredState, type WatcherRow } from "./store.ts";
import {
  WATCHER_KINDS,
  type CheckOutcome,
  type WatchEvent,
  type WatcherDeps,
  type WatcherFetch,
  type WatcherHit,
  type WatcherKind,
  type WatcherKindImpl,
  type WatcherNotice,
  type WatcherView,
  type WatchOptions,
} from "./types.ts";
import { defaultFetch, HOUR, MINUTE } from "./util.ts";

export const MAX_WATCHERS = 50;
export const MIN_INTERVAL_MS = 5 * MINUTE;
export const MAX_BACKOFF_MS = 24 * HOUR;
export const FAILING_AFTER = 8;
const TICK_MS = 60_000;
const PER_TICK = 3;
const CHECK_TIMEOUT_MS = 60_000;
const HOLD_MS = 12 * HOUR;

export const KINDS: Record<WatcherKind, WatcherKindImpl<any, any>> = { price: priceKind, news: newsKind, quote: quoteKind, package: packageKind, flight: flightKind };

let active: WatcherService | null = null;
/** The running service, for code without a handle on it (shipping text from notifications, the briefing). */
export const activeWatchers = (): WatcherService | null => active;
export function setActiveWatchers(svc: WatcherService | null): void {
  active = svc;
}

/** Tracking numbers and status words in an email or phone notification: new numbers become package watchers,
 *  known ones get the status (and its notice, when it changed). Nothing happens without a running service. */
export function ingestShippingText(text: string): { found: number; updated: number } {
  return active ? active.ingestShipping(text) : { found: 0, updated: 0 };
}

/** What `checkNow` saw. */
export interface CheckReport {
  view: WatcherView;
  events: WatchEvent[];
  error?: string;
}

function targetOf(kind: WatcherKind, spec: unknown): string {
  switch (kind) {
    case "price":
      return (spec as PriceSpec).url;
    case "news":
      return (spec as NewsSpec).query;
    case "quote":
      return (spec as QuoteSpec).symbol;
    case "package":
      return `${(spec as PackageSpec).carrier} ${(spec as PackageSpec).number}`;
    case "flight":
      return `${(spec as FlightSpec).flight} on ${(spec as FlightSpec).date}`;
  }
}

const readState = (r: WatcherRow): StoredState => {
  try {
    return JSON.parse(r.state_json) as StoredState;
  } catch {
    return { s: {}, target: "" };
  }
};

export class WatcherService {
  private store: WatcherStore;
  private timer: NodeJS.Timeout | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private ticking = false;
  private current: AbortController | null = null;
  private fetch: WatcherFetch;
  private log: Logger;

  constructor(private d: WatcherDeps) {
    this.store = new WatcherStore(d.db);
    this.fetch = d.fetch ?? defaultFetch;
    this.log = d.log;
    setActiveWatchers(this);
  }

  /** The service clock (a fake one in tests). */
  now(): number {
    return this.d.clock ? this.d.clock() : Date.now();
  }

  private view(r: WatcherRow): WatcherView {
    const st = readState(r);
    const spec = JSON.parse(r.spec_json);
    const url = KINDS[r.kind].url?.(spec);
    const hit = this.store.lastHit(r.id);
    return {
      id: r.id,
      kind: r.kind,
      label: r.label,
      status: r.status,
      target: targetOf(r.kind, spec),
      ...(st.value ? { lastValue: st.value } : {}),
      ...(r.last_checked ? { lastChecked: Number(r.last_checked) } : {}),
      nextAt: Number(r.next_at),
      fails: Number(r.fails),
      ...(r.last_note ? { note: r.last_note } : {}),
      ...(url ? { url } : {}),
      ...(hit ? { lastHit: hit } : {}),
    };
  }

  list(): WatcherView[] {
    return this.store.all().map((r) => this.view(r));
  }

  get(id: string): WatcherView | undefined {
    const r = this.store.get(id);
    return r ? this.view(r) : undefined;
  }

  private changed(): void {
    try {
      this.d.emit?.(this.list());
    } catch {}
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick(), TICK_MS);
    this.timer.unref?.();
    setTimeout(() => void this.tick(), 10_000).unref?.();
  }

  dispose(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.current?.abort(new Error("Argus is stopping"));
    if (active === this) active = null;
  }

  /** Start watching. The same thing watched twice updates the existing watcher instead. */
  add(kind: WatcherKind, target: string, opts: WatchOptions = {}): { watcher: WatcherView; existed: boolean; note?: string } {
    if (!WATCHER_KINDS.includes(kind)) throw new ToolError(`Unknown kind of watch "${kind}". Use one of: ${WATCHER_KINDS.join(", ")}.`);
    const now = this.now();
    const c = KINDS[kind].create(String(target ?? ""), opts, now);
    let note = c.note;
    let interval = c.intervalMs;
    if (interval < MIN_INTERVAL_MS) {
      interval = MIN_INTERVAL_MS;
      note = `${note ? `${note} ` : ""}Checks at most every 5 minutes.`;
    }
    const same = this.store.all().find((r) => r.kind === kind && r.status !== "done" && readState(r).target === c.target);
    if (same) {
      const st = readState(same);
      this.store.update(same.id, {
        spec_json: JSON.stringify(c.spec),
        interval_ms: interval,
        ...(opts.label?.trim() ? { label: truncate(opts.label.trim(), 80), state_json: JSON.stringify({ ...st, autoLabel: false }) } : {}),
        ...(same.status === "paused" ? { status: "active" as const, next_at: now + 2000 } : {}),
      });
      this.changed();
      return { watcher: this.get(same.id)!, existed: true, note };
    }
    if (this.store.countOpen() >= MAX_WATCHERS) throw new ToolError(`Already watching ${MAX_WATCHERS} things. Remove one first.`);
    const id = shortId("w_");
    const stored: StoredState = { s: c.state, target: c.target, autoLabel: !opts.label?.trim() };
    this.store.insert({
      id,
      kind,
      label: truncate(c.label, 80),
      spec_json: JSON.stringify(c.spec),
      state_json: JSON.stringify(stored),
      status: "active",
      interval_ms: interval,
      next_at: now + 2000,
      fails: 0,
      last_checked: null,
      last_note: null,
      created_at: now,
    });
    this.log.info("watcher added", { id, kind });
    this.changed();
    return { watcher: this.get(id)!, existed: false, note };
  }

  /** The watcher `q` names: its id, or the one whose label / target shares the most words (the only one, if just one). */
  find(q: string): WatcherView | undefined {
    const rows = this.store.all();
    const byId = rows.find((r) => r.id === q.trim());
    if (byId) return this.view(byId);
    const words = q.toLowerCase().split(/[^a-z0-9$.]+/).filter((w) => w.length > 1 && !/^(the|my|watch|watcher|on|for|of|tracking)$/.test(w));
    let best: { r: WatcherRow; n: number } | undefined;
    for (const r of rows) {
      const hay = `${r.label} ${targetOf(r.kind, JSON.parse(r.spec_json))} ${r.kind}`.toLowerCase();
      const n = words.filter((w) => hay.includes(w)).length;
      if (n && (!best || n > best.n)) best = { r, n };
    }
    if (best) return this.view(best.r);
    const open = rows.filter((r) => r.status !== "done");
    return open.length === 1 ? this.view(open[0]) : undefined;
  }

  pause(id: string): boolean {
    const r = this.store.get(id);
    if (!r || r.status === "paused") return false;
    this.store.update(id, { status: "paused" });
    this.changed();
    return true;
  }

  resume(id: string): boolean {
    const r = this.store.get(id);
    if (!r || (r.status !== "paused" && r.status !== "failing" && r.status !== "done")) return false;
    this.store.update(id, { status: "active", fails: 0, next_at: this.now() + 2000 });
    this.changed();
    return true;
  }

  remove(id: string): boolean {
    const ok = this.store.remove(id);
    if (ok) this.changed();
    return ok;
  }

  hitsSince(ts: number): WatcherHit[] {
    return this.store.hitsSince(ts);
  }

  /** One-line status of the watchers worth a mention in the briefing (out for delivery, flying today, near a level). */
  statusLines(): string[] {
    const now = this.now();
    const out: string[] = [];
    for (const r of this.store.all()) {
      if (r.status !== "active" && r.status !== "failing") continue;
      const line = KINDS[r.kind].briefStatus?.(r.label, JSON.parse(r.spec_json), readState(r).s, now);
      if (line) out.push(line);
    }
    return out;
  }

  /** Check one now (waits for a check already running). */
  checkNow(id: string): Promise<CheckReport> {
    return this.serial(async () => {
      const r = this.store.get(id);
      if (!r) throw new ToolError("No such watcher.");
      return this.run(r);
    });
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => {});
    return p;
  }

  /** Re-offer held notices, then check what's due (a few at most). */
  async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const now = this.now();
      this.store.prune(now);
      for (const h of this.store.held(now)) {
        const res = this.offer(h.notice);
        if (res !== "held") this.store.unhold(h.notice.key);
      }
      for (const r of this.store.due(now, PER_TICK)) await this.serial(async () => {
        const fresh = this.store.get(r.id);
        if (fresh && (fresh.status === "active" || fresh.status === "failing") && fresh.next_at <= this.now()) await this.run(fresh);
      });
    } catch (e) {
      this.log.warn("watcher tick failed", { err: errMsg(e) });
    } finally {
      this.ticking = false;
    }
  }

  private offer(n: WatcherNotice): "delivered" | "held" | "dropped" {
    try {
      return this.d.raise(n);
    } catch (e) {
      this.log.warn("watcher notice failed", { key: n.key, err: errMsg(e) });
      return "held";
    }
  }

  /** Record events as hits and hand them to the notice engine (an event already recorded isn't raised again). */
  private deliver(r: WatcherRow, events: WatchEvent[]): void {
    const now = this.now();
    for (const ev of events) {
      const key = `watch:${r.id}:${ev.event}`;
      const hit: WatcherHit = { id: shortId("wh_"), watcherId: r.id, kind: r.kind, at: now, title: ev.title, body: ev.body, ...(ev.url ? { url: ev.url } : {}) };
      if (!this.store.addHit(hit, key)) continue;
      const n: WatcherNotice = { key, title: ev.title, body: ev.body, speech: ev.speech, urgent: ev.urgent, expiresAt: now + HOLD_MS, ...(ev.url ? { url: ev.url } : {}) };
      if (this.offer(n) === "held") this.store.hold(n, r.id, n.expiresAt!);
    }
  }

  private async run(r: WatcherRow): Promise<CheckReport> {
    const impl = KINDS[r.kind];
    const st = readState(r);
    const spec = JSON.parse(r.spec_json);
    const ac = new AbortController();
    this.current = ac;
    const signal = AbortSignal.any([ac.signal, AbortSignal.timeout(CHECK_TIMEOUT_MS)]);
    const started = this.now();
    let out: CheckOutcome<unknown>;
    try {
      out = await impl.check({ id: r.id, label: r.label, now: started, signal, fetch: this.fetch, askModel: this.d.askModel }, spec, st.s);
    } catch (e) {
      return this.failed(r, st, errMsg(e));
    } finally {
      if (this.current === ac) this.current = null;
    }
    const now = this.now();
    const cur = this.store.get(r.id);
    if (!cur) return { view: this.view(r), events: [] }; // removed meanwhile
    const label = st.autoLabel && out.label ? truncate(out.label, 80) : cur.label;
    const next: StoredState = { ...st, s: out.state, ...(out.value ? { value: out.value } : {}), ...(st.autoLabel && out.label ? { autoLabel: true } : {}) };
    delete next.lastError;
    const status = out.done ? "done" : cur.status === "paused" ? "paused" : "active";
    this.store.update(r.id, {
      label,
      state_json: JSON.stringify(next),
      status,
      fails: 0,
      last_checked: now,
      last_note: out.note ? truncate(out.note, 300) : null,
      next_at: now + Math.max(MIN_INTERVAL_MS, out.nextInMs ?? Number(cur.interval_ms)),
    });
    const updated = this.store.get(r.id)!;
    this.deliver(updated, out.events);
    if (out.done) this.log.info("watcher done", { id: r.id, kind: r.kind });
    this.changed();
    return { view: this.view(updated), events: out.events };
  }

  private failed(r: WatcherRow, st: StoredState, why: string): CheckReport {
    const now = this.now();
    const cur = this.store.get(r.id);
    if (!cur) return { view: this.view(r), events: [], error: why };
    const fails = Number(cur.fails) + 1;
    const failing = fails >= FAILING_AFTER;
    const wait = failing ? MAX_BACKOFF_MS : Math.min(MAX_BACKOFF_MS, Number(cur.interval_ms) * 2 ** fails);
    const note = truncate(`Check failed: ${why}`, 300);
    this.store.update(r.id, {
      fails,
      last_checked: now,
      last_note: note,
      state_json: JSON.stringify({ ...st, lastError: truncate(why, 200) }),
      next_at: now + wait,
      ...(cur.status === "paused" || cur.status === "done" ? {} : { status: failing ? ("failing" as const) : cur.status }),
    });
    this.log.warn("watcher check failed", { id: r.id, kind: r.kind, fails, err: truncate(why, 200) });
    const updated = this.store.get(r.id)!;
    const events: WatchEvent[] = [];
    if (fails === FAILING_AFTER) {
      // Once per failing streak (raised when the streak reaches FAILING_AFTER).
      events.push({
        event: `failing:${Math.floor(now / 1000)}`,
        title: `Can't check ${truncate(cur.label, 50)}`,
        body: `The last ${FAILING_AFTER} checks of "${truncate(cur.label, 60)}" failed. I'll keep trying once a day, or you can ask me to stop watching it.`,
        speech: `I haven't been able to check ${truncate(cur.label, 40)} for a while.`,
        urgent: false,
      });
      this.deliver(updated, events);
    }
    this.changed();
    return { view: this.view(updated), events, error: why };
  }

  /** See ingestShippingText. */
  ingestShipping(text: string): { found: number; updated: number } {
    const t = String(text ?? "").slice(0, 20_000);
    const nums = findTrackingNumbers(t);
    if (!nums.length) return { found: 0, updated: 0 };
    const status = statusFromText(t);
    const label = labelFromText(t);
    const now = this.now();
    let updated = 0;
    for (const { number } of nums) {
      let row = this.store.all().find((r) => r.kind === "package" && readState(r).target === number && r.status !== "done");
      const known = !!row;
      if (!row) {
        try {
          const { watcher } = this.add("package", number, label && nums.length === 1 ? { label } : {});
          row = this.store.get(watcher.id)!;
        } catch (e) {
          this.log.warn("shipping text: couldn't add a package", { err: errMsg(e) });
          continue;
        }
      }
      const st = readState(row);
      const ps = st.s as PackageState;
      if (!advances(ps.status, status)) continue;
      const nextPs: PackageState = { ...ps, status, statusAt: now, from: "a notification", ...(status === "delivered" ? { deliveredAt: now } : {}) };
      this.store.update(row.id, { state_json: JSON.stringify({ ...st, s: nextPs, value: STATUS_TEXT[status] }), last_note: "Status from a shipping notification." });
      if (known) {
        updated++;
        const spec = JSON.parse(row.spec_json) as PackageSpec;
        if (status !== "label_created") this.deliver(row, [statusEvent(row.label, spec.carrier, spec.number, status, trackingUrl(spec.carrier, spec.number))]);
      }
    }
    this.changed();
    return { found: nums.length, updated };
  }
}
