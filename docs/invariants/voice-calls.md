# Invariants: voice and calls

Area: `core/src/voice/` (spoken text, the sentence chunker, always-on, speech prefetch, the Google voice's monthly
count), `core/src/calls/` (end rules, control lines, per-call limits, caller matching), and the phone's port of the
always-on filter (`android/.../assistant/AlwaysOn.kt`).

Tests: `core/test/props/voice-calls-*.test.ts` (eight files, about 4 s of test time, under 8 s of wall time with
process start-up) and `android/app/src/test/java/dev/jarvis/app/assistant/AlwaysOnAgreementTest.kt`.

Labels: **Proved** means an exhaustive check over a finite domain, a z3 proof, or a short written proof. **Property-
tested** means fast-check found nothing in the stated number of runs; it is not a proof. **Counterexample** means a
case was found where the rule fails.

## Bug catalog

| Source | What went wrong | Rule it broke | Property / test |
|---|---|---|---|
| c634a59 | A huge ordinal ("1000…0th", about 400 digits) became Infinity, `BigInt` threw, and the rest of the reply went silent | The normaliser never throws | `speech`: "normalizeForSpeech and prepareChunk never throw" |
| 5e47126 | A call dropped the start of a sentence that had a dot inside a word or number ("$12.50", "3.5") | Every word before a control line is spoken exactly once | `control`: "ordinary speech … never ends the call or acts" (streamed words = written words, any delta split) |
| 04d499d | "On the 21st of March" was said "on the the twenty-first" | Dates bring their own "the" once | `speech`: "every ISO date 2000-2100 … never 'the the'" (proved, 36,890 dates) |
| 04d499d | Flight numbers in pairs, "10k" as thousands, "USB-C" | Wording choices | Not expressible beyond the example table: there's no general rule for how a flight number is said. "10k" is partly covered by "leaves no digit behind" |
| 3ab090d | Phone numbers were read as quantities | A phone number is read digit by digit in every format | `speech`: "a phone number is read digit by digit in every format" |
| 9e1907f | "Please don't hang up, I'm transferring you" ended a call | A negated stop phrase never stops a call | `endrules`: "\"don't hang up\" and other negated stop phrases never stop a call" (fails on the code before 9e1907f) |
| 9e1907f | "Thanks, and can you also tell him…" and "Okay, later today…" ended a call | The last closing phrase decides; words that carry on aren't a wrap-up | `endrules`: "a closing phrase followed by words that carry on isn't a wrap-up" (fails on the code before 9e1907f) |
| 9e1907f | A sleepy "okay" ended a wake-up call | A negated "I'm up" never ends one | `endrules`: "a wake-up call isn't over on a negated 'I'm up'" (the lone "okay" stays an example test) |
| 9e1907f | Recorded "Thank you for calling X" on hold; "no problem, go ahead" as a spoken yes | Phrase heuristics | Not expressible: the rule is the phrase list itself (example tests in `calls-hold.test.ts`, the yes/no tests) |
| b85c26b | "Can you hear me clearly?" + END hung up on the answer | A reply ending in a question never ends the call | `control`: round-trip ("ends iff END was written and the words don't end in ?"); `endrules`: "a question never closes a call" |
| 0de8bea, aff4b79, 0823f85, a7c9565 | No goodbye before hanging up; END on the opening turn; a failing voice; a stuck hang-up | Call session state machine with real timing | Not expressible as a pure property: `CallSession` needs the audio, line and timers; covered by the simulated-call tests (`calls-endrules`, `calls-turns`) |
| fdc907d | Errand calls hung up on the first "okay" | Only a goodbye, thanks or "that's all" closes a third-party call | `endrules`: "neutral talk then a closing phrase last is a wrap-up" with the carry-on property |
| fdc907d | The model's notes to itself were spoken | Self-talk is never spoken | Not expressible beyond the phrase list (`isSelfTalk`); `control` checks it never throws |
| 133ccbf | Retries could count a sentence twice; a lost usage file could run up a bill | Each sentence counted once, only when Google may have it; unreadable count = used up | `usage`: both tests (a model of request(), with 429/500/timeouts/drops/connect failures) |
| a3d68a1 | A long reply sent every queued sentence to Google at once, so a cut-short reply had been billed | At most PREFETCH_AHEAD sentences fetched ahead; nothing after a stop | `prefetch` (state machine; fails when the window check is removed) |
| ac45a27, 43eda1a | A lone word in the open window went to the model | Noise and lone words aren't taken | `alwayson`: "noise, fillers and a lone word are never taken" |
| eb27abb | "Stop" while replying | A stop word is taken while a reply is under way | Covered by the monotonicity property (`replying` only adds) and the agreement table |
| 4cb0207 | "Oh nothing, it's good, never mind" left the call silent | A wave-off closes a call to the owner | `endrules`: second half of "…closing phrase last is a wrap-up" (`dismisses`) |
| 517feef | The model's "Say that time back to them." showed in Done on the call | Notes for the model stay out of what the user reads | Not covered here: one constant stripped in two places (example test in `calls-scheduled.test.ts`) |
| dacb13b | The wake-up backup alarm set at hh:mm:59 rang the next day | A whole minute, 60-120 s ahead | `limits`: backup alarm time, proved for every millisecond of a minute |
| 26deecc | `sendText` typed before the old messages showed | Live page timing | Not expressible: a third party's page |
| 268bdd5 | A bare number twice on the approval card | Display wording | Not covered (example test) |
| uncommitted (earlier agent) | "I can send it by end-of-day." ended the call ("of-day." as the outcome) and the stream stopped at "by"; "your keys: on the table" stopped the stream | END only in capitals mid-line (any case at a line start); KEYS/HOLD only in capitals | `control`: "ordinary speech … never ends the call or acts". Checked: fails on HEAD's `brain.ts` with "I end-of-day I. I I." |
| 1.19.1 | A lost `played` report left Argus "speaking" for ever: the time left never went below the grace, and late ticks moved the deadline | The wait for the end of a reply always ends | Not covered here (example test "a lost played report…" in `voice-pipeline.test.ts`) |
| found here | See "Counterexamples fixed" below | | |

