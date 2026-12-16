/**
 * The model-facing watcher tools: watch (start one), list_watchers, pause_watcher, remove_watcher. All safe:
 * they only read public pages and keep a list. What they report comes from web pages and feeds, so results that
 * carry it are marked untrusted.
 */
import { defineTool, ToolError, type ToolDef } from "../tools/types.ts";
import { truncate } from "../util/misc.ts";
import type { WatcherService } from "./service.ts";
import { WATCHER_KINDS, type WatcherKind, type WatcherView, type WatchOptions } from "./types.ts";
import { HOUR, MINUTE } from "./util.ts";

/** "hourly", "every 30 minutes", "every 2 hours", "daily", "15m" → ms (undefined = the kind's default). */
export function parseEvery(raw: string | undefined): number | undefined {
  const s = raw?.trim().toLowerCase();
  if (!s) return undefined;
  if (/^(hourly|every hour|each hour)$/.test(s)) return HOUR;
  if (/^(daily|every day|once a day|each day)$/.test(s)) return 24 * HOUR;
  if (/^(twice a day|twice daily)$/.test(s)) return 12 * HOUR;
  if (/^(weekly|every week)$/.test(s)) return 7 * 24 * HOUR;
  const m = /^(?:every\s+)?(\d+(?:\.\d+)?|a|an|half an?)\s*(m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)$/.exec(s.replace(/^every\s+half\s+an?\s+hour$/, "every 30 minutes"));
  if (!m) throw new ToolError(`Couldn't read "${raw}" as how often (try "hourly", "every 30 minutes" or "daily").`);
  const n = m[1] === "a" || m[1] === "an" ? 1 : m[1].startsWith("half") ? 0.5 : Number(m[1]);
  const unit = m[2].startsWith("m") ? MINUTE : m[2].startsWith("h") ? HOUR : 24 * HOUR;
  return Math.round(n * unit);
}

const ago = (ms: number, now: number): string => {
  const m = Math.round((now - ms) / MINUTE);
  if (m < 1) return "just now";
  if (m < 60) return `${m} min ago`;
  if (m < 48 * 60) return `${Math.round(m / 60)} h ago`;
  return `${Math.round(m / 1440)} days ago`;
};
const inTime = (ms: number, now: number): string => {
  const m = Math.round((ms - now) / MINUTE);
  if (m <= 1) return "now";
  if (m < 60) return `in ${m} min`;
  if (m < 48 * 60) return `in ${Math.round(m / 60)} h`;
  return `in ${Math.round(m / 1440)} days`;
};

export function describe(w: WatcherView, now: number): string {
  const parts = [`[${w.id}] ${w.kind}: ${w.label}${w.target !== w.label ? ` (${truncate(w.target, 80)})` : ""}`, w.status];
  if (w.lastValue) parts.push(`last: ${w.lastValue}`);
  parts.push(w.lastChecked ? `checked ${ago(w.lastChecked, now)}` : "not checked yet");
  if (w.status !== "done" && w.status !== "paused") parts.push(`next ${inTime(w.nextAt, now)}`);
  if (w.fails) parts.push(`${w.fails} failed check${w.fails === 1 ? "" : "s"}`);
  return `${parts.join(" · ")}${w.note ? `\n   ${truncate(w.note, 200)}` : ""}${w.url && w.kind !== "price" ? `\n   ${w.url}` : ""}`;
}

