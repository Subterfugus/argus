import { test } from "node:test";
import assert from "node:assert/strict";
import { Db } from "../src/db.ts";
import { cosine, findDuplicate, jaccard, MemoryStore, normalizeMemoryText } from "../src/memory/store.ts";
import { createLogger } from "../src/util/log.ts";
import { buildContext, buildSystemPrompt } from "../src/persona.ts";
import { defaultSettings, sanitizeSettings } from "../src/settings.ts";
import { buildLocalMessages, looksActionable } from "../src/providers/ollama.ts";

test("similarity helpers", () => {
  assert.equal(Math.round(cosine([1, 0], [1, 0]) * 100), 100);
  assert.equal(cosine([1, 0], [0, 1]), 0);
  assert.ok(jaccard("Casey prefers metric units", "casey prefers metric units.") > 0.99);
  assert.ok(jaccard("Casey likes tea", "The weather in Paris") < 0.1);
  assert.equal(normalizeMemoryText("remember that my sister is Emma"), "My sister is Emma.");
});

test("findDuplicate: embeddings when present, lexical otherwise", () => {
  const e = (x: number[]) => Float32Array.from(x);
  const existing = [
    { id: "a", text: "Casey prefers metric units.", embedding: e([1, 0, 0]) },
    { id: "b", text: "Casey's sister is Emma.", embedding: e([0, 1, 0]) },
  ];
  assert.equal(findDuplicate("Casey uses metric units", e([0.98, 0.05, 0]), existing)?.id, "a");
  assert.equal(findDuplicate("Casey has a dog named Rex", e([0, 0, 1]), existing), null);
  assert.equal(findDuplicate("casey's sister is emma", null, existing)?.id, "b", "exact text match without embeddings");
  assert.equal(findDuplicate("Casey prefers the metric units", null, existing)?.id, "a", "lexical near-duplicate");
});

test("MemoryStore: dedupe, merge, recall, delete (fake embedder)", async () => {
  const db = new Db(":memory:");
  // Bag-of-words embedder over a tiny vocabulary: similar sentences → similar vectors.
  const vocab = ["metric", "units", "sister", "emma", "coffee", "black", "dog", "rex", "prefers", "likes", "temperature", "celsius"];
  const embed = async (texts: string[]) => texts.map((t) => vocab.map((w) => (t.toLowerCase().includes(w) ? 1 : 0)));
  const store = new MemoryStore(db, createLogger("t"), embed, () => "fake");
  const a = await store.add("Casey prefers metric units", "preference");
  assert.ok(a.created);
  const dup = await store.add("casey prefers metric units.", "preference", "auto");
  assert.equal(dup.created, false);
  assert.equal(store.list().length, 1);
  // a longer, more specific phrasing of the same fact replaces the text
  const merged = await store.add("Casey prefers metric units, including celsius temperature", "preference");
  assert.equal(store.list().length, merged.created ? 2 : 1);
  await store.add("Casey's sister is Emma", "person");
  await store.add("Casey likes his coffee black", "preference");
  const hits = await store.search("what does Casey's sister go by? emma", 3);
  assert.equal(hits[0].text, "Casey's sister is Emma.");
  assert.ok(store.delete(hits[0].id));
  assert.equal((await store.search("sister emma", 3)).filter((h) => /Emma/.test(h.text)).length, 0);
  db.close();
});

test("MemoryStore works without embeddings (Ollama down)", async () => {
  const db = new Db(":memory:");
  const store = new MemoryStore(db, createLogger("t"), async () => {
    throw new Error("ECONNREFUSED");
  }, () => "fake");
  await store.add("Casey's dog is called Rex", "fact");
  const d = await store.add("casey's dog is called rex", "fact");
  assert.equal(d.created, false);
  const hits = await store.search("dog Rex");
  assert.equal(hits.length, 1);
  db.close();
});

test("system prompt is byte-stable across turns and modes; context carries the volatile parts", () => {
  const s = defaultSettings();
  const a = buildSystemPrompt(s);
  const b = buildSystemPrompt(sanitizeSettings(JSON.parse(JSON.stringify(s))));
  assert.equal(a, b);
  assert.match(a, /English butler/);
  assert.match(a, /dry sense of humour/);
  // The voice guidance lives once, in the stable system prompt; the context only names the mode.
  assert.match(a, /VOICE replies are spoken aloud/);
  assert.match(a, /contractions/);
  const ctxVoice = buildContext({ settings: s, voice: true, devices: [{ name: "S24", kind: "android" }], memories: [{ text: "Casey prefers tea." }], now: new Date(2026, 10, 18, 9, 5) });
  assert.match(ctxVoice, /Reply mode: VOICE/);
  assert.doesNotMatch(ctxVoice, /contractions|one to three/);
  assert.match(ctxVoice, /S24/);
  assert.match(ctxVoice, /Casey prefers tea/);
  assert.match(ctxVoice, /18 November 2026/);
  const ctxText = buildContext({ settings: s, voice: false, devices: [], memories: [] });
  assert.match(ctxText, /Reply mode: TEXT/);
});

