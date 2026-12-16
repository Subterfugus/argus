/**
 * Tutor and quiz (src/learning): SM-2 scheduling, decks in the database, a timed study session that adapts,
 * the study tool's start-without-a-deck guidance, and the briefing hook for due cards.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Db } from "../src/db.ts";
import { DAY_MS, DeckStore, deckKey, sm2 } from "../src/learning/decks.ts";
import { StudySessions, studyTool } from "../src/learning/tool.ts";
import { briefingSection, dueReminder, setStudyStore } from "../src/learning/briefing.ts";
import { createLogger } from "../src/util/log.ts";
import { ToolError, type ToolContext } from "../src/tools/types.ts";

const CARDS = [
  { front: "What is 'to eat' in Spanish?", back: "comer" },
  { front: "What is 'to drink' in Spanish?", back: "beber" },
  { front: "What is 'to live' in Spanish?", back: "vivir" },
  { front: "What is 'to speak' in Spanish?", back: "hablar" },
  { front: "What is 'to write' in Spanish?", back: "escribir" },
];

test("SM-2: right answers go 1 day, 6 days, then × ease; a miss starts over and lowers the ease", () => {
  let s = { ef: 2.5, intervalDays: 0, reps: 0, lapses: 0 };
  const a = sm2(s, 4);
  assert.equal(a.intervalDays, 1);
  assert.equal(a.ef, 2.5);
  const b = sm2(a, 5);
  assert.equal(b.intervalDays, 6);
  assert.ok(Math.abs(b.ef - 2.6) < 1e-9);
  const c = sm2(b, 3);
  assert.equal(c.intervalDays, Math.round(6 * c.ef * 10) / 10);
  assert.ok(c.ef < b.ef);
  const miss = sm2(c, 1);
  assert.equal(miss.reps, 0);
  assert.equal(miss.lapses, 1);
  assert.equal(miss.dueInMs, 10 * 60_000);
  assert.ok(miss.ef < c.ef);
  s = { ef: 1.3, intervalDays: 1, reps: 1, lapses: 0 };
  assert.equal(sm2(s, 0).ef, 1.3, "never below 1.3");
});

test("decks: made from cards, found by a loose name, no duplicate cards, new cards in order, reviews schedule them", () => {
  let now = Date.UTC(2026, 10, 22, 9);
  const db = new Db(":memory:");
  const store = new DeckStore(db, () => now);
  const r = store.addCards("Spanish verbs", "topic", [...CARDS, { front: "", back: "x" }]);
  assert.equal(r.created, true);
  assert.equal(r.added, 5);
  assert.equal(store.addCards("spanish verbs deck", "chat", CARDS.slice(0, 2).concat({ front: "What is 'to run'?", back: "correr" })).added, 1);
  assert.equal(store.find("Spanish verbs flashcards")?.id, r.deck.id);
  assert.equal(deckKey("The Spanish Verbs deck"), "the spanish verbs");
  assert.equal(store.decks()[0].cards, 6);
  assert.equal(store.decks()[0].due, 6, "new cards are due");
  const first = store.next(r.deck.id)!;
  assert.equal(first.back, "comer");
  assert.equal(first.isNew, true);
  const after = store.review(first.id, 5);
  assert.equal(after.dueAt, now + DAY_MS);
  assert.equal(store.next(r.deck.id)!.back, "beber");
  assert.equal(store.decks()[0].due, 5);
  now += DAY_MS + 1;
  assert.equal(store.next(r.deck.id)!.back, "comer", "a review that's due comes before new cards");
  assert.equal(store.dueSummary().total, 6);
  assert.equal(store.deleteDeck(r.deck.id), true);
  assert.equal(store.decks().length, 0);
  assert.equal(db.get<{ n: number }>("SELECT count(*) AS n FROM study_cards")!.n, 0, "cards go with their deck");
  db.close();
});

function ctx(conversationId = "c1", voice = false): ToolContext {
  return { conversationId, callId: "x", signal: new AbortController().signal, log: createLogger("test"), dataDir: "", settings: () => ({}) as never, voice, services: null };
}
const text = (o: unknown) => (typeof o === "string" ? o : (o as { text: string }).text);

test("study tool: asks to make a deck first, then a timed quiz that explains, adapts, re-asks misses and ends on time", async () => {
  let now = Date.UTC(2026, 10, 22, 18);
  const db = new Db(":memory:");
  const store = new DeckStore(db, () => now);
  const sessions = new StudySessions(store, () => now);
  const tool = studyTool(store, sessions);
  assert.equal(tool.risk, "safe");
  await assert.rejects(() => tool.run({ action: "start", deck: "Spanish verbs", minutes: 10 }, ctx()), (e: Error) => e instanceof ToolError && /8–20 cards/.test(e.message));

  let out = text(await tool.run({ action: "start", deck: "Spanish verbs", minutes: 10, cards: CARDS, source: "topic" }, ctx()));
  assert.match(out, /^Made the deck "Spanish verbs" with 5 cards\./);
  assert.match(out, /Card 1 of "Spanish verbs" \(5 due, 10 min left\)/);
  assert.match(out, /Ask: What is 'to eat' in Spanish\?/);
  assert.match(out, /Answer \(don't say it until they've tried\): comer/);
  assert.match(out, /first explain the idea/);
  const id1 = out.match(/card_id=(\S+)/)![1];

  out = text(await tool.run({ action: "answer", card_id: id1, grade: 1 }, ctx()));
  assert.match(out, /^Not right \(grade 1\)\. This card comes back in a few minutes\. Session: 0 right, 1 wrong\./);
  out = text(await tool.run({ action: "answer", grade: 0 }, ctx()));
  assert.match(out, /Session: 0 right, 2 wrong/);
  assert.match(out, /missed two in a row: before asking, explain/);
  // Two more, then the first miss comes back.
  out = text(await tool.run({ action: "answer", grade: 4 }, ctx()));
  out = text(await tool.run({ action: "answer", grade: 4 }, ctx()));
  assert.match(out, /Ask: What is 'to eat' in Spanish\?/, "the first missed card is asked again after three others");

  // Voice turns: no ids read out.
  assert.match(text(await tool.run({ action: "answer", grade: 5 }, ctx("c1", true))), /Voice: ask it naturally/);

  now += 11 * 60_000;
  out = text(await tool.run({ action: "answer", grade: 4 }, ctx()));
  assert.match(out, /Time's up\. Session over: 6 answered in 11 min, 4 right\./);
  await assert.rejects(() => tool.run({ action: "answer", grade: 4 }, ctx()), /card_id/);

  // Another chat lists decks; "let's study" with no deck picks the one with the most due cards.
  assert.match(text(await tool.run({ action: "decks" }, ctx("c2"))), /- Spanish verbs: 5 cards, \d+ due/);
  assert.match(text(await tool.run({ action: "start" }, ctx("c2"))), /Card 1 of "Spanish verbs"/);
  assert.match(text(await tool.run({ action: "stop" }, ctx("c2"))), /^Stopped\. Session over/);

  // "Delete that deck": asked first (risky), by its loose name; a session on it ends with it.
  assert.equal((await tool.check!({ action: "delete", deck: "spanish verbs" }, ctx()))?.risk, "risky");
  assert.equal(await tool.check!({ action: "decks" }, ctx()), undefined);
  await tool.run({ action: "start", deck: "Spanish verbs" }, ctx("c3"));
  await assert.rejects(() => tool.run({ action: "delete", deck: "French" }, ctx()), /No deck called "French"\. Decks: Spanish verbs\./);
  assert.match(text(await tool.run({ action: "delete", deck: "spanish verbs" }, ctx())), /^Deleted the deck "Spanish verbs" \(5 cards\)\./);
  assert.equal(store.decks().length, 0);
  assert.equal(db.get<{ n: number }>("SELECT COUNT(*) AS n FROM study_cards")!.n, 0, "its cards go with it");
  assert.equal(sessions.get("c3"), undefined);
  db.close();
});

test("briefing hook: null with nothing due, a low-priority section listing decks when cards are due; one evening reminder", async () => {
  setStudyStore(null);
  assert.equal(await briefingSection(), null);
  let now = new Date(2026, 10, 22, 8).getTime();
  const db = new Db(":memory:");
  const store = new DeckStore(db, () => now);
  setStudyStore(store);
  assert.equal(await briefingSection(), null);
  store.addCards("Spanish verbs", "topic", CARDS);
  store.addCards("Chemistry", "file: C:\\Users\\sam\\Documents\\chem.md", CARDS.slice(0, 2));
  const sec = await briefingSection();
  assert.deepEqual(sec, { id: "study", title: "Study: 7 cards due", lines: ["Spanish verbs: 5 cards due", "Chemistry: 2 cards due"], priority: 20 });

  assert.equal(dueReminder(store, new Date(2026, 10, 22, 16, 59), undefined), null, "not before 17:00");
  const r = dueReminder(store, new Date(2026, 10, 22, 18), undefined)!;
  assert.equal(r.title, "7 study cards due");
  assert.equal(dueReminder(store, new Date(2026, 10, 22, 19), r.day), null, "once a day");
  now = new Date(2026, 10, 23, 12).getTime();
  store.review(store.next(store.find("Chemistry")!.id)!.id, 4);
  assert.equal(dueReminder(store, new Date(2026, 10, 23, 18), r.day), null, "already studied today");
  assert.equal(dueReminder(store, new Date(2026, 10, 23, 18), r.day, 100), null, "too few due");
  setStudyStore(null);
  db.close();
});
