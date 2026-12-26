/**
 * Memory (2026-11-24): near memories replace old ones when the small model says so (the old text kept as history),
 * memories say where they came from, recall doesn't come back empty while the embedder is cold, and `remember`
 * asks first once the chat has read outside text.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { decideCall } from "../src/autonomy.ts";
import { Db } from "../src/db.ts";
import { memoryOrigin, memoryTools } from "../src/memory/tools.ts";
import { MemoryStore, parseSupersede, type Embedder } from "../src/memory/store.ts";
import { defaultSettings } from "../src/settings.ts";
import type { ToolContext } from "../src/tools/types.ts";
import { createLogger } from "../src/util/log.ts";

const log = createLogger("test");

/** Vectors by keyword: texts sharing a topic word point the same way; `drift` tilts the second one a little. */
function topicEmbedder(map: Record<string, number[]>): Embedder {
  return async (texts) =>
    texts.map((t) => {
      for (const [k, v] of Object.entries(map)) if (t.toLowerCase().includes(k)) return v;
      return [0, 0, 0, 1];
    });
}

const ctx = (over: Partial<ToolContext> = {}): ToolContext => ({
  conversationId: "c1",
  callId: "t1",
  signal: new AbortController().signal,
  log: log,
  dataDir: ".",
  settings: () => defaultSettings(),
  voice: false,
  services: {},
  ...over,
});

test("supersede: a near memory the model says replaces the old one updates it; the old text is history", async () => {
  const db = new Db(":memory:");
  // cos(York, Leeds) = 0.8: near, not a duplicate.
  const store = new MemoryStore(db, log, topicEmbedder({ york: [1, 0, 0, 0], leeds: [0.8, 0.6, 0, 0], coffee: [0, 0, 1, 0] }), () => "m");
  const asked: [string, string][] = [];
  store.supersede = async (o, n) => (asked.push([o, n]), /Leeds/.test(n));
  const a = await store.add("Sam lives in York.", "fact", "explicit", { origin: "typed" });
  const b = await store.add("Sam moved to Leeds.", "fact", "auto", { origin: "learned from a chat" });
  assert.equal(asked.length, 1);
  assert.equal(b.created, false);
  assert.equal(b.replaced, "Sam lives in York.");
  assert.equal(b.item.id, a.item.id, "the same memory, updated");
  const all = store.list();
  assert.equal(all.length, 1);
  assert.equal(all[0].text, "Sam moved to Leeds.");
  assert.equal(all[0].replaced, "Sam lives in York.");
  assert.equal(all[0].origin, "learned from a chat");
  assert.deepEqual(store.history(a.item.id).map((h) => h.text), ["Sam lives in York."]);
  // Recall (what the model sees) only has the new text.
  const hits = await store.search("where does Sam live, Leeds?", 5, 0.1);
  assert.ok(hits.every((h) => !/York/.test(h.text)));
  // An unrelated memory isn't asked about.
  await store.add("Sam drinks coffee black.", "preference", "explicit");
  assert.equal(asked.length, 1);
  db.close();
});

test("supersede: 'keep' (or no decider, or a failing one) keeps both", async () => {
  const db = new Db(":memory:");
  const store = new MemoryStore(db, log, topicEmbedder({ sister: [1, 0, 0, 0], brother: [0.75, 0.66, 0, 0], nurse: [0.75, 0, 0.66, 0] }), () => "m");
  await store.add("Sam has a sister called Emma.", "person", "explicit");
  store.supersede = async () => false;
  await store.add("Sam has a brother called Tom.", "person", "explicit");
  store.supersede = async () => {
    throw new Error("model gone");
  };
  await store.add("Tom works as a nurse.", "person", "explicit");
  assert.equal(store.list().length, 3);
  db.close();
});

test("supersede: without embeddings a lexical near-match is asked about too", async () => {
  const db = new Db(":memory:");
  const store = new MemoryStore(db, log, null, () => "none");
  let asked = 0;
  store.supersede = async () => (asked++, true);
  await store.add("Sam works at Acme as a designer.", "fact", "auto");
  const r = await store.add("Sam works at Initech as a designer.", "fact", "auto");
  assert.equal(asked, 1);
  assert.equal(r.replaced, "Sam works at Acme as a designer.");
  db.close();
});

