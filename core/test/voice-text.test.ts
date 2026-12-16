import { test } from "node:test";
import assert from "node:assert/strict";
import { SentenceChunker, normalizeForSpeech, numberToWords, ordinalToWords, yearToWords, decimalToWords, prepareChunk } from "../src/voice/text.ts";

function chunkAll(deltas: string[], opts?: ConstructorParameters<typeof SentenceChunker>[0]): string[] {
  const c = new SentenceChunker(opts);
  const out: string[] = [];
  for (const d of deltas) out.push(...c.push(d));
  out.push(...c.flush());
  return out;
}

/** Feed one character at a time (worst-case streaming). */
function chunkChars(text: string): string[] {
  return chunkAll([...text]);
}

test("chunker: first chunk is one sentence, later chunks group two", () => {
  assert.deepEqual(chunkChars("Hello there. How are you? I'm fine!"), ["Hello there.", "How are you? I'm fine!"]);
  assert.deepEqual(chunkChars("One. Two. Three. Four. Five."), ["One.", "Two. Three.", "Four. Five."]);
  assert.deepEqual(chunkAll(["One. Two. Three."]), ["One.", "Two. Three."]);
});

test("chunker: grouping stays under ~220 characters", () => {
  const a = "This first sentence is short.";
  const b = "The second sentence is a fair bit longer, and it keeps going for quite a while so that it is about a hundred and thirty characters long.";
  const c = "The third one is also fairly long and would push the group over the limit if it were added to it.";
  const r = chunkChars(`${a} ${b} ${c}`);
  assert.deepEqual(r, [a, b, c]);
});

test("chunker: a later sentence waits for the next one while it may still fit", () => {
  const c = new SentenceChunker();
  assert.deepEqual(c.push("Sure. "), []);
  assert.deepEqual(c.push("Next one. "), ["Sure."]);
  assert.deepEqual(c.push("Third"), []); // "Next one." waits for a partner
  assert.deepEqual(c.push(" one. Fourth"), ["Next one. Third one."]);
  assert.deepEqual(c.flush(), ["Fourth"]);
});

test("chunker: does not split decimals, abbreviations, times", () => {
  const t = "Mr. Smith paid $3.50 at 10:30 today, e.g. for coffee. Done.";
  assert.deepEqual(chunkChars(t), ["Mr. Smith paid $3.50 at 10:30 today, e.g. for coffee.", "Done."]);
  assert.deepEqual(chunkChars("Version 2.0 is out. It costs 3.5 dollars."), ["Version 2.0 is out.", "It costs 3.5 dollars."]);
  assert.deepEqual(chunkChars("Dr. Who met J. R. R. Tolkien. Fine."), ["Dr. Who met J. R. R. Tolkien.", "Fine."]);
  assert.deepEqual(chunkChars("Visit node.js now. Ok."), ["Visit node.js now.", "Ok."]);
});

test("chunker: waits for lookahead before deciding a period", () => {
  const c = new SentenceChunker();
  assert.deepEqual(c.push("It is 3."), []);
  assert.deepEqual(c.push("5 degrees. "), []); // next word decides (could be an abbreviation)
  assert.deepEqual(c.push("Next"), ["It is 3.5 degrees."]);
  assert.deepEqual(c.flush(), ["Next"]);
});

test("chunker: whole sentences; clauses are cut only in very long sentences", () => {
  assert.deepEqual(chunkChars("Certainly, sir. "), ["Certainly, sir."]);
  const r = chunkChars("The weather in London today is mild and cloudy, with a light breeze from the west. More later.");
  assert.deepEqual(r, ["The weather in London today is mild and cloudy, with a light breeze from the west.", "More later."]);
  const r2 = chunkChars("Yes. I checked the calendar, and you have two meetings tomorrow. Bye.");
  assert.deepEqual(r2, ["Yes.", "I checked the calendar, and you have two meetings tomorrow. Bye."]);
  const long =
    "The quickest route avoids the motorway and the roadworks near the retail park, takes about twenty-five minutes at this time of day, and there is a petrol station about halfway along it if you need to fill up before the long drive back.";
  const r3 = chunkChars(long);
  assert.equal(r3.length, 2);
  assert.match(r3[0], /,$/);
  assert.ok(r3[0].length >= 100 && r3[0].length <= 160, String(r3[0].length));
  assert.equal(r3.join(" "), long);
});

