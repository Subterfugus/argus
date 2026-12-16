/**
 * The watchers' part of the morning briefing: what they found since the last briefing (a price drop, a big
 * story, a parcel delivered), then a line on the ones worth a mention right now. Plain sentences for the model
 * to turn into speech; null when there is nothing to say.
 */
import { stripMarkdown } from "../util/misc.ts";
import { activeWatchers } from "./service.ts";
import type { WatcherKind } from "./types.ts";

const KIND_WORD: Record<WatcherKind, string> = { price: "Price drop", news: "News", quote: "Markets", package: "Package", flight: "Flight" };
const MAX_HIT_LINES = 8;

export async function briefingSection(since?: number): Promise<{ id: string; title: string; lines: string[]; priority: number } | null> {
  const svc = activeWatchers();
  if (!svc) return null;
  const from = since ?? svc.now() - 24 * 3600_000;
  const hits = svc.hitsSince(from);
  // The newest hit per watcher and kind of event (three drops overnight: the latest says it).
  const latest = new Map<string, (typeof hits)[number]>();
  for (const h of hits) latest.set(`${h.watcherId}:${h.title.replace(/[\d$£€.,%+−-]+/g, "")}`, h);
  const lines = [...latest.values()]
    .slice(-MAX_HIT_LINES)
    .map((h) => `${KIND_WORD[h.kind]}: ${stripMarkdown(h.body).replace(/the link/g, "").trim()}${h.url ? ` ${h.url}` : ""}`);
  if (hits.length > MAX_HIT_LINES && latest.size > MAX_HIT_LINES) lines.unshift(`${latest.size} things the watchers noticed; the latest ${MAX_HIT_LINES}:`);
  const status = svc.statusLines();
  if (!lines.length && !status.length) return null;
  return { id: "watchers", title: "Things I'm watching", lines: [...lines, ...status], priority: lines.length ? 60 : 30 };
}
