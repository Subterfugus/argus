/**
 * Quick commands (quick.ts): which whole utterances are answered without a model, and which go to the model unchanged.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { quickCommand, type QuickEnv } from "../src/quick.ts";

// Wednesday 2 December 2026, 10:00 local.
const NOW = new Date(2026, 11, 2, 10, 0, 0).getTime();
const env = (o: Partial<QuickEnv> = {}): QuickEnv => ({
  name: "Argus",
  rooms: ["Bedroom"],
  presets: ["Bright", "Focus", "Relax", "Movie", "Night light", "All off", "Normal Lights"],
  usable: () => true,
  now: NOW,
  ...o,
});
const phone = env({ phoneAlarm: "" });

/** [said, tool, args (subset), reply when it works] */
const MATCH: [string, string, Record<string, unknown>, string][] = [
  ["lights off", "lights_set", { on: false }, "Lights off."],
  ["Lights on.", "lights_set", { on: true }, "Lights on."],
  ["turn off the lights", "lights_set", { on: false }, "Lights off."],
  ["Turn the lights off please", "lights_set", { on: false }, "Lights off."],
  ["hey argus, turn the lights on", "lights_set", { on: true }, "Lights on."],
  ["Argus can you turn off the lights", "lights_set", { on: false }, "Lights off."],
  ["could you please switch on all the lights thanks", "lights_set", { on: true }, "Lights on."],
  ["switch the light off", "lights_set", { on: false }, "Lights off."],
  ["lights out", "lights_set", { on: false }, "Lights off."],
  ["kill the lights", "lights_set", { on: false }, "Lights off."],
  ["shut off the lights", "lights_set", { on: false }, "Lights off."],
  ["turn off the bedroom lights", "lights_set", { room: "Bedroom", on: false }, "Bedroom lights off."],
  ["turn on the lights in the bedroom", "lights_set", { room: "Bedroom", on: true }, "Bedroom lights on."],
  ["turn the lights in the bedroom off", "lights_set", { room: "Bedroom", on: false }, "Bedroom lights off."],
  ["turn the lights on in the bedroom", "lights_set", { room: "Bedroom", on: true }, "Bedroom lights on."],
  ["lights in the bedroom on", "lights_set", { room: "Bedroom", on: true }, "Bedroom lights on."],
  ["switch the light in my bedroom off please", "lights_set", { room: "Bedroom", on: false }, "Bedroom lights off."],
  ["lights back on", "lights_set", { on: true }, "Lights on."],
  ["full brightness", "lights_set", { on: true, brightness: 100 }, "Lights at 100%."],
  ["lights normal", "lights_preset", { preset: "Normal Lights" }, "Normal Lights."],
  ["normal lights", "lights_preset", { preset: "Normal Lights" }, "Normal Lights."],
  ["set the lights to normal", "lights_preset", { preset: "Normal Lights" }, "Normal Lights."],
  ["Lights back to normal", "lights_preset", { preset: "Normal Lights" }, "Normal Lights."],
  ["movie mode", "lights_preset", { preset: "Movie" }, "Movie lights."],
  ["night light", "lights_preset", { preset: "Night light" }, "Night light."],
  ["lights relax", "lights_preset", { preset: "Relax" }, "Relax lights."],
  ["make the lights blue", "lights_set", { on: true, color: "#0000ff" }, "Lights blue."],
  ["lights red", "lights_set", { on: true, color: "#ff0000" }, "Lights red."],
  ["turn the lights warm white", "lights_set", { on: true, colorTemp: 2700 }, "Lights warm white."],
  ["dim the lights to 20%", "lights_set", { on: true, brightness: 20 }, "Lights at 20%."],
  ["lights to 40 percent", "lights_set", { on: true, brightness: 40 }, "Lights at 40%."],
  ["set the lights to 50", "lights_set", { on: true, brightness: 50 }, "Lights at 50%."],
  ["lights 30%", "lights_set", { on: true, brightness: 30 }, "Lights at 30%."],
  ["brightness 70%", "lights_set", { on: true, brightness: 70 }, "Lights at 70%."],
  ["timer 10 minutes", "set_timer", { duration: "10 minutes" }, "Timer set for 10 minutes."],
  ["timer 1h30m", "set_timer", { duration: "1h30m" }, "Timer set for 1 hour 30 minutes."],
  ["timer 5m30s", "set_timer", { duration: "5m30s" }, "Timer set for 5 minutes 30 seconds."],
  ["remind me in twenty five minutes to check the oven", "set_reminder", {}, "Reminder set for 10:25 am."],
  ["remind me in 1.5 hours to get the mail", "set_reminder", { when: "in 1.5 hours" }, "Reminder set for 11:30 am."],
  ["remind me in 1 day and 2 hours to take a break", "set_reminder", {}, "Reminder set for noon tomorrow."],
  ["Start a countdown for 45 seconds", "set_timer", { duration: "45 seconds" }, "Timer set for 45 seconds."],
  ["Begin a five minute countdown", "set_timer", { duration: "five minute" }, "Timer set for 5 minutes."],
  ["set a timer for 10 minutes", "set_timer", { duration: "10 minutes" }, "Timer set for 10 minutes."],
  ["10 minute timer", "set_timer", { duration: "10 minute" }, "Timer set for 10 minutes."],
  ["Start a timer for 1 hour and 30 minutes", "set_timer", {}, "Timer set for 1 hour 30 minutes."],
  ["set a timer for five minutes please", "set_timer", {}, "Timer set for 5 minutes."],
  ["remind me at 4 to call Sam", "set_reminder", { text: "Call Sam", when: "at 4" }, "Reminder set for 4 pm."],
  ["Remind me to call Sam at 4 pm.", "set_reminder", { text: "Call Sam", when: "at 4 pm" }, "Reminder set for 4 pm."],
  ["remind me in 20 minutes to check the oven", "set_reminder", { text: "Check the oven" }, "Reminder set for 10:20 am."],
  ["remind me to look at the oven in 20 minutes", "set_reminder", { text: "Look at the oven", when: "in 20 minutes" }, "Reminder set for 10:20 am."],
  ["remind me tomorrow at 9 to take the bins out", "set_reminder", { text: "Take the bins out" }, "Reminder set for 9 am tomorrow."],
  ["set a reminder for 4:30 pm to pick up the dry cleaning", "set_reminder", { text: "Pick up the dry cleaning" }, "Reminder set for 4:30 pm."],
  ["Remind me at 4:00 p.m. to take out the trash", "set_reminder", { text: "Take out the trash", when: "at 4:00 pm" }, "Reminder set for 4 pm."],
  ["hey Argus remind me at half past five to feed the cat", "set_reminder", { text: "Feed the cat" }, "Reminder set for 5:30 pm."],
];

