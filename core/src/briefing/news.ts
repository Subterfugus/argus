/**
 * The briefing's news: many keyless RSS feeds across outlets and topics (world, tech, science, sport, finance,
 * health, culture, local by the user's town), Google News searches and web searches for the topics the user
 * follows, then one story per event (the same story from several outlets is merged) ranked by how well it matches
 * the user's interests, how recent it is and how widely it's covered. Each pick says why it's there.
 *
 * Feeds are fetched through the guarded fetch (they are links from a list, but a feed could redirect anywhere) and
 * cached for 20 minutes; one that fails is skipped for that briefing.
 */
import { parseFeed } from "../tools/web/rss.ts";
import { avoided, searchQueryFor, whyText, type BriefingFeedback, type Interest } from "./interests.ts";

export type NewsTopic = "top" | "world" | "us" | "uk" | "tech" | "ai" | "science" | "sport" | "finance" | "health" | "culture" | "gaming";

export interface FeedSource {
  name: string;
  url: string;
  topic: NewsTopic;
}

/**
 * Checked against the real feeds on 2026-11-22 (all answered with items); dropped then: Reuters (no RSS), AP (none),
 * New Scientist (406), ESPN (202, empty).
 */
export const FEEDS: FeedSource[] = [
  { name: "BBC News", url: "https://feeds.bbci.co.uk/news/rss.xml", topic: "top" },
  { name: "NPR", url: "https://feeds.npr.org/1001/rss.xml", topic: "top" },
  { name: "The Guardian", url: "https://www.theguardian.com/international/rss", topic: "top" },
  { name: "BBC News", url: "https://feeds.bbci.co.uk/news/world/rss.xml", topic: "world" },
  { name: "Al Jazeera", url: "https://www.aljazeera.com/xml/rss/all.xml", topic: "world" },
  { name: "The Guardian", url: "https://www.theguardian.com/world/rss", topic: "world" },
  { name: "DW", url: "https://rss.dw.com/rdf/rss-en-all", topic: "world" },
  { name: "France 24", url: "https://www.france24.com/en/rss", topic: "world" },
  { name: "Sky News", url: "https://feeds.skynews.com/feeds/rss/world.xml", topic: "world" },
  { name: "NPR", url: "https://feeds.npr.org/1004/rss.xml", topic: "world" },
  { name: "The New York Times", url: "https://rss.nytimes.com/services/xml/rss/nyt/HomePage.xml", topic: "us" },
  { name: "NPR", url: "https://feeds.npr.org/1003/rss.xml", topic: "us" },
  { name: "BBC News", url: "https://feeds.bbci.co.uk/news/uk/rss.xml", topic: "uk" },
  { name: "Sky News", url: "https://feeds.skynews.com/feeds/rss/uk.xml", topic: "uk" },
  { name: "Ars Technica", url: "https://feeds.arstechnica.com/arstechnica/index", topic: "tech" },
  { name: "The Verge", url: "https://www.theverge.com/rss/index.xml", topic: "tech" },
  { name: "TechCrunch", url: "https://techcrunch.com/feed/", topic: "tech" },
  { name: "Hacker News", url: "https://hnrss.org/frontpage", topic: "tech" },
  { name: "BBC News", url: "https://feeds.bbci.co.uk/news/technology/rss.xml", topic: "tech" },
  { name: "MIT Technology Review", url: "https://www.technologyreview.com/topic/artificial-intelligence/feed", topic: "ai" },
  { name: "The Verge", url: "https://www.theverge.com/rss/ai-artificial-intelligence/index.xml", topic: "ai" },
  { name: "ScienceDaily", url: "https://www.sciencedaily.com/rss/top/science.xml", topic: "science" },
  { name: "BBC News", url: "https://feeds.bbci.co.uk/news/science_and_environment/rss.xml", topic: "science" },
  { name: "Phys.org", url: "https://phys.org/rss-feed/", topic: "science" },
  { name: "BBC Sport", url: "https://feeds.bbci.co.uk/sport/rss.xml", topic: "sport" },
  { name: "Sky Sports", url: "https://www.skysports.com/rss/12040", topic: "sport" },
  { name: "The Guardian", url: "https://www.theguardian.com/uk/sport/rss", topic: "sport" },
  { name: "CNBC", url: "https://www.cnbc.com/id/100003114/device/rss/rss.html", topic: "finance" },
  { name: "MarketWatch", url: "https://feeds.content.dowjones.io/public/rss/mw_topstories", topic: "finance" },
  { name: "BBC News", url: "https://feeds.bbci.co.uk/news/business/rss.xml", topic: "finance" },
  { name: "BBC News", url: "https://feeds.bbci.co.uk/news/health/rss.xml", topic: "health" },
  { name: "NPR", url: "https://feeds.npr.org/1128/rss.xml", topic: "health" },
  { name: "STAT", url: "https://www.statnews.com/feed/", topic: "health" },
  { name: "Variety", url: "https://variety.com/feed/", topic: "culture" },
  { name: "The Guardian", url: "https://www.theguardian.com/culture/rss", topic: "culture" },
  { name: "Polygon", url: "https://www.polygon.com/rss/index.xml", topic: "gaming" },
  { name: "Eurogamer", url: "https://www.eurogamer.net/feed", topic: "gaming" },
];