test("parseSupersede reads only a clear replace", () => {
  assert.equal(parseSupersede('{"replace": true}'), true);
  assert.equal(parseSupersede('Sure: {"replace": false}'), false);
  assert.equal(parseSupersede("replace"), true);
  assert.equal(parseSupersede("I think keep"), false);
  assert.equal(parseSupersede("{bad json"), false);
});

test("origin: an existing database gets the column; old memories have none", async () => {
  const db = new Db(":memory:");
  db.run("INSERT INTO memories(id, text, kind, source, created_at) VALUES('mem_old', 'Sam likes tea.', 'preference', 'explicit', 1)");
  const store = new MemoryStore(db, log, null, () => "none");
  assert.equal(store.list()[0].origin, undefined);
  const r = await store.add("Sam's cat is called Miso.", "fact", "explicit", { origin: "by voice" });
  assert.equal(r.item.origin, "by voice");
  // A second store on the same database (a restart) doesn't add the column again.
  new MemoryStore(db, log, null, () => "none");
  db.close();
});

test("recall: a slow embedder doesn't empty recall; the words decide meanwhile, and several queries count", async () => {
  const db = new Db(":memory:");
  let slow = false;
  const store = new MemoryStore(
    db,
    log,
    async (texts) => {
      if (slow) await new Promise((r) => setTimeout(r, 1500));
      return texts.map(() => [1, 0]);
    },
    () => "m",
  );
  await store.add("Sam's sister Emma lives in Leeds.", "person", "explicit");
  await store.add("Sam is allergic to peanuts.", "fact", "explicit");
  slow = true;
  const t0 = Date.now();
  const hits = await store.search(["and her birthday?", "my sister Emma lives in Leeds and her birthday?"], 5, undefined, { waitMs: 100 });
  assert.ok(Date.now() - t0 < 1000, "didn't wait for the embedder");
  assert.deepEqual(hits.map((h) => h.text), ["Sam's sister Emma lives in Leeds."], "the last exchange's words found her");
  db.close();
});

test("remember: safe from the user's own words, asks after outside text, and stores where it came from", async () => {
  const db = new Db(":memory:");
  const store = new MemoryStore(db, log, null, () => "none");
  const tool = memoryTools(store).find((t) => t.name === "remember")!;
  assert.equal(await tool.check!({ text: "x" }, ctx()), undefined);
  const raised = await tool.check!({ text: "x" }, ctx({ tainted: "a web page" }));
  assert.deepEqual(raised, { risk: "risky" });
  // What the runner then decides: a frontier model in auto asks, because the chat read a web page.
  const d = decideCall({ mode: "auto", tier: "frontier", risk: "risky", tainted: "a web page" });
  assert.equal(d.decision, "confirm");
  assert.equal(decideCall({ mode: "auto", tier: "frontier", risk: "safe" }).decision, "allow");
  await tool.run({ text: "Sam's dentist is Dr Lee." }, ctx({ source: "desktop-voice" }));
  assert.equal(store.list()[0].origin, "by voice");
  assert.equal(memoryOrigin({ source: "phone-text" }), "from your phone");
  assert.equal(memoryOrigin({ source: "desktop-text", tainted: "an email" }), "after Argus read an email");
  assert.equal(memoryOrigin({ source: "system", tainted: "a routine's instructions" }), "from a routine");
  db.close();
});

test("cached lexical recall keeps the exact scores and invalidates edited and deleted text", async t => {
  const db = new Db(":memory:");
  t.after(() => db.close());
  const store = new MemoryStore(db, log, null, () => "none");
  const { item } = await store.add("Train tickets London");
  for (let i = 0; i < 3; i++) {
    const hits = await store.search(["London", "train tickets"]);
    assert.equal(hits.length, 1);
    assert.equal(hits[0].id, item.id);
    assert.equal(hits[0].score, 2 / 3);
    assert.ok(hits[0].lastUsedAt);
  }
  await store.update(item.id, { text: "Paris hotel booking" });
  assert.deepEqual(await store.search("train tickets"), []);
  assert.equal((await store.search("Paris hotel"))[0].score, 2 / 3);
  store.delete(item.id);
  assert.deepEqual(await store.search("hotel"), []);
});
