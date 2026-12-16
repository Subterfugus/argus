import { test } from "node:test";
import assert from "node:assert/strict";
import { Db } from "../src/db.ts";
import { JarvisCalendar } from "../src/calendar/store.ts";
import { MemoryStore } from "../src/memory/store.ts";
import { memoryTools } from "../src/memory/tools.ts";
import { People } from "../src/people/index.ts";
import { parsePersonDate, titleParts } from "../src/people/dates.ts";
import { expandPeople, personKey, personTerms, relationLinks } from "../src/people/names.ts";
import { DateNotices } from "../src/people/notices.ts";
import { NoticeEngine, type NoticeDeps } from "../src/notices/engine.ts";
import { ActivityLog } from "../src/activity.ts";
import { calendarTool } from "../src/calendar/tool.ts";
import { CalendarService } from "../src/calendar/feeds.ts";
import { defaultSettings } from "../src/settings.ts";
import { createLogger } from "../src/util/log.ts";
import type { ToolDef, ToolResult, UndoSpec } from "../src/tools/types.ts";

const ZONE = "America/New_York";
/** Sat 21 Nov 2026, 10:00 New York. */
const T0 = Date.parse("2026-11-21T15:00:00Z");

function setup(now = () => T0) {
  const db = new Db(":memory:");
  const cal = new JarvisCalendar(db, { zone: () => ZONE, clock: now });
  const people = new People(cal, () => "Sam", now);
  const store = new MemoryStore(db, createLogger("t"), null, () => "none");
  const tools = Object.fromEntries(memoryTools(store, people).map((t) => [t.name, t])) as Record<string, ToolDef>;
  const run = async (name: string, args: Record<string, unknown>): Promise<ToolResult> => {
    const r = await tools[name].run(args, {} as never);
    return typeof r === "string" ? { text: r } : r;
  };
  return { db, cal, people, store, run };
}

test("parsePersonDate: birthdays, anniversaries and 'born on', dates read in code", () => {
  const p = (t: string) => parsePersonDate(t, T0, ZONE, "Sam");
  assert.deepEqual(p("Alex's birthday is March 3."), { person: "Alex", label: "birthday", month: 3, day: 3 });
  assert.deepEqual(p("Sam's mom's birthday is on 5 May"), { person: "Mom", label: "birthday", month: 5, day: 5 });
  assert.deepEqual(p("The user's mother's birthday is the 5th of May."), { person: "Mother", label: "birthday", month: 5, day: 5 });
  assert.deepEqual(p("Our anniversary is June 12"), { person: "", label: "anniversary", month: 6, day: 12 });
  assert.deepEqual(p("Sam and Jo got married on June 12, 2015."), { person: "", label: "anniversary", month: 6, day: 12, year: 2015 });
  assert.deepEqual(p("Alex was born on March 3rd, 1990"), { person: "Alex", label: "birthday", month: 3, day: 3, year: 1990 });
  assert.deepEqual(p("Jamie's bday is 12/24"), { person: "Jamie", label: "birthday", month: 12, day: 24 });
  assert.deepEqual(p("Leo's birthday is February 29"), { person: "Leo", label: "birthday", month: 2, day: 29 });
  assert.deepEqual(p("Priya's work anniversary is Sept 1"), { person: "Priya", label: "work anniversary", month: 9, day: 1 });
  // What the local model actually wrote (call-eval, 2026-11-21).
  assert.deepEqual(p("Sam's mother Linda's birthday is May 5th."), { person: "Mother", label: "birthday", month: 5, day: 5 });
  assert.deepEqual(p("Sam's anniversary is on June 12."), { person: "", label: "anniversary", month: 6, day: 12 });
  assert.deepEqual(p("Sam's sister is called Emma and she was born on August 9, 1998."), { person: "Emma", label: "birthday", month: 8, day: 9, year: 1998 });
  // Not dates.
  assert.equal(p("Alex's birthday is next week"), null);
  assert.equal(p("Alex's birthday party is at the bowling alley"), null);
  assert.equal(p("Alex likes March"), null);
  assert.equal(p("Sam prefers metric units"), null);
});

