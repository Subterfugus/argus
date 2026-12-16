/**
 * Properties of the rules that decide when a call may end (calls/brain.ts, calls/session.ts isBackchannel), over
 * generated sentences. See docs/invariants/voice-calls.md.
 */
import { test } from "node:test";
import fc from "fast-check";
import { acknowledges, askedToStop, declinesOffer, dismisses, isSelfTalk, looksUnfinished, offersFollowUp, saysAwake, saysGoodbye, wrapsUp } from "../../src/calls/brain.ts";
import { isBackchannel } from "../../src/calls/session.ts";

/** Words that neither close a call, carry one on, ask to stop it, nor negate anything. */
const NEUTRAL = fc.constantFrom(
  "the", "dinner", "is", "at", "seven", "milk", "and", "bread", "he", "she", "Casey", "tomorrow", "morning", "store",
  "car", "kids", "school", "work", "it", "was", "fine", "home", "Sam", "invoice", "dentist", "Tuesday", "on", "my", "way",
  "picked", "up", "the", "keys", "from", "office", "three", "o'clock", "yesterday",
);
const words = (min: number, max: number) => fc.array(NEUTRAL, { minLength: min, maxLength: max }).map((a) => a.join(" "));
/** One or two plain sentences. */
const plain = fc.array(words(1, 8).map((s) => s + "."), { minLength: 0, maxLength: 2 }).map((a) => a.join(" "));
const CLOSE = fc.constantFrom("Bye", "Goodbye", "Thanks", "Thank you", "That's all", "That's it", "Take care", "Talk soon", "Cheers", "See you", "Nothing else", "Gotta go", "Have a good day", "Later");
const CARRY = fc.constantFrom("but", "also", "one more thing", "oh and", "wait", "hold on", "actually", "can you", "could you", "please tell", "and tell him", "ask her", "before you go");
const STOP = fc.constantFrom("hang up", "stop calling", "don't call me", "do not call", "take me off", "leave me alone", "go away");
const NEGATE = fc.constantFrom("don't", "do not", "never", "no need to", "won't", "can't", "before you", "if you", "please don't", "wait, don't");
const apos = (s: string) => s.replace(/'/g, "’");

test("end rules: a question never closes a call, whatever closing words it holds", () => {
  fc.assert(
    fc.property(plain, CLOSE, words(0, 5), (pre, close, tail) => {
      const t = `${pre} ${close}, ${tail}?`.trim();
      return !wrapsUp(t) && !dismisses(t) && !acknowledges(t);
    }),
    { numRuns: 1500 },
  );
});

test("end rules: words trailing off (comma, dash, ellipsis) never close a call", () => {
  fc.assert(
    fc.property(plain, CLOSE, fc.constantFrom(",", " -", "—", "...", "…"), (pre, close, trail) => !wrapsUp(`${pre} ${close}${trail}`.trim()) && !dismisses(`${pre} nothing${trail}`.trim())),
    { numRuns: 800 },
  );
});

test("end rules: a closing phrase followed by words that carry on (\"Thanks, but…\") isn't a wrap-up", () => {
  fc.assert(
    fc.property(plain, CLOSE, CARRY, words(1, 8), fc.constantFrom(".", "!", ""), (pre, close, carry, rest, p) => {
      const t = `${pre} ${close}, ${carry} ${rest}${p}`.trim();
      return !wrapsUp(t) && !wrapsUp(apos(t));
    }),
    { numRuns: 2000 },
  );
});

test("end rules: neutral talk then a closing phrase last is a wrap-up, with straight or curly apostrophes", () => {
  // Counterexample found here (fixed in brain.ts): "That’s all." with a curly apostrophe wasn't a wrap-up, nor
  // "It’s fine, never mind." a wave-off, though askedToStop and saysAwake already read curly apostrophes.
  fc.assert(
    fc.property(plain, CLOSE, fc.constantFrom(".", "!", "", "!!"), (pre, close, p) => {
      const t = `${pre} ${close}${p}`.trim();
      return wrapsUp(t) && wrapsUp(apos(t)) && acknowledges(apos(t)) && saysGoodbye(t) === saysGoodbye(apos(t));
    }),
    { numRuns: 1500 },
  );
  fc.assert(
    fc.property(plain, fc.constantFrom("Never mind", "Forget it", "It's fine", "That's okay", "I'm good", "No need"), fc.constantFrom(".", "!", ""), (pre, wave, p) => {
      const t = `${pre} ${wave}${p}`.trim();
      return dismisses(t) && dismisses(apos(t));
    }),
    { numRuns: 800 },
  );
});

test("end rules: \"don't hang up\" and other negated stop phrases never stop a call; a plain one always does", () => {
  fc.assert(
    fc.property(plain, NEGATE, STOP, words(0, 6), fc.boolean(), (pre, neg, stop, post, curly) => {
      const negated = `${pre} ${neg} ${stop} ${post}`.trim();
      const plainStop = `${pre} Please ${stop}.`.trim();
      const f = curly ? apos : (s: string) => s;
      return !askedToStop(f(negated)) && askedToStop(f(plainStop));
    }),
    { numRuns: 2000 },
  );
});

test("end rules: \"No, make it Thursday\" is never a no to an offer; a plain no with neutral words after it is", () => {
  fc.assert(
    fc.property(
      fc.constantFrom("No", "Nah", "Nope", "No need", "Don't bother", "Not really", "I'm good", "Never mind", "Oh, no", "Um, no", "It's fine"),
      fc.constantFrom("but", "instead", "make it", "rather", "actually", "how about", "what about"),
      words(0, 6),
      (no, turn, rest) =>
        !declinesOffer(`${no}, ${turn} ${rest}`) && declinesOffer(`${no}, ${rest}.`.replace(/, \.$/, ".")) && declinesOffer(apos(`${no}, ${rest}.`.replace(/, \.$/, "."))),
    ),
    { numRuns: 1500 },
  );
});

test("end rules: a wake-up call isn't over on a negated \"I'm up\"", () => {
  fc.assert(
    fc.property(plain, fc.constantFrom("I'm not up", "I am not awake", "I'm not getting up", "I'm never up", "I’m not up"), (pre, not) => !saysAwake(`${pre} ${not} yet.`.trim())),
    { numRuns: 500 },
  );
});

test("backchannel: more than three words, or a question, is never a mere mm-hmm", () => {
  fc.assert(
    fc.property(fc.array(fc.constantFrom("mm", "yeah", "right", "okay", "uh-huh", "sure", "i see", "got", "it"), { minLength: 1, maxLength: 7 }), fc.boolean(), (ws, q) => {
      const t = ws.join(" ") + (q ? "?" : ".");
      const n = t.replace(/[.?]/g, "").split(/\s+/).length;
      return (n > 3 || q) ? !isBackchannel(t) : true;
    }),
    { numRuns: 1500 },
  );
});

test("end-rule checks never throw on any text, and agree with themselves after a curly-apostrophe swap where they read apostrophes", () => {
  fc.assert(
    fc.property(fc.string({ maxLength: 120, unit: fc.constantFrom(..."abcdeghilnorstuwy '’?.,!-…\n", "bye", "thanks", "hang up", "don't", "never mind", "that's all", "but", "no") }), (t) => {
      for (const f of [wrapsUp, dismisses, acknowledges, askedToStop, declinesOffer, saysAwake, looksUnfinished, isBackchannel, isSelfTalk, offersFollowUp, saysGoodbye]) f(t);
      return wrapsUp(t) === wrapsUp(apos(t)) && dismisses(t) === dismisses(apos(t)) && askedToStop(t) === askedToStop(apos(t)) && declinesOffer(t) === declinesOffer(apos(t));
    }),
    { numRuns: 3000 },
  );
});
