# Invariants: time and data

Area: spoken times and holidays (`calendar/when.ts`), repeats and linked calendars (`recurrence.ts`,
`calendar/ics.ts`, `calendar/zone.ts`), timers and reminders (`timers.ts`), phone alarms on the calendar
(`alarms/phone.ts`), the money ledger (`money/`), stock arithmetic (`markets/`), watchers (`watchers/`), opening hours
(`tools/data/hours.ts`), notices and their judgement (`notices/policy.ts`, `proactive/interrupt.ts`,
`proactive/judge.ts`, `proactive/commitments.ts`), news ranking (`briefing/news.ts`) and study (`learning/decks.ts`).

Tests: `core/test/props/time-data-*.test.ts` (when, recurrence, ics, timers, money, watchers, markets, notices,
misc): 60 tests. Alone each file takes 0.36–1.4 s (when 1.4 s, timers 1.3 s; the rest under 0.7 s). Run together
they take about 1.5 s of wall time. They use no network and no ports. Files that need fixed DST rules set `TZ`
themselves.

Labels: **Proved** means one of two things: exhaustive over a finite domain, or a written proof from the code where
noted. **Property-tested** means fast-check found nothing in the stated runs. **Counterexample** means a real input
broke the rule.

## Bug catalog

| Source | What went wrong | Property / test |
|---|---|---|
| c3c88cb | "about 5 people" read as 5 o'clock | when: "a count after about/around isn't a time" |
| 0777f4c | A bare "3:45" in a reminder wasn't the next 3:45 | when: "reminder bare time = the next am/pm instance" |
| 0777f4c | A local ISO date wasn't read as 09:00 local | when: "an ISO date is 09:00 local" |
| 0777f4c | "tomorrow" said after midnight | when: day phrases never in the past (exhaustive, below) |
| 005b1b3 | A weekday name beat a written date ("Friday 5 Dec" on a Thursday) | when: "a written date beats a weekday" |
| 5bbe677 | Spoken times, holidays, "a week from Friday", half-read refusals | when: parseWhen totality; holiday properties; `unreadWhen` digit closure |
| info.md ("7 tonight" once read as 20:00) | A half-read time | when: "unreadWhen: a leftover digit or time word is refused" |
| d6cfec5 | BYSETPOS=-1 ignored; UNTIL without Z read as UTC | ics: "BYSETPOS=-1 is the last weekday", "UNTIL without Z in the event's zone" |
| d6cfec5 | Linked calendar repeats over DST | ics: "expandRrule ascending, wall time kept (or moved ≤ 60 min forward in a gap)", window split invariance |
| 3119a5c | Snoozing a reminder that hadn't gone off pulled it to now + 10 | timers: "snooze = max(due, now) + m" |
| a55be30 | Non-finite times or times past 5 years were stored | timers: "non-finite or > 5 y refused before storing" |
| 1c51cb1 | Snoozing a fired one-off didn't bring it back | timers: "snooze of a fired one-off works within 12 h, refused after" |
| 1d7f1f7 | Skip, undo cancel, missed one-offs, wall-clock sweep | timers: random op sequences, "nothing overdue left pending, no run fires twice, a missed run is reported once and never both fired and missed" |
| 15f0aaa (1.12) | Monthly and yearly repeats | recurrence: month-end (exhaustive), Feb 29 (exhaustive), chain = day-by-day enumeration |
| 7ecd7a0 | FedEx SmartPost 20-digit numbers failed their check | watchers: "SmartPost 92 passes" |
| e8a49ad | Order, invoice and account numbers taken as tracking numbers | watchers: "shipping text only gives numbers whose check digit fits, never a labelled order number" |
| 15a5d12 | Price watchers too chatty; a model's guess notified | watchers: price notices model |
| f7e51e9 | London stocks in pence read as pounds | markets: "minor-unit quotes are divided by 100 and the result is a fixed point" |
| b9d45c2 | "food" stored as Food, invisible to "spent on food" | money: "a category given in chat is stored under a name the spending question counts" |
| 2bf1774 | Budgets notify at 80% and 100% | money: "at most one per threshold per budget per month, never 80% after 100%" (holds on the old code too: `markTold` marks the 80 key with the 100) |
| 7b5744c | "failed" in a chat title became a news interest | Not expressed: it's a word list (`chatInterests`), already a table test in `briefing-news.test.ts` |
| f367a0e | Vague topics like Space not matched by their words | news: the cap property runs with topic words; matching itself is a table test |
| 48e684c | Only the first outlet of a story named | news: "every headline lands in exactly one story" (clusterStories partition) |
| 6fb43bf | Briefing retry didn't gather its data again | Not expressible: briefing orchestration over live sections, no pure rule |
| e44662b | The model wasn't told the weather service didn't answer | Not expressible: the model's wording |
| 9114fe9 | The model put the verb in "where" | Not expressible: the model's wording |
| 7bfaad4 | A calendar linked twice shows twice; the 2,000-event cap broke one loop | Not expressed: needs a CalendarService with feeds (covered by `jarvis-calendar.test.ts`) |
| 211179d | Alerts before linked calendars' events | Not expressed: alert scheduling over CalendarService (covered by existing tests) |
| 4db3720 | Habit kinds, promise duplicates | notices: "commitment similarity in [0,1], symmetric". The habit kinds are model-facing words |
| 0ce40e6 | call_after, notice switches | Not expressed here: covered by `reminder-calls.test.ts` (simulated calls) |
| info.md (money) | Haiku tries `kind: "expense"` | Not expressible: model behaviour |
| info.md (watchers) | Carrier pages block plain fetches | Not expressible: live sites |