const PHONE_MATCH: [string, Record<string, unknown>, string][] = [
  ["set an alarm for 7 am", { hour: 7, minute: 0 }, "Alarm set for 7 am."],
  ["Set an alarm for 6:30 pm.", { hour: 18, minute: 30 }, "Alarm set for 6:30 pm."],
  ["wake me up at 6:45 am", { hour: 6, minute: 45 }, "Alarm set for 6:45 am."],
  ["alarm for 7 tomorrow", { hour: 7, minute: 0 }, "Alarm set for 7 am."],
];

/** Things that must reach the model unchanged. */
const FALL_THROUGH = [
  "turn off the desk lamp",
  "turn off the kitchen lights",
  "lights",
  "relax",
  "the lights are too bright",
  "why are the lights off",
  "are the lights on?",
  "turn the lights off and set a timer",
  "turn the lights off in an hour",
  "lights off at 11",
  "make the lights a bit warmer",
  "lights to 150%",
  "set a timer",
  "start a countdown for 20 seconds then turn off the lights",
  "start a countdown to the holidays",
  "set a timer for the pasta",
  "timer for 10 minutes for the pasta",
  "remind me to call Sam",
  "remind me at 4 to call Sam tomorrow",
  "remind me every day at 9 to take my pills",
  "remind me when I get home to call Sam",
  "remind me at 4",
  "call me at 4 and tell me to take out the bins",
  "what's the weather",
  "set an alarm for 7 am", // not from a phone
  "turn on the TV",
  "switch off",
  "blue",
  "I'm turning the lights off",
  "don't turn off the lights",
  // Questions are asked, not ordered, even when the words are a command's.
  "lights on?",
  "Turn the lights off?",
  "set a timer for 10 minutes?",
  "turn the lights in the kitchen off",
];