test("chunker: newlines, list markers and code fences", () => {
  const md = "Here you go:\n\n1. First item\n2. Second item\n\n```js\nconst x = 1. y = 2;\n```\nThat's all.";
  const r = chunkAll([md]);
  assert.deepEqual(r, ["Here you go:", "1. First item", "2. Second item", "That's all."]);
  // fence split across deltas
  const r2 = chunkAll(["Look:", " `", "``py\nprint(1)\n`", "``", "\nDone."]);
  assert.deepEqual(r2, ["Look:", "Done."]);
});

test("chunker: hard cap on very long run-ons", () => {
  const words = Array.from({ length: 120 }, (_, i) => `word${i}`).join(" ");
  const r = chunkAll([words]);
  assert.ok(r.length >= 2);
  for (const c of r) assert.ok(c.length <= 270, `chunk too long: ${c.length}`);
});

test("numbers", () => {
  assert.equal(numberToWords(0), "zero");
  assert.equal(numberToWords(105), "one hundred and five");
  assert.equal(numberToWords(105, false), "one hundred five");
  assert.equal(numberToWords(1234567), "one million two hundred and thirty-four thousand five hundred and sixty-seven");
  assert.equal(numberToWords(1005), "one thousand and five");
  assert.equal(numberToWords(-42), "minus forty-two");
  assert.equal(ordinalToWords(1), "first");
  assert.equal(ordinalToWords(22), "twenty-second");
  assert.equal(ordinalToWords(40), "fortieth");
  assert.equal(ordinalToWords(112), "one hundred and twelfth");
  assert.equal(yearToWords(2024), "twenty twenty-four");
  assert.equal(yearToWords(2005), "two thousand five");
  assert.equal(yearToWords(1999), "nineteen ninety-nine");
  assert.equal(yearToWords(1900), "nineteen hundred");
  assert.equal(yearToWords(1805), "eighteen oh five");
  assert.equal(decimalToWords("3.14"), "three point one four");
  assert.equal(decimalToWords("1,250.5"), "one thousand two hundred and fifty point five");
});

const N = (s: string) => normalizeForSpeech(s, { british: true });

test("normalize: decimals, percentages, temperatures", () => {
  assert.equal(N("It is 3.5 now."), "It is three point five now.");
  assert.equal(N("Battery at 45%."), "Battery at forty-five percent.");
  assert.equal(N("Inflation was 2.5 %."), "Inflation was two point five percent.");
  assert.equal(N("It's 21°C outside."), "It's twenty-one degrees Celsius outside.");
  assert.equal(N("Low of -3°C, high 70 °F."), "Low of minus three degrees Celsius, high seventy degrees Fahrenheit.");
});

test("normalize: times", () => {
  assert.equal(N("Meet at 10:30."), "Meet at ten thirty.");
  assert.equal(N("At 9:05 pm."), "At nine oh five p m.");
  assert.equal(N("At 7am sharp."), "At seven a m sharp.");
  assert.equal(N("It's 3:00."), "It's three o'clock.");
  assert.equal(N("Departs 14:00."), "Departs fourteen hundred.");
  assert.equal(N("Departs 14:45."), "Departs fourteen forty-five.");
});

test("normalize: dates", () => {
  assert.equal(N("On 2024-05-12."), "On the twelfth of May twenty twenty-four.");
  assert.equal(normalizeForSpeech("On 2024-05-12.", { british: false }), "On May twelfth, twenty twenty-four.");
  assert.equal(N("Due March 3rd."), "Due March third.");
  assert.equal(N("Due 3 March 2025."), "Due the third of March twenty twenty-five.");
  assert.equal(N("Back in 1999."), "Back in nineteen ninety-nine.");
  assert.equal(N("Since 2010 we grew."), "Since twenty ten we grew.");
});

test("normalize: currency", () => {
  assert.equal(N("It costs $3.50."), "It costs three dollars and fifty cents.");
  assert.equal(N("Only £20 today."), "Only twenty pounds today.");
  assert.equal(N("A $1 coin."), "A one dollar coin.");
  assert.equal(N("Raised $1.5 million."), "Raised one point five million dollars.");
  assert.equal(N("€0.99 each."), "ninety-nine cents each.");
  assert.equal(N("£2.99"), "two pounds and ninety-nine pence");
});