/** Which feed topics an interest or feedback word pulls in. */
const TOPIC_OF: Record<string, NewsTopic[]> = {
  sport: ["sport"],
  tech: ["tech"],
  ai: ["ai", "tech"],
  science: ["science"],
  space: ["science"],
  finance: ["finance"],
  business: ["finance"],
  health: ["health"],
  entertainment: ["culture"],
  culture: ["culture"],
  gaming: ["gaming"],
  politics: ["world"],
  world: ["world"],
};

export function topicsFor(interest: Interest): NewsTopic[] {
  const hit = new Set<NewsTopic>();
  for (const t of interest.terms) for (const x of TOPIC_OF[t] ?? []) hit.add(x);
  return [...hit];
}

export interface RawItem {
  title: string;
  url: string;
  source: string;
  topic: NewsTopic | "search" | "local";
  published?: number;
  /** For a search, the interest it was for. */
  query?: string;
}

export interface NewsStory {
  title: string;
  url: string;
  sources: { name: string; url: string }[];
  published?: number;
  why: string;
  /** The interest it matched, when it did. */
  interest?: string;
  score: number;
  local?: boolean;
}

// ───────────── fetching ─────────────

export interface NewsDeps {
  /** Text of a feed URL (guarded fetch in core; recorded fixtures in tests). Throws on failure. */
  fetch: (url: string, signal: AbortSignal) => Promise<string>;
  /** The web_search tool's text for a query, or null. */
  webSearch?: (q: string, signal: AbortSignal) => Promise<string | null>;
  now?: () => number;
}

const CACHE_MS = 20 * 60_000;
const cache = new Map<string, { at: number; items: ReturnType<typeof parseFeed>["items"] }>();

export function clearNewsCache(): void {
  cache.clear();
}

async function feedItems(d: NewsDeps, url: string, signal: AbortSignal) {
  const now = d.now ? d.now() : Date.now();
  const hit = cache.get(url);
  if (hit && now - hit.at < CACHE_MS) return hit.items;
  const items = parseFeed(await d.fetch(url, signal)).items;
  if (cache.size > 120) cache.delete(cache.keys().next().value!);
  cache.set(url, { at: now, items });
  return items;
}

export const googleNewsSearch = (q: string, recent = "1d") =>
  `https://news.google.com/rss/search?${new URLSearchParams({ q: `${q} when:${recent}`, hl: "en-US", gl: "US", ceid: "US:en" })}`;

/** web_search's numbered text ("1. Title\n   url\n   snippet") → title + url. */
export function parseSearchText(text: string): { title: string; url: string }[] {
  const out: { title: string; url: string }[] = [];
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const m = /^\s*\d+\.\s+(.+?)\s*$/.exec(lines[i]!);
    const u = /^\s+(https?:\/\/\S+)\s*$/.exec(lines[i + 1] ?? "");
    if (m && u) out.push({ title: m[1]!, url: u[1]! });
  }
  return out;
}

const NOT_NEWS = /(wikipedia\.org|youtube\.com|reddit\.com|facebook\.com|instagram\.com|x\.com|twitter\.com|tiktok\.com|linkedin\.com|amazon\.|quora\.com)/i;

function hostName(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return "the web";
  }
}

export interface GatherOpts {
  interests: Interest[];
  feedback: BriefingFeedback;
  /** The user's town, for local news. */
  place?: string;
  /** Interests searched for (listed and "more of"), at most this many. */
  searches?: number;
  /** Also run web_search for that many interests. */
  webSearches?: number;
  signal?: AbortSignal;
}