const sub = (got: Record<string, unknown>, want: Record<string, unknown>) => Object.fromEntries(Object.keys(want).map((k) => [k, got[k]]));

test("quick commands: phrases that are answered without a model", () => {
  for (const [said, tool, args, reply] of MATCH) {
    const p = quickCommand(said, env());
    assert.ok(p, `should match: ${said}`);
    assert.equal(p.tool, tool, said);
    assert.deepEqual(sub(p.args, args), args, said);
    const result = tool === "set_reminder" ? "Reminder set for Wednesday at 16:00 (today): x." : tool === "lights_preset" ? 'Applied "x".' : "Done.";
    assert.equal(p.reply(true, result), reply, said);
  }
  for (const [said, args, reply] of PHONE_MATCH) {
    const p = quickCommand(said, phone);
    assert.ok(p, `should match: ${said}`);
    assert.equal(p.tool, "phone_set_alarm");
    assert.deepEqual(sub(p.args, args), args, said);
    assert.equal(p.reply(true, "Alarm set."), reply, said);
  }
});

test("quick commands: a duration is read whole or goes to the model, never in part (review 1.19 #2)", () => {
  // The old parser added up the pieces it knew: "1h30m" was 30 minutes, "5m30s" 30 seconds, "twenty five minutes" 5,
  // "1.5 hours" 5 hours (the cleanup turned "1.5" into "1 5"), "1 day and 2 hours" 2 hours.
  const timers: [string, string][] = [
    ["timer 1h30m", "Timer set for 1 hour 30 minutes."],
    ["timer 1h 30m", "Timer set for 1 hour 30 minutes."],
    ["timer 90s", "Timer set for 1 minute 30 seconds."],
    ["timer 2h", "Timer set for 2 hours."],
    ["set a timer for 1.5 hours", "Timer set for 1 hour 30 minutes."],
    ["set a timer for 0.5 hours", "Timer set for 30 minutes."],
    ["set a timer for .5 hours", "Timer set for 30 minutes."], // the cleanup read this as "5 hours"
    ["timer for an hour and a half", "Timer set for 1 hour 30 minutes."],
    ["timer for two and a half hours", "Timer set for 2 hours 30 minutes."],
    ["timer for twenty five minutes", "Timer set for 25 minutes."],
    ["twenty-five minute timer", "Timer set for 25 minutes."],
    ["timer for half an hour", "Timer set for 30 minutes."],
    ["timer for ninety seconds.", "Timer set for 1 minute 30 seconds."],
    ["timer for a minute and a half", "Timer set for 1 minute 30 seconds."],
    ["timer for 1 hour, 5 minutes", "Timer set for 1 hour 5 minutes."],
    ["timer for 5 mins", "Timer set for 5 minutes."],
    ["timer for 1 day and 2 hours", "Timer set for 1 day 2 hours."],
    // As the phone sets them itself (QuickAlarms): the reply says the length, so a wrong guess shows.
    ["timer for a couple of minutes", "Timer set for 2 minutes."],
    ["set a timer for a few minutes", "Timer set for 3 minutes."],
    ["timer for a quarter of an hour", "Timer set for 15 minutes."],
    ["timer for an hour and a quarter", "Timer set for 1 hour 15 minutes."],
    ["timer for 1 1/2 hours", "Timer set for 1 hour 30 minutes."],
    ["set a timer for about 10 minutes", "Timer set for 10 minutes."],
  ];
  for (const [said, reply] of timers) {
    const p = quickCommand(said, env());
    assert.equal(p?.tool, "set_timer", said);
    assert.equal(p.reply(true, "Done."), reply, said);
  }
  const reminders: [string, string][] = [
    ["remind me in twenty five minutes to check the oven", "Reminder set for 10:25 am."],
    ["remind me in 1.5 hours to get the mail", "Reminder set for 11:30 am."],
    ["remind me to get the mail in an hour and a half", "Reminder set for 11:30 am."],
    ["remind me in 1h30m to move the car", "Reminder set for 11:30 am."],
    ["remind me in 1 day and 2 hours to take a break", "Reminder set for noon tomorrow."],
    ["remind me in about 20 minutes to stretch", "Reminder set for 10:20 am."],
    ["remind me in an hour and a quarter to call Sam", "Reminder set for 11:15 am."], // was 11 am
    ["remind me in a couple of minutes to stretch", "Reminder set for 10:02 am."],
  ];
  for (const [said, reply] of reminders) assert.equal(quickCommand(said, env())?.reply(true, "Reminder set x"), reply, said);
  for (const said of [
    "timer for 1:30", // 90 seconds or an hour and a half?
    "timer 10",
    "timer for 1h30",
    "timer for an hour fifteen",
    "timer for a minute thirty",
    "timer for 10 minutes 3",
    "timer for five thirty",
    "timer for 2 months",
    "timer for 3 weeks",
    "timer for 8 days",
    "set a timer for 10 minutes and 5",
    "remind me in a while and 5 minutes to stretch",
    "remind me at 6.30 to call Sam", // "6.30" is a time the reminder parser doesn't read: the model does
    "timer for 10 to 15 minutes",
    "remind me in 3/4 hours to stretch", // was read as a date, 4 March
  ]) assert.equal(quickCommand(said, env()), null, said);
  // Decimals kept for durations don't disturb the rest: brightness, and a full stop at the end.
  assert.deepEqual(quickCommand("lights 50%.", env())?.args, { on: true, brightness: 50 });
  assert.equal(quickCommand("lights to 50.5%", env()), null);
  assert.equal(quickCommand("Timer 10 minutes.", env())?.args.duration, "10 minutes");
});