## Invariants

### Spoken times and holidays (`calendar/when.ts`)

| Invariant | Status | How | Test |
|---|---|---|---|
| `parseWhen` is total: any text gives a valid date, a valid time and a duration ≤ 14 days, or nothing | Property-tested | random phrases and fragments | when: totality |
| `normalizeTimeWords` is idempotent, as its doc says | **Counterexample, fixed** | "12 ish ish half", "3 ish o'clock": one pass's output fed an earlier rule. Now the rules run to a fixpoint | when: idempotence |
| A day phrase ("tomorrow", "next Friday", "the middle of the week", "mid next month"…) is never in the past | **Proved** (exhaustive: every day 2024–2031 × 39 phrases) | found two counterexamples, fixed (below) | when: day phrases |
| "tonight" with an hour 5–12 or midnight lands in [17:00 today, 05:00 tomorrow) | Property-tested after the fix (400 runs over hours, minutes and days) | | when: tonight |
| Easter matches Oudin's algorithm; the floating holidays fall on their weekday and in their week | **Proved** (exhaustive: Easter 1583–4099, the others 1900–2200) | | when: holidays |
| `isUsPublicHoliday` gives exactly 11 days a year | **Proved** (2020–2060) | | when: holidays |
| A holiday asked for by name is never in the past and at most 400 days ahead | Property-tested (1,000 runs) | Easter can be 377 days out, so 366 was wrong | when: holidayDate |
| A leftover digit is always refused by `unreadWhen` | Property-tested | | when: unreadWhen |
| A reminder at midnight or "12 tonight" never fires this morning | Property-tested after the fix | | when: midnight |

### Repeats (`recurrence.ts`, `calendar/ics.ts`)

