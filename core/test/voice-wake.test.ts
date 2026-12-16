import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { SpmEncoder, keywordText, keywordTokens, parseSpmModel } from "../src/voice/spm.ts";
import { NameMatcher, nameInTranscript, phoneticKey, stripWakePhrase, wakeKeywords } from "../src/voice/wake.ts";
import { keywordLines } from "../src/voice/frontend.ts";
import { wakeLatin, wakeNameHint, wakeWordName } from "@jarvis/protocol";

const here = path.dirname(fileURLToPath(import.meta.url));
// The gigaspeech kws model's sentencepiece model (sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01, Apache-2.0).
const MODEL = path.join(here, "fixtures", "kws-bpe.model");
const enc = SpmEncoder.fromFile(MODEL);

test("spm: parses the kws model (500 pieces, unigram)", () => {
  const m = parseSpmModel(fs.readFileSync(MODEL));
  assert.equal(m.pieces.length, 500);
  assert.equal(m.modelType, "unigram");
  assert.equal(m.pieces[2].piece, "<unk>");
  assert.equal(m.pieces[3].piece, "S");
  assert.ok(Math.abs(m.pieces[3].score - -2.97365403175354) < 1e-6);
});

test("spm: oracle — matches the keywords hard-coded in 1.2, and the defaults since 1.20", () => {
  assert.equal(enc.encode("HEY ARGUS").join(" "), "▁HE Y ▁A R G US");
  assert.equal(enc.encode("ARGUS").join(" "), "▁A R G US");
  assert.equal(enc.encode("HEY JARVIS").join(" "), "▁HE Y ▁JA R VI S");
  assert.equal(enc.encode("JARVIS").join(" "), "▁JA R VI S");
});

test("spm: matches the Python sentencepiece package", () => {
  // Expected values produced by sentencepiece 0.2.x EncodeAsPieces on the same model
  // (3,000 random letter strings were also checked offline with zero mismatches).
  const cases: [string, string][] = [
    ["HEY NOVA", "▁HE Y ▁NO V A"],
    ["HEY FRIDAY", "▁HE Y ▁F RI DAY"],
    ["HEY ATLAS", "▁HE Y ▁AT LA S"],
    ["HEY ALEXANDRIA", "▁HE Y ▁A LE X AN D RI A"],
    ["HEY COMPUTER", "▁HE Y ▁COMP U TER"],
    ["HEY ZOE MAY", "▁HE Y ▁ Z O E ▁MA Y"],
    ["HEY O'BRIEN", "▁HE Y ▁O ' B RI EN"],
    ["HEY LUNA", "▁HE Y ▁ LU N A"],
    ["HEY HOMER", "▁HE Y ▁HOME R"],
    ["HEY QUINN", "▁HE Y ▁QU IN N"],
    ["HEY THE ASSISTANT", "▁HE Y ▁THE ▁AS S IST ANT"],
    ["  HEY   JARVIS ", "▁HE Y ▁JA R VI S"],
  ];
  for (const [text, want] of cases) assert.equal(enc.encode(text).join(" "), want, text);
});

test("spm: unknown characters become <unk>; keywordTokens refuses them", () => {
  assert.deepEqual(enc.encode("HEY JOSÉ"), ["▁HE", "Y", "▁JO", "S", "<unk>"]);
  assert.equal(keywordTokens(enc, "HEY JOSÉ"), "");
});

test("keywordText: uppercase letters only", () => {
  assert.equal(keywordText("Nova"), "NOVA");
  assert.equal(keywordText("José"), "JOSE");
  assert.equal(keywordText("Zoë-May"), "ZOE MAY");
  assert.equal(keywordText("R2-D2"), "R D");
  assert.equal(keywordText("O'Brien"), "O'BRIEN");
  assert.equal(keywordText("'quoted'"), "QUOTED");
  assert.equal(keywordText("42"), "");
});

