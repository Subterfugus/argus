/**
 * Reminder times as the owner says them on the phone (2026-12-03 review of real chats, paraphrased): what the model
 * passes to set_reminder's `when` is often the request's own words.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { quickCommand, type QuickEnv } from "../src/quick.ts";
import { firstDue, parseRepeatArg, parseWhen, pastTime } from "../src/timers.ts";

const NOW = new Date(2026, 11, 2, 21, 50); // a Wednesday, 9:50 pm
const at = (d: number, h: number, m = 0) => new Date(2026, 11, d, h, m).getTime();

test("reminder phrases: spoken padding and 'today' kept as today", () => {
  const table: [string, number | null][] = [
    ["3:00 p.m. Tomorrow", at(3, 15)],
    ["6:45 a.m. Tomorrow", at(3, 6, 45)],
    ["tomorrow at 4pm", at(3, 16)],
    ["at like 2:30 tomorrow", at(3, 14, 30)],
    ["in a half hour", NOW.getTime() + 30 * 60_000],
    ["in a half-hour", NOW.getTime() + 30 * 60_000],
    ["due Friday at 11:59pm", at(4, 23, 59)],
    ["by 11:30 pm", at(2, 23, 30)],
    // Said "today" for a time that has gone: today (refused as past, so the reply asks), never quietly tomorrow.
    ["today 5:00pm", at(2, 17)],
    ["5:00 p.m. today", at(2, 17)],
    ["today at 11pm", at(2, 23)],
    // No day: the next one, as before.
    ["5pm", at(3, 17)],
  ];
  for (const [said, want] of table) assert.equal(parseWhen(said, NOW), want, said);
});

test("reminder phrases: a past time's error says when it was and asks about tomorrow", () => {
  const msg = pastTime(at(2, 17), NOW.getTime());
  assert.match(msg, /That time \(today at 17:00\) has already passed; it is 21:50 now\. Ask in a few words whether they meant tomorrow/);
});

test("reminder phrases: 'today' edge cases (review, 2026-12-03)", () => {
  // Midnight said with "today" is the end of today, as it was before 'today' started staying today.
  assert.equal(parseWhen("today at midnight", NOW), at(3, 0));
  assert.equal(parseWhen("midnight today", NOW), at(3, 0));
  // "today at 2" said at 9:50 pm: the 2 pm that has gone, so the error names 14:00, not 02:00.
  assert.equal(parseWhen("today at 2", NOW), at(2, 14));
  assert.match(pastTime(parseWhen("today at 2", NOW)!, NOW.getTime()), /today at 14:00/);
  assert.equal(parseWhen("today at 11", NOW), at(2, 23), "still to come: the evening one");
  // A repeat that starts "today at 5pm" after 5 pm starts with its next run instead of a past-time error.
  const repeat = parseRepeatArg("daily", "today at 5pm");
  assert.ok(repeat);
  assert.equal(firstDue("today at 5pm", repeat, NOW.getTime()), at(3, 17));
  // Without a repeat it stays a past time (set_reminder asks about tomorrow).
  assert.equal(firstDue("today at 5pm", undefined, NOW.getTime()), at(2, 17));
});

test("reminder phrases: the quick path never sets a past 'today' for tomorrow; the model asks instead", () => {
  const env: QuickEnv = { name: "Argus", rooms: [], presets: [], usable: () => true, now: NOW.getTime() };
  for (const said of ["remind me today at 5 to call Sam", "remind me at 5pm today to call Sam", "remind me to call Sam today at 5 pm"])
    assert.equal(quickCommand(said, env), null, said);
  // No day said: the next 5 pm, as the model path would set it, and the reply says the day.
  const plan = quickCommand("remind me at 5 pm to call Sam", env);
  assert.equal(plan?.tool, "set_reminder");
  assert.equal(plan?.reply(true, "Reminder set"), "Reminder set for 5 pm tomorrow.");
});