## Invariants

### Calls: control lines (`calls/brain.ts` parseReply, takeActions, SentenceStream)

1. **Ordinary speech never acts.** Sentences made of everyday words, including lower-case "end", "keys", "hold",
   "list", "remind", "call", "do" followed by ":" or "-", never set `end`, `keys`, `hold` or actions, and every
   letter is kept in `say`. Property-tested (1,500 runs). Residual case: a line that *starts* with "End:" or
   "End-of-day" is an END line on purpose (the model writes "End: …" too).
2. **Streamed = parsed.** For any delta split, the letters the stream hands the voice equal the letters of `say`
   (`control`, tests 1 and 2). Property-tested.
3. **Round trip.** Words + any sequence of SNOOZE/REMIND/CALL/FOLLOW/LIST/LOOK/DO/LATER lines + an optional END (before or
   after the actions) parse back to exactly those actions in order, the same outcome, and the same words; the call
   ends iff END was written and the words don't end in "?". Property-tested (1,200 runs). Also an action on the
   same line as the words is taken off (800 runs).
4. **Nothing is said that the parser acts on.** On a token soup of control words, notes and quotes: no throw; neither
   `say` (what a text reply sends) nor the spoken stream holds a bracketed note or `<think>`; re-reading `say` finds
   no control line. Property-tested (1,500 runs). Counterexamples found, fixed (below). One contrived case left: a
   note inside a control word ("END [note] :") leaves "END :" in `say`, because notes are removed after END is read.

### Calls: end rules (`brain.ts`, `session.ts isBackchannel`)

5. A text ending in "?" is never a wrap-up, wave-off or acknowledgement. Property-tested (1,500).
6. Trailing off ("," "-" "—" "..." "…") never closes. Property-tested (800).
7. A closing phrase followed by carry-on words ("but", "also", "can you", "wait", …) and neutral words is not a
   wrap-up. Property-tested (2,000).