test("names: relations and nicknames resolve to the same person", () => {
  assert.equal(personKey("Mom"), "mother");
  assert.equal(personKey("my mum"), "mother");
  assert.equal(personKey("Sam's mother", "Sam"), "mother");
  assert.equal(personKey("Alex"), "alex");
  assert.deepEqual(relationLinks("Sam's mother is called Linda."), [["mother", "linda"]]);
  assert.deepEqual(relationLinks("Linda is the user's mom."), [["mother", "linda"]]);
  assert.deepEqual(relationLinks("My sister Emma lives in Leeds."), [["sister", "emma"]]);
  assert.deepEqual(relationLinks("Alexander goes by Alex."), [["alexander", "alex"]]);
  assert.ok(expandPeople(["alex"], [{ text: "Alexander goes by Alex." }]).has("alexander"), "a nickname finds the full name");
  assert.deepEqual(personTerms("what's going on with Alex?"), ["alex"]);
  assert.deepEqual(personTerms("when's Mom's birthday?"), ["mother"]);
  assert.deepEqual(personTerms("whose birthdays are coming up?"), []);
  const all = expandPeople(["mother"], [{ text: "Sam's mother is called Linda." }]);
  assert.ok(all.has("linda") && all.has("mother"));
});

test("remember a birthday: a yearly all-day event, once; saying a new day moves it and replaces the old sentence", async () => {
  const { people, store, run, cal } = setup();
  const r = await run("remember", { text: "Alex's birthday is March 3.", kind: "person" });
  assert.match(r.text, /Saved: "Alex's birthday is March 3\." Added Alex's birthday to the calendar \(every year, next: Wed 3 Mar \(in 102 days\)\)\./);
  assert.equal((r.undo as UndoSpec).kind, "multi");
  const list = people.dates.list();
  assert.equal(list.length, 1);
  assert.equal(list[0].date.title, "Alex's birthday");
  const inst = cal.instance(list[0].date.eventId)!;
  assert.equal(inst.def.allDay, true);
  assert.equal(inst.def.repeat?.freq, "yearly");

  // Said again: nothing new.
  const again = await run("remember", { text: "Alex's birthday is March 3" });
  assert.match(again.text, /already on the calendar/);
  assert.equal(people.dates.list().length, 1);
  assert.equal(store.list().length, 1);

  // A different day: the event moves, the old sentence goes.
  const moved = await run("remember", { text: "Alex's birthday is actually March 4." });
  assert.match(moved.text, /Moved Alex's birthday to 4 Mar/);
  const after = people.dates.list();
  assert.equal(after.length, 1);
  assert.equal(after[0].date.day, 4);
  assert.deepEqual(store.list().map((m) => m.text), ["Alex's birthday is actually March 4."]);
  assert.ok(!store.list().some((m) => m.text === "Alex's birthday is March 3."));
});

test("undo of remembering a birthday takes the date off the calendar and forgets the sentence", async () => {
  const { db, people, store, run, cal } = setup();
  const activity = new ActivityLog(db, "", createLogger("t"), {
    cancelTimer: () => false,
    restoreTimer: () => {},
    forgetMemory: (id) => store.delete(id),
    restoreMemories: (items) => store.restore(items),
    setClipboard: async () => {},
    restoreCalendar: (spec) => cal.restore(spec),
  });
  const r = await run("remember", { text: "Our anniversary is June 12" });
  assert.equal(people.dates.list()[0].date.title, "Anniversary");
  const item = activity.record({ tool: "remember", label: r.summary ?? "", risk: "safe", status: "done", undo: r.undo });
  await activity.undo(item.id);
  assert.equal(people.dates.list().length, 0);
  assert.equal(store.list().length, 0);
});

test("recall: by name, by relation ('Mom' = the person whose relation is mother), and upcoming birthdays", async () => {
  const { store, run } = setup();
  await store.add("Sam's mother is called Linda.", "person");
  await store.add("Linda is retiring in the spring.", "fact");
  await store.add("Alex just started a job at Stripe.", "person");
  await store.add("Sam prefers metric units.", "preference");
  await run("remember", { text: "Mom's birthday is May 5" });
  await run("remember", { text: "Alex's birthday is December 2" });

  const alex = (await run("recall", { query: "Alex" })).text;
  assert.match(alex, /Alex just started a job at Stripe/);
  assert.match(alex, /Alex's birthday: Wed 2 Dec \(in 11 days\)/);
  assert.doesNotMatch(alex, /metric/);

  const mom = (await run("recall", { query: "when is Mom's birthday" })).text;
  assert.match(mom, /Mom's birthday: \w{3} 5 May/);

  const linda = (await run("recall", { query: "what's going on with Linda?" })).text;
  assert.match(linda, /retiring in the spring/);
  assert.match(linda, /Mom's birthday/, "Linda is Mom, so Mom's date comes too");

  const soon = (await run("recall", { query: "whose birthdays are coming up" })).text;
  assert.match(soon, /Alex's birthday/);
  assert.doesNotMatch(soon, /Mom's birthday/, "May is more than 60 days out");
});

test("forget a birthday also takes it off the calendar", async () => {
  const { people, run } = setup();
  await run("remember", { text: "Jamie's birthday is 12/24" });
  const r = await run("forget", { query: "Jamie's birthday" });
  assert.match(r.text, /Took Jamie's birthday off the calendar/);
  assert.equal(people.dates.list().length, 0);
});

test("calendar add of \"Alex's birthday\" on a day becomes Alex's yearly date, and doesn't duplicate one already there", async () => {
  const db = new Db(":memory:");
  const svc = new CalendarService(db, createLogger("t"), undefined, { zone: () => ZONE, clock: () => T0 });
  const people = new People(svc.jarvis, () => "Sam", () => T0);
  const tool = calendarTool(svc, people);
  const r = (await tool.run({ action: "add", title: "Alex's birthday", when: "March 3" }, {} as never)) as ToolResult;
  assert.match(r.text, /Added "Alex's birthday" to Argus's calendar: all day, every year; next Wed 3 Mar/);
  const again = (await tool.run({ action: "add", title: "Alex's birthday", when: "March 3" }, {} as never)) as ToolResult;
  assert.match(again.text, /already on Argus's calendar/);
  assert.equal(people.dates.list().length, 1);
  // A party is an event, not the date.
  const party = (await tool.run({ action: "add", title: "Alex's birthday party", when: "March 6 at 7pm" }, {} as never)) as ToolResult;
  assert.match(party.text, /Added "Alex's birthday party"/);
  assert.equal(people.dates.list().length, 1);
  assert.deepEqual(titleParts("Mom's birthday"), { person: "Mom", label: "birthday" });
});

test("people.setDate edits: a new day, a year, then delete (each undoable)", () => {
  const { people, cal } = setup();
  const a = people.dates.set({ person: "Alex", label: "birthday", month: 3, day: 3 });
  const e = people.dates.edit(a.hit.date.eventId, { month: 4, day: 10, year: 1990 });
  assert.equal(e.hit.date.month, 4);
  assert.equal(e.hit.date.day, 10);
  assert.equal(e.hit.date.year, 1990);
  cal.restore(e.undo as Extract<UndoSpec, { kind: "calendar_restore" }>);
  assert.equal(people.dates.list()[0].date.day, 3);
  const d = people.dates.remove(a.hit.date.eventId);
  assert.equal(people.dates.list().length, 0);
  cal.restore(d.undo as Extract<UndoSpec, { kind: "calendar_restore" }>);
  assert.equal(people.dates.list().length, 1);
});

test("notices: a heads-up a few days before and one on the day, each once; quiet hours hold them", () => {
  let now = Date.parse("2026-11-29T14:00:00Z"); // Sun 29 Nov, 9:00 New York
  const { people } = setup(() => now);
  people.dates.set({ person: "Alex", label: "birthday", month: 12, day: 2, year: 1990 }); // Wed
  people.dates.set({ person: "", label: "anniversary", month: 11, day: 29 });
  const meta = new Map<string, string>();
  const dn = new DateNotices(people.dates, () => ZONE, { load: () => meta.get("t"), save: (j) => meta.set("t", j) });
  let quiet = true;
  const given: string[] = [];
  const deps: NoticeDeps = {
    log: createLogger("t"),
    settings: () => defaultSettings(),
    now: () => now,
    events: async () => [],
    geocode: async () => null,
    route: async () => null,
    phoneFix: async () => null,
    quiet: () => quiet,
    canSpeak: () => false,
    desktopConnected: () => true,
    onlinePhones: () => ["p1"],
    deliver: (n) => given.push(`${n.title}: ${n.body}`),
    record: () => {},
    dates: dn,
  };
  const engine = new NoticeEngine(deps);
  engine.checkDates();
  assert.deepEqual(given, [], "held during quiet hours");
  quiet = false;
  engine.checkDates();
  assert.deepEqual(given.sort(), ["Coming up: Alex's birthday is Wednesday.", "Today: It's your anniversary today."]);
  engine.checkDates();
  assert.equal(given.length, 2, "once each");
  // A restart keeps what was told.
  const dn2 = new DateNotices(people.dates, () => ZONE, { load: () => meta.get("t"), save: (j) => meta.set("t", j) });
  assert.deepEqual(dn2.due(now, true), []);
  // On the day, after 8:00: the offer to text.
  now = Date.parse("2026-12-02T13:30:00Z");
  const today = dn2.due(now, true);
  assert.equal(today.length, 1);
  assert.equal(today[0].body, "It's Alex's 36th birthday today. Want me to text Alex?");
  assert.equal(dn2.due(now, false)[0].body, "It's Alex's 36th birthday today.", "no phone, no offer");
  assert.deepEqual(dn2.due(Date.parse("2026-12-02T11:00:00Z"), true), [], "not before 8:00");
});
