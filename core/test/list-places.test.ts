/** A list at a place (list-places.ts): a place reminder that names a list shows what's on it, and sleeps while it's empty. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { UserList } from "@jarvis/protocol";
import { ListPlaces, listAtPlaceText, listNamed } from "../src/list-places.ts";
import { ListStore } from "../src/lists.ts";
import { TimerService } from "../src/timers.ts";
import { Db } from "../src/db.ts";
import { createLogger } from "../src/util/log.ts";

const P = { name: "Safeway, 100 Test Ave", lat: 39.74, lon: -104.99, radiusM: 150, on: "arrive" as const, deviceId: "phone1", every: true };

function setup() {
  const db = new Db(":memory:");
  const timers = new TimerService(db, createLogger("t"), () => {});
  const lists = new ListStore(db);
  const lp = new ListPlaces({ timers, lists, store: { load: () => db.getMeta("placeLists"), save: (j) => db.setMeta("placeLists", j) } });
  // As in core.ts: every change of either runs a sync.
  lists.onChange = () => lp.sync();
  timers.onChange = () => lp.sync();
  return { db, timers, lists, lp, done: () => (timers.dispose(), db.close()) };
}

test("which list a reminder's words name", () => {
  const lists = [{ id: "l1", name: "Shopping", items: [] }, { id: "l2", name: "Costco", items: [] }, { id: "l3", name: "Kids", items: [] }] as unknown as UserList[];
  assert.equal(listNamed("check the shopping list", lists)?.id, "l1");
  assert.equal(listNamed("my grocery list", lists)?.id, "l1", "groceries is Shopping");
  assert.equal(listNamed("groceries", lists)?.id, "l1");
  assert.equal(listNamed("what's on my shopping", lists)?.id, "l1");
  assert.equal(listNamed("the Costco list", lists)?.id, "l2");
  assert.equal(listNamed("pick up the kids from practice", lists), null);
  assert.equal(listNamed("buy milk", lists), null);
  assert.equal(listNamed("the packing list", lists), null, "only lists that exist");
});

test("the text: count, first three, the rest as a number", () => {
  const l = (n: number, done = 0) => ({ id: "l", name: "Shopping", items: Array.from({ length: n }, (_, i) => ({ id: `i${i}`, text: `item ${i + 1}`, done: i < done })) }) as unknown as UserList;
  assert.equal(listAtPlaceText("Safeway, 100 Test Ave", l(6)), "Near Safeway: 6 things on Shopping: item 1, item 2, item 3 +3");
  assert.equal(listAtPlaceText("Safeway", l(2, 1)), "Near Safeway: 1 thing on Shopping: item 2");
  assert.equal(listAtPlaceText("Safeway", l(0)), "Near Safeway: nothing on Shopping");
});

test("linked once, kept current, paused while empty and resumed when something's added", () => {
  const t = setup();
  t.lists.add("shopping", ["milk", "eggs"]);
  const r = t.timers.create("reminder", "my shopping list", 0, { place: P });
  let now = t.timers.get(r.id)!;
  assert.equal(now.label, "Near Safeway: 2 things on Shopping: milk, eggs");
  t.lists.add("shopping", ["bread", "coffee"]);
  assert.equal(t.timers.get(r.id)!.label, "Near Safeway: 4 things on Shopping: milk, eggs, bread +1");
  // Everything ticked off: paused, so the phone stops watching (PlacePlan skips paused reminders).
  const l = t.lists.get("shopping");
  t.lists.setDone(l.id, l.items.map((i) => i.id), true);
  now = t.timers.get(r.id)!;
  assert.equal(now.paused, true);
  assert.equal(now.label, "Near Safeway: nothing on Shopping");
  t.lists.add("shopping", ["apples"]);
  now = t.timers.get(r.id)!;
  assert.equal(now.paused, undefined);
  assert.equal(now.label, "Near Safeway: 1 thing on Shopping: apples");
  // A reminder that names no list is left alone.
  const other = t.timers.create("reminder", "return the library books", 0, { place: P });
  assert.equal(t.timers.get(other.id)!.label, "return the library books");
  t.done();
});

test("paused by the user stays paused; a removed list gives the reminder its words back; gone reminders are forgotten", () => {
  const t = setup();
  t.lists.add("shopping", ["milk"]);
  const r = t.timers.create("reminder", "shopping list", 0, { place: P });
  t.timers.update(r.id, { paused: true });
  t.lists.add("shopping", ["eggs"]);
  assert.equal(t.timers.get(r.id)!.paused, true, "not resumed: the user paused it");
  t.timers.update(r.id, { paused: false });
  t.lists.removeList("shopping");
  assert.equal(t.timers.get(r.id)!.label, "shopping list");
  assert.deepEqual(JSON.parse(t.db.getMeta("placeLists")!), {});
  // A one-off place reminder isn't paused (it can't be): its text says the list is empty.
  t.lists.add("shopping", []);
  const once = t.timers.create("reminder", "the shopping list", 0, { place: { ...P, every: false } });
  assert.equal(t.timers.get(once.id)!.label, "Near Safeway: nothing on Shopping");
  assert.equal(t.timers.get(once.id)!.paused, undefined);
  // (The first reminder still names a Shopping list, so it's linked to the new one, and paused while it's empty.)
  assert.equal(t.timers.get(r.id)!.paused, true);
  t.timers.cancel(once.id);
  assert.deepEqual(Object.keys(JSON.parse(t.db.getMeta("placeLists")!)), [r.id]);
  t.done();
});