8. Neutral words then a closing phrase last is a wrap-up and an acknowledgement; a wave-off last is a dismissal; with
   straight or curly apostrophes. Property-tested. Counterexample found, fixed (curly apostrophes).
9. A negated stop phrase ("don't hang up", "before you hang up", "if you hang up") never stops a call; "Please hang up."
   always does. Property-tested (2,000).
10. "No, make it Thursday" (but/instead/make it/rather/actually/how about/what about) is never a no to an offer; a plain
    no with neutral words is. Property-tested (1,500).
11. A negated "I'm up" never ends a wake-up call. Property-tested (500).
12. More than three words, or a question, is never a backchannel. Property-tested (1,500).
13. All end-rule checks are total (never throw) and give the same answer with straight or curly apostrophes.
    Property-tested (3,000).

### Calls: what one call can set up (`scheduled.ts` action, newCall)

14. Whatever actions the model writes, in any order and number: at most one call-back (none on a call they made), two
    new calls, three reminders, four follow-ups, ten list items; every call set is 30 s to 60 days away; a call-back is
    1-60 minutes away and exactly one deeper than the call it came from, never past MAX_SNOOZES; no reminder is in the
    past. Property-tested (800 runs, with NaN, Infinity and negative minutes). Checked: fails when the per-call call
    limit or the 60-day bound is removed.
    Note, not a bug: a SNOOZE over 60 minutes becomes a new call and so isn't counted against MAX_SNOOZES; each call
    can set two more, so a chain of calls can go on as long as the owner keeps asking on each one.
15. The wake-up backup alarm time `ceil((now + 60 s) / 1 min) · 1 min` is a whole minute, at least 60 s and less
    than 120 s ahead. Proved: exhaustive over all 60,000 millisecond offsets in a minute; the formula is invariant
    under shifting `now` by whole minutes, so that covers every integer `now` below 2^53. (Transcribed from
    scheduled.ts; the test names the line.)

### Calls: caller matching (`gvweb/page.ts`)

16. Your number is recognised in all 16 formats (with direction marks, panel words, the spelled-out label, each on its
    own line), whichever format Settings holds. Property-tested (4,000). Counterexample found, fixed (below).
17. Another number, two numbers, or no number is never Your number; one wrong digit is refused in every format; a
    Your number under 10 digits matches nothing; `ringNames` still finds Your number among two. Property-tested.
18. `plainNumber` is idempotent and only drops a leading 1 from 11 digits. Proved (written): its output has 11 digits
    only when the input's 11 digits didn't start with 1, and then it's returned unchanged; otherwise the output is
    unchanged by a second pass. Also property-tested. `numbersIn` only returns 10-15 digit strings.
19. `shapeOf` (what the log keeps) never holds a digit and is at most 240 characters. Proved (written: every `\d` is
    replaced, then sliced to 240); property-tested.
20. `labelMatchesNumber` accepts exactly the number, with or without the leading 1. Property-tested.

### Voice: spoken text and the chunker (`voice/text.ts`)

21. `numberToWords` round-trips (read back by a small parser in the test). Proved for 0-99,999 in both styles;
    property-tested to ±10^18.
22. Ordinals 0-99,999 are all different words, and years 1000-9999 too. Proved (exhaustive).
23. Every minute of the day is said differently: 1,440 24-hour times and 1,440 a.m./p.m. times. Proved (exhaustive);
    none leaves a digit.
24. Every ISO date 2000-01-01 to 2100-12-31 after "On the" is said without a digit, without "the the", and no two the
    same. Proved (exhaustive, 36,890 dates).
25. `normalizeForSpeech` and `prepareChunk` never throw. Property-tested (3,000, up to 200 tokens of digits, symbols and
    units) plus the four huge inputs from c634a59.