test("wakeKeywords: follows the name, falls back to Hey Argus", () => {
  assert.deepEqual(wakeKeywords(enc, "Argus"), { display: "Hey Argus", phrase: "▁HE Y ▁A R G US", bare: "▁A R G US", ok: true });
  assert.deepEqual(wakeKeywords(null, "Argus"), wakeKeywords(enc, "Argus"));
  assert.deepEqual(wakeKeywords(enc, "Jarvis"), { display: "Hey Jarvis", phrase: "▁HE Y ▁JA R VI S", bare: "▁JA R VI S", ok: true });
  const nova = wakeKeywords(enc, "Nova");
  assert.equal(nova.phrase, "▁HE Y ▁NO V A");
  assert.equal(nova.bare, "▁NO V A");
  assert.equal(nova.display, "Hey Nova");
  assert.equal(wakeKeywords(enc, "José").phrase, "▁HE Y ▁JO SE");
  assert.equal(wakeKeywords(null, "Nova").phrase, "▁HE Y ▁A R G US");
  assert.equal(wakeKeywords(null, "Nova").ok, false);
  assert.equal(wakeKeywords(enc, "42").ok, false);
});

test("keyword lines follow sensitivity, name and verify", () => {
  assert.equal(keywordLines({ sensitivity: 0.5, bareName: false }, false), "▁HE Y ▁A R G US :1.00 #0.25 @WAKE\n");
  assert.match(keywordLines({ sensitivity: 0, bareName: false }, false), /#0\.40/);
  const strict = keywordLines({ sensitivity: 0.5, bareName: true }, true);
  assert.match(strict, /#0\.45/);
  assert.doesNotMatch(strict, /@NAME/);
  assert.match(keywordLines({ sensitivity: 0.5, bareName: true }, false), /▁A R G US :0\.70 #0\.40 @NAME/);
  const nova = keywordLines({ sensitivity: 0.5, bareName: false, phrase: "▁HE Y ▁NO V A", bare: "▁NO V A" }, false);
  assert.equal(nova, "▁HE Y ▁NO V A :1.00 #0.25 @WAKE\n");
  // Verify on: lower threshold, higher boost.
  assert.equal(keywordLines({ sensitivity: 0.5, bareName: false, verify: true }, false), "▁HE Y ▁A R G US :1.25 #0.15 @WAKE\n");
});

test("name matching: Argus, and the everyday words that sound like it", () => {
  for (const t of ["Hey Argus, what's the weather", "hey argus", "Argus.", "hey ar gus", "Hey Argos."]) assert.ok(nameInTranscript(t, "Argus"), t);
  // What Parakeet wrote for spoken lookalikes (checked with the real models and synthesized voices, 2026-12-16).
  for (const t of ["Hey, August is coming up.", "Let's not argue about it.", "His argument was good.", "Hey, are you guys ready?", "Hey Service.", "hey there, how are you"])
    assert.ok(!nameInTranscript(t, "Argus"), t);
});

test("name matching: fuzzy, rejoins split names, Jarvis mishearings", () => {
  assert.ok(nameInTranscript("Hey Jarvis what's the weather", "Jarvis"));
  assert.ok(nameInTranscript("hey jervis", "Jarvis"));
  assert.ok(nameInTranscript("Hey Service.", "Jarvis")); // known mishearing
  assert.ok(nameInTranscript("hey jar vis", "Jarvis"));
  assert.ok(nameInTranscript("Hey Java is turning off", "Jarvis")); // heard in the offline eval
  assert.ok(!nameInTranscript("Hey Java", "Jarvis"));
  assert.ok(nameInTranscript("Hainova", "Nova")); // greeting fused onto the name
  assert.ok(!nameInTranscript("Hainan", "Nova"));
  assert.ok(!nameInTranscript("hey there, how are you", "Jarvis"));
  assert.ok(!nameInTranscript("Hey Service.", "Nova")); // mishearings only belong to Jarvis
  assert.ok(nameInTranscript("Hey, Nova.", "Nova"));
  assert.ok(nameInTranscript("hey no va", "Nova"));
  assert.ok(nameInTranscript("Hey Atlas.", "Atlas"));
  assert.ok(nameInTranscript("hey atlus", "Atlas"));
  assert.ok(!nameInTranscript("hey alice", "Atlas"));
  assert.ok(nameInTranscript("Hey Friday!", "Friday"));
  // Short names must match exactly.
  assert.ok(nameInTranscript("hey max", "Max"));
  assert.ok(!nameInTranscript("hey mags", "Max"));
  // Multi-word names.
  assert.ok(nameInTranscript("hey mary anne", "Mary-Anne"));
  assert.ok(nameInTranscript("hey maryanne", "Mary Anne"));
  assert.equal(phoneticKey("Phillip"), "filip");
  assert.equal(phoneticKey("Zoey"), "soi");
  assert.equal(new NameMatcher("Jarvis").matchesWord("davis"), true);
  assert.equal(new NameMatcher("Jarvis").matchesWord("davis", false), false);
});

test("wake phrase stripping (default name Argus)", () => {
  assert.equal(stripWakePhrase("Hey Argus, what time is it?"), "What time is it?");
  assert.equal(stripWakePhrase("Hey, Argus. What's the weather?"), "What's the weather?");
  assert.equal(stripWakePhrase("Argus, stop."), "Stop.");
  assert.equal(stripWakePhrase("Hey Argus."), "");
  assert.equal(stripWakePhrase("hey argus"), "");
  assert.equal(stripWakePhrase("What time is it?"), "What time is it?");
  assert.equal(stripWakePhrase("okay so hey argus turn on the lights", 6), "Turn on the lights");
  assert.equal(stripWakePhrase("Hey Argus's timer"), "Timer");
  // A chat still set to the old name.
  assert.equal(stripWakePhrase("Hey Travis, play music.", 0, "Jarvis"), "Play music.");
  // Not stripped when the name is not at the start and no lookahead is allowed.
  assert.equal(stripWakePhrase("Tell Argus hello"), "Tell Argus hello");
});

test("wake phrase stripping follows the configured name", () => {
  assert.equal(stripWakePhrase("Hey Nova, what time is it?", 0, "Nova"), "What time is it?");
  assert.equal(stripWakePhrase("hey no va turn the lights off", 0, "Nova"), "Turn the lights off");
  assert.equal(stripWakePhrase("Okay hey Atlas, play music.", 0, "Atlas"), "Play music.");
  assert.equal(stripWakePhrase("so um hey friday what's next", 6, "Friday"), "What's next");
  assert.equal(stripWakePhrase("Hey Nova.", 0, "Nova"), "");
  // A Jarvis mishearing is not a wake phrase for Nova.
  assert.equal(stripWakePhrase("Hey Travis, play music.", 0, "Nova"), "Hey Travis, play music.");
  assert.equal(stripWakePhrase("Hey Mary Anne, hello", 0, "Mary-Anne"), "Hello");
});

test("wakeNameHint: warns for names that are hard to catch", () => {
  assert.equal(wakeNameHint("Argus"), null);
  assert.equal(wakeNameHint("Jarvis"), null);
  assert.equal(wakeNameHint("Atlas"), null);
  assert.equal(wakeNameHint("Nova"), null);
  assert.match(wakeNameHint("Max") ?? "", /short/i);
  assert.match(wakeNameHint("Blake") ?? "", /syllable/i);
  assert.match(wakeNameHint("Computer") ?? "", /everyday/i);
  assert.match(wakeNameHint("Friday") ?? "", /everyday/i);
});

test("wake name: accented and special Latin letters are spelled out; other scripts fall back to Hey Argus, with a note", () => {
  assert.equal(wakeLatin("Zoë-Ångström"), "zoe-angstrom");
  assert.equal(wakeLatin("Søren Łukasz Straße"), "soren lukasz strasse");
  assert.equal(keywordText("Bjørn"), "BJORN");
  assert.equal(wakeKeywords(enc, "Bjørn").ok, true);
  assert.equal(wakeKeywords(enc, "Bjørn").display, "Hey Bjørn");
  assert.equal(wakeWordName("Bjørn"), "Bjørn");
  assert.equal(wakeNameHint("Renée"), null);
  assert.ok(nameInTranscript("hey bjorn turn it up", "Bjørn"));

  for (const name of ["ジャービス", "Джарвис", "贾维斯"]) {
    assert.equal(wakeKeywords(enc, name).ok, false);
    assert.equal(wakeWordName(name), "Argus");
    assert.equal(wakeNameHint(name), "The wake word stays “Hey Argus” because it can only listen for names written in English letters.");
  }
  assert.match(wakeNameHint("42") ?? "", /stays “Hey Argus”.*letters/);
  assert.equal(wakeWordName("42"), "Argus");
});
