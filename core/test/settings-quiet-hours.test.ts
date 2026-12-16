import { test } from "node:test";
import assert from "node:assert/strict";
import { Db } from "../src/db.ts";
import { SettingsStore, checkSettingsPatch } from "../src/settings.ts";
import { phoneSettingsPatch } from "../src/core.ts";

test("settings.set refuses an invalid quiet-hours time and leaves the settings unchanged", () => {
  const db = new Db(":memory:");
  const store = new SettingsStore(db);
  store.patch({ announce: { speak: false, quietHours: { enabled: true, start: "23:00", end: "06:30" } } });
  const before = JSON.stringify(store.get());
  let changed = 0;
  store.onChange(() => changed++);
  // A partial quietHours patch, as the RPC can send one.
  const setQuiet = (quietHours: Record<string, unknown>) => store.patch({ announce: { quietHours } } as never);

  assert.throws(() => setQuiet({ start: "25:99" }), { message: "Quiet hours start must be a time like 23:00." });
  assert.throws(() => setQuiet({ end: "7am" }), { message: "Quiet hours end must be a time like 07:00." });
  assert.throws(() => setQuiet({ start: 2300 }), /start must be a time/);
  assert.equal(JSON.stringify(store.get()), before);
  assert.equal(JSON.parse(db.getMeta("settings")!).announce.quietHours.start, "23:00");
  assert.equal(changed, 0);

  // Valid changes, and patches that don't touch the times, still go through.
  assert.equal(setQuiet({ start: "21:15" }).announce!.quietHours.start, "21:15");
  assert.equal(setQuiet({ enabled: false }).announce!.quietHours.enabled, false);
  assert.doesNotThrow(() => checkSettingsPatch({ persona: { name: "Nova" } }));
  db.close();
});

test("a phone can't set quiet hours at all", () => {
  assert.deepEqual(phoneSettingsPatch({ announce: { quietHours: { start: "25:99" } } }), {});
});