test("local messages: stable prefix, context on the latest user turn only", () => {
  const base = {
    conversationId: "c",
    model: "m",
    system: "SYS",
    context: "CTX1",
    tools: [],
    voice: false,
    signal: new AbortController().signal,
    history: [
      { role: "user" as const, text: "hi" },
      { role: "assistant" as const, text: "hello", trace: [{ role: "assistant" as const, content: "", tool_calls: [{ id: "1", name: "x", arguments: {} }] }, { role: "tool" as const, content: "r", tool_name: "x" }] },
    ],
    user: { text: "what now" },
  };
  const m1 = buildLocalMessages(base, false, 16384);
  const m2 = buildLocalMessages({ ...base, context: "CTX2" }, false, 16384);
  assert.equal(m1[0].content, "SYS");
  assert.deepEqual(m1.slice(0, -1), m2.slice(0, -1), "everything before the last user message is identical");
  assert.match(m1.at(-1)!.content, /<context>\nCTX1\n<\/context>\n\nwhat now/);
  assert.equal(m1[1].content, "hi");
  assert.ok(m1.some((m) => m.role === "tool"), "recent tool traces are replayed");
  // The measured prefix size wins over the chars/3.5 guess: a long history that fits the guess is cut.
  const long = { ...base, history: Array.from({ length: 40 }, (_, i) => ({ role: (i % 2 ? "assistant" : "user") as "user" | "assistant", text: `turn ${i} `.repeat(120) })) };
  assert.equal(buildLocalMessages(long, false, 32768).length, 42);
  const cut = buildLocalMessages(long, false, 32768, 28_000);
  assert.ok(cut.length < 20 && cut.length > 2, `history trimmed to fit the real prefix (${cut.length})`);
  assert.equal(cut[1].role, "user");
  // Images: sent when the model can see them (and they use up history room), otherwise an honest note.
  const pic = { ...long, user: { text: "what's this?", images: ["QUJD"] } };
  assert.equal(buildLocalMessages(long, true, 32768, 20_000).length, 42);
  const seen = buildLocalMessages(pic, true, 32768, 20_000);
  assert.deepEqual(seen.at(-1)!.images, ["QUJD"]);
  assert.ok(seen.length < 42, `an image leaves less room for history (${seen.length})`);
  const blind = buildLocalMessages(pic, false, 32768).at(-1)!;
  assert.equal(blind.images, undefined);
  assert.match(blind.content, /can't be viewed by the model running right now/);
  assert.ok(looksActionable("set a timer for 5 minutes"));
  assert.ok(!looksActionable("tell me a joke about penguins"));
});

test("settings sanitization", () => {
  const s = sanitizeSettings({ provider: "bogus", autonomy: "yolo", persona: { speechRate: 9, preset: "pirate" }, voice: { wakeSensitivity: -2 }, location: { name: "Leeds", lat: 53.8, lon: -1.55 } });
  assert.equal(s.provider, "claude");
  assert.equal(s.model, "claude-opus-5-5");
  assert.equal(s.autonomy, "auto");
  assert.equal(s.persona.speechRate, 2);
  assert.equal(s.persona.preset, "butler");
  assert.equal(s.voice.wakeSensitivity, 0);
  assert.equal(s.location?.name, "Leeds");
  assert.equal(s.gamingMode, false);
  assert.match(s.localLlm!.modelPath, /Qwen3\.6-35B-A3B/);
});

test("MemoryStore.update: edits text and kind, re-embeds, search follows the new text", async () => {
  const db = new Db(":memory:");
  const vocab = ["tea", "coffee", "black", "green", "sister", "emma", "anna"];
  let embeds = 0;
  const embed = async (texts: string[]) => (embeds++, texts.map((t) => vocab.map((w) => (t.toLowerCase().includes(w) ? 1 : 0))));
  const store = new MemoryStore(db, createLogger("t"), embed, () => "fake");
  const { item } = await store.add("Casey's sister is Emma", "fact", "auto");
  const before = embeds;
  const up = await store.update(item.id, { text: "casey's sister is anna", kind: "person" });
  assert.equal(up?.text, "Casey's sister is anna.");
  assert.equal(up?.kind, "person");
  assert.equal(up?.source, "explicit", "an edit makes it the user's own statement");
  assert.equal(up?.createdAt, item.createdAt);
  assert.equal(embeds, before + 1, "re-embedded once");
  assert.equal((await store.search("sister anna", 3))[0]?.id, item.id);
  assert.equal((await store.search("emma", 3, 0.5)).length, 0);
  // kind only: no re-embed
  const n = embeds;
  assert.equal((await store.update(item.id, { kind: "note" }))?.kind, "note");
  assert.equal(embeds, n);
  // the stored vector survives a reload of the cache
  const fresh = new MemoryStore(db, createLogger("t"), embed, () => "fake");
  assert.equal((await fresh.search("sister anna", 3))[0]?.id, item.id);
  await assert.rejects(store.update(item.id, { text: " " }), /empty/);
  assert.equal(await store.update("mem_nope", { text: "x y z" }), null);
  // delete + restore keeps id and dates
  const snap = store.get(item.id)!;
  store.delete(item.id);
  assert.equal(store.restore([snap]), 1);
  assert.equal(store.restore([snap]), 0, "already back");
  assert.deepEqual(store.get(item.id), snap);
  db.close();
});
