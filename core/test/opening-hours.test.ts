/** OpenStreetMap opening_hours evaluated in code (tools/data/hours.ts), and nearby_places' open_now. */
import "./virtual-time.ts";
import { test, after } from "node:test";
import assert from "node:assert/strict";
import type { Settings } from "@jarvis/protocol";
import { openStatus, parseOpeningHours } from "../src/tools/data/hours.ts";
import { isUsPublicHoliday } from "../src/calendar/when.ts";
import { clearDataCache } from "../src/tools/data/net.ts";
import { geoTools } from "../src/tools/geo.ts";
import { defaultSettings } from "../src/settings.ts";
import { createLogger } from "../src/util/log.ts";
import type { ToolContext, ToolResult } from "../src/tools/types.ts";

const TUE = { y: 2026, m: 11, d: 24 }; // a Tuesday; Thanksgiving is Thursday the 26th
const at = (h: number, m = 0) => h * 60 + m;
const st = (v: string, day = TUE, min = at(10)) => openStatus(v, day, min)?.text ?? null;

test("open, closes soon, closed and when it opens next", () => {
  const table: [string, { y: number; m: number; d: number }, number, string | null][] = [
    ["Mo-Fr 08:00-18:00", TUE, at(10), "closes 6pm"],
    ["Mo-Fr 08:00-18:00", TUE, at(17, 15), "closes soon (6pm)"],
    ["Mo-Fr 08:00-18:00", TUE, at(7), "opens 8am"],
    ["Mo-Fr 08:00-18:00", TUE, at(19), "opens 8am tomorrow"],
    ["Mo-Fr 08:00-18:00", { y: 2026, m: 11, d: 28 }, at(12), "opens Mon 8am"],
    ["Mo-Fr 08:00-12:00,13:00-17:30", TUE, at(12, 30), "opens 1pm"],
    ["Mo-Fr 08:00-12:00, 13:00-17:30", TUE, at(16, 45), "closes soon (5:30pm)"],
    ["24/7", TUE, at(3), "open 24 hours"],
    ["Mo-Su 00:00-24:00", TUE, at(3), "open 24 hours"],
    ["Mo-Th 11:00-23:00; Fr-Sa 11:00-02:00; Su 12:00-22:00", { y: 2026, m: 11, d: 28 }, at(1, 30), "closes soon (2am)"],
    ["Fr-Sa 18:00-03:00", { y: 2026, m: 11, d: 29 }, at(2), "closes soon (3am)"],
    ["Mo-Sa 09:00-21:00; Su off", { y: 2026, m: 11, d: 29 }, at(12), "opens 9am tomorrow"],
    ["Mo-Sa 09:00-21:00; Su closed", TUE, at(12), "closes 9pm"],
    ["Mo-Fr 09:00-17:00; Sa,Su 10:00-16:00", { y: 2026, m: 11, d: 29 }, at(11), "closes 4pm"],
    ["Mo,We,Fr 09:00-17:00", TUE, at(11), "opens 9am tomorrow"],
    ["Mo,Fr 09:00-17:00", TUE, at(11), "opens Fri 9am"],
    ["Mo-Fr 07:00-19:00, Sa 08:00-12:00", { y: 2026, m: 11, d: 28 }, at(9), "closes 12pm"],
    ["Mo - Fr 08.00 - 18.00", TUE, at(10), "closes 6pm"],
    ["Mo-Fr 17:00+", TUE, at(20), "closes 12am"],
    ["Mo-Su 08:00-20:00 \"by appointment on Sundays\"", TUE, at(10), "closes 8pm"],
  ];
  for (const [v, day, min, want] of table) assert.equal(st(v, day, min), want, `${v} @ ${day.d} ${min}`);
  const s = openStatus("Mo-Fr 08:00-18:00", TUE, at(17, 15))!;
  assert.deepEqual([s.open, s.inMin, s.closesSoon], [true, 45, true]);
});

