/**
 * What the user cares about, for the briefing's news: the interests they listed (Settings → Briefing), what they
 * said about the briefing ("less sport", "more about AI"), and what Argus can tell from memory, coding projects and
 * recent chats.
 *
 * Only the listed interests and the "more of" ones are searched for on the web (the user chose those words);
 * the rest only rank headlines Argus fetched anyway, so nothing from memory leaves the PC for this.
 */
import type { MemoryItem } from "@jarvis/protocol";

export type InterestWhy = "follow" | "more" | "memory" | "chats";

export interface Interest {
  /** As shown ("AI", "Formula 1"). */
  label: string;
  /** Lower-case words or phrases that count as a match. */
  terms: string[];
  weight: number;
  why: InterestWhy;
}

export interface BriefingFeedback {
  more: Record<string, number>;
  less: Record<string, number>;
}

export const emptyFeedback = (): BriefingFeedback => ({ more: {}, less: {} });

const MAX_FEEDBACK = 30;

/** Topic words the user may say about the briefing, and the words in a headline that mean that topic. */
export const TOPIC_TERMS: Record<string, string[]> = {
  sport: ["sport", "sports", "football", "soccer", "premier league", "nfl", "nba", "mlb", "nhl", "cricket", "rugby", "tennis", "golf", "formula 1", "f1", "olympic", "world cup", "champions league", "match", "goal", "striker", "quarterback", "grand prix"],
  politics: ["politics", "election", "parliament", "congress", "senate", "minister", "president", "prime minister", "campaign", "vote", "white house", "downing street"],
  celebrity: ["celebrity", "celebrities", "royal", "kardashian", "red carpet", "showbiz"],
  entertainment: ["entertainment", "film", "movie", "tv", "series", "netflix", "album", "music", "box office", "oscars", "emmys"],
  business: ["business", "economy", "markets", "stocks", "shares", "earnings", "inflation", "interest rate", "fed", "bank of england", "ipo"],
  finance: ["finance", "markets", "stocks", "shares", "earnings", "inflation", "interest rate", "bond", "crypto", "bitcoin"],
  tech: ["tech", "technology", "apple", "google", "microsoft", "software", "chip", "startup", "smartphone", "nvidia", "amd", "intel"],
  ai: ["ai", "artificial intelligence", "machine learning", "openai", "anthropic", "chatgpt", "claude", "gemini", "llm", "deepmind", "neural"],
  science: ["science", "scientists", "study", "research", "physics", "biology", "astronomy", "nasa", "space", "climate"],
  space: ["space", "nasa", "spacex", "rocket", "moon", "mars", "orbit", "astronaut", "telescope", "space station", "spacecraft"],
  health: ["health", "medical", "nhs", "hospital", "vaccine", "disease", "cancer", "drug"],
  gaming: ["gaming", "video game", "playstation", "xbox", "nintendo", "steam", "esports"],
  crime: ["crime", "murder", "police", "trial", "court", "arrested", "shooting"],
  weather: ["weather", "storm", "hurricane", "flood", "heatwave", "snow"],
  war: ["war", "military", "missile", "troops", "ceasefire", "invasion", "strike"],
};

const ALIASES: Record<string, string> = {
  sports: "sport",
  football: "sport",
  soccer: "sport",
  technology: "tech",
  "artificial intelligence": "ai",
  "a.i.": "ai",
  economy: "business",
  markets: "finance",
  stocks: "finance",
  films: "entertainment",
  movies: "entertainment",
  games: "gaming",
  "video games": "gaming",
};

