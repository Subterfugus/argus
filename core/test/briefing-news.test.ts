import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { MemoryItem } from "@jarvis/protocol";
import { clusterStories, clearNewsCache, fetchNews, FEEDS, googleNewsSearch, pickFeeds, rankStories, sameStory, titleTokens, type NewsDeps } from "../src/briefing/news.ts";
import { applyFeedback, buildInterests, emptyFeedback, interestsFromChats, interestsFromMemory, normTopic, parseFeedback, searchQueryFor, termsFor } from "../src/briefing/interests.ts";
import { clearBriefingSections, gatherSections, registerBriefingSection } from "../src/briefing/registry.ts";
import { calendarChanges, snapshotOf } from "../src/briefing/overnight.ts";
import { briefingFeedbackTool } from "../src/briefing/tools.ts";
import { defaultSettings } from "../src/settings.ts";

const FIX = path.join(path.dirname(fileURLToPath(import.meta.url)), "fixtures", "briefing");
const fx = (n: string) => fs.readFileSync(path.join(FIX, n), "utf8");
/** The fixtures were recorded on 2026-11-22 around 20:30 UTC. */
const NOW = Date.parse("2026-11-22T21:00:00Z");

/** Recorded feeds by URL; anything else fails like a dead feed. */
function recorded(): NewsDeps & { asked: string[] } {
  const byUrl: Record<string, string> = {
    "https://feeds.bbci.co.uk/news/rss.xml": "bbc-top.xml",
    "https://feeds.bbci.co.uk/news/world/rss.xml": "bbc-world.xml",
    "https://www.theguardian.com/world/rss": "guardian-world.xml",
    "https://www.aljazeera.com/xml/rss/all.xml": "aljazeera.xml",
    "https://rss.dw.com/rdf/rss-en-all": "dw.xml",
    "https://www.theverge.com/rss/ai-artificial-intelligence/index.xml": "verge-ai.xml",
    "https://feeds.bbci.co.uk/sport/rss.xml": "bbc-sport.xml",
    [googleNewsSearch("AI")]: "gnews-ai.xml",
  };
  const asked: string[] = [];
  return {
    asked,
    now: () => NOW,
    fetch: async (url) => {
      asked.push(url);
      const f = byUrl[url];
      if (!f) throw new Error("HTTP 404");
      return fx(f);
    },
  };
}

test("titleTokens / sameStory: one event across outlets is one story; different events aren't", () => {
  const bbc = titleTokens("Explosion on Russian ship at Libya port caused by suspected drone attack, officials say");
  const dw = titleTokens("Libya: Suspected drone attack hits Russian ship in Benghazi");
  const guardian = titleTokens("Russian ship hit in Benghazi by suspected Ukrainian drone attack, say Libyan officials");
  assert.ok(sameStory(dw, guardian));
  assert.ok(sameStory(bbc, dw));
  assert.ok(!sameStory(titleTokens("COP31 fails to reach major climate deal as talks expose deep divisions"), dw));
  assert.ok(!sameStory(titleTokens("Bundesliga"), titleTokens("Bundesliga")), "too short to tell");
});

test("the recorded feeds: the Libya ship story merges four outlets and ranks high as a top story", async () => {
  clearNewsCache();
  const d = recorded();
  const { items } = await fetchNews(d, { interests: [], feedback: emptyFeedback() });
  const libya = clusterStories(items).find((c) => c.items.some((i) => /Russian ship/.test(i.title) && /Libya|Benghazi/.test(i.title)))!;
  const outlets = new Set(libya.items.map((i) => i.source));
  assert.ok(outlets.size >= 3, `merged across outlets: ${[...outlets].join(", ")}`);
  const top = rankStories(items, { interests: [], feedback: emptyFeedback(), n: 6, now: NOW });
  assert.equal(top.length, 6);
  const i = top.findIndex((s) => /Russian ship/.test(s.title));
  assert.ok(i >= 0 && i < 3, "a story four outlets carry is near the top");
  assert.match(top[i]!.why, /top story across \d outlets/);
  assert.ok(top[i]!.sources.length >= 3 && top[i]!.sources.every((s) => /^https:/.test(s.url)));
  assert.equal(new Set(top.map((s) => s.title)).size, top.length, "no story twice");
});

