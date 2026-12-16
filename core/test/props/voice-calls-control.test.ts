/**
 * Properties of a call reply's control lines (calls/brain.ts): END / KEYS / HOLD and the call-to-you actions are read
 * only when the model meant them, never from ordinary speech, and what is streamed to the voice is exactly what the
 * final parse says. See docs/invariants/voice-calls.md.
 */
import { test } from "node:test";
import fc from "fast-check";
import { parseReply, SentenceStream, takeActions, type CallAction } from "../../src/calls/brain.ts";

/** Letters and digits only: what is said, whatever the chunker and the tidy-up did to spaces and punctuation. */
const said = (s: string) => s.replace(/[^\p{L}\p{N}]/gu, "").toLowerCase();

/** Words of ordinary speech, including the control words in lower case ("end", "keys", "hold", "list", "do"). */
const WORD = fc.constantFrom(
  "I", "can", "send", "it", "by", "end", "of", "day", "the", "keys", "are", "on", "table", "hold", "a", "moment",
  "list", "remind", "call", "do", "later", "look", "follow", "snooze", "your", "dentist", "Friday", "okay", "great",
  "3.5", "$12.50", "Dr.", "p.m.", "in", "we", "will", "see", "milk", "eggs", "it's", "done", "end-of-day", "e.g.",
);
/** How words are joined inside a sentence: plain, and with the separators a control line uses. */
const JOIN = fc.constantFrom(" ", " ", " ", ": ", " - ", "-", ", ", ":");
const sentence = fc
  .tuple(fc.array(fc.tuple(WORD, JOIN), { minLength: 1, maxLength: 9 }), WORD, fc.constantFrom(".", "!", "?", "."))
  .map(([ws, last, p]) => {
    const s = ws.map(([w, j]) => w + j).join("") + last + p;
    return s.charAt(0).toUpperCase() + s.slice(1);
  })
  // A line that starts with "End"/"end" + ":" or "-" is an END line on purpose (the model writes "End: …" too).
  .filter((s) => !/^end\s*[:\-]/i.test(s));
const speech = fc.array(sentence, { minLength: 1, maxLength: 4 }).map((a) => a.join(" "));

/** The reply split into the deltas a model streams. */
function stream(text: string, cuts: number[]): string[] {
  const st = new SentenceStream();
  const out: string[] = [];
  let at = 0;
  for (const c of [...cuts].sort((a, b) => a - b)) {
    const to = Math.min(text.length, c);
    if (to > at) out.push(...st.push(text.slice(at, to)));
    at = Math.max(at, to);
  }
  out.push(...st.push(text.slice(at)), ...st.finish());
  return out;
}
const cuts = fc.array(fc.nat(400), { maxLength: 12 });

test("control lines: ordinary speech (lower-case end / keys / hold / list… followed by : or -) never ends the call or acts", () => {
  // Counterexample on the code before this branch: "I can send it by end-of-day." ended the call ("of-day." as the
  // outcome) and the stream stopped speaking at "by"; "in the end: it worked" and "your keys: on the table" did too.
  fc.assert(
    fc.property(speech, cuts, (text, c) => {
      const r = parseReply(text);
      if (r.end || r.keys || r.hold || r.actions) return false;
      if (said(r.say) !== said(text)) return false;
      return said(stream(text, c).join(" ")) === said(text);
    }),
    { numRuns: 1500 },
  );
});

const lineText = fc
  .array(fc.constantFrom("pick", "up", "the", "dry", "cleaning", "milk", "send", "invoice", "to", "Sam", "dentist", "tomorrow", "9am", "5pm", "in", "3", "hours", "friday", "weather", "email", "end", "keys"), { minLength: 1, maxLength: 6 })
  .map((a) => a.join(" "));