test("normalize: units, ordinals, ranges, symbols", () => {
  assert.equal(N("Drive 5km at 60 km/h."), "Drive five kilometres at sixty kilometres per hour.");
  assert.equal(N("It has 16GB of RAM."), "It has sixteen gigabytes of ram.");
  assert.equal(N("The 21st floor."), "The twenty-first floor.");
  assert.equal(N("Pages 5-10."), "Pages five to ten.");
  assert.equal(N("Tom & Jerry"), "Tom and Jerry");
  assert.equal(N("1,000,000 users"), "one million users");
  assert.equal(N("Add 1/2 a cup."), "Add one half a cup.");
});

test("normalize: acronyms and lexicon fallbacks", () => {
  const words = new Set(["the", "is", "in", "nasa", "smart", "watch", "great", "launch"]);
  const hasWord = (w: string) => words.has(w);
  assert.equal(normalizeForSpeech("The API is great.", { hasWord }), "The a p i is great.");
  assert.equal(normalizeForSpeech("NASA launch", { hasWord }), "nasa launch");
  assert.equal(normalizeForSpeech("The smartwatch", { hasWord }), "The smart watch");
  assert.equal(normalizeForSpeech("in the US", { hasWord }), "in the u s");
  assert.equal(normalizeForSpeech("OK then"), "okay then");
  const w2 = new Set(["car", "cars", "boss", "bosses", "the", "engine"]);
  assert.equal(normalizeForSpeech("the car's engine", { hasWord: (w) => w2.has(w) }), "the cars engine");
  assert.equal(normalizeForSpeech("the boss's car", { hasWord: (w) => w2.has(w) }), "the bosses car");
  assert.equal(normalizeForSpeech("GPT4 is out"), "g p t four is out");
});

test("normalize: emoji and markdown leftovers", () => {
  assert.equal(prepareChunk("**Done!** 🎉"), "Done!");
  assert.equal(prepareChunk("- Buy *milk* (2 litres)"), "Buy milk, two litres,");
  assert.equal(prepareChunk("See [the docs](https://x.y/z)."), "See the docs.");
});

test("normalize for the voice: words are left to the voice, acronyms and numbers are not", () => {
  const K = (t: string) => normalizeForSpeech(t, { keepWords: true });
  assert.equal(K("Ask Siobhan about the Nginx config"), "Ask Siobhan about the Nginx config");
  assert.equal(K("The GPU is at 80%"), "The g p u is at eighty percent");
  assert.equal(K("OK, NASA and TODO"), "okay, nasa and TODO");
  assert.equal(K("the boss's car"), "the boss's car");
});

test("pauses between chunks follow how the chunk ends", async () => {
  const { pauseAfter } = await import("../src/voice/text.ts");
  assert.equal(pauseAfter("It's sunny."), 140);
  assert.equal(pauseAfter("Shall I?"), 180);
  assert.equal(pauseAfter("He said “stop.”"), 140);
  assert.equal(pauseAfter("and the third thing,"), 70);
  assert.equal(pauseAfter("1. First item"), 160);
});

test("trimSilence keeps a short margin around the sound", async () => {
  const { trimSilence } = await import("../src/voice/audio.ts");
  const sr = 24000;
  const x = new Float32Array(sr); // 1 s
  for (let i = 9600; i < 14400; i++) x[i] = 0.3 * Math.sin(i / 5); // sound from 400 ms to 600 ms
  const y = trimSilence(x, sr, { leadMs: 20, trailMs: 40 });
  const ms = (y.length / sr) * 1000;
  assert.ok(ms >= 255 && ms <= 275, String(ms)); // 200 ms of sound + 20 + 40 (+ window rounding)
  assert.equal(trimSilence(new Float32Array(sr), sr).length, 0);
  // A quiet fricative-like onset (−40 dBFS) is kept.
  const z = new Float32Array(sr);
  for (let i = 4800; i < 7200; i++) z[i] = (i % 2 ? 1 : -1) * 0.01;
  for (let i = 7200; i < 12000; i++) z[i] = 0.3 * Math.sin(i / 5);
  const t = trimSilence(z, sr, { leadMs: 0, trailMs: 0 });
  assert.ok(Math.abs(t.length - (12000 - 4800)) <= 240, String(t.length));
});