test("PH off, holidays and dates", () => {
  const thanksgiving = { y: 2026, m: 11, d: 26 };
  assert.ok(isUsPublicHoliday(thanksgiving) && isUsPublicHoliday({ y: 2026, m: 12, d: 25 }) && !isUsPublicHoliday(TUE));
  assert.ok(!isUsPublicHoliday({ y: 2027, m: 2, d: 14 }), "Valentine's isn't a public holiday");
  assert.equal(st("Mo-Fr 09:00-17:00; PH off", thanksgiving, at(11)), "opens 9am tomorrow");
  assert.equal(st("Mo-Th 09:00-17:00; PH off", { y: 2026, m: 11, d: 25 }, at(18)), "opens Mon 9am", "skips the holiday");
  assert.equal(st("Mo-Fr 09:00-17:00; PH off", TUE, at(11)), "closes 5pm");
  assert.equal(st("Mo-Fr 09:00-17:00; Sa 10:00-14:00; PH 10:00-14:00", thanksgiving, at(13)), "closes soon (2pm)");
  assert.equal(st("Mo-Sa 08:00-22:00; Dec 25 off", { y: 2026, m: 12, d: 25 }, at(10)), "opens 8am tomorrow");
  assert.equal(st("Apr-Oct Mo-Su 10:00-18:00; Nov-Mar off", TUE, at(12)), "closed");
  assert.equal(st("Apr-Oct Mo-Su 10:00-18:00; Nov-Mar Sa,Su 10:00-16:00", TUE, at(12)), "opens Sat 10am");
  assert.equal(st("Dec 24 10:00-14:00; Mo-Fr 09:00-18:00", { y: 2026, m: 12, d: 24 }, at(13)), "closes 6pm", "a later rule overrides an earlier one");
});

test("what it can't read is unknown, never a guess", () => {
  for (const v of ["Mo-Fr sunrise-sunset", "Su[1] 10:00-12:00", "week 1-20 Mo 10:00-12:00", "SH off", "by appointment", "Mo-Fr 25:00-26:00", ""]) {
    assert.equal(openStatus(v, TUE, at(10)), null, v);
  }
  assert.ok(parseOpeningHours("Mo-Fr 08:00-18:00; Sa 09:00-12:00"));
});

// ───────────── nearby_places with open_now (fetch stubbed) ─────────────

const realFetch = globalThis.fetch;
const node = (id: number, name: string, lat: number, hours?: string) => ({ type: "node", id, lat, lon: -104.99, tags: { name, shop: "supermarket", ...(hours ? { opening_hours: hours } : {}) } });
globalThis.fetch = (async (input: string | URL | Request) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!/overpass/.test(url)) throw new Error(`unexpected fetch in test: ${url}`);
  return new Response(JSON.stringify({ elements: [node(1, "Always Open Mart", 39.741, "24/7"), node(2, "Never Mart", 39.742, "Mo-Su off"), node(3, "No Hours Grocer", 39.743), node(4, "Odd Hours", 39.744, "Mo-Fr sunrise-sunset")] }), { status: 200, headers: { "content-type": "application/json" } });
}) as typeof fetch;
after(() => {
  globalThis.fetch = realFetch;
});
const settings: Settings = { ...defaultSettings(), units: "metric", location: { name: "Denver", lat: 39.7392, lon: -104.9903 } };
const ctx = (): ToolContext => ({ conversationId: "c", callId: "k", signal: new AbortController().signal, log: createLogger("test"), dataDir: ".", settings: () => settings, voice: false, services: {} });
const nearby = geoTools.find((t) => t.name === "nearby_places")!;
const run = async (a: Record<string, unknown>) => {
  clearDataCache();
  const r = (await nearby.run(a as never, ctx())) as string | ToolResult;
  return typeof r === "string" ? r : r.text;
};

test("nearby_places says open or closed in words, and open_now keeps only the ones known to be open", async () => {
  const all = await run({ category: "supermarket" });
  assert.match(all, /Always Open Mart .*open 24 hours/);
  assert.match(all, /Never Mart .*closed/);
  assert.match(all, /Odd Hours .*hours: Mo-Fr sunrise-sunset/, "unknown syntax: the raw text, as before");
  const open = await run({ category: "supermarket", open_now: true });
  assert.match(open, /Always Open Mart/);
  assert.doesNotMatch(open, /Never Mart|Odd Hours|No Hours Grocer\b.*—/);
  assert.match(open, /2 more nearby have no opening hours (?:listed|Argus can read)/);
});
