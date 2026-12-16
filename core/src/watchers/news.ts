/**
 * News watcher: a topic, searched on Google News every couple of hours, with a notice only for a significant new
 * story. Not every new headline: a topic like "nvidia" gets dozens a day. A story counts when several outlets
 * cover it (the same story under near-identical titles is one story) or its headline names everything the user
 * asked about. The first check only records what is already out, so starting a watch doesn't announce old news.
 */
import { ToolError } from "../tools/types.ts";
import { parseFeed, type FeedItem } from "../tools/web/rss.ts";
import { truncate } from "../util/misc.ts";
import type { CheckOutcome, WatcherKindImpl } from "./types.ts";
import { clean, HOUR, shortHash } from "./util.ts";

export interface NewsSpec {
  query: string;
}

export interface NewsState {
  primed?: boolean;
  /** Normalised titles already seen (newest last, capped). */
  seen: string[];
}

const SEEN_CAP = 400;
const STOP = new Set(
  "a an the and or of to in on for with at by from as is are was were be been it its this that these those after before over under into about than then new says say said will would could can may might has have had not no yes vs via up down out off more most what who how why when where which amid".split(
    " ",
  ),
);

export const newsUrl = (q: string): string => `https://news.google.com/rss/search?q=${encodeURIComponent(`${q} when:2d`).replace(/%20/g, "+")}&hl=en-US&gl=US&ceid=US:en`;

/** Lower case, no punctuation or outlet suffix: the form titles are compared in. */
export function normTitle(t: string): string {
  return t
    .toLowerCase()
    .replace(/[’']/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

const tokens = (t: string): Set<string> => new Set(normTitle(t).split(" ").filter((w) => w.length > 1 && !STOP.has(w)));

/** Token-set similarity (shared words over the smaller set): outlets reword a headline but keep its nouns. */
export function similarity(a: string, b: string): number {
  const A = tokens(a);
  const B = tokens(b);
  if (!A.size || !B.size) return 0;
  let n = 0;
  for (const w of A) if (B.has(w)) n++;
  const jaccard = n / (A.size + B.size - n);
  const overlap = n / Math.min(A.size, B.size);
  return Math.max(jaccard, overlap >= 0.8 && n >= 4 ? overlap * 0.75 : 0);
}

const SAME = 0.5;

export interface Story {
  title: string;
  link: string;
  sources: string[];
  titles: string[];
  published?: number;
}

export function clusterStories(items: FeedItem[]): Story[] {
  const out: Story[] = [];
  for (const it of items) {
    const src = it.source?.trim() || (it.link ? new URL(it.link, "https://x.invalid").hostname : "");
    const s = out.find((c) => c.titles.some((t) => similarity(t, it.title) >= SAME));
    if (s) {
      s.titles.push(it.title);
      if (src && !s.sources.includes(src)) s.sources.push(src);
      if (it.published && (!s.published || it.published < s.published)) s.published = it.published;
    } else out.push({ title: it.title, link: it.link, sources: src ? [src] : [], titles: [it.title], published: it.published });
  }
  return out;
}

export const queryWords = (q: string): string[] =>
  normTitle(q.replace(/\b(when|site|intitle|after|before):\S+/gi, " "))
    .split(" ")
    .filter((w) => w && !STOP.has(w) && !/^(or|and|not)$/.test(w));

/** Several outlets, or a headline that names every word of a several-word topic (with a one-word topic like
 *  "nvidia" every headline does, so only coverage counts). */
export function isSignificant(s: Story, words: string[]): boolean {
  if (s.sources.length >= 2) return true;
  const t = new Set(normTitle(s.titles.join(" ")).split(" "));
  return words.length > 1 && words.every((w) => t.has(w) || t.has(w.replace(/s$/, "")) || t.has(`${w}s`));
}

export const newsKind: WatcherKindImpl<NewsSpec, NewsState> = {
  kind: "news",
  defaultIntervalMs: 2 * HOUR,
  create(target, opts) {
    const query = target.replace(/\s+/g, " ").trim();
    if (query.length < 2) throw new ToolError("Say what topic to watch for news about.");
    if (query.length > 120) throw new ToolError("That topic is too long; a few words work best.");
    return { spec: { query }, state: { seen: [] }, label: opts.label?.trim() || query, intervalMs: opts.intervalMs ?? newsKind.defaultIntervalMs, target: normTitle(query) };
  },
  url: (s) => `https://news.google.com/search?q=${encodeURIComponent(s.query)}`,
  async check(ctx, spec, state): Promise<CheckOutcome<NewsState>> {
    const r = await ctx.fetch(newsUrl(spec.query), { signal: ctx.signal, headers: { Accept: "application/rss+xml, application/xml;q=0.9, */*;q=0.5" } });
    if (r.status >= 400) throw new Error(`Google News returned HTTP ${r.status}.`);
    if (!/<rss[\s>]|<feed[\s>]/i.test(r.text)) throw new Error("Google News sent something that isn't a feed.");
    const stories = clusterStories(parseFeed(r.text).items);
    const seen = state.seen ?? [];
    const isSeen = (s: Story) => s.titles.some((t) => seen.some((x) => x === normTitle(t) || similarity(x, t) >= SAME));
    const fresh = stories.filter((s) => !isSeen(s));
    const words = queryWords(spec.query);
    const nextSeen = [...seen, ...fresh.flatMap((s) => s.titles.map(normTitle))].filter((x, i, a) => a.indexOf(x) === i).slice(-SEEN_CAP);
    const value = `${stories.length} ${stories.length === 1 ? "story" : "stories"} in the last 2 days`;
    if (!state.primed) return { state: { primed: true, seen: nextSeen }, value, events: [], note: "First look: noted what's already out." };
    const big = fresh.filter((s) => isSignificant(s, words)).sort((a, b) => b.sources.length - a.sources.length || (b.published ?? 0) - (a.published ?? 0));
    if (!big.length) return { state: { primed: true, seen: nextSeen }, value, events: [] };
    const top = big[0];
    const title = clean(top.title, 160);
    const by = top.sources.slice(0, 3).map((s) => clean(s, 40));
    const more = big.slice(1, 4).map((s) => `"${clean(s.title, 100)}"`);
    const cover = top.sources.length >= 2 ? ` Covered by ${top.sources.length} outlets (${by.join(", ")}${top.sources.length > 3 ? ", …" : ""}).` : by[0] ? ` From ${by[0]}.` : "";
    return {
      state: { primed: true, seen: nextSeen },
      value,
      events: [
        {
          event: `story:${shortHash(normTitle(top.title))}`,
          title: truncate(`${ctx.label}: ${title}`, 120),
          body: `New on ${ctx.label}: "${title}".${cover}${more.length ? ` Also new: ${more.join("; ")}.` : ""}`,
          speech: `News on ${truncate(ctx.label, 40)}: ${truncate(title, 110)}.`,
          urgent: false,
          ...(top.link ? { url: top.link } : {}),
        },
      ],
    };
  },
};
