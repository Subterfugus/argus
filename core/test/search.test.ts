import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { ChatEngine, type ChatDeps } from "../src/chat.ts";
import { Db } from "../src/db.ts";
import { makeSnippet, queryTerms, searchConversations } from "../src/search.ts";
import { tempDir } from "./tmp-dirs.ts";

function stub<T = never>(o: object): T {
  return new Proxy(o, { get: (t, k) => (k in t ? (t as Record<PropertyKey, unknown>)[k] : () => undefined) }) as T;
}

function engine(db = new Db(":memory:")) {
  let n = 0;
  const provider = stub({
    id: "claude",
    runTurn: async (_i: unknown, h: { onDelta(d: string): void }) => {
      const text = `reply ${++n}`;
      h.onDelta(text);
      return { text };
    },
  });
  const d = stub<ChatDeps>({
    db,
    log: stub({}),
    hub: stub({ emit: () => {} }),
    settings: stub({ get: () => ({ provider: "claude", autonomy: "confirm-risky", voice: { speakReplies: false }, persona: { name: "Argus", preset: "butler", userName: "", honorific: "" } }) as never }),
    providers: { claude: provider } as never,
    defaultModel: () => "claude-opus-5-5",
    voice: () => null,
    devices: () => [],
    memory: stub({ pinned: () => [], search: async () => [] }),
    extractor: stub({}),
    registry: stub({ specs: () => [] }),
    fastComplete: async () => "Title",
  });
  return { chat: new ChatEngine(d), db };
}

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 20);

/** Seed a chat directly: [role, text, source?] rows, updated `ageDays` ago. */
function seed(db: Db, id: string, title: string, ageDays: number, msgs: [string, string, string?][], toolCalls?: string): void {
  const at = NOW - ageDays * DAY;
  db.run("INSERT INTO conversations(id, title, provider, model, created_at, updated_at) VALUES(?, ?, 'claude', 'm', ?, ?)", id, title, at, at);
  msgs.forEach(([role, text, source], i) =>
    db.run(
      "INSERT INTO messages(id, conversation_id, role, text, created_at, source, tool_calls_json) VALUES(?, ?, ?, ?, ?, ?, ?)",
      `${id}_m${i}`,
      id,
      role,
      text,
      at + i,
      source ?? null,
      i === 1 ? (toolCalls ?? null) : null,
    ),
  );
}

const ids = (rows: { conversationId: string }[]) => rows.map((r) => r.conversationId);

test("search: every word must match, last word as a prefix, accents and case ignored", () => {
  const db = new Db(":memory:");
  seed(db, "a", "Groceries", 1, [["user", "Add oat milk to the shopping list"], ["assistant", "Added oat milk."]]);
  seed(db, "b", "Café plans", 2, [["user", "Book a table at the café near work"], ["assistant", "Done, 7 pm."]]);
  assert.deepEqual(ids(searchConversations(db, "oat milk", { now: NOW })), ["a"]);
  assert.deepEqual(ids(searchConversations(db, "shop", { now: NOW })), ["a"], "prefix");
  assert.deepEqual(ids(searchConversations(db, "CAFE", { now: NOW })), ["b"], "accent and case folded");
  assert.deepEqual(ids(searchConversations(db, "oat café", { now: NOW })), [], "all words must be in one message or the title");
  assert.deepEqual(searchConversations(db, "  ¿? ", { now: NOW }), [], "no words, no results");
  assert.deepEqual(ids(searchConversations(db, 'milk" OR "x', { now: NOW })), [], "query syntax can't be injected");
  assert.deepEqual(queryTerms('Don\'t "stop" Ünder'), ["don", "t", "stop", "under"]);
  db.close();
});