test("quick commands: phone and PC agree on the lengths they both read", () => {
  // The same utterances as the phone's QuickAlarmsTest.phoneAndPcAgree (Wednesday 10:00 on both). The phone sets
  // alarms and timers itself first; what it hands on lands here. Where both read a length, it's the same length.
  const rows: [string, string | null][] = [
    ["set a timer for 10 minutes", "Timer set for 10 minutes."],
    ["Set a timer for 10 minutes.", "Timer set for 10 minutes."],
    ["hey argus set a timer for 10 minutes thanks", "Timer set for 10 minutes."],
    ["timer 5 min", "Timer set for 5 minutes."],
    ["timer for 1h30m", "Timer set for 1 hour 30 minutes."],
    ["timer for 1 hour and 30 minutes", "Timer set for 1 hour 30 minutes."],
    ["timer for an hour and a half", "Timer set for 1 hour 30 minutes."],
    ["timer for twenty five minutes", "Timer set for 25 minutes."],
    ["timer for 1.5 hours", "Timer set for 1 hour 30 minutes."],
    ["timer for half an hour", "Timer set for 30 minutes."],
    ["timer for a couple of minutes", "Timer set for 2 minutes."],
    ["timer for a couple minutes", "Timer set for 2 minutes."],
    ["timer for a few minutes", "Timer set for 3 minutes."],
    ["timer for a quarter of an hour", "Timer set for 15 minutes."],
    ["timer for an hour and a quarter", "Timer set for 1 hour 15 minutes."],
    ["timer for 90 seconds", "Timer set for 1 minute 30 seconds."],
    ["timer for 5m30s", "Timer set for 5 minutes 30 seconds."],
    ["timer for 10 minutes 30 seconds", "Timer set for 10 minutes 30 seconds."],
    ["set a timer for 2 and a half minutes", "Timer set for 2 minutes 30 seconds."],
    ["10 minute timer", "Timer set for 10 minutes."],
    ["count down 5 minutes", "Timer set for 5 minutes."],
    ["timer for 10", null],
    ["timer for 1:30", null],
    ["timer for an hour fifteen", null],
    ["timer for 10 minutes and 5", null],
    ["timer for about 10 minutes", "Timer set for 10 minutes."], // the phone hands "about" on
    ["timer for 1 1/2 hours", "Timer set for 1 hour 30 minutes."], // the phone hands "1/2" on
    ["timer for 2 weeks", null],
    ["timer for 2 days", "Timer set for 2 days."], // the phone's own timers stop at 24 hours
    ["set an alarm for 6:45 am", "Alarm set for 6:45 am."],
    ["set an alarm for 6:45 a.m.", "Alarm set for 6:45 am."],
    ["Set an alarm for 6:45 AM.", "Alarm set for 6:45 am."],
    ["set an alarm for 7 am tomorrow", "Alarm set for 7 am."],
    ["set an alarm for 6:45 pm", "Alarm set for 6:45 pm."],
    ["set an alarm for 7 tonight", null],
    ["set an alarm in an hour and a half", null],
    ["alarm for 6:30", null],
    ["set an alarm for half past 6", null],
    ["set an alarm for 6:45 every day", null],
    ["set an alarm for 6:45 and turn off the lights", null],
    ["remind me at 4 to take out the trash", "Reminder set for 4 pm."],
    ["remind me in an hour and a quarter to call Sam", "Reminder set for 11:15 am."],
    ["call me at 4 and tell me to stretch", null],
  ];
  for (const [said, want] of rows) assert.equal(quickCommand(said, phone)?.reply(true, "Reminder set x") ?? null, want, said);
});