| Invariant | Status | How | Test |
|---|---|---|---|
| `nextOccurrence` is strictly after the time asked, on a day the rule allows, at its wall time, and the first such | Property-tested (America/New_York) | a 400-day day-by-day enumeration as the oracle, interval rules included | recurrence |
| Monthly on the 29th/30th/31st/last runs exactly once a month | **Proved** (exhaustive 2000–2100) | | recurrence |
| Yearly on 29 Feb runs on the 28th in other years | **Proved** (2000–2400) | | recurrence |
| A daily repeat runs once a day across DST at 00:30/01:30/02:00/02:30/03:00 | **Proved** (exhaustive 2020–2030, New York, London, Lord Howe's 30-minute shift) | | recurrence |
| `parseRepeat`'s output is already valid | Property-tested | | recurrence |
| `expandRrule` gives ascending times, keeps the wall time (or moves ≤ 60 min forward in a gap), and splitting the window changes nothing | Property-tested over 6 zones incl. Santiago and Lord Howe | | ics |
| `toRrule`/`fromRrule` round trip | Property-tested | | ics |

### Timers (`timers.ts`)

| Invariant | Status | How | Test |
|---|---|---|---|
| After a sweep nothing overdue is pending; no run fires twice; a missed run is reported once and never both fired and missed | Property-tested | random create/sleep/snooze/skip/cancel/restore sequences on a fake clock | timers |
| Snooze = max(due, now) + minutes | Property-tested | | timers |
| Non-finite times and times over 5 years away are refused before anything is stored | Property-tested | | timers |

### Phone alarms (`alarms/phone.ts`)

| Invariant | Status | How | Test |
|---|---|---|---|
| `nextClock` is after the time asked, on an allowed day, at hh:mm (an hour later in a spring-forward gap), and nothing earlier qualifies; the repeated fall-back hour rings once | Property-tested (2025–2031, New York) plus both DST nights as examples | | misc |
| `occurrencesOf`: ascending, none twice, all in range, none after a cancel, each a `nextClock` step | Property-tested | | misc |

### Money (`money/`)

| Invariant | Status | How | Test |
|---|---|---|---|
| A category stored from chat is counted by the spending question for the same word, and storing it again is stable | **Counterexample, fixed** | "eating  out" (two spaces) was stored as "Eating out" and never counted | money |
| A budget never covers Income or Transfers; its key is its name lower-cased | Property-tested | | money |
| My details refuses any Luhn card number of 13–19 digits, plain or grouped, with text, a CVV or an expiry after it | **Counterexample, fixed** | "4111 1111 1111 1111 123" and "4111111111111111 12/27" were accepted | money |
| My details refuses any valid IBAN, compact or grouped, in any case | **Counterexample, fixed** | compact IBANs (GB82WEST12345698765432, DE89…) and Norway's 15-character IBAN were accepted | money |
| A dashed SSN is refused anywhere | Property-tested | | money |
| Budget notices: one per threshold per budget per month, only when reached, never 80% after 100% | Property-tested | | money |

### Watchers (`watchers/`)

| Invariant | Status | How | Test |
|---|---|---|---|
| GS1 mod 10 catches every single wrong digit | **Proved** (from the weights: 3a ≢ 3b and a ≢ b mod 10 for a ≠ b, all 2×90 pairs) and checked on the code | | watchers |
| Every body has exactly one fitting check digit (GS1, FedEx 12, UPS, S10); DHL exactly one in 0–6 | Property-tested | | watchers |
| Shipping text yields only numbers whose check digit fits, never a labelled order/invoice/account number | **Counterexample, fixed** | in "DHL parcel … 1ZF9113H2972154765" the last ten digits of the UPS number became a DHL watcher | watchers |
| A parcel's status never moves back, apart from a delivery problem | **Proved** (all 36 pairs) | | watchers |
| A price notice: a model's guess never notifies or sets the low; with a target, once per crossing; without one, only a new low ≥ 3% under | Property-tested | | watchers |
| `parseAmount` reads back what `Intl.NumberFormat` writes in 9 locales × 4 currencies | **Counterexample, fixed** | Swiss "CHF 1’299.00" read as 1 | watchers |
| Backoff = min(24 h, interval × 2^failures): monotone and bounded | **Proved** (written: one expression in `watchers/service.ts`, both factors monotone, capped by `min`) | | — |

### Markets (`markets/`)

| Invariant | Status | How | Test |
|---|---|---|---|
| Minor-unit quotes (GBp/GBX, ZAc, ILA) divide by 100; the result is a fixed point (pounds are never read as pence) | Property-tested | | markets |
| `bigMoney`: the figure is under 1000 and within half a printed digit of the value | **Counterexample, fixed** | 999.7e9 read "$1000B", 999,600 "$1000K" | markets |
| `dcfValue` increases with growth; `impliedGrowth` inverts it to 1e-9 | Property-tested | | markets |
| `closeAt` equals a linear scan | Property-tested | | markets |
| `maxDrawdown` ∈ [−100, 0], 0 when the prices only rise, equal to the worst fall from any earlier high | Property-tested | | markets |
| `median` ignores order and non-finite values and splits the values in half | Property-tested | | markets |
| `cagr` compounds back to the end value | Property-tested | for falls above 99.9% a year, floating point rounds 1 + r to 0, so only r ≥ −100 is checked there | markets |

### Notices (`notices/policy.ts`, `proactive/interrupt.ts`, `proactive/judge.ts`)

| Invariant | Status | How | Test |
|---|---|---|---|
| Quiet hours never speak; nothing is spoken away from this PC, while busy or focused, or where the policy wouldn't | **Proved** (exhaustive: 128 fact sets × urgent × 6 sources × 25 scores × focus × budget = 153,600 cases) | | notices |
| An urgent notice is always given, unless it has expired or was already given; the judged layer never takes that away | **Proved** (same exhaustive check) | | notices |
| A non-urgent notice that came from the phone (digest, delivery, place) is never sent back to it | **Proved** (same) | | notices |
| A non-urgent notice that doesn't break through is never given with the hour's budget used up, at importance 1, or to the PC while focused | **Proved** (same) | | notices |
| Expired notices and notices given in the last 24 h are dropped, whatever the facts | **Proved** (all 128 fact sets) | | notices |
| In any sliding hour at most `perHour` non-urgent notices that don't break through are given, and at most 2 per 10 minutes | **Proved** (written: the engine adds every non-urgent delivery to `given`; one given at t needs fewer than perHour in (t − 1 h, t], and every earlier delivery in an hour-long window lies there) and property-tested on random timelines | | notices |
| The rules' score is 1–5 for any rating | **Counterexample, fixed** | `importance: NaN` (or ±Infinity) went through `clamp` and gave NaN | notices |
| The model moves a score by at most 2 and stays within 1–5 | **Proved** (exhaustive over the integer scores and odd model answers) | | notices |
| Commitment similarity ∈ [0, 1], symmetric, 1 for the same words | **Proved** (written: it's Jaccard over word sets) and property-tested | | notices |

### News, opening hours, study (misc)

| Invariant | Status | How | Test |
|---|---|---|---|
| `rankStories`: at most n stories, best first, none twice; a topic goes over max(2, ⌈n/3⌉) only when every story left out was over its own topic's cap | Property-tested | | misc |
| `sameStory` is symmetric; `clusterStories` partitions the headlines | Property-tested (symmetry is also immediate from the code) | | misc |
| Opening hours: "closes in N" means open until then and closed at that minute; "opens in N" the reverse; `closesSoon` ⇔ open and N ≤ 60 | Property-tested (generated opening_hours values, 2025–2027) | | misc |
| SM-2: EF ≥ 1.3, a wrong answer starts again, right answers never shorten the interval, a better grade is never sooner | Property-tested | | misc |
| SM-2 intervals are bounded | **Counterexample, fixed** | EF has no ceiling. About 16 right answers in a row (timed quizzes re-ask cards early) put a card 184 million days out, past what a Date can hold. It is now capped at 36,500 days, Anki's own limit | misc |

## Counterexamples fixed

1. **"12 tonight" read as noon.** "At 12 tonight" was read as noon today; `hour()` now reads it as midnight.
2. **"Midnight tonight" read as this morning.** "Midnight tonight" and "tonight at midnight" were read as 00:00 this morning, so the reminder fired at once or was reported as missed. Now they mean the next day's 00:00 (`when.ts`).
3. **"The middle of the week" in the past.** It gave a Wednesday that had already passed, for example yesterday on a Thursday. It now gives next week's Wednesday.
4. **"Mid next month" read as the whole month.** It was read as all of next month, and then refused as half-read. It is fixed by the `mid` lookbehind.
5. **`normalizeTimeWords` wasn't idempotent.** Its doc said it was. It now runs its rules to a fixpoint.
6. **A card number with a CVV or expiry after it wasn't refused** by My details. It is now refused (`money/profile.ts`, which adds a check and removes none).
7. **Compact IBANs and Norway's 15-character IBAN weren't refused.** There is now a length table plus a mod-97 check.
8. **"eating  out" (two spaces) was invisible to the spending questions.** Whitespace is now collapsed (`money/categories.ts`).
9. **Swiss "1’299.00" was read as 1** (`watchers/util.ts`).
10. **A UPS 1Z number gave a bogus DHL watcher.** Its last ten digits were taken as a DHL number (`watchers/package.ts`).
11. **`bigMoney` printed "$1000B".** It now chooses the unit after rounding (`markets/analysis.ts`).
12. **`rulesScore` gave NaN for a NaN or infinite rating.** Such a rating is now treated as none (`proactive/judge.ts`).
13. **SM-2 intervals were unbounded.** They are now capped at 100 years (`learning/decks.ts`).

## Added with the 1.19.1 review fixes (2026-12-15)

- `time-data-timers`: a length built from parts parses to their sum; with any unreadable word it is null, never a partial sum.
- `time-data-sync` (lists) and `time-data-sync-calendar`: a phone with an offline queue and a skewed clock, the PC, lost answers, cut-off replays and PC restarts against a reference model. Phone-only edits end as made, a replay sent twice changes nothing, the later change in real time wins per item (per series for the calendar), nothing removed comes back, no stored time is in the PC's future. The lists file allows one lost answer in a row (the phone writes its `sent` mark to disk before each request); a 1.19.0 phone whose add and later edit arrive either side of a PC restart can still lose the edit (pinned case).
- `time-data-money-import`: importing the same statement again adds nothing and changes no amount, direction, currency or status; the Spent / Received answer only turns rows the file doesn't explain.

## Counterexamples left for the owner

- **A 21-digit tracking number starting 92–95 is taken with no check digit at all.**
  - `checkDigitOk` returns `undefined`, and `findTrackingNumbers` accepts that.
  - Test: "counterexample kept for the owner" in the watchers file.
  - Requiring a check would drop numbers that might be real.
- **Away from the PC in a meeting, a notice that matters still goes to the phone.** The same happens while Argus is on a call for you.
  - The notice is non-urgent with importance ≥ 3.
  - `interrupt.ts` says a focused user's non-urgent notices are held, but its "away → phone" branch doesn't look at focus.
  - Changing it would make phones quieter during meetings, a change the owner would notice.
  - Test: "counterexample kept for the owner" in the notices file.
- **"1–4 tonight" reads as 13:00–16:00.** Whether the night means 1 am or 1 pm there is a judgement call.
- **The SSN check covers only the dashed form.** "123 45 6789" and "123456789" are accepted. Refusing every 9-digit run would also refuse ordinary numbers.
- **Weaknesses in the carriers' own check-digit algorithms, not Argus's code:**
  - GS1 misses a swap of two neighbouring digits that differ by 5.
  - UPS's doubled positions miss a substitution that differs by 5.
  - FedEx's `% 10` merges residues 0 and 10.
- **`sm2` with a NaN grade gives a NaN EF.** Its only caller (the study tool) refuses non-finite grades first.