export function watcherTools(svc: WatcherService): ToolDef[] {
  const watch = defineTool<{ kind: WatcherKind; target: string; label?: string; target_price?: number; notify?: "price" | "in_stock"; above?: number; below?: number; move_pct?: number; date?: string; every?: string }>({
    name: "watch",
    description:
      "Keep an eye on something over time and tell the user when it changes. Kinds: price (a product page URL; notices reaching target_price, else a new low; notify in_stock: when it's back in stock), news (a topic; notices a significant new story), quote (stock/ETF/crypto symbol; notices crossing above/below, or a big daily move), package (a tracking number; notices status changes), flight (a flight number like BA 117 with its date; notices takeoff and landing, best effort, no schedules or delays). Returns the first reading.",
    parameters: {
      type: "object",
      properties: {
        kind: { type: "string", enum: [...WATCHER_KINDS] },
        target: { type: "string", description: "Product URL, news topic, symbol, tracking number or flight number" },
        label: { type: "string", description: "Short name, e.g. the product" },
        target_price: { type: "number", description: "price: notify at or under this" },
        notify: { type: "string", enum: ["price", "in_stock"], description: "price: what to notify about (default price)" },
        above: { type: "number", description: "quote: notify when it rises past this" },
        below: { type: "number", description: "quote: notify when it falls past this" },
        move_pct: { type: "number", description: "quote: daily move to notify on (default 3 stocks, 5 crypto)" },
        date: { type: "string", description: "flight: YYYY-MM-DD, today or tomorrow" },
        every: { type: "string", description: "How often, e.g. hourly, every 30 minutes, daily (default suits the kind)" },
      },
      required: ["kind", "target"],
    },
    risk: "safe",
    label: (a) => `Watching ${truncate(String(a.label ?? a.target ?? ""), 40)}`,
    timeoutMs: 45_000,
    async run(a) {
      const opts: WatchOptions = {
        ...(a.label ? { label: a.label } : {}),
        ...(a.target_price !== undefined ? { targetPrice: a.target_price } : {}),
        ...(a.notify === "in_stock" ? { notify: "in_stock" as const } : {}),
        ...(a.above !== undefined ? { above: a.above } : {}),
        ...(a.below !== undefined ? { below: a.below } : {}),
        ...(a.move_pct !== undefined ? { movePct: a.move_pct } : {}),
        ...(a.date ? { date: a.date } : {}),
      };
      const every = parseEvery(a.every);
      if (every !== undefined) opts.intervalMs = every;
      const { watcher, existed, note } = svc.add(a.kind, a.target, opts);
      // First reading now, so the user hears the current price / status straight away.
      const first = await Promise.race([svc.checkNow(watcher.id).catch((e: Error) => ({ view: svc.get(watcher.id) ?? watcher, events: [], error: e.message })), new Promise<null>((r) => setTimeout(() => r(null), 30_000).unref?.())]);
      const w = first?.view ?? svc.get(watcher.id) ?? watcher;
      const lines = [`${existed ? "Already watching this; updated it" : "Watching it"}: ${describe(w, svc.now())}`];
      if (note) lines.push(note);
      if (!first) lines.push("The first check is still running; it'll show in list_watchers.");
      else if (first.error) lines.push(`The first check didn't work (${truncate(first.error, 160)}); it will retry later.`);
      else if (a.kind === "news") lines.push("From now on only significant new stories are announced.");
      if (a.kind === "flight") lines.push("Say it's best effort: takeoff and landing from public tracking, no schedule, gate or delay information.");
      return { text: lines.join("\n"), summary: `Watching ${truncate(w.label, 60)}`, untrusted: "a watched page" };
    },
  });

  const list = defineTool<{ kind?: WatcherKind }>({
    name: "list_watchers",
    description: "What Argus is watching (prices, news topics, quotes, packages, flights): status, last value, last and next check, failures, ids.",
    parameters: { type: "object", properties: { kind: { type: "string", enum: [...WATCHER_KINDS] } } },
    risk: "safe",
    untrusted: "watched pages and feeds",
    label: () => "Checking the watch list",
    async run(a) {
      const all = svc.list().filter((w) => !a.kind || w.kind === a.kind);
      if (!all.length) return a.kind ? `Not watching any ${a.kind}.` : "Not watching anything.";
      const now = svc.now();
      return all.map((w) => describe(w, now)).join("\n");
    },
  });

  const pick = (which: string): WatcherView => {
    const w = svc.find(String(which ?? ""));
    if (!w) throw new ToolError("No watcher matches that. list_watchers shows them with their ids.");
    return w;
  };

  const pause = defineTool<{ which: string; resume?: boolean }>({
    name: "pause_watcher",
    description: "Pause a watcher (or resume it with resume: true), by id or words from its name.",
    parameters: { type: "object", properties: { which: { type: "string", description: "Id or words, e.g. kettle" }, resume: { type: "boolean" } }, required: ["which"] },
    risk: "safe",
    label: (a) => `${a.resume ? "Resuming" : "Pausing"} a watcher`,
    async run(a) {
      const w = pick(a.which);
      if (a.resume) {
        if (!svc.resume(w.id)) return `${w.label} is already active.`;
        return { text: `Resumed watching ${w.label}.`, summary: `Resumed ${truncate(w.label, 60)}` };
      }
      if (!svc.pause(w.id)) return `${w.label} is already paused.`;
      return { text: `Paused watching ${w.label}.`, summary: `Paused ${truncate(w.label, 60)}` };
    },
  });

  const remove = defineTool<{ which: string }>({
    name: "remove_watcher",
    description: "Stop watching something for good, by id or words from its name.",
    parameters: { type: "object", properties: { which: { type: "string", description: "Id or words" } }, required: ["which"] },
    risk: "safe",
    label: () => "Removing a watcher",
    async run(a) {
      const w = pick(a.which);
      svc.remove(w.id);
      return { text: `Stopped watching ${w.label}.`, summary: `Stopped watching ${truncate(w.label, 60)}` };
    },
  });

  return [watch, list, pause, remove] as ToolDef[];
}