test("interests pull in topic feeds and searches, rank matching stories first and say why", async () => {
  clearNewsCache();
  const d = recorded();
  const interests = buildInterests({ listed: ["AI"], feedback: emptyFeedback(), memory: [], chats: [] });
  const { items } = await fetchNews(d, { interests, feedback: emptyFeedback(), searches: 2 });
  assert.ok(d.asked.includes("https://www.theverge.com/rss/ai-artificial-intelligence/index.xml"), "the AI feed is read");
  assert.ok(d.asked.includes(googleNewsSearch("AI")), "and AI is searched for");
  const top = rankStories(items, { interests, feedback: emptyFeedback(), n: 6, now: NOW });
  const ai = top.filter((s) => s.interest === "AI");
  assert.ok(ai.length >= 1 && ai.length <= 2, "AI stories are in, but don't take over");
  assert.equal(ai[0]!.why, "because you follow AI");
  assert.ok(top.indexOf(ai[0]!) <= 2);
  // "AI" never matches inside a word.
  assert.equal(rankStories([{ title: "How much more air can come out of the market rally today", url: "https://example.com/a", source: "X", topic: "world", published: NOW - 3600_000 }], { interests, feedback: emptyFeedback(), n: 3, now: NOW })[0]!.interest, undefined);
});

test("feedback: less sport drops sport stories and the sport feed; more about AI adds AI", async () => {
  clearNewsCache();
  let fb = applyFeedback(emptyFeedback(), { less: ["sport news"], more: ["more about AI"] }, NOW);
  assert.deepEqual(Object.keys(fb.less), ["sport"]);
  assert.deepEqual(Object.keys(fb.more), ["ai"]);
  const interests = buildInterests({ listed: [], feedback: fb, memory: [], chats: [] });
  assert.equal(interests[0]!.why, "more");
  const feeds = pickFeeds(interests, fb);
  assert.ok(!feeds.some((f) => f.topic === "sport"));
  assert.ok(feeds.some((f) => f.topic === "ai"));
  // Sport stories that reach the world feeds (Al Jazeera carries the Liverpool match) are dropped too.
  const d = recorded();
  const { items } = await fetchNews(d, { interests, feedback: fb });
  const top = rankStories(items, { interests, feedback: fb, n: 10, now: NOW });
  assert.ok(!top.some((s) => /Liverpool|Man(chester)? Utd|United/.test(s.title)), top.map((s) => s.title).join(" | "));
  assert.match(top.find((s) => s.interest)!.why, /because you asked for more AI/);
  // Changing your mind: more sport clears the "less".
  fb = applyFeedback(fb, { more: ["sport"] }, NOW + 1);
  assert.equal(fb.less.sport, undefined);
  assert.ok(fb.more.sport);
  assert.deepEqual(parseFeedback(JSON.stringify(fb)), fb);
  assert.deepEqual(parseFeedback("nonsense"), emptyFeedback());
});

test("normTopic", () => {
  assert.equal(normTopic("sports news"), "sport");
  assert.equal(normTopic("about the AI stuff"), "ai");
  assert.equal(normTopic("Formula 1"), "formula 1");
  // "Space" is also an everyday word (seen live: "a trans community space", "gets into space for a 26-yard gain").
  assert.ok(!termsFor("Space").includes("space") && termsFor("Space").includes("nasa"));
  assert.equal(searchQueryFor("Space"), "nasa OR spacex OR rocket OR moon");
  assert.equal(searchQueryFor("Formula 1"), "Formula 1");
  assert.ok(termsFor("sport").includes("sport"));
});

test("interests from memory: likes and follows, not food or habits; chats need three mentions", () => {
  const mem = (text: string, kind: MemoryItem["kind"] = "preference"): MemoryItem => ({ id: text, text, kind, createdAt: 0, source: "auto" });
  const got = interestsFromMemory([
    mem("Likes Formula 1 and astronomy"),
    mem("Is a big fan of Arsenal."),
    mem("Loves coffee"),
    mem("Prefers metric units"),
    mem("Follows AI news closely"),
    mem("Alex likes hiking", "person"),
    mem("Is building a home server", "project"),
  ]);
  assert.ok(got.includes("Formula 1") && got.includes("Astronomy") && got.includes("Arsenal") && got.includes("Home server"));
  assert.ok(!got.some((g) => /coffee|metric|hiking/i.test(g)));
  assert.deepEqual(interestsFromChats(["Rust borrow checker", "rust lifetimes", "Rust async", "weather today", "pasta"]), ["rust"]);
  // Seen live: three chat titles ending in "failed" made "failed" an interest, and a story about talks that failed "relevant".
  assert.deepEqual(interestsFromChats(["Ledger Search Failed", "File Search Failed", "Macro setup failed due to refusal"]), []);
});

