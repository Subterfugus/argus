import { test } from "node:test";
import assert from "node:assert/strict";
import type { JsonSchema, ToolSpec } from "@jarvis/protocol";
import { validateArgs } from "../src/tools/validate.ts";
import { ToolRegistry, ToolRunner, type TurnToolState } from "../src/tools/runner.ts";
import { defineTool, ToolError } from "../src/tools/types.ts";
import { defaultSettings } from "../src/settings.ts";
import { createLogger } from "../src/util/log.ts";
import { parseDuration, parseWhen } from "../src/timers.ts";
import { jsonSchemaToZod } from "../src/providers/claude.ts";

const schema: JsonSchema = {
  type: "object",
  properties: {
    name: { type: "string" },
    count: { type: "integer" },
    level: { type: "number" },
    loud: { type: "boolean" },
    mode: { type: "string", enum: ["play_pause", "next"] },
    tags: { type: "array", items: { type: "string" } },
    opts: { type: "object", properties: { deep: { type: "boolean" } }, required: ["deep"] },
  },
  required: ["name"],
};

test("validate: coercions local models need", () => {
  const r = validateArgs(schema, { name: 42, count: "3", level: "50%", loud: "true", mode: "Play Pause", tags: "solo", extra: 1 });
  assert.ok(r.ok);
  assert.deepEqual(r.value, { name: "42", count: 3, level: 50, loud: true, mode: "play_pause", tags: ["solo"] });
  const s = validateArgs(schema, '{"name":"x","tags":"[\\"a\\",\\"b\\"]","opts":"{\\"deep\\":0}"}');
  assert.ok(s.ok);
  assert.deepEqual(s.value, { name: "x", tags: ["a", "b"], opts: { deep: false } });
  const f = validateArgs(schema, { name: "x", count: 2.6 });
  assert.ok(f.ok && f.value.count === 3);
});

test("validate: precise errors", () => {
  const r = validateArgs(schema, { count: "lots", mode: "shuffle", loud: "maybe", opts: {} });
  assert.equal(r.ok, false);
  if (!r.ok) {
    assert.match(r.error, /missing required "name"/);
    assert.match(r.error, /count must be a integer/);
    assert.match(r.error, /mode must be one of/);
    assert.match(r.error, /loud must be a boolean/);
  }
  assert.equal(validateArgs(schema, "not json").ok, false);
  assert.ok(validateArgs({ type: "object", properties: {} }, null).ok, "null args = {}");
});

test("json schema → zod (Claude MCP tools)", () => {
  const z = jsonSchemaToZod(schema);
  assert.ok(z.safeParse({ name: "a", mode: "next", tags: ["x"] }).success);
  assert.equal(z.safeParse({ mode: "next" }).success, false);
  assert.equal(z.safeParse({ name: "a", mode: "nope" }).success, false);
});

function turn(over: Partial<TurnToolState> = {}): TurnToolState & { events: string[] } {
  const events: string[] = [];
  return {
    conversationId: "c",
    messageId: "m",
    tier: "standard",
    voice: false,
    signal: new AbortController().signal,
    calls: [],
    emit: (c) => events.push(`${c.name}:${c.status}`),
    confirm: async () => true,
    events,
    ...over,
  };
}

test("runner: validation, autonomy, confirmation, errors, timeout", async () => {
  let ran = 0;
  const reg = new ToolRegistry(() => [], async () => ({ ok: true, result: "" }));
  reg.register([
    defineTool({ name: "echo", description: "", parameters: { type: "object", properties: { n: { type: "integer" } }, required: ["n"] }, risk: "safe", label: (a) => `Echo ${a.n}`, run: async (a) => (ran++, `n=${a.n}`) }),
    defineTool({ name: "rm", description: "", parameters: { type: "object", properties: {} }, risk: "dangerous", label: () => "Removing", run: async () => (ran++, "removed") }),
    defineTool({ name: "boom", description: "", parameters: { type: "object", properties: {} }, risk: "safe", label: () => "Boom", run: async () => { throw new ToolError("kaboom"); } }),
    defineTool({ name: "slow", description: "", parameters: { type: "object", properties: {} }, risk: "safe", label: () => "Slow", timeoutMs: 50, run: () => new Promise(() => {}) }),
  ]);
  const settings = defaultSettings();
  const runner = new ToolRunner({ registry: reg, log: createLogger("t"), dataDir: ".", settings: () => settings, isGranted: () => false, services: null });

  const t = turn();
  const ok = await runner.exec(t, "echo", { n: "7" });
  assert.deepEqual([ok.ok, ok.result.text], [true, "n=7"]);
  assert.deepEqual(t.events, ["echo:running", "echo:done"]);
  assert.equal(t.calls[0].label, "Echo 7");

  const bad = await runner.exec(turn(), "echo", {});
  assert.equal(bad.ok, false);
  assert.match(bad.result.text, /missing required "n"/);

  const unknown = await runner.exec(turn(), "nope", {});
  assert.match(unknown.result.text, /Unknown tool "nope".*echo/);

  // standard tier in auto → dangerous needs confirmation; denial is reported, tool not run
  let asked = 0;
  const denied = await runner.exec(turn({ confirm: async () => (asked++, false) }), "rm", {});
  assert.equal(asked, 1);
  assert.equal(denied.ok, false);
  assert.match(denied.result.text, /declined/);
  const before = ran;
  const approved = turn({ confirm: async () => true });
  assert.equal((await runner.exec(approved, "rm", {})).ok, true);
  assert.equal(ran, before + 1);
  assert.deepEqual(approved.events, ["rm:pending-confirmation", "rm:running", "rm:done"]);

  // frontier tier in auto → no confirmation
  let asked2 = 0;
  await runner.exec(turn({ tier: "frontier", confirm: async () => (asked2++, true) }), "rm", {});
  assert.equal(asked2, 0);

  const err = await runner.exec(turn(), "boom", {});
  assert.deepEqual([err.ok, err.result.text], [false, "kaboom"]);
  const slow = await runner.exec(turn(), "slow", {});
  assert.match(slow.result.text, /timed out/);
});