26. A phone number in 8 formats after "call", "dial", "text", "my number is", … is read as exactly its digits in order,
    never with hundred/thousand, "plus" iff it starts with "+". Property-tested (2,500).
27. Sentences of words, numbers, decimals, percents, money, temperatures, ordinals and years leave no digit.
    Property-tested (3,000).
28. Normalising the normaliser's output changes no word. Property-tested (2,000). Not exactly idempotent: "0% - -" →
    "zero percent, -" → "zero percent," (a stray dash, not spoken). Left: cosmetic.
29. **The chunker loses and duplicates nothing:** every letter and digit written is spoken exactly once, for any
    delta split, with or without `commit()`, at 1-3 sentences a chunk; every chunk is trimmed and speakable.
    Property-tested (2,500, texts up to 160 tokens with abbreviations, decimals, initials, list markers).
30. Fenced code is never spoken and the words around it all are. Property-tested (1,500).
31. A run-on with no punctuation, streamed word by word, never gives a chunk over the 260-character cap.
    Property-tested (800). (With the whole text at once a single sentence can be longer: the cap is only for text
    with no sentence end.)
32. `isRepeatRequest`, `endsMidThought`, `isClosingWord` never throw. Property-tested.

### Voice: speech prefetch and the monthly count

33. At every point, the sentences fetched (prefetched or being said) are at most PREFETCH_AHEAD past the ones the voice
    has started, and after a stop nothing more is fetched. Property-tested as a state machine (300 runs of up to 25
    steps: push, commit, the voice answering, stop). Checked: fails with the window check removed.
34. The month's count equals a model of `request()`: a sentence is counted once, only for an answer, a timeout or a
    dropped connection, never for an error answer or a connect failure; nothing is sent at the cap or while held; a
    cached sentence costs nothing; the file on disk equals the count in memory. Property-tested (120 runs of up to 6
    sentences, 429/500 back-offs on simulated time). Checked: fails when each attempt is counted.
35. Sentences sent one at a time pass the cap by less than one sentence, and so never reach the free 1,000,000.
    Proved (written): a sentence is sent only while `chars < MONTHLY_CAP`, and adds its own length, so the count
    after it is below `MONTHLY_CAP + length`; with 50,000 characters between the cap and the free tier, any
    sentence the chunker makes (at most a few hundred) stays inside. Also checked in the usage property. Not proved
    for concurrent requests: the current sentence and two prefetches can each pass the check before any is counted,
    so the overshoot is bounded by three sentences; still far inside the margin.
36. A usage file and backup that can't be read let nothing out; a readable one is used. Property-tested (150 runs over
    random text, partial JSON, wrong types, old months, negative counts).

### Voice: always-on (`voice/alwayson.ts`, `AlwaysOn.kt`)

37. More context never drops what less context took: the verdict is monotone in `named`, `allowLone`, `replying`,
    `recent` and the topic. Property-tested (4,000).
38. Fillers and noise are never taken without the name or something waiting on them, even mid-conversation.
    Property-tested.