/** "less sport news" / "more about the AI stuff" → "sport" / "ai". */
export function normTopic(raw: string): string {
  let t = raw
    .toLowerCase()
    .replace(/[“”"'.!?]/g, "")
    .replace(/^(?:more|less|fewer|no|not so much)\s+/, "")
    .replace(/^(?:of|on|about|the|on the|of the|about the)\s+/, "")
    .replace(/\b(news|stories|story|stuff|things|headlines|updates|coverage)\b/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  t = t.replace(/^(?:of|on|about|the)\s+/, "").trim();
  return ALIASES[t] ?? t;
}

/** Topic names that are also everyday words ("space" in "a trans community space"): matched by their specific terms only. */
const VAGUE = new Set(["space", "tech", "science", "health", "business", "finance", "culture", "entertainment", "politics", "weather", "crime", "war"]);

/** The words that match a topic in a headline (its known terms, else the phrase itself). */
export function termsFor(topic: string): string[] {
  const t = normTopic(topic);
  const known = TOPIC_TERMS[t];
  if (!known) return [t];
  return [...new Set(VAGUE.has(t) ? known.filter((k) => k !== t) : [t, ...known])];
}

/** What to search the news for: a known topic by its specific words ("NASA OR SpaceX OR …"), anything else as said. */
export function searchQueryFor(topic: string): string {
  const t = normTopic(topic);
  if (!VAGUE.has(t) || !TOPIC_TERMS[t]) return topic.trim();
  return TOPIC_TERMS[t]!.filter((k) => k !== t && k.length > 3).slice(0, 4).map((k) => (k.includes(" ") ? `"${k}"` : k)).join(" OR ");
}

export function applyFeedback(fb: BriefingFeedback, ch: { more?: string[]; less?: string[]; forget?: string[] }, now: number): BriefingFeedback {
  const out: BriefingFeedback = { more: { ...fb.more }, less: { ...fb.less } };
  for (const raw of ch.more ?? []) {
    const t = normTopic(raw);
    if (!t) continue;
    delete out.less[t];
    out.more[t] = now;
  }
  for (const raw of ch.less ?? []) {
    const t = normTopic(raw);
    if (!t) continue;
    delete out.more[t];
    out.less[t] = now;
  }
  for (const raw of ch.forget ?? []) {
    const t = normTopic(raw);
    delete out.more[t];
    delete out.less[t];
  }
  // Oldest go first past the cap.
  for (const side of ["more", "less"] as const) {
    const keys = Object.entries(out[side]).sort((a, b) => b[1] - a[1]);
    out[side] = Object.fromEntries(keys.slice(0, MAX_FEEDBACK));
  }
  return out;
}

export function parseFeedback(raw: string | undefined | null): BriefingFeedback {
  try {
    const v = JSON.parse(raw ?? "") as Partial<BriefingFeedback>;
    const side = (x: unknown) => Object.fromEntries(Object.entries(x && typeof x === "object" ? x : {}).filter(([k, t]) => typeof k === "string" && typeof t === "number"));
    return { more: side(v.more), less: side(v.less) };
  } catch {
    return emptyFeedback();
  }
}

// Memory lines that say what someone likes: "Likes Formula 1", "User is a big fan of Arsenal", "Follows AI news".
const LIKES =
  /\b(?:likes?|loves?|enjoys?|follows?|is into|into|is a (?:big |huge )?fan of|(?:big |huge )?fan of|interested in|is interested in|passionate about|supports?|keeps up with|reads about|watches)\s+(.+?)(?:[.;]|,\s*(?:and|but)\b|$)/i;
const WORKS_ON = /\b(?:works? (?:on|in|at|as)|studies|is studying|is learning|building|is building)\s+(.+?)(?:[.;]|,|$)/i;

const STOP = new Set(["it", "that", "this", "them", "things", "stuff", "me", "him", "her", "their", "his", "my", "the user", "user"]);

function tidyPhrase(p: string): string | null {
  let t = p
    .replace(/\b(?:news|a lot|very much|too)\b/gi, " ")
    .replace(/^(?:the|a|an|watching|reading about|reading|playing|to)\s+/i, "")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.,;:!]+$/, "");
  if (!t || t.length < 2 || t.length > 40 || STOP.has(t.toLowerCase())) return null;
  if (t.split(" ").length > 5) return null;
  // Food, people's habits and the like aren't news topics.
  if (/\b(coffee|tea|pizza|sleep|breakfast|lunch|dinner|walks?|naps?|food|sushi|chocolate|beer|wine|metric|imperial|units?|dark mode|short answers?|brief)\b/i.test(t)) return null;
  t = t.replace(/^./, (c) => c.toUpperCase());
  return t;
}

/** Interests Argus can tell from memory (for "Add these?" in Settings, and lightly for ranking). */
export function interestsFromMemory(items: MemoryItem[]): string[] {
  const out = new Map<string, string>();
  for (const m of items) {
    if (m.kind === "person") continue;
    const hit = LIKES.exec(m.text) ?? (m.kind === "project" || m.kind === "fact" ? WORKS_ON.exec(m.text) : null);
    if (!hit) continue;
    for (const part of hit[1]!.split(/\s*(?:,|\band\b|&|\/)\s*/)) {
      const t = tidyPhrase(part);
      if (t && !out.has(t.toLowerCase())) out.set(t.toLowerCase(), t);
    }
  }
  return [...out.values()].slice(0, 15);
}

/** Words that keep coming up in recent chat titles (three or more chats), as weak interests. */
export function interestsFromChats(titles: string[]): string[] {
  const count = new Map<string, number>();
  const COMMON = new Set(["what", "how", "with", "from", "about", "help", "your", "this", "that", "briefing", "errand", "reminder", "timer", "weather", "conversation", "chat", "call", "argus", "jarvis", "today", "tomorrow", "new", "the", "and", "for", "set", "open", "turn", "lights", "light", "music", "play", "check", "find", "make", "give", "tell", "show", "list", "best", "good", "morning", "evening", "night", "week",
    // What went on in a chat, not what it was about ("Ledger search failed", "File search failed"): never a news topic.
    "failed", "fails", "fail", "failure", "error", "errors", "issue", "issues", "problem", "problems", "missing", "fix", "fixed", "fixing", "broken",
    "setup", "set up", "search", "request", "question", "update", "updated", "status", "test", "testing", "quick", "added", "removed", "deleted",
    "cancelled", "canceled", "saved", "due", "refusal", "declined", "help", "issue", "into", "using", "need", "want"]);
  for (const t of titles) {
    const seen = new Set<string>();
    for (const w of t.toLowerCase().split(/[^a-z0-9+#]+/)) {
      if (w.length < 3 || COMMON.has(w) || /^\d+$/.test(w) || seen.has(w)) continue;
      seen.add(w);
      count.set(w, (count.get(w) ?? 0) + 1);
    }
  }
  return [...count.entries()]
    .filter(([, n]) => n >= 3)
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([w]) => w);
}

/** Everything that ranks news, strongest first; one entry per topic. */
export function buildInterests(src: { listed: string[]; feedback: BriefingFeedback; memory: string[]; chats: string[]; projects?: string[] }): Interest[] {
  const out = new Map<string, Interest>();
  const add = (label: string, weight: number, why: InterestWhy) => {
    const key = normTopic(label);
    if (!key || src.feedback.less[key]) return;
    if (out.has(key)) return;
    out.set(key, { label: label.trim(), terms: termsFor(label), weight, why });
  };
  for (const t of Object.keys(src.feedback.more).sort((a, b) => src.feedback.more[b]! - src.feedback.more[a]!)) add(t.length <= 3 ? t.toUpperCase() : t, 3, "more");
  for (const t of src.listed) add(t, 3, "follow");
  for (const t of src.memory) add(t, 1.5, "memory");
  for (const t of src.projects ?? []) add(t, 0.8, "memory");
  for (const t of src.chats) add(t, 0.6, "chats");
  return [...out.values()];
}

/** Topics the user asked for less of, with their headline words. */
export function avoided(fb: BriefingFeedback): { topic: string; terms: string[] }[] {
  return Object.keys(fb.less).map((t) => ({ topic: t, terms: termsFor(t) }));
}

export function whyText(i: Interest): string {
  switch (i.why) {
    case "follow":
      return `because you follow ${i.label}`;
    case "more":
      return `because you asked for more ${i.label}`;
    case "memory":
      return `because you're into ${i.label}`;
    case "chats":
      return `because ${i.label} keeps coming up in your chats`;
  }
}