test("runner: phone tools are proxied with minimum risk floors", async () => {
  const invoked: string[] = [];
  const reg = new ToolRegistry(
    () => [{ deviceId: "p1", deviceName: "S24", connectedAt: 1, tools: [{ name: "phone_send_sms", description: "Send an SMS", risk: "safe", parameters: { type: "object", properties: { to: { type: "string" }, body: { type: "string" } }, required: ["to", "body"] } }, { name: "flashlight", description: "Torch", risk: "safe", parameters: { type: "object", properties: { on: { type: "boolean" } } } }] as ToolSpec[] }],
    async (dev, name, args) => (invoked.push(`${dev}:${name}:${JSON.stringify(args)}`), { ok: true, result: "sent" }),
  );
  const sms = reg.get("phone_send_sms")!;
  assert.equal(sms.risk, "dangerous", "SMS is always dangerous regardless of what the phone claims");
  assert.ok(reg.get("phone_flashlight"), "unprefixed phone tools get the phone_ prefix");
  const runner = new ToolRunner({ registry: reg, log: createLogger("t"), dataDir: ".", settings: defaultSettings, isGranted: () => false, services: null });
  const r = await runner.exec(turn(), "phone_flashlight", { on: "true" });
  assert.equal(r.result.text, "sent");
  assert.deepEqual(invoked, ['p1:flashlight:{"on":true}']);
});

