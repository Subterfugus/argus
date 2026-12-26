import assert from "node:assert/strict";
import { test } from "node:test";
import { quickCommand, type QuickEnv } from "../src/quick.ts";
import { calculate } from "../src/tools/data/calc.ts";

const env: QuickEnv = {
  name: "Argus", rooms: [], presets: [], voiceQuestions: true,
  now: new Date(2026, 11, 2, 13, 7).getTime(),
  usable: name => name === "calculate",
};

test("local clock answers complete voice questions, including noon and midnight, without a tool", () => {
  for (const [text, answer] of [
    ["Hey Argus, what time is it right now?", "It's 1:07 pm."],
    ["Tell me the local time, please.", "It's 1:07 pm."],
    ["What's today's date?", "It's 2 December 2026."],
    ["What is the date today?", "It's 2 December 2026."],
    ["What day of the week is it?", "It's Wednesday."],
    ["What day is today?", "It's Wednesday."],
  ]) {
    const plan = quickCommand(text, env);
    assert.equal(plan?.tool, null, text);
    assert.equal(plan.reply(true, ""), answer);
  }
  for (const [hour, word] of [[0, "midnight"], [12, "noon"]] as const) {
    const at = new Date(2026, 11, 2, hour).getTime();
    assert.equal(quickCommand("What's the time?", { ...env, now: at })?.reply(true, ""), `It's ${word}.`);
  }
});

test("arithmetic and conversions produce a single safe calculator request and speak its answer", () => {
  for (const [text, expression, answer] of [
    ["Hey Argus, what is twenty-one plus six?", "21 + 6", "27."],
    ["What's 1.5 minus 2?", "1.5 - 2", "-0.5."],
    ["Twelve times 8", "12 * 8", "96."],
    ["What is 3 × 4?", "3 * 4", "12."],
    ["Calculate 27 divided by three", "27 / 3", "9."],
    ["How much is 15 percent of 80?", "15% of 80", "12."],
    ["What's .5% of 200?", "0.5% of 200", "1."],
    ["Convert 2.5 km to meters", "2.5 km to meters", "2,500 m."],
    ["How many seconds are there in five minutes?", "5 minutes to seconds", "300 s."],
    ["32°F in Celsius", "32 °f to celsius", "0 °C."],
    ["What is minus 40 degrees Celsius in Fahrenheit?", "-40 degrees celsius to fahrenheit", "-40 °F."],
    ["Convert 1 foot to inches", "1 foot to inches", "12 inches."],
    ["Convert 350 days to weeks", "350 days to weeks", "50 weeks."],
    ["10 m/s to km/h", "10 m/s to km/h", "36 km/h."],
  ]) {
    const plan = quickCommand(text, env);
    assert.equal(plan?.tool, "calculate", text);
    assert.deepEqual(plan.args, { expression });
    assert.equal(plan.reply(true, calculate(expression).text), answer);
    assert.equal(plan.reply(false, "Unavailable."), "Unavailable.");
  }
});

test("unclear, multi-part and other questions fall through without running any actions", () => {
  const all = { ...env, usable: () => true };
  for (const text of [
    "What time is it in London?", "Tell me the date of my meeting", "What day is it tomorrow?",
    "What time is it? Turn the lights off", "What time is it and set a timer for 5 minutes",
    "Remind me what time it is", "Is it time?", "Set a timer for 10 minutes?", "Lights off?",
    "What is 5 plus 6 or 7?", "5 x", "square root of", "12/25", "2020-2025", "3%4", "32 to 4",
    "What is 5! + 2?", "2 + 3!", "What is 1 divided by zero?", "What is 2? Plus 3?",
    "What is 25% of my salary?", "convert 5 km to kilograms", "convert 10 USD to EUR",
    "How many minutes in an hour and a half?", "5 feet in meters and then set the lights to red",
    "what is 2 + 2\nlights off", "Calculate process.exit()", "5 miles to constructor",
  ]) assert.equal(quickCommand(text, all), null, text);
  assert.equal(quickCommand("what is two times three", { ...env, usable: () => false }), null);
  for (const text of ["what time is it", "what is 2 plus 3", "convert 10 kg to grams"]) {
    assert.equal(quickCommand(text, { ...env, voiceQuestions: false }), null);
  }
});