test("search: ranking favours relevance, then recency; title matches count; best message is returned", () => {
  const db = new Db(":memory:");
  // Unrelated chats, so word statistics look like a real history.
  for (let i = 0; i < 40; i++) seed(db, `f${i}`, `Errand ${i}`, i, [["user", `what is the weather like on day ${i}`], ["assistant", "Mild and dry, sir."]]);
  // Same relevance, different age: the newer one first.
  seed(db, "old", "Chat", 200, [["user", "the dentist appointment is on friday"]]);
  seed(db, "new", "Chat", 1, [["user", "the dentist appointment is on monday"]]);
  // A very focused old message beats a passing mention in a recent long one.
  seed(db, "focus", "Chat", 60, [["user", "telescope"], ["assistant", "telescope telescope: which telescope?"]]);
  seed(db, "passing", "Chat", 0, [
    ["user", "Plan the weekend. " + "We could hike, cook, read, clean the flat, call mum, fix the bike, water the plants. ".repeat(12) + "maybe the telescope too"],
  ]);
  // Title-only match still shows (no message, no snippet).
  seed(db, "titled", "Telescope shopping", 400, [["user", "which one should I buy"]]);

  const d = searchConversations(db, "dentist", { now: NOW });
  assert.deepEqual(ids(d), ["new", "old"]);

  const t = searchConversations(db, "telescope", { now: NOW });
  assert.equal(t[0].conversationId, "focus");
  assert.equal(t[0].messageId, "focus_m1", "the best-matching message");
  assert.equal(t[0].role, "assistant");
  assert.equal(t[0].matches, 2);
  const titled = t.find((r) => r.conversationId === "titled")!;
  assert.equal(titled.titleMatch, true);
  assert.equal(titled.messageId, undefined);
  assert.equal(titled.snippet, undefined);
  assert.ok(ids(t).indexOf("focus") < ids(t).indexOf("passing"));

  // Paging through results.
  const p1 = searchConversations(db, "telescope", { now: NOW, limit: 2 });
  const p2 = searchConversations(db, "telescope", { now: NOW, limit: 2, offset: 2 });
  assert.deepEqual([...ids(p1), ...ids(p2)], ids(t));
  assert.equal(searchConversations(db, "telescope", { now: NOW, limit: "x" as never }).length, 3, "bad limit falls back");
  db.close();
});

test("search: only what the user saw is indexed (no tool payloads, no system prompts, no placeholder titles)", () => {
  const db = new Db(":memory:");
  seed(db, "s", "New conversation", 1, [["user", "Run the morning routine zebra", "system"], ["assistant", "Here's your morning."]], JSON.stringify([{ name: "web_search", args: { q: "flamingo" }, result: "flamingo facts" }]));
  assert.deepEqual(searchConversations(db, "zebra", { now: NOW }), [], "system-originated prompt");
  assert.deepEqual(searchConversations(db, "flamingo", { now: NOW }), [], "tool call payload");
  assert.deepEqual(searchConversations(db, "new conversation", { now: NOW }), [], "placeholder title");
  assert.deepEqual(ids(searchConversations(db, "morning", { now: NOW })), ["s"]);
  db.close();
});

test("search: snippets cut around the match with offsets into the snippet text", () => {
  const long = "Intro. ".repeat(40) + "The **quarterly** report is due on Friday, said Ana. " + "Filler words here. ".repeat(40);
  const s = makeSnippet(long, queryTerms("quarterly friday"), 120);
  assert.ok(s.text.startsWith("…") && s.text.endsWith("…"));
  assert.ok(s.text.length <= 122);
  assert.ok(!s.text.includes("**"), "markdown removed");
  assert.deepEqual(
    s.ranges.map(([a, b]) => s.text.slice(a, b)),
    ["quarterly", "Friday"],
  );
  const short = makeSnippet("# Heading\n\nSee  [the docs](https://x.y) for `rémi`", queryTerms("remi docs"));
  assert.equal(short.text, "Heading See the docs for rémi");
  assert.deepEqual(short.ranges.map(([a, b]) => short.text.slice(a, b)), ["docs", "rémi"]);
  // Match at the very start: no leading ellipsis.
  const start = makeSnippet("alpha " + "beta ".repeat(100), ["alpha"], 50);
  assert.ok(!start.text.startsWith("…") && start.text.endsWith("…"));
  assert.deepEqual(start.ranges, [[0, 5]]);
});