test("the registry: parallel, bounded, cleaned, ordered by priority; failures and empties left out", async () => {
  clearBriefingSections();
  registerBriefingSection({ id: "mail", title: "Mail", gather: async () => ({ id: "mail", title: "Mail", lines: ["2 unread from your bank.", "", 5 as never], priority: 60 }) });
  registerBriefingSection({ id: "slow", title: "Slow", gather: () => new Promise((r) => setTimeout(() => r({ id: "slow", title: "Slow", lines: ["late"], priority: 99 }), 500)) });
  registerBriefingSection({ id: "boom", title: "Boom", gather: async () => Promise.reject(new Error("down")) });
  registerBriefingSection({ id: "empty", title: "Empty", gather: async () => ({ id: "empty", title: "Empty", lines: [], priority: 50 }) });
  registerBriefingSection({ id: "money", title: "Money", gather: async () => ({ id: "money", title: "Money", lines: ["Rent is due Friday."], priority: 900 }) });
  const off = registerBriefingSection({ id: "gone", title: "Gone", gather: async () => ({ id: "gone", title: "Gone", lines: ["x"], priority: 1 }) });
  off();
  const errors: string[] = [];
  const out = await gatherSections(undefined, { timeoutMs: 100, onError: (id) => errors.push(id) });
  assert.deepEqual(out.map((s) => [s.id, s.priority]), [["money", 100], ["mail", 60]]);
  assert.deepEqual(out[1]!.lines, ["2 unread from your bank."]);
  assert.deepEqual(errors, ["boom"]);
  clearBriefingSections();
});

test("overnight: new, moved and removed events since the last briefing", () => {
  const t0 = NOW - 12 * 3600_000;
  const ev = (id: string, title: string, start: number) => ({ id, feedId: "f", title, start, end: start + 3600_000 });
  const prev = snapshotOf(t0, [ev("a", "Dentist", NOW + 5 * 3600_000), ev("b", "Gym", NOW + 26 * 3600_000), ev("c", "Lunch", NOW + 30 * 3600_000), ev("old", "Past", NOW - 3600_000)]);
  const ch = calendarChanges(prev, NOW, [ev("a", "Dentist", NOW + 5 * 3600_000), ev("b", "Gym", NOW + 28 * 3600_000), ev("d", "Call with the landlord", NOW + 8 * 3600_000), ev("far", "Far away", NOW + 9 * 86400_000)]);
  assert.deepEqual(ch.added.map((e) => e.title), ["Call with the landlord"]);
  assert.deepEqual(ch.moved.map((m) => [m.e.title, m.from]), [["Gym", NOW + 26 * 3600_000]]);
  assert.deepEqual(ch.removed.map((r) => r.title), ["Lunch"]);
});

test("briefing_feedback: remembers more/less, edits the followed list, and refuses a routine", async () => {
  let fb = emptyFeedback();
  let s = { ...defaultSettings(), briefing: { auto: false, interests: ["Space"] } };
  const tool = briefingFeedbackTool({ feedback: (ch) => (fb = applyFeedback(fb, ch, NOW)), settings: () => s, patchInterests: (interests) => (s = { ...s, briefing: { ...s.briefing, interests } }) });
  const ctx = { source: "desktop-voice" } as never;
  const r = (await tool.run({ less: ["sport"], more: ["AI"], follow: ["Formula 1"], unfollow: ["space"] }, ctx)) as { text: string };
  assert.match(r.text, /more AI; less sport; following Formula 1; no longer following space/);
  assert.ok(fb.less.sport && fb.more.ai);
  assert.deepEqual(s.briefing.interests, ["Formula 1"]);
  await assert.rejects(tool.run({ less: ["news"] }, { source: "system" } as never), /Only the user/);
});

test("the feed list: every outlet's URL is https and unique", () => {
  assert.equal(new Set(FEEDS.map((f) => f.url)).size, FEEDS.length);
  assert.ok(FEEDS.every((f) => f.url.startsWith("https://")));
});