test("StreamTrimmer trims streamed audio like trimSilence trims the whole", async () => {
  const { StreamTrimmer, trimSilence } = await import("../src/voice/audio.ts");
  const sr = 24000;
  const x = new Float32Array(sr * 2);
  for (let i = 7000; i < 30000; i++) x[i] = 0.3 * Math.sin(i / 7);
  for (let i = 33000; i < 40000; i++) x[i] = 0.2 * Math.sin(i / 3);
  for (const piece of [480, 2048, 9600, x.length]) {
    const t = new StreamTrimmer(sr);
    const parts: Float32Array[] = [];
    for (let i = 0; i < x.length; i += piece) parts.push(t.push(x.slice(i, i + piece)));
    // Nothing plays before the sound starts (it starts at sample 7000).
    if (piece < 7000) assert.equal(parts[0]!.length, 0, `piece ${piece}`);
    parts.push(t.end());
    const got = parts.reduce((n, p) => n + p.length, 0);
    const want = trimSilence(x, sr).length;
    assert.ok(Math.abs(got - want) <= sr / 200, `piece ${piece}: ${got} vs ${want}`);
  }
  // All silence → nothing.
  const s = new StreamTrimmer(sr);
  assert.equal(s.push(new Float32Array(sr)).length + s.end().length, 0);
  assert.equal(s.voiced(), false);
});

test("voice roster: every Chirp 3: HD voice in both accents, old voice ids keep their accent and gender", async () => {
  const { voiceRoster, DEFAULT_VOICE, resolveVoice } = await import("../src/voice/google.ts");
  const { defaultSettings, sanitizeSettings } = await import("../src/settings.ts");
  const r = voiceRoster();
  const ids = r.map((v) => v.id);
  assert.equal(r.length, 60);
  assert.equal(new Set(ids).size, ids.length);
  assert.ok(ids.every((id) => /^[ab][fm]_[a-z]+$/.test(id)), "ids keep the <accent><gender>_<name> form the phone reads");
  // British first, men before women.
  assert.deepEqual(r.slice(0, 2).map((v) => v.id), ["bm_achird", "bm_algenib"]);
  assert.equal(r.find((v) => v.id === "bf_kore")!.label, "Kore, firm");
  assert.equal(resolveVoice("bm_charon").google, "en-GB-Chirp3-HD-Charon");
  assert.equal(resolveVoice("af_kore").google, "en-US-Chirp3-HD-Kore");
  // New installs default to Charon; a stored voice from before becomes its closest Chirp voice.
  assert.equal(DEFAULT_VOICE, "am_charon");
  assert.equal(defaultSettings().persona.voice, "am_charon");
  assert.equal(sanitizeSettings({ persona: { voice: "bm_george" } }).persona.voice, "bm_charon");
  assert.equal(sanitizeSettings({ persona: { voice: "bf_kore" } }).persona.voice, "bf_kore");
  assert.equal(resolveVoice("am_michael").id, "am_charon");
  assert.equal(resolveVoice("bf_emma").id, "bf_erinome");
  assert.equal(resolveVoice("am_puck").id, "am_puck");
  // Any other old voice maps by accent and gender; anything else to the default.
  assert.equal(resolveVoice("bm_lewis").id, "bm_charon");
  assert.equal(resolveVoice("bf_lily").id, "bf_erinome");
  assert.equal(resolveVoice("af_sky").id, "af_sulafat");
  assert.equal(resolveVoice("nope").id, "am_charon");
  assert.equal(resolveVoice("bm_charon").accent, "gb");
});

test("normalize: never throws on huge ordinals or numbers", () => {
  for (const s of ["The 1" + "0".repeat(320) + "th time.", "1".repeat(400), "1" + "0".repeat(400) + " km", "The 12345678901234567890th"]) {
    assert.doesNotThrow(() => N(s), s.slice(0, 30));
  }
  assert.equal(N("The 21st."), "The twenty-first.");
});