test("a lamp switch targets exactly one unambiguous name and preserves the full device ID", () => {
  const lamp = { id: "d".repeat(100), name: "Desk lamp" };
  const voice = { ...env, usable: (name: string) => name === "lights_set", devices: [lamp] };
  assert.deepEqual(quickCommand("Turn on the desk lamp.", voice)?.args, { id: lamp.id, on: true });
  assert.deepEqual(quickCommand("Hey Argus, switch my desk lamp off please", voice)?.args, { id: lamp.id, on: false });
  for (const id of ["", " ", "\t", " desk", "desk ", "d".repeat(101)]) {
    assert.equal(quickCommand("turn off the desk lamp", { ...voice, devices: [{ ...lamp, id }] }), null, JSON.stringify(id));
  }
  for (const other of [
    { name: "Desk lamp", id: "x" }, { name: "THE DESK LAMP", id: "x" },
    { name: "My desk lamp", id: "x" }, { name: "Desk-Lamp", id: "x" },
    { name: "Other lamp", id: lamp.id }, { name: "Other lamp", id: lamp.id.toUpperCase() },
    { name: lamp.id.toUpperCase(), id: "x" },
  ]) {
    const devices = [lamp, other];
    assert.equal(quickCommand("turn off the desk lamp", { ...voice, devices }), null, other.name);
  }
  for (const text of [
    "turn off the lamp", "turn off the desk lamp?", "don't switch on the desk lamp", "turn off the desk lamp tomorrow",
    "turn the desk lamp off, actually don't", "turn off the desk lamp and the hallway", "turn on the desk lamp unless it's late",
  ]) assert.equal(quickCommand(text, voice), null, text);
  for (const extra of [{ devices: [] }, { usable: () => false }, { voiceQuestions: false }]) {
    assert.equal(quickCommand("turn on the desk lamp", { ...voice, ...extra }), null);
  }
});

test("one grocery for an existing Shopping list, never a guessed or automatically created target", () => {
  const voice = { ...env, usable: (name: string) => name === "list", lists: ["Shopping"] };
  const expected = { action: "add", list: "Shopping", items: ["apples"] };
  assert.deepEqual(quickCommand("Add apples to my list.", voice)?.args, expected);
  const multiple = { ...voice, lists: ["To-do", "Shopping"] };
  assert.deepEqual(quickCommand("Add apples to the shopping list", multiple)?.args, expected);
  assert.deepEqual(quickCommand("Add apples to my grocery list", multiple)?.args, expected);
  for (const lists of [[], ["Packing"], ["To-do"], ["Shopping trip"], multiple.lists, ["Shopping", "Groceries"]]) {
    assert.equal(quickCommand("Add apples to my list", { ...voice, lists }), null, lists.join(", "));
  }
  for (const extra of [{ lists: ["Shopping trip"] }, { lists: ["Shopping", "SHOPPING"] }, { lists: ["Shopping", "Groceries"] },
    { lists: [] }, { usable: () => false }, { voiceQuestions: false }]) {
    assert.equal(quickCommand("add milk to my shopping list", { ...voice, ...extra }), null);
  }
  for (const item of [
    "milk if needed", "milk unless bought", "milk next week", "milk every Monday", "milk after work", "beer for tonight",
    "milk at noon", "bread plus cheese", "milk and eggs", "milk please", "milk remove eggs", "milk don't add", "milk except skim",
    "bread correction cheese", "nothing", "something", "him", "the same thing", "the rest", "it", "one of each", "a reminder",
  ]) assert.equal(quickCommand(`add ${item} to my shopping list`, voice), null, item);
  for (const text of [
    "add milk to my list?", "add milk to my list tomorrow", "don't add milk to my list", "add milk to my packing list",
    "add milk to my shopping list then turn off the lights", "add milk, eggs to my shopping list",
  ]) assert.equal(quickCommand(text, voice), null, text);
});