test("quick commands: everything else goes to the model", () => {
  for (const said of FALL_THROUGH) assert.equal(quickCommand(said, env()), null, `should fall through: ${said}`);
});

test("quick commands: a tool that isn't usable (missing or not safe) sends it to the model", () => {
  assert.equal(quickCommand("lights off", env({ usable: (t) => t !== "lights_set" })), null);
  assert.equal(quickCommand("timer 5 minutes", env({ usable: () => false })), null);
  assert.equal(quickCommand("set an alarm for 7 am", env({ phoneAlarm: "", usable: (t) => t !== "phone_set_alarm" })), null);
  // Two phones: the asking phone is named.
  assert.equal(quickCommand("set an alarm for 7 am", env({ phoneAlarm: "Galaxy S21 FE" }))?.args.device, "Galaxy S21 FE");
});

test("quick commands: a problem is said in its first sentence; a light that didn't answer is named", () => {
  const p = quickCommand("lights off", env())!;
  assert.equal(p.reply(true, "Done, but Desk lamp didn't answer."), "Lights off, but Desk lamp didn't answer.");
  assert.equal(p.reply(false, "Those lights didn't answer, so they may have lost power. Try again."), "Those lights didn't answer, so they may have lost power.");
  assert.match(p.reply(true, "Lights aren't connected yet."), /aren't connected/);
  const a = quickCommand("set an alarm for 7 am", phone)!;
  assert.match(a.reply(true, "Not set again: S21 already has a 07:00 alarm from Argus"), /already have a 7 am alarm/);
});

test("quick commands: a bare clock time that would land in the small hours, or a daytime alarm with no am/pm, goes to the model", () => {
  const evening = env({ now: new Date(2026, 11, 2, 17, 0, 0).getTime() });
  // At 5 pm "at 4" is 4 am tomorrow to the timer parser: almost never what was meant.
  assert.equal(quickCommand("remind me at 4 to call Sam", evening), null);
  assert.equal(quickCommand("remind me to call Sam at 4:30", evening), null);
  // Said with am/pm, or in the evening for later tonight, it's clear.
  assert.equal(quickCommand("remind me at 4 am to call Sam", evening)?.reply(true, "Reminder set x"), "Reminder set for 4 am tomorrow.");
  assert.equal(quickCommand("remind me at 9 to call Sam", evening)?.reply(true, "Reminder set x"), "Reminder set for 9 pm.");
  assert.equal(quickCommand("remind me in 20 minutes to call Sam", evening)?.args.when, "in 20 minutes");
  // Alarms: in the daytime a bare "6:30" could be either; at night it's the morning.
  assert.equal(quickCommand("set an alarm for 6:30", phone), null);
  assert.equal(quickCommand("wake me up at 7", phone), null);
  const night = env({ phoneAlarm: "", now: new Date(2026, 11, 2, 22, 0, 0).getTime() });
  assert.deepEqual(sub(quickCommand("set an alarm for 6:30", night)!.args, { hour: 6, minute: 30 }), { hour: 6, minute: 30 });
});

test("quick commands: a reminder that should call when unanswered goes to the model (only it sets call_after)", () => {
  // The guide's own example (Reminders → ask for a call): taken quick, it was a plain reminder that never rang.
  for (const said of [
    "Remind me at 6 to move the car, and call me if I don't answer.",
    "remind me at 6 pm to move the car and phone me if I miss it",
    "remind me in 20 minutes to check the oven and ring me if I don't answer",
    "remind me at 5 pm to submit the form unless I tell you I did",
  ]) assert.equal(quickCommand(said, env()), null, said);
  // Calling someone else is the reminder's own words, as before.
  assert.equal(quickCommand("remind me at 6 pm to call mom", env())?.args.text, "Call mom");
});

test("quick commands: an alarm for tomorrow whose next ring is today goes to the model (the phone sends these on)", () => {
  // 3 pm: "6 pm tomorrow" would ring at 6 pm today (phone_set_alarm has no date).
  const afternoon = env({ phoneAlarm: "", now: new Date(2026, 11, 2, 15, 0, 0).getTime() });
  assert.equal(quickCommand("set an alarm for 6 pm tomorrow", afternoon), null);
  assert.equal(quickCommand("set an alarm for tomorrow at 6 pm", afternoon), null);
  // 5 am: "6 tomorrow" would ring at 6 am today.
  const early = env({ phoneAlarm: "", now: new Date(2026, 11, 2, 5, 0, 0).getTime() });
  assert.equal(quickCommand("alarm for 6 tomorrow", early), null);
  assert.equal(quickCommand("set an alarm for 6:30 am tomorrow", early), null);
  // When the next ring is tomorrow it's quick as before.
  assert.deepEqual(sub(quickCommand("alarm for 7 tomorrow", phone)!.args, { hour: 7, minute: 0 }), { hour: 7, minute: 0 });
  assert.deepEqual(sub(quickCommand("set an alarm for 4 am tomorrow", early)!.args, { hour: 4, minute: 0 }), { hour: 4, minute: 0 });
});

test("quick commands: midnight tonight is said as tonight, not tomorrow", () => {
  const late = env({ now: new Date(2026, 11, 2, 23, 0, 0).getTime() });
  assert.equal(quickCommand("remind me at midnight to sleep", late)?.reply(true, "Reminder set x"), "Reminder set for midnight tonight.");
});

test("quick commands: a reminder for later today never quietly becomes tomorrow (prebuild review 2026-12-03)", () => {
  // parseWhen moves "this afternoon" said at 3 pm to tomorrow 2 pm; taken quick, that was confirmed as "2 pm tomorrow".
  const at = (h: number) => env({ now: new Date(2026, 11, 2, h, 0, 0).getTime() });
  for (const [said, h] of [
    ["remind me this afternoon to call mom", 15],
    ["remind me this morning to stretch", 10],
    ["remind me this evening to call mom", 19],
    ["remind me to stretch this morning", 10],
  ] as const) assert.equal(quickCommand(said, at(h)), null, said);
  // Still to come today: taken as before.
  assert.equal(quickCommand("remind me this evening to call mom", at(15))?.reply(true, "Reminder set x"), "Reminder set for 6 pm.");
  assert.equal(quickCommand("remind me tonight to take out the trash", at(15))?.reply(true, "Reminder set x"), "Reminder set for 8 pm.");
});