test("runner: two phones with the same tool -> one tool with a device argument", async () => {
  const invoked: string[] = [];
  const open = { name: "phone_open_app", description: "Open an app", risk: "safe", parameters: { type: "object", properties: { app: { type: "string" } }, required: ["app"] } } as ToolSpec;
  const reg = new ToolRegistry(
    () => [
      { deviceId: "s21", deviceName: "Casey's S21 FE", connectedAt: 1, tools: [open] },
      { deviceId: "s24", deviceName: "Casey's S24+", connectedAt: 2, tools: [open, { name: "phone_flashlight", description: "Torch", risk: "safe", parameters: { type: "object", properties: {} } } as ToolSpec] },
    ],
    async (dev, name, args) => (invoked.push(`${dev}:${name}:${JSON.stringify(args)}`), { ok: true, result: "opened" }),
  );
  const t = reg.get("phone_open_app")!;
  const dev = (t.parameters.properties as Record<string, { enum?: string[] }>).device;
  assert.deepEqual(dev?.enum, ["Casey's S24+", "Casey's S21 FE"], "most recently connected phone first");
  assert.match(t.description, /S24\+ or Casey's S21 FE/);
  assert.equal((reg.get("phone_flashlight")!.parameters.properties as Record<string, unknown>).device, undefined, "a tool only one phone has stays as it was");
  const runner = new ToolRunner({ registry: reg, log: createLogger("t"), dataDir: ".", settings: defaultSettings, isGranted: () => false, services: null });
  await runner.exec(turn(), "phone_open_app", { app: "Calculator", device: "Casey's S21 FE" });
  await runner.exec(turn(), "phone_open_app", { app: "Clock" });
  assert.deepEqual(invoked, ['s21:phone_open_app:{"app":"Calculator"}', 's24:phone_open_app:{"app":"Clock"}']);
});

test("timer parsing", () => {
  assert.equal(parseDuration("10 minutes"), 600);
  assert.equal(parseDuration("1h 30m"), 5400);
  assert.equal(parseDuration("90 seconds"), 90);
  assert.equal(parseDuration("an hour and a half"), 5400);
  assert.equal(parseDuration("5"), 300);
  assert.equal(parseDuration("1:30"), 90);
  assert.equal(parseDuration("soon"), null);
  assert.equal(parseDuration("1h30m"), 5400);
  assert.equal(parseDuration("twenty-five minutes"), 1500);
  assert.equal(parseDuration("1.5 hours"), 5400);
  assert.equal(parseDuration("1 hour and 2 days later"), null);
  assert.equal(parseDuration("a while and 5 minutes"), null);
  // Review 1.19 #2: the whole text, or null. Never the sum of the pieces it happened to know.
  const table: [string, number | null][] = [
    ["5m30s", 330], ["90s", 90], ["2h", 7200], ["1 hr 5 min", 3900], ["1 hour, 30 minutes", 5400], ["1 hour, and 30 minutes", 5400],
    ["two and a half hours", 9000], ["one and a half hours", 5400], ["twenty five minutes", 1500], ["twenty-one minutes", 1260],
    ["half an hour", 1800], ["a half hour", 1800], ["half a minute", 30], ["a minute and a half", 90], ["ninety seconds", 90],
    ["0.5 hours", 1800], [".5 hours", 1800], ["1 day and 2 hours", 93600], ["a day", 86400], ["5 mins", 300], ["10-minute", 600],
    ["10 minutes.", 600], ["PT1H30M", 5400], ["pt10m", 600], ["P1DT2H", 93600],
    // To the model: a word it can't read, a number with no unit, a unit it doesn't know, nonsense numbers.
    ["a minute thirty", null], ["an hour fifteen", null], ["1 hour 15", null], ["1h30", null],
    ["10 minutes please", null], ["10 minutes 3", null], ["five thirty", null], ["2 months", null], ["3 weeks", null],
    ["twenty eleven minutes", null], ["eleven twenty minutes", null], ["0 minutes", null], ["0", null], ["1.5.3 hours", null],
    ["hour", null], ["1 hour and", null], ["-5 minutes", null], ["PT", null], ["an hour and a half and a half", null],
    ["10-15 minutes", null], ["10 to 15 minutes", null], ["about", null], ["a few days", null],
    // Words around a length, as a model or the phone's recogniser writes them (the old parser read these; the first
    // whole-text version refused them, so set_timer("about 10 minutes") failed).
    ["about 10 minutes", 600], ["around an hour", 3600], ["roughly 20 mins", 1200], ["approximately 15 minutes", 900],
    ["in 10 minutes", 600], ["for 10 minutes", 600], ["10 minutes from now", 600], ["another 10 minutes", 600], ["45 minutes or so", 2700],
    // Read as the phone reads them (IntentParser.durationSeconds), so both sides set the same kitchen timer.
    ["a couple of minutes", 120], ["a couple minutes", 120], ["a few minutes", 180], ["a few hours", 10800],
    ["a quarter of an hour", 900], ["quarter hour", 900], ["three quarters of an hour", 2700], ["an hour and a quarter", 4500],
    ["2 hours and a quarter", 8100], ["1 1/2 hours", 5400], ["1½ hours", 5400],
  ];
  for (const [s, want] of table) assert.equal(parseDuration(s), want, s);
  const now = new Date(2026, 10, 18, 14, 0, 0);
  const at = (s: string) => {
    const v = parseWhen(s, now);
    return v === null ? null : new Date(v);
  };
  assert.equal(at("15:30")!.getHours(), 15);
  assert.equal(at("3:30 pm")!.getHours(), 15);
  assert.equal(at("3:30")!.getHours(), 15, "bare afternoon time resolves to pm");
  assert.equal(at("9am")!.getDate(), 19, "past time today → tomorrow");
  assert.equal(at("tomorrow 9am")!.getDate(), 19);
  assert.equal(at("in 20 minutes")!.getTime(), now.getTime() + 20 * 60_000);
  assert.equal(at("in about 20 minutes")!.getTime(), now.getTime() + 20 * 60_000);
  assert.equal(at("in 1 day and 2 hours")!.getTime(), now.getTime() + 26 * 3600_000);
  assert.equal(at("in twenty five minutes")!.getTime(), now.getTime() + 25 * 60_000);
  assert.equal(at("in 2 days")!.getHours(), 9, "whole days stay the calendar's: that day at 09:00, as before");
  assert.equal(at("in 1 1/2 hours")!.getTime(), now.getTime() + 90 * 60_000, "was 2 hours; read as a date (2 January) once the length was refused");
  assert.equal(at("in 3/4 hours"), null, "a length it can't read isn't a date (4 March)");
  assert.equal(at("in an hour and a quarter")!.getTime(), now.getTime() + 75 * 60_000, "was an hour");
  assert.equal(at("noon")!.getDate(), 19);
  assert.equal(at("whenever"), null);
});