39. A mode command is the whole utterance, give or take fillers and the name; one more real word ("… for the
    doorbell") makes it a request. Property-tested (1,500).
40. `tooQuiet` is "under the floor, or (with 5+ levels) 22 dB under the median", and louder speech is never too quiet
    when quieter speech wasn't. Proved with z3 (monotonicity over the reals for the transcribed condition) and
    property-tested that the transcription is the code (3,000).
41. `speechLevelDb` is between -120 and 0 dBFS for samples in [-1, 1], and scaling by k adds 20·log10 k. Proved
    (written: the mean of squares is in [0, 1], plus 1e-12) for the bounds; property-tested for the scaling.
42. **The phone agrees with the PC.** On a 2,700-row table of generated utterances and contexts (with NBSP, curly
    apostrophes, accented, Turkish and non-BMP letters), the Kotlin verdicts and mode commands equal the TypeScript
    ones. The TS test re-checks the table against `alwayson.ts`, the Kotlin test against `AlwaysOn.kt`, so a change on
    either side fails one of them. Counterexample found, fixed (below).

## Counterexamples fixed

1. **Your own ring not picked up** (`gvweb/page.ts`). The +number shape crossed line breaks: "+1 200 200 0000" with
   "(200) 200-0000" on the next line read as a second number "12002000000200", so `ringIsFrom` said no. Fix: a +number
   stays on its line (`[\d \t().\-]` instead of `[\d\s().\-]`). Test: `numbers`, first property (fails on the old regex).
2. **A second KEYS or HOLD line kept in `say`** (`brain.ts`): "KEYS: 2 KEYS: 2" left "KEYS: 2" in `say`, which is what
   a text reply sends. Fix: every KEYS and HOLD line is removed (the first KEYS is still the one pressed).
3. **An END the stream obeyed but the parser didn't** (`brain.ts`): "END: [note] I" (a "]" in the outcome) and an END
   line with more lines after it weren't read as END, though the stream had stopped speaking there, so the call didn't
   end (and a text reply sent the END line). Fix: the first END line ends the reply, as the stream already did; a
   closing "]" with no matching "[" is dropped from the outcome. Test: `control`, fourth property.
4. **Curly apostrophes** (`brain.ts`): "That’s all." wasn't a wrap-up, "I’m good." not a decline, "It’s fine, never
   mind." not a wave-off, though `askedToStop` and `saysAwake` already read curly apostrophes. Fix: `wrapsUp`,
   `dismisses`, `acknowledges`, `declinesOffer` read them as straight ones. Test: `endrules`.
5. **The phone dropped letters outside the BMP** (`AlwaysOn.kt plainWords`): "𝒜 go that42 dentist the" was a request on
   the phone and "same topic" on the PC; "𝒜" alone was "empty" on the phone, "one word" on the PC. Fix: test letters
   by code point. Test: `AlwaysOnAgreementTest`.

The uncommitted `brain.ts` change left by the earlier agent (END only in capitals mid-line; KEYS/HOLD in capitals in
the stream) is right and kept; `control`'s first property shows the bug on HEAD.

## Counterexamples left for the owner

1. **Caller matching, extra digits on the line** (`gvweb/page.ts`), kept as a documenting test:
   - "(415) 555-2100-0" is accepted as Your number (the match stops at the tenth digit).
   - "Incoming call +44 1234 415 555 2100" (16 digits, not a valid number) is accepted: the long run is dropped and
     the 10 digits at its end read as Your number.
   - "+1 415-555-2100 0:05" (a timer on the same line as a +number) is refused: read as one longer number.
   Not fixed: tightening the first two could refuse the owner's own ring if Google Voice ever writes a time or a code
   beside the number, and caller ID can be faked anyway (no PIN is the owner's choice). The third would only matter
   if the panel puts digits on the same line as a +number, which hasn't been seen.
2. **"End-of-day…" at the start of a line** still ends a call ("End:" at a line start is an END line on purpose).
3. **Not exactly idempotent normaliser** (cosmetic, a stray dash): see invariant 28.
4. **"END [note] :"** leaves "END :" in `say` (contrived): see invariant 4.

## Files changed

- `core/src/calls/brain.ts`: the kept END/KEYS/HOLD change; every KEYS/HOLD line removed from `say`; the first END
  line ends the reply and its outcome may hold "[…]"; curly apostrophes in four end-rule checks.
- `core/src/calls/gvweb/page.ts`: a +number stays on its line.
- `android/app/src/main/java/dev/jarvis/app/assistant/AlwaysOn.kt`: letters by code point.
- New: `core/test/props/voice-calls-{alwayson,control,endrules,limits,numbers,prefetch,speech,usage}.test.ts`,
  `android/app/src/test/java/dev/jarvis/app/assistant/AlwaysOnAgreementTest.kt`,
  `android/app/src/test/resources/alwayson-agreement.tsv` (generated once from `alwayson.ts`; regenerate it if the
  desktop's rules change on purpose, and change `AlwaysOn.kt` the same way).