test("search: the index follows sends, edits, renames, retries and deletes", async () => {
  const e = engine();
  const r = e.chat.send({ text: "remind me about the gondola tickets" }, null);
  await e.chat.turnDone(r.conversationId);
  let hits = e.chat.search("gondola");
  assert.equal(hits.length, 1);
  assert.equal(hits[0].conversation.id, r.conversationId);
  assert.equal(hits[0].messageId, r.userMessageId);
  assert.deepEqual(hits[0].snippet, { text: "remind me about the gondola tickets", ranges: [[20, 27]] });
  assert.equal(hits[0].conversation.messageCount, 2);
  assert.equal(e.chat.search("reply").length, 1, "assistant replies are indexed");

  // Auto-title ran ("Title"): titles are searchable.
  assert.equal(e.chat.search("title")[0]?.titleMatch, true);
  e.chat.rename(r.conversationId, "Venice trip");
  assert.equal(e.chat.search("title").length, 0);
  assert.equal(e.chat.search("venice")[0]?.titleMatch, true);

  e.chat.edit({ conversationId: r.conversationId, messageId: r.userMessageId, text: "remind me about the ferry tickets" }, null);
  await e.chat.turnDone(r.conversationId);
  assert.equal(e.chat.search("gondola").length, 0, "edited text leaves the index");
  hits = e.chat.search("ferry");
  assert.equal(hits[0]?.messageId, r.userMessageId);
  assert.equal(e.chat.search("reply 1").length, 0, "removed reply leaves the index");

  e.chat.delete(r.conversationId);
  assert.equal(e.chat.search("ferry").length, 0, "a chat in the trash isn't found");
  assert.equal(e.chat.search("venice").length, 0);
  e.chat.purgeTrash(Number.MAX_SAFE_INTEGER);
  assert.equal(e.db.get<{ n: number }>("SELECT count(*) AS n FROM msg_fts WHERE msg_fts MATCH 'ferry'")!.n, 0);
  e.db.close();
});

test("search: one-time backfill indexes chats from before the migration", () => {
  const dir = tempDir("jarvis-search-");
  const file = path.join(dir, "j.db");
  try {
    // A database as an older core left it: no search tables, schema v5.
    let db = new Db(file);
    db.sql.exec(
      `DROP TRIGGER msg_fts_ai; DROP TRIGGER msg_fts_ad; DROP TRIGGER msg_fts_au; DROP TRIGGER conv_fts_ai; DROP TRIGGER conv_fts_ad; DROP TRIGGER conv_fts_au; DROP TABLE msg_fts; DROP TABLE conv_fts;`,
    );
    db.setMeta("schema_version", "5");
    seed(db, "a", "Budget review", 3, [["user", "how much did I spend on groceries"], ["assistant", "About 240 this month."]]);
    seed(db, "b", "New conversation", 5, [["user", "set a timer for pasta", "system"]]);
    db.close();

    db = new Db(file);
    assert.ok(Number(db.getMeta("schema_version")) >= 6, "migrated past v6");
    assert.deepEqual(ids(searchConversations(db, "groceries", { now: NOW })), ["a"]);
    assert.deepEqual(ids(searchConversations(db, "budget", { now: NOW })), ["a"]);
    assert.deepEqual(searchConversations(db, "pasta", { now: NOW }), []);
    // Triggers are live after the backfill.
    seed(db, "c", "Later", 0, [["user", "groceries again"]]);
    assert.deepEqual(ids(searchConversations(db, "groceries", { now: NOW })), ["c", "a"]);
    db.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("conversations.list pages past the first page with `before`", () => {
  const e = engine();
  for (let i = 0; i < 250; i++) seed(e.db, `c${String(i).padStart(3, "0")}`, `Chat ${i}`, i / 24, [["user", `hello ${i}`]]);
  const seen: string[] = [];
  let before: number | undefined;
  for (;;) {
    const page = e.chat.list(100, before);
    if (!page.length) break;
    seen.push(...page.map((c) => c.id));
    before = page[page.length - 1].updatedAt;
  }
  assert.equal(seen.length, 250);
  assert.equal(new Set(seen).size, 250);
  assert.equal(seen[0], "c000");
  assert.equal(seen[249], "c249");
  e.db.close();
});