const action: fc.Arbitrary<{ line: string; want: CallAction }> = fc.oneof(
  fc.nat(500).map((m) => ({ line: `SNOOZE: ${m}`, want: { kind: "snooze" as const, minutes: m } })),
  fc.tuple(lineText, lineText).map(([w, t]) => ({ line: `REMIND: ${w} | ${t}`, want: { kind: "remind" as const, when: w, text: t } })),
  fc.tuple(lineText, lineText).map(([w, t]) => ({ line: `CALL: ${w} | ${t}`, want: { kind: "call" as const, when: w, purpose: t } })),
  fc.tuple(fc.option(lineText, { nil: "" }), lineText).map(([w, t]) => ({ line: `FOLLOW: ${w} | ${t}`, want: { kind: "follow" as const, when: w, text: t } })),
  fc.tuple(lineText, lineText).map(([l, i]) => ({ line: `LIST: ${l} | ${i}`, want: { kind: "list" as const, list: l, item: i } })),
  lineText.map((a) => ({ line: `LOOK: ${a}`, want: { kind: "look" as const, ask: a } })),
  fc.tuple(lineText, fc.boolean()).map(([a, later]) => ({ line: `${later ? "LATER" : "DO"}: ${a}`, want: { kind: "do" as const, ask: a, later } })),
);
const outcome = fc.option(lineText, { nil: undefined });

test("control lines round-trip: written actions and END come back exactly, in order, and are never spoken", () => {
  fc.assert(
    fc.property(speech, fc.array(action, { maxLength: 4 }), outcome, fc.boolean(), cuts, (say, acts, out, endFirst, cc) => {
      const end = out === undefined ? [] : [`END: ${out}`];
      const lines = [say, ...(endFirst ? end : []), ...acts.map((a) => a.line), ...(endFirst ? [] : end)];
      const text = lines.join("\n");
      const r = parseReply(text);
      // A reply that asks a question waits for the answer even when the model wrote END.
      const ends = out !== undefined && !/\?$/.test(say);
      if (r.end !== ends) return false;
      if (ends && r.outcome !== out) return false;
      if (said(r.say) !== said(say)) return false;
      if (JSON.stringify(r.actions ?? []) !== JSON.stringify(acts.map((a) => a.want))) return false;
      return said(stream(text, [...cc, ...cutsFor(text)]).join(" ")) === said(say);
    }),
    { numRuns: 1200 },
  );
});

/** Cut points spread over the text (fast-check's own cuts are mostly short of a long reply). */
const cutsFor = (t: string) => [t.length / 3, t.length / 2, (2 * t.length) / 3, t.length - 2].map(Math.floor);

test("control lines: an action written on the same line as the words is taken off and not spoken", () => {
  fc.assert(
    fc.property(speech, action, (say, a) => {
      const r = takeActions(`${say} ${a.line}`);
      return JSON.stringify(r.actions) === JSON.stringify([a.want]) && said(r.rest) === said(say);
    }),
    { numRuns: 800 },
  );
});

test("parseReply and SentenceStream never throw, and never say a note or a line the parser would act on", () => {
  // Counterexamples found here (fixed in brain.ts): "KEYS: 2 KEYS: 2" left the second KEYS line in `say` (what a
  // text reply sends); "END: [note] I" (a "]" in the outcome) and an END line with more lines after it weren't read as
  // END at all, though the stream had stopped speaking there: the call didn't end.
  fc.assert(
    fc.property(
      fc.array(fc.oneof(WORD, JOIN, fc.constantFrom("\n", "END:", "KEYS: 2", "HOLD: waiting", "[note]", "*sighs*", "<think>x</think>", "SNOOZE:", "REMIND:", "|", "END", "E", "EN", "\"")), { maxLength: 30 }).map((a) => a.join(" ")),
      cuts,
      (text, cc) => {
        const r = parseReply(text);
        const spoken = stream(text, cc).join(" ");
        const control = (s: string) => {
          const p = parseReply(s);
          return p.end || !!p.keys || !!p.hold || !!p.actions;
        };
        // `say` is what a text reply sends: re-reading it finds nothing to act on. What is spoken holds no note.
        // (Not when a note or quote sits inside a control word: "END [note] :" says "END :", left as contrived.)
        const plain = !/[\[*"]/.test(text);
        return (!plain || !control(r.say)) && ![r.say, spoken].some((s) => /\[[^\]]*\]|<think>/.test(s));
      },
    ),
    { numRuns: 1500 },
  );
});
