/**
 * The voice's text side against the kind of replies Argus really gives: the sentence before a tool call,
 * numbers it reads back (phone numbers, versions, addresses, dates, ratios), symbols, abbreviations,
 * markdown, and the "say that again" request.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { SentenceChunker, isRepeatRequest, normalizeForSpeech, prepareChunk } from "../src/voice/text.ts";

const P = (s: string, british = true) => prepareChunk(s, { british, keepWords: true });

test("chunker: commit() lets out a finished sentence at the very end of the text (a tool is about to run)", () => {
  const c = new SentenceChunker();
  assert.deepEqual(c.push("Sure, let me check the fan."), [], "without lookahead the period waits");
  assert.deepEqual(c.commit(), ["Sure, let me check the fan."]);
  assert.deepEqual(c.flush(), []);

  // A later sentence doesn't wait for a partner either, and an unfinished one stays put.
  const d = new SentenceChunker();
  assert.deepEqual(d.push("Done. Now the lights!"), ["Done."]);
  assert.deepEqual(d.commit(), ["Now the lights!"]);
  assert.deepEqual(d.push("Checking"), []);
  assert.deepEqual(d.commit(), [], "no sentence end yet: nothing to commit");
  assert.deepEqual(d.push(" the weather? "), []);
  assert.deepEqual(d.commit(), ["Checking the weather?"]);

  // An abbreviation that never ends a sentence still waits for the next word.
  const e = new SentenceChunker();
  assert.deepEqual(e.push("Hello. I'll ask Dr."), ["Hello."]);
  assert.deepEqual(e.commit(), []);
  assert.deepEqual(e.push(" Smith. "), []);
  assert.deepEqual(e.flush(), ["I'll ask Dr. Smith."]);
});

test("numbers: phone numbers are read digit by digit, in their groups", () => {
  assert.equal(P("Call 555-123-4567 now."), "Call five five five, one two three, four five six seven now.");
  assert.equal(P("Call (555) 123-4567."), "Call five five five, one two three, four five six seven.");
  assert.equal(P("Call 1-800-555-0199."), "Call one, eight zero zero, five five five, zero one nine nine.");
  assert.equal(P("Ring 07700 900123."), "Ring zero seven seven zero zero, nine zero zero one two three.");
  assert.equal(P("Call me on 020 7946 0958."), "Call me on zero two zero, seven nine four six, zero nine five eight.");
  assert.equal(P("Dial +44 20 7946 0958."), "Dial plus four four, two zero, seven nine four six, zero nine five eight.");
  assert.equal(P("My number is 07700900123."), "My number is zero seven seven zero zero, nine zero zero one two three.");
  assert.equal(P("Shall I call 5551234567?"), "Shall I call five five five, one two three, four five six seven?");
  assert.equal(P("Dial 911."), "Dial nine one one.");
  assert.equal(P("Text 555-1234 when you land."), "Text five five five, one two three four when you land.");
  // Not phone numbers.
  assert.equal(P("Pages 10-20."), "Pages ten to twenty.");
  assert.equal(P("About 1,500 people."), "About one thousand five hundred people.");
  assert.equal(P("Call 3 people."), "Call three people.");
});

test("numbers: codes, PINs and order numbers are digits", () => {
  assert.equal(P("The code is 4821."), "The code is four eight two one.");
  assert.equal(P("The PIN is 1234."), "The pin is one two three four.");
  assert.equal(P("Order #12345 shipped."), "Order number one two three four five shipped.");
  assert.equal(P("Your verification code is 482913."), "Your verification code is four eight two, nine one three.");
});

test("numbers: versions and addresses with dots", () => {
  assert.equal(P("Version 1.8.1 is out."), "Version one point eight point one is out.");
  assert.equal(P("Update to v2.3."), "Update to version two point three.");
  assert.equal(P("Node 22.11.0 works."), "Node twenty-two point eleven point zero works.");
  assert.equal(P("The IP is 192.168.1.10."), "The i p is one ninety-two dot one sixty-eight dot one dot ten.");
  assert.equal(P("Try 10.0.0.1 first."), "Try ten dot zero dot zero dot one first.");
  assert.equal(P("It is 3.5 now."), "It is three point five now.");
});

test("numbers: dates, fractions, ratios and scores", () => {
  assert.equal(P("On 11/22 we go."), "On the twenty-second of November we go.");
  assert.equal(P("On 11/22 we go.", false), "On November twenty-second we go.");
  assert.equal(P("Born 12/25/1990."), "Born the twenty-fifth of December nineteen ninety.");
  assert.equal(P("Due 3/4/2025.", false), "Due March fourth, twenty twenty-five.");
  assert.equal(P("Due 3/4/2025."), "Due the third of April twenty twenty-five.");
  assert.equal(P("Add 3/4 of a cup."), "Add three quarters of a cup.");
  assert.equal(P("I'd give it 9.5/10."), "I'd give it nine point five out of ten.");
  assert.equal(P("Rated 8/10."), "Rated eight out of ten.");
  assert.equal(P("Open 24/7."), "Open twenty-four seven.");
  assert.equal(P("A 50/50 chance."), "A fifty-fifty chance.");
  assert.equal(P("A 16:9 screen."), "A sixteen by nine screen.");
  assert.equal(P("The ratio is 3:1."), "The ratio is three to one.");
  assert.equal(P("It ended 3-2."), "It ended three to two.");
  assert.equal(P("Meet at 10:30."), "Meet at ten thirty.");
});

test("numbers: ranges with times, multipliers, powers", () => {
  assert.equal(P("Open 2-4pm."), "Open two to four p m.");
  assert.equal(P("Mon–Fri 9–5."), "Monday to Friday nine to five.");
  assert.equal(P("It's 3x faster."), "It's three times faster.");
  assert.equal(P("2^10 is 1024."), "two to the power of ten is one thousand and twenty-four.");
  assert.equal(P("From 2020-2024."), "From twenty twenty to twenty twenty-four.");
  assert.equal(P("Back in the 1990s."), "Back in the nineteen nineties.");
  assert.equal(P("Music from the '80s."), "Music from the eighties.");
  assert.equal(P("It's 30s long."), "It's thirty seconds long.");
  assert.equal(P("Expires 12/2027."), "Expires December twenty twenty-seven.");
  assert.equal(P("He's 5'11\"."), "He's five foot eleven.");
  assert.equal(P("Is 3 > 2?"), "Is three greater than two?");
});

test("clean-up: a.m. and p.m. keep the sentence end, symbols are read", () => {
  assert.equal(P("It's 10 a.m. Then lunch."), "It's ten a m. Then lunch.");
  assert.equal(P("He left at 5 p.m. She stayed."), "He left at five p m. She stayed.");
  assert.equal(P("At 7 a.m. tomorrow."), "At seven a m tomorrow.");
  assert.equal(P("It's 9:30 a.m."), "It's nine thirty a m.");
  assert.equal(P("x = 3 * 4"), "x equals three times four");
  assert.equal(P("3*4=12"), "three times four equals twelve");
  assert.equal(P("a * b"), "a times b");
  assert.equal(P("About ±2°C."), "About plus or minus two degrees Celsius.");
});

test("clean-up: abbreviations, lists, tables, code, links, emoji", () => {
  assert.equal(P("Fruit, e.g. apples."), "Fruit, for example apples.");
  assert.equal(P("The total, i.e. the lot."), "The total, that is the lot.");
  assert.equal(P("Bread, milk, etc. Then home."), "Bread, milk, et cetera. Then home.");
  assert.equal(P("Arsenal vs. Chelsea."), "Arsenal versus Chelsea.");
  assert.equal(P("Approx. 3 hours."), "approximately three hours.");
  assert.equal(P("Dr. Smith is in."), "Dr. Smith is in.");
  assert.equal(P("- Milk\n- Eggs"), "Milk, Eggs");
  assert.equal(P("| Day | Temp |\n|---|---|\n| Mon | 12°C |"), "Day, Temp. Monday, twelve degrees Celsius.");
  assert.equal(P("Run `npm install` first."), "Run npm install first.");
  assert.equal(P("Great job 🎉!"), "Great job!");
  assert.equal(P("See https://example.com/a?b=c for more."), "See the link for more.");
  assert.equal(P("Email john.smith@gmail.com."), "Email john dot smith at gmail dot com.");
  assert.equal(P("It costs $4.99, or £12.50 for two."), "It costs four dollars and ninety-nine cents, or twelve pounds and fifty pence for two.");
  assert.equal(P("It's 21°C, wind 10 mph."), "It's twenty-one degrees Celsius, wind ten miles per hour.");
  assert.equal(P("The U.S. team won."), "The U.S. team won.");
});

test("clean-up: a wider set of replies reads without stray symbols", () => {
  const replies = [
    "**Today:** 12°C, light rain 🌧️. Tomorrow: 15°C.",
    "1. Preheat to 180°C\n2. Bake 25-30 mins",
    "Your flight BA117 leaves at 6:45pm from T5.",
    "That's 3 km (about 1.9 mi) away.",
    "Done ✅ — the fan is on.",
    "## Summary\n> Sales up 12% vs. last year",
    "Use `git commit -m \"msg\"` then push.",
    "The score: 2–1 to United!",
    "Reminder set for Tue, Nov 25 at 9:00 a.m.",
    "A → B → C",
  ];
  for (const r of replies) {
    const out = P(r);
    assert.doesNotMatch(out, /[*#|`→✅🌧>_~^]/u, `${r} → ${out}`);
    assert.doesNotMatch(out, /\d/, `digits left in ${r} → ${out}`);
  }
});

test("normalize stays as it was for plain sentences", () => {
  assert.equal(normalizeForSpeech("Battery at 45%.", { british: true }), "Battery at forty-five percent.");
  assert.equal(normalizeForSpeech("Pages 5-10.", { british: true }), "Pages five to ten.");
});

test("say that again: only when the whole utterance asks for it", () => {
  for (const t of ["Say that again.", "say that again please", "Could you repeat that?", "Repeat that.", "Sorry, what did you say?", "Pardon?", "Come again?", "Can you say it again, Argus?", "repeat yourself", "Say again?", "I didn't catch that."]) {
    assert.equal(isRepeatRequest(t, "Argus"), true, t);
  }
  for (const t of ["Say that again in French.", "Repeat that reminder every day.", "What did you say about the weather?", "Say hello again.", "Turn on the fan.", ""]) {
    assert.equal(isRepeatRequest(t, "Argus"), false, t);
  }
});

test("dates, flights, thousands and connectors read the way people say them", () => {
  assert.equal(P("It's on the 21st of March."), "It's on the twenty-first of March.");
  assert.equal(P("On the 3rd May we fly."), "On the third of May we fly.");
  assert.equal(P("Your flight AA 1234 leaves at 6."), "Your flight a a twelve thirty-four leaves at six.");
  assert.equal(P("Flight BA117 is delayed."), "Flight b a one seventeen is delayed.");
  assert.equal(P("UA 205 boards at gate 4."), "u a two oh five boards at gate four.");
  assert.equal(P("Flight 1200 is on time."), "Flight twelve hundred is on time.");
  assert.equal(P("About 10k people came."), "About ten thousand people came.");
  assert.equal(P("It costs 1.5k."), "It costs one point five thousand.");
  assert.equal(P("Watch it in 4K."), "Watch it in four K.");
  assert.equal(P("It charges over USB-C."), "It charges over u s b C.");
  assert.equal(P("The PC 2024 edition."), "The p c two thousand and twenty-four edition.");
});