/** The feeds this briefing reads: general and world always, then the topics the user follows, minus the ones they asked for less of. */
export function pickFeeds(interests: Interest[], feedback: BriefingFeedback): FeedSource[] {
  const want = new Set<NewsTopic>(["top", "world"]);
  for (const i of interests) if (i.weight >= 1) for (const t of topicsFor(i)) want.add(t);
  for (const t of Object.keys(feedback.more)) for (const x of TOPIC_OF[t] ?? []) want.add(x);
  for (const t of Object.keys(feedback.less)) for (const x of TOPIC_OF[t] ?? []) if (x !== "world") want.delete(x);
  // A few outlets per topic: enough to merge stories across outlets, not a crawl.
  const per = new Map<NewsTopic, number>();
  return FEEDS.filter((f) => {
    if (!want.has(f.topic)) return false;
    const n = per.get(f.topic) ?? 0;
    const max = f.topic === "top" || f.topic === "world" ? 4 : 3;
    if (n >= max) return false;
    per.set(f.topic, n + 1);
    return true;
  });
}

/** Fetch everything for one briefing (in parallel; failures skipped). */
export async function fetchNews(d: NewsDeps, o: GatherOpts): Promise<{ items: RawItem[]; failed: string[] }> {
  const signal = o.signal ?? new AbortController().signal;
  const failed: string[] = [];
  const jobs: Promise<RawItem[]>[] = [];
  for (const f of pickFeeds(o.interests, o.feedback)) {
    jobs.push(
      feedItems(d, f.url, signal)
        .then((items) => items.slice(0, 25).map((i) => ({ title: i.title, url: i.link, source: f.name, topic: f.topic, ...(i.published ? { published: i.published } : {}) })))
        .catch(() => (failed.push(f.name), [])),
    );
  }
  const searched = o.interests.filter((i) => i.why === "follow" || i.why === "more").slice(0, o.searches ?? 4);
  for (const i of searched)
    jobs.push(
      feedItems(d, googleNewsSearch(searchQueryFor(i.label)), signal)
        .then((items) => items.slice(0, 10).map((x) => ({ title: x.title, url: x.link, source: x.source ?? "Google News", topic: "search" as const, query: i.label, ...(x.published ? { published: x.published } : {}) })))
        .catch(() => []),
    );
  if (o.place)
    jobs.push(
      feedItems(d, googleNewsSearch(`"${o.place}"`), signal)
        .then((items) => items.slice(0, 10).map((x) => ({ title: x.title, url: x.link, source: x.source ?? "Google News", topic: "local" as const, ...(x.published ? { published: x.published } : {}) })))
        .catch(() => []),
    );
  if (d.webSearch)
    for (const i of searched.slice(0, o.webSearches ?? 0))
      jobs.push(
        d
          .webSearch(`${i.label} news`, signal)
          .then((t) => (t ? parseSearchText(t) : []).filter((r) => !NOT_NEWS.test(r.url)).slice(0, 4).map((r) => ({ title: r.title, url: r.url, source: hostName(r.url), topic: "search" as const, query: i.label })))
          .catch(() => []),
      );
  const items = (await Promise.all(jobs)).flat().filter((i) => i.title && /^https?:\/\//i.test(i.url));
  return { items, failed: [...new Set(failed)] };
}

// ───────────── one story per event ─────────────

const STOPWORDS = new Set(
  "a an the and or but of to in on at for by with from as is are was were be been has have had it its this that these those after before over under into about than says say said will would could can new up out off his her their our your not no live latest update updates video watch what why how who when where".split(" "),
);

export function titleTokens(title: string): Set<string> {
  const out = new Set<string>();
  for (let w of title.toLowerCase().replace(/[’']s\b/g, "").split(/[^a-z0-9]+/)) {
    if (!w || STOPWORDS.has(w)) continue;
    if (w.length > 4) w = w.replace(/(ing|ed|es|s)$/, "");
    out.add(w);
  }
  return out;
}

/** Same story: most of the shorter title's words are in the other one. */
export function sameStory(a: Set<string>, b: Set<string>): boolean {
  const small = a.size <= b.size ? a : b;
  const big = small === a ? b : a;
  if (small.size < 3) return false;
  let n = 0;
  for (const w of small) if (big.has(w)) n++;
  const union = a.size + b.size - n;
  return n / small.size >= 0.6 || n / union >= 0.45;
}

interface Cluster {
  items: RawItem[];
  tokens: Set<string>;
}

export function clusterStories(items: RawItem[]): Cluster[] {
  const out: Cluster[] = [];
  for (const it of items) {
    const tok = titleTokens(it.title);
    const c = out.find((x) => sameStory(x.tokens, tok));
    if (c) {
      c.items.push(it);
      for (const w of tok) c.tokens.add(w);
    } else out.push({ items: [it], tokens: tok });
  }
  return out;
}

// ───────────── ranking ─────────────

function matches(text: string, term: string): boolean {
  const t = term.toLowerCase();
  if (t.length <= 3) return new RegExp(`(^|[^A-Za-z0-9])${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^A-Za-z0-9]|$)`, "i").test(text) && (t !== "ai" || /\bAI\b/.test(text));
  return new RegExp(`\\b${t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "i").test(text);
}

const MAX_AGE_MS = 36 * 3600_000;

/** Rank merged stories and pick `n`, at most a third of them per interest so one topic doesn't fill the briefing. */
export function rankStories(items: RawItem[], o: { interests: Interest[]; feedback: BriefingFeedback; n: number; now: number; place?: string }): NewsStory[] {
  const fresh = items.filter((i) => i.published === undefined || (o.now - i.published < MAX_AGE_MS && i.published - o.now < 3600_000));
  const avoid = avoided(o.feedback);
  const scored: NewsStory[] = [];
  for (const c of clusterStories(fresh)) {
    const outlets = [...new Map(c.items.map((i) => [i.source.toLowerCase(), i])).values()];
    // The direct feed link reads better than a Google News redirect; the most common title wins.
    const lead = c.items.find((i) => i.topic !== "search" && i.topic !== "local") ?? c.items[0]!;
    const text = c.items.map((i) => i.title).join(" \n ");
    if (avoid.some((a) => a.terms.some((t) => matches(text, t))) && !o.interests.some((i) => i.terms.some((t) => matches(text, t)))) continue;
    const published = Math.max(...c.items.map((i) => i.published ?? 0)) || undefined;
    const ageH = published ? (o.now - published) / 3600_000 : 18;
    let score = 2 * Math.exp(-ageH / 12) + Math.log2(1 + outlets.length) * 1.6;
    let best: Interest | undefined;
    let bestW = 0;
    for (const i of o.interests) {
      // A story found only by searching for the topic counts as that topic (headlines about "Formula 1" rarely
      // say so); one the general feeds carry too must match the topic's words itself.
      const hit = i.terms.some((t) => matches(text, t)) || c.items.every((x) => x.query === i.label);
      if (hit && i.weight > bestW) {
        best = i;
        bestW = i.weight;
      }
    }
    score += bestW * 0.9;
    if (c.items.some((i) => i.topic === "top")) score += 0.8;
    const local = c.items.some((i) => i.topic === "local") || (!!o.place && matches(text, o.place));
    if (local) score += 1;
    // A lone web-search hit with no date is the weakest kind of story.
    if (c.items.every((i) => i.topic === "search" && i.published === undefined)) score -= 1.5;
    const why = best
      ? whyText(best)
      : outlets.length >= 3
        ? `a top story across ${outlets.length} outlets`
        : local && o.place
          ? `news from ${o.place}`
          : c.items.some((i) => i.topic === "top")
            ? "a top story today"
            : "in the news today";
    scored.push({
      title: lead.title,
      url: lead.url,
      sources: outlets.slice(0, 4).map((i) => ({ name: i.source, url: i.url })),
      ...(published ? { published } : {}),
      why,
      ...(best ? { interest: best.label } : {}),
      score,
      ...(local ? { local: true } : {}),
    });
  }
  scored.sort((a, b) => b.score - a.score);
  // One followed topic can't fill the briefing: at most a third of it (at least two).
  const cap = Math.max(2, Math.ceil(o.n / 3));
  const per = new Map<string, number>();
  const out: NewsStory[] = [];
  for (const s of scored) {
    if (s.interest) {
      const n = per.get(s.interest) ?? 0;
      if (n >= cap) continue;
      per.set(s.interest, n + 1);
    }
    out.push(s);
    if (out.length >= o.n) break;
  }
  // Nothing else to say: fill up with the rest.
  for (const s of scored) {
    if (out.length >= o.n) break;
    if (!out.includes(s)) out.push(s);
  }
  return out.sort((a, b) => b.score - a.score);
}
