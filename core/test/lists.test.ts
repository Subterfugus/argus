/**
 * Quick-capture lists: loose list names, item matching, the one `list` tool the model gets, the lists.* RPCs,
 * undo through the activity log, the live event, the briefing line and the v7 migration.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ChecklistVisual, UserList } from "@jarvis/protocol";
import { ActivityLog, entryFromReport } from "../src/activity.ts";
import { Core } from "../src/core.ts";
import { Db } from "../src/db.ts";
import { gatherBriefingFull } from "../src/briefing.ts";
import { itemKey, listKey, ListStore, listTool, matchItems, splitItems } from "../src/lists.ts";
import type { ToolContext, ToolResult } from "../src/tools/types.ts";
import { validateArgs } from "../src/tools/validate.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

function setup() {
  const db = new Db(":memory:");
  const store = new ListStore(db);
  const events: UserList[][] = [];
  store.onChange = (l) => events.push(l);
  const log = new ActivityLog(db, "", createLogger("a"), {
    cancelTimer: () => false,
    restoreTimer: () => {},
    forgetMemory: () => false,
    restoreMemories: () => 0,
    setClipboard: async () => {},
    restoreList: (s) => store.restore(s),
    unaddList: (s) => store.unadd(s),
  });
  const tool = listTool(store);
  const ctx = (voice = false) => ({ conversationId: "c", callId: "x", voice }) as unknown as ToolContext;
  const run = async (args: Record<string, unknown>, voice = false) => (await tool.run(args, ctx(voice))) as ToolResult;
  /** Run like the ToolRunner does and record what the activity log would. */
  const runLogged = async (args: Record<string, unknown>) => {
    const result = await run(args);
    const e = entryFromReport({ conversationId: "c", tool, name: "list", label: tool.label(args), status: "done", detail: result.text, result });
    return { result, item: e ? log.record(e) : null };
  };
  return { db, store, events, log, tool, run, runLogged, done: () => db.close() };
}

test("list names match loosely; aliases fold only where safe", () => {
  assert.equal(listKey("Shopping"), "shopping");
  assert.equal(listKey("my shopping list"), "shopping");
  assert.equal(listKey("Groceries"), "shopping");
  assert.equal(listKey("grocery list"), "shopping");
  assert.equal(listKey("To-do"), "todo");
  assert.equal(listKey("to do list"), "todo");
  assert.equal(listKey("todos"), "todo");
  assert.equal(listKey("Tasks"), "todo");
  assert.equal(listKey("Packing"), "packing");
  assert.equal(listKey("the packing list"), "packing");
  assert.equal(listKey("Chores"), "chore");
  assert.equal(listKey("Christmas gifts"), "christmasgift");
  assert.notEqual(listKey("shop repairs"), "shopping", "only the bare word folds");
});

test("items: comma lists split, 'mac and cheese' stays whole, matching ignores articles, case and plurals", () => {
  assert.deepEqual(splitItems(["milk", "eggs"]), ["milk", "eggs"]);
  assert.deepEqual(splitItems("milk, eggs and bread"), ["milk", "eggs", "bread"]);
  assert.deepEqual(splitItems(["mac and cheese"]), ["mac and cheese"]);
  assert.deepEqual(splitItems(["- Milk.", "  ", ""]), ["Milk"]);
  assert.equal(itemKey("The Eggs"), "egg");
  const items = [
    { text: "Milk (2 pints)", done: false },
    { text: "Oat milk", done: true },
    { text: "Eggs", done: false },
  ];
  assert.deepEqual(matchItems(items, "the eggs").map((i) => i.text), ["Eggs"]);
  assert.deepEqual(matchItems(items, "egg").map((i) => i.text), ["Eggs"]);
  assert.deepEqual(matchItems(items, "milk", "open").map((i) => i.text), ["Milk (2 pints)"], "check prefers open items");
  assert.deepEqual(matchItems(items, "milk", "done").map((i) => i.text), ["Oat milk"]);
  assert.deepEqual(matchItems(items, "bread"), []);
  assert.deepEqual(matchItems(items, "il"), [], "whole words only");
});

test("tool add: several items in one call, the list is made on first use, duplicates skipped, ticked ones reopened", async () => {
  const t = setup();
  const r = await t.run({ action: "add", list: "shopping", items: ["milk", "eggs"] });
  assert.match(r.text, /Made the Shopping list\. Added milk, eggs/);
  assert.equal((r.visual as ChecklistVisual).kind, "checklist");
  assert.equal((r.visual as ChecklistVisual).style, "checklist");
  assert.equal((r.visual as ChecklistVisual).items.length, 2);
  assert.ok((r.visual as ChecklistVisual).listId);
  assert.ok((r.visual as ChecklistVisual).items.every((i) => i.id));
  const again = await t.run({ action: "add", list: "Groceries", items: ["Eggs", "bread"] });
  assert.match(again.text, /Added bread; already on it: Eggs/);
  assert.equal(t.store.all().length, 1, "groceries is the shopping list");
  await t.run({ action: "check", list: "shopping", items: ["milk"] });
  const back = await t.run({ action: "add", list: "my shopping list", items: ["milk"] });
  assert.match(back.text, /put back milk \(was ticked\)/);
  assert.deepEqual(t.store.get("shopping").items.map((i) => [i.text, i.done]), [["milk", false], ["eggs", false], ["bread", false]]);
  assert.ok(t.events.length >= 4, "every change is broadcast");
  // "make a packing list": an empty list is fine.
  const p = await t.run({ action: "add", list: "packing list" });
  assert.match(p.text, /Made the Packing list/);
  assert.equal(t.store.get("Packing").items.length, 0);
  t.done();
});

test("tool show / check / uncheck / remove / clear_done; default list is to-do", async () => {
  const t = setup();
  await t.run({ action: "add", items: ["Call the bank", "Renew passport", "Book dentist"] });
  assert.equal(t.store.get("todo").name, "To-do");
  const s = await t.run({ action: "show", list: "to do" });
  assert.match(s.text, /^To-do \(3 open\):\n- Call the bank\n- Renew passport\n- Book dentist/);
  assert.match(s.text, /Shown to the user/);
  assert.equal(s.noActivity, true, "showing isn't logged");
  assert.match((await t.run({ action: "show" }, true)).text, /Read the open items out/);

  const c = await t.run({ action: "check", items: ["the bank", "passport"] });
  assert.match(c.text, /Ticked off Call the bank, Renew passport on To-do; 1 open, 2 done/);
  const u = await t.run({ action: "uncheck", items: ["passport"] });
  assert.match(u.text, /Unticked Renew passport/);
  await assert.rejects(t.run({ action: "check", items: ["walk the dog"] }), /nothing like "walk the dog".*Items: Call the bank/);
  const cleared = await t.run({ action: "clear_done" });
  assert.match(cleared.text, /Cleared 1 done item from To-do; 2 open/);
  assert.ok(cleared.undo);
  assert.match((await t.run({ action: "clear_done" })).text, /Nothing ticked/);
  const rm = await t.run({ action: "remove", items: ["dentist"] });
  assert.match(rm.text, /Removed Book dentist from To-do; 1 open/);
  await assert.rejects(t.run({ action: "show", list: "holiday" }), /no "holiday" list\. Lists: To-do/);
  t.done();
});

test("tool check: an ambiguous partial match asks which one instead of guessing", async () => {
  const t = setup();
  await t.run({ action: "add", list: "shopping", items: ["oat milk", "milk chocolate"] });
  await assert.rejects(t.run({ action: "check", list: "shopping", items: ["milk"] }), /"milk" could be "oat milk", "milk chocolate"/);
  t.done();
});

test("show without a list: the only list, or the names when there are several and no to-do", async () => {
  const t = setup();
  assert.match((await t.run({ action: "show" })).text, /no lists yet/);
  await t.run({ action: "add", list: "shopping", items: ["milk"] });
  assert.match((await t.run({ action: "show" })).text, /^Shopping \(1 open\)/);
  await t.run({ action: "add", list: "packing", items: ["socks"] });
  assert.match((await t.run({ action: "show" })).text, /Lists: .*Packing \(1 open\).*Shopping \(1 open\)/);
  t.done();
});

test("undo through the activity log: remove, clear_done, a deleted list, and an add", async () => {
  const t = setup();
  const add = await t.runLogged({ action: "add", list: "shopping", items: ["milk", "eggs", "bread"] });
  assert.ok(add.item?.undoable, "an add is undoable");
  await t.run({ action: "check", list: "shopping", items: ["eggs", "bread"] });
  const clear = await t.runLogged({ action: "clear_done", list: "shopping" });
  assert.deepEqual(t.store.get("shopping").items.map((i) => i.text), ["milk"]);
  await t.log.undo(clear.item!.id);
  assert.deepEqual(t.store.get("shopping").items.map((i) => [i.text, i.done]), [["milk", false], ["eggs", true], ["bread", true]], "back in place, still ticked");
  await assert.rejects(t.log.undo(clear.item!.id), /already undone/);

  const rm = await t.runLogged({ action: "remove", list: "shopping", items: ["eggs"] });
  await t.log.undo(rm.item!.id);
  assert.deepEqual(t.store.get("shopping").items.map((i) => i.text), ["milk", "eggs", "bread"]);

  const del = await t.runLogged({ action: "delete", list: "shopping" });
  assert.equal(t.store.all().length, 0);
  assert.equal((await t.log.undo(del.item!.id)).detail, "Brought the Shopping list back.");
  assert.equal(t.store.get("shopping").items.length, 3);

  // Undo of the first add takes its items off; that add made the list and nothing else is on it, so it goes too.
  await t.run({ action: "add", list: "shopping", items: ["tea"] });
  await t.log.undo(add.item!.id);
  assert.deepEqual(t.store.get("shopping").items.map((i) => i.text), ["tea"], "the list stays while something else is on it");

  // A show isn't logged at all.
  assert.equal((await t.runLogged({ action: "show", list: "shopping" })).item, null);
  t.done();
});

test("undo of an add that made the list removes the list too", async () => {
  const t = setup();
  const r = await t.runLogged({ action: "add", list: "packing", items: ["socks"] });
  await t.log.undo(r.item!.id);
  assert.equal(t.store.find("packing"), undefined);
  t.done();
});

test("store: reorder, edit, rename, limits", () => {
  const t = setup();
  const l = t.store.add("todo", ["a", "b", "c"]).list;
  const [a, b, c] = l.items;
  assert.deepEqual(t.store.updateItem("todo", c.id, { index: 0 }).items.map((i) => i.text), ["c", "a", "b"]);
  assert.deepEqual(t.store.updateItem("todo", a.id, { index: 9 }).items.map((i) => i.text), ["c", "b", "a"]);
  const e = t.store.updateItem("todo", b.id, { text: "  bee  ", done: true });
  const bee = e.items.find((i) => i.id === b.id)!;
  assert.equal(bee.text, "bee");
  assert.ok(bee.done && bee.doneAt);
  assert.throws(() => t.store.updateItem("todo", b.id, { text: " " }), /needs some text/);
  assert.throws(() => t.store.updateItem("todo", "nope", { done: true }), /no longer on the list/);
  t.store.add("shopping", []);
  assert.throws(() => t.store.rename("todo", "groceries"), /already a list called "Shopping"/);
  assert.equal(t.store.rename("todo", "Chores").name, "Chores");
  assert.equal(t.store.get("chores").id, l.id);
  t.done();
});

function withCore<T>(fn: (core: Core, rpc: (m: string, p: unknown, client?: unknown) => Promise<any>, events: { ev: string; data: unknown }[]) => Promise<T>) {
  return async () => {
    const dataDir = tempDir("jarvis-lists-");
    const core = new Core({ dataDir, log: createLogger("test"), dev: true, noVoice: true, noLlm: true });
    const events: { ev: string; data: unknown }[] = [];
    const emit = core.hub.emit.bind(core.hub);
    (core.hub as { emit: unknown }).emit = (ev: string, data: unknown, f?: unknown) => {
      events.push({ ev, data });
      return (emit as (...a: unknown[]) => unknown)(ev, data, f);
    };
    const handlers = (core.hub as unknown as { handlers: Map<string, (p: unknown, c: unknown) => unknown> }).handlers;
    const rpc = async (m: string, p: unknown, client: unknown = { auth: "local" }) => {
      const h = handlers.get(m);
      if (!h) throw new Error(`no handler ${m}`);
      return await h(p, client);
    };
    try {
      return await fn(core, rpc, events);
    } finally {
      core.timers.dispose();
      core.db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  };
}

test(
  "RPCs: lists.add/get/list/update/remove/clearDone, lists.updated events, Activity undo",
  withCore(async (core, rpc, events) => {
    const l = (await rpc("lists.add", { list: "Shopping", items: ["milk", "eggs", "bread"] })) as UserList;
    assert.equal(l.name, "Shopping");
    assert.equal(l.items.length, 3);
    assert.equal(((await rpc("lists.get", { list: "groceries" })) as UserList).id, l.id);
    const ev = events.filter((e) => e.ev === "lists.updated");
    assert.ok(ev.length >= 1);
    assert.equal((ev.at(-1)!.data as UserList[])[0].items.length, 3);

    const ticked = (await rpc("lists.update", { list: l.id, itemId: l.items[0].id, done: true })) as UserList;
    assert.equal(ticked.items[0].done, true);
    const moved = (await rpc("lists.update", { list: l.id, itemId: l.items[2].id, index: 0 })) as UserList;
    assert.deepEqual(moved.items.map((i) => i.text), ["bread", "milk", "eggs"]);
    assert.equal(((await rpc("lists.update", { list: l.id, name: "Food shop" })) as UserList).name, "Food shop");

    const cd = await rpc("lists.clearDone", { list: l.id });
    assert.equal(cd.removed, 1);
    assert.ok(cd.activityId);
    assert.equal((await rpc("lists.clearDone", { list: l.id })).activityId, undefined, "nothing to clear, nothing logged");
    await core.activity.undo(cd.activityId);
    assert.equal(core.lists.get(l.id).items.length, 3);

    const r1 = await rpc("lists.remove", { list: l.id, itemId: l.items[1].id });
    assert.equal(core.lists.get(l.id).items.length, 2);
    await core.activity.undo(r1.activityId);
    assert.equal(core.lists.get(l.id).items.length, 3);

    const r2 = await rpc("lists.remove", { list: l.id });
    assert.deepEqual(await rpc("lists.list", {}), []);
    await core.activity.undo(r2.activityId);
    assert.equal(((await rpc("lists.list", {})) as UserList[])[0].items.length, 3);
    await assert.rejects(rpc("lists.get", { list: "holiday" }), /no "holiday" list/);
  }),
);

test(
  "the model gets the list tool (CPU set too) and the briefing mentions open to-dos",
  withCore(async (core) => {
    assert.ok(core.registry.get("list"));
    core.lists.add("to-do", ["Renew passport", "Call the bank"]);
    core.lists.add("shopping", ["milk"]);
    const b = await gatherBriefingFull(Object.assign(Object.create(core), { t3: { available: () => false }, registry: { get: () => undefined } }) as Core);
    const line = b.lines.find((x) => x.startsWith("To-do list:"));
    assert.equal(line, 'To-do list: 2 open items ("Renew passport", "Call the bank"). Mention the count in a phrase, with the reminders.');
    core.lists.setDone("to-do", core.lists.get("to-do").items.map((i) => i.id), true);
    const b2 = await gatherBriefingFull(Object.assign(Object.create(core), { t3: { available: () => false }, registry: { get: () => undefined } }) as Core);
    assert.ok(!b2.lines.some((x) => x.startsWith("To-do list:")), "nothing open, nothing said");
  }),
);

test("migrations v7–v8: an older database gains the list tables; data survives reopening", () => {
  const dir = tempDir("jarvis-lists-mig-");
  const file = path.join(dir, "j.db");
  try {
    const d1 = new Db(file);
    assert.equal(d1.getMeta("schema_version"), "9");
    // Pretend it's a 1.6 database (v6): no list tables yet (v8 runs again over the v8 columns already on timers).
    d1.sql.exec("DROP TABLE list_items; DROP TABLE lists;");
    d1.setMeta("schema_version", "6");
    d1.close();
    const d2 = new Db(file);
    assert.equal(d2.getMeta("schema_version"), "9");
    new ListStore(d2).add("shopping", ["milk"]);
    d2.close();
    const d3 = new Db(file);
    assert.deepEqual(new ListStore(d3).get("Shopping").items.map((i) => i.text), ["milk"]);
    // Deleting a list takes its items with it (foreign key cascade).
    d3.run("DELETE FROM lists");
    assert.equal(d3.get<{ n: number }>("SELECT count(*) AS n FROM list_items")?.n, 0);
    d3.close();
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("offline create, rename and check retain phone order without overwriting a later PC edit", withCore(async (_core, rpc) => {
  const at = Date.now() - 3600_000;
  const l = await rpc("lists.add", { list: "Shopping", items: ["milk", "pasta"], at }) as UserList;
  const [milk, pasta] = l.items;
  await rpc("lists.update", { list: l.id, itemId: milk.id, done: true, at: at + 1 });
  await rpc("lists.update", { list: l.id, itemId: pasta.id, text: "penne", at: at + 2 });
  const done = await rpc("lists.update", { list: l.id, itemId: pasta.id, done: true, at: at + 3 }) as UserList;
  assert.deepEqual(done.items.map(i => [i.text, i.done]), [["milk", true], ["penne", true]]);
  await rpc("lists.update", { list: l.id, itemId: pasta.id, text: "rice" });
  const later = await rpc("lists.update", { list: l.id, itemId: pasta.id, done: false, at: at + 4 }) as UserList;
  assert.equal(later.items[1].done, true);
}));

// ── the phone's offline queue replayed (1.19 review, finding 3); the Kotlin side checks the same table ──

type ReplayOp = [string, string, ...(string | boolean)[]];
interface ReplayCase {
  name: string;
  modes?: string[];
  start: Record<string, [string, boolean][]>;
  pc?: { at: number; do: ReplayOp }[];
  sent: { op: ReplayOp; at: number }[];
  final: Record<string, [string, boolean][]>;
}
const REPLAY = path.join(path.dirname(fileURLToPath(import.meta.url)), "../../android/app/src/test/resources/list-replay.json");
/** new: a 1.19.1 phone. old: a 1.19.0 phone (no `at` on adds, no `sentAt`). fast / slow: the phone's clock an hour
 *  off. twice: every request sent again, as after a connection that dropped before the answer came back. */
const REPLAY_MODES = ["new", "old", "fast", "slow", "twice"];
const PHONE = { auth: "device", device: { id: "phone-1", name: "Test phone", kind: "android" } };

for (const c of (JSON.parse(fs.readFileSync(REPLAY, "utf8")) as { cases: ReplayCase[] }).cases) {
  for (const mode of c.modes ?? REPLAY_MODES) {
    test(`phone replay (${mode}): ${c.name}`, withCore(async (core, rpc) => {
      const unit = 60_000;
      const base = Date.now() - 3 * 3600_000;
      const T = (k: number) => base + k * unit;
      const lists = new Map<string, string>();
      const ids = new Map<string, string>();
      for (const [name, rows] of Object.entries(c.start)) {
        const r = core.lists.add(name, rows.map((x) => x[0]), T(0));
        lists.set(name, r.list.id);
        r.added.forEach((it) => ids.set(`${name}|${it.text}`, it.id));
        const done = r.added.filter((_, i) => rows[i][1]).map((it) => it.id);
        if (done.length) core.lists.setDone(r.list.id, done, true, T(0));
      }
      const item = (list: string, sym: string) => ids.get(`${list}|${sym}`) ?? "missing";
      for (const s of [...(c.pc ?? [])].sort((a, b) => a.at - b.at)) {
        const [kind, list, sym, v] = s.do;
        const lid = lists.get(list)!;
        if (kind === "remove") core.lists.removeItems(lid, [item(list, String(sym))]);
        else core.lists.updateItem(lid, item(list, String(sym)), kind === "done" ? { done: v as boolean } : { text: String(v) }, T(s.at));
      }
      const shift = mode === "fast" ? 3600_000 : mode === "slow" ? -3600_000 : 0;
      const send = async (m: string, p: Record<string, unknown>) => {
        try {
          return await rpc(m, mode === "old" ? p : { ...p, sentAt: Date.now() + shift }, PHONE);
        } catch {
          return undefined; // refused (gone on the PC): the phone drops it
        }
      };
      for (const e of c.sent) {
        for (let n = 0; n < (mode === "twice" ? 2 : 1); n++) {
          const at = T(e.at) + shift;
          const [kind, list, sym, v] = e.op;
          if (kind === "create") {
            const r = (await send("lists.add", { list, items: [] })) as UserList | undefined;
            if (r) lists.set(list, r.id);
          } else if (kind === "add") {
            const r = (await send("lists.add", { list: lists.get(list), items: [sym], ...(mode === "old" ? {} : { at }) })) as UserList | undefined;
            const hit = r?.items.filter((i) => i.text.toLowerCase() === String(sym).toLowerCase()).pop();
            if (hit && !ids.has(`${list}|${sym}`)) ids.set(`${list}|${sym}`, hit.id);
          } else if (kind === "remove") await send("lists.remove", { list: lists.get(list), itemId: item(list, String(sym)), at });
          else await send("lists.update", { list: lists.get(list), itemId: item(list, String(sym)), ...(kind === "done" ? { done: v } : { text: v }), at });
        }
      }
      for (const [name, rows] of Object.entries(c.final))
        assert.deepEqual(core.lists.get(lists.get(name)!).items.map((i) => [i.text, i.done]), rows, `${c.name} (${mode}): ${name}`);
    }));
  }
}

test("phone replay: a change made before the phone's own earlier one reached the PC still goes after it; another writer ends that", withCore(async (core, rpc) => {
  const phone = PHONE;
  const other = { auth: "device", device: { id: "phone-2" } };
  // A 1.19.0 phone: the add has no `at`, so the PC stamps it as it arrives, after the tick the phone made next.
  const l = (await rpc("lists.add", { list: "Shopping", items: ["milk"] }, phone)) as UserList;
  const milk = l.items[0];
  const early = Date.now() - 600_000;
  let v = (await rpc("lists.update", { list: l.id, itemId: milk.id, done: true, at: early }, phone)) as UserList;
  assert.equal(v.items[0].done, true, "the phone's own next change wins over its add");
  // The same stale time from another device, or once someone else has written the item, still loses.
  v = (await rpc("lists.update", { list: l.id, itemId: milk.id, done: false, at: early }, other)) as UserList;
  assert.equal(v.items[0].done, true, "another phone's older change loses");
  await rpc("lists.update", { list: l.id, itemId: milk.id, text: "oat milk" }); // the PC's own screen
  v = (await rpc("lists.update", { list: l.id, itemId: milk.id, done: false, at: early + 1 }, phone)) as UserList;
  assert.deepEqual([v.items[0].text, v.items[0].done], ["oat milk", true], "after a PC edit the times decide again");
  // A removal: the same rule (its own add, then remove, with an older time).
  const b = ((await rpc("lists.add", { list: l.id, items: ["bread"] }, phone)) as UserList).items.find((i) => i.text === "bread")!;
  const rm = await rpc("lists.remove", { list: l.id, itemId: b.id, at: early }, phone);
  assert.ok(!rm.kept);
  assert.ok(!core.lists.get(l.id).items.some((i) => i.id === b.id));
}));

test("phone clocks: `at` moves onto the PC's clock by the difference `sentAt` shows; a stored time is never in the future", withCore(async (core, rpc) => {
  const l = (await rpc("lists.add", { list: "Shopping", items: ["milk"] })) as UserList;
  const milk = l.items[0];
  const pcEdit = Date.now() - 10 * 60_000;
  core.lists.updateItem(l.id, milk.id, { text: "oat milk" }, pcEdit);
  // A phone 30 min fast ticks it 20 min ago in real time (before the PC's rename): without `sentAt` its clock
  // says 10 min from now and it beat the rename; with it, the tick is placed 20 min ago and loses.
  const fast = 30 * 60_000;
  const tick = { list: l.id, itemId: milk.id, text: "milk", at: Date.now() - 20 * 60_000 + fast, sentAt: Date.now() + fast };
  let v = (await rpc("lists.update", tick, { auth: "device", device: { id: "p" } })) as UserList;
  assert.equal(v.items[0].text, "oat milk", "a fast phone's older change loses");
  // A slow phone's change made after the PC's rename wins.
  const slow = -30 * 60_000;
  v = (await rpc("lists.update", { list: l.id, itemId: milk.id, done: true, at: Date.now() - 5 * 60_000 + slow, sentAt: Date.now() + slow }, { auth: "device", device: { id: "p" } })) as UserList;
  assert.equal(v.items[0].done, true, "a slow phone's newer change wins");
  assert.ok(Math.abs(v.items[0].updatedAt! - (Date.now() - 5 * 60_000)) < 2000, "stored on the PC's clock");
  // Without `sentAt` (a 1.19.0 phone), an `at` in the PC's future is stored as now, never later.
  const before = Date.now();
  v = (await rpc("lists.update", { list: l.id, itemId: milk.id, done: false, at: before + 3600_000 })) as UserList;
  assert.ok(v.items[0].updatedAt! <= Date.now() && v.items[0].updatedAt! >= before);
  // ...so the PC's own next edit still counts as newer.
  core.lists.updateItem(l.id, milk.id, { done: true });
  v = (await rpc("lists.update", { list: l.id, itemId: milk.id, text: "x", at: v.items[0].updatedAt! - 1 })) as UserList;
  assert.equal(v.items[0].text, "oat milk");
}));

// Second review of the replay fix (2026-12-15): each of these lost the owner's PC change, or flipped an item, before.
test("phone replay: a PC write that changes nothing still counts as the newest (ask again, tick again, save the same text)", withCore(async (core, rpc) => {
  const min = 60_000;
  const l = core.lists.add("Shopping", ["milk", "eggs", "bread"], Date.now() - 60 * min).list;
  const [milk, eggs, bread] = l.items;
  // The phone removed milk offline 10 min ago; the owner then says "add milk" at the PC (milk still open there).
  core.lists.add(l.id, ["milk"]);
  assert.deepEqual(await rpc("lists.remove", { list: l.id, itemId: milk.id, at: Date.now() - 10 * min, sentAt: Date.now() }, PHONE), { ok: true, kept: true }, "the PC's later ask keeps milk");
  // Eggs ticked at the PC an hour ago, unticked on the phone offline 10 min ago, ticked again at the PC now (already ticked).
  core.lists.setDone(l.id, [eggs.id], true, Date.now() - 60 * min);
  core.lists.setDone(l.id, [eggs.id], true);
  let v = (await rpc("lists.update", { list: l.id, itemId: eggs.id, done: false, at: Date.now() - 10 * min, sentAt: Date.now() }, PHONE)) as UserList;
  assert.equal(v.items.find((i) => i.id === eggs.id)!.done, true, "the PC's tick now beats the phone's older untick");
  // The same through updateItem (the desktop's checkbox and rename): saving what's already there is a write.
  core.lists.updateItem(l.id, bread.id, { text: "bread" });
  v = (await rpc("lists.update", { list: l.id, itemId: bread.id, text: "rye", at: Date.now() - 10 * min, sentAt: Date.now() }, PHONE)) as UserList;
  assert.equal(v.items.find((i) => i.id === bread.id)!.text, "bread");
  // Moving an item isn't a change of it: a phone edit made before the move still applies.
  const stamp = core.lists.get(l.id).items.find((i) => i.id === bread.id)!.updatedAt!;
  core.lists.updateItem(l.id, bread.id, { index: 0 }, stamp + 60_000);
  assert.equal(core.lists.get(l.id).items.find((i) => i.id === bread.id)!.updatedAt, stamp);
}));

test("phone replay: the phone's own requests sent again after their answers were lost never undo its later ones", withCore(async (core, rpc) => {
  const l = core.lists.add("Shopping", ["milk"], Date.now() - 3600_000).list;
  const milk = l.items[0];
  const tick = { list: l.id, itemId: milk.id, done: true, at: Date.now() - 10_000 };
  const untick = { list: l.id, itemId: milk.id, done: false, at: Date.now() - 5_000 };
  await rpc("lists.update", { ...tick, sentAt: Date.now() }, PHONE);
  await rpc("lists.update", { ...untick, sentAt: Date.now() }, PHONE);
  // The phone never heard back (killed before it saved its queue): it sends both again, in order, a moment later.
  const v = (await rpc("lists.update", { ...tick, sentAt: Date.now() + 1000 }, PHONE)) as UserList;
  assert.equal(v.items[0].done, false, "the older tick sent again doesn't tick it back");
  await rpc("lists.update", { ...untick, sentAt: Date.now() + 1000 }, PHONE);
  assert.equal(core.lists.get(l.id).items[0].done, false);
}));

test("phone replay: the model's later change of an item the phone wrote ends the phone's claim on it", withCore(async (core, rpc) => {
  const l = core.lists.add("Shopping", ["milk"], Date.now() - 3600_000).list;
  const milk = l.items[0];
  await rpc("lists.update", { list: l.id, itemId: milk.id, text: "oat milk", at: Date.now() - 600_000, sentAt: Date.now() }, PHONE);
  core.lists.setDone(l.id, [milk.id], true); // "tick the milk", now, through the list tool
  const v = (await rpc("lists.update", { list: l.id, itemId: milk.id, done: false, at: Date.now() - 480_000, sentAt: Date.now() }, PHONE)) as UserList;
  assert.deepEqual([v.items[0].text, v.items[0].done], ["oat milk", true], "the phone's older untick, still queued, loses");
}));

test("phone replay: adding again an item the phone ticked goes after the tick, even when `sentAt` moved the two differently", withCore(async (core, rpc) => {
  const l = (await rpc("lists.add", { list: "Shopping", items: ["milk"], at: Date.now() - 60_000, sentAt: Date.now() }, PHONE)) as UserList;
  const milk = l.items[0];
  await rpc("lists.update", { list: l.id, itemId: milk.id, done: true, at: Date.now() - 10_000, sentAt: Date.now() }, PHONE);
  // The phone's clock jumped 6 s ahead between making the re-add and sending it: the re-add lands 4 s before the tick.
  const v = (await rpc("lists.add", { list: l.id, items: ["milk"], at: Date.now() - 8_000, sentAt: Date.now() + 6_000 }, PHONE)) as UserList;
  assert.deepEqual(v.items.map((i) => [i.text, i.done]), [["milk", false]], "reopened, not left ticked");
}));

test(
  "phone sync (v8): updatedAt per item, `at` keeps a newer PC change (last write wins), a deleted list stays deleted",
  withCore(async (core, rpc) => {
    const l = (await rpc("lists.add", { list: "Shopping", items: ["milk", "eggs", "bread"] })) as UserList;
    const [milk, eggs, bread] = l.items;
    assert.ok(milk.updatedAt && milk.updatedAt >= milk.createdAt, "every item says when it last changed");

    // The PC ticks eggs now; a phone edit made before that loses, one made after wins.
    const ticked = (await rpc("lists.update", { list: l.id, itemId: eggs.id, done: true })) as UserList;
    const t = ticked.items.find((i) => i.id === eggs.id)!.updatedAt!;
    const stale = (await rpc("lists.update", { list: l.id, itemId: eggs.id, done: false, at: t - 60_000 })) as UserList;
    assert.equal(stale.items.find((i) => i.id === eggs.id)!.done, true, "older phone untick ignored");
    const fresh = (await rpc("lists.update", { list: l.id, itemId: eggs.id, text: "free-range eggs", at: t + 60_000 })) as UserList;
    assert.equal(fresh.items.find((i) => i.id === eggs.id)!.text, "free-range eggs", "newer phone edit applied");
    // Without `at` (an online UI), it always applies.
    assert.equal(((await rpc("lists.update", { list: l.id, itemId: eggs.id, done: false })) as UserList).items.find((i) => i.id === eggs.id)!.done, false);

    // Removal made offline before the PC changed the item: kept. After: removed (logged with undo).
    const changed = core.lists.get(l.id).items.find((i) => i.id === milk.id)!.updatedAt!;
    assert.deepEqual(await rpc("lists.remove", { list: l.id, itemId: milk.id, at: changed - 1 }), { ok: true, kept: true });
    assert.ok(core.lists.get(l.id).items.some((i) => i.id === milk.id));
    const gone = await rpc("lists.remove", { list: l.id, itemId: milk.id, at: changed + 1 });
    assert.ok(gone.activityId);
    // An item deleted on the PC stays deleted: an edit for it is refused, not re-created.
    await assert.rejects(rpc("lists.update", { list: l.id, itemId: milk.id, done: true, at: Date.now() }), /no longer on the list/);

    // Adds to a list deleted on the PC: refused by id, never a new "Ls_…" list.
    await rpc("lists.remove", { list: l.id });
    await assert.rejects(rpc("lists.add", { list: l.id, items: ["butter"] }), /deleted/);
    assert.deepEqual(await rpc("lists.list", {}), []);
    void bread;
  }),
);

test("migration v8: older list items get an updatedAt from when they were made or ticked", () => {
  const db = new Db(":memory:");
  const s = new ListStore(db);
  const l = s.add("to-do", ["a", "b"], 1000).list;
  db.run("UPDATE list_items SET updated_at = NULL");
  db.run("UPDATE list_items SET done = 1, done_at = 5000 WHERE id = ?", l.items[1].id);
  const items = s.get("to-do").items;
  assert.equal(items[0].updatedAt, 1000);
  assert.equal(items[1].updatedAt, 5000);
  db.close();
});

test("list tool wording: remove is the action for taking items off (the 9B picked show for \"take bread off my groceries\")", () => {
  const d = listTool(new ListStore(new Db(":memory:"))).description;
  assert.match(d, /remove takes items off/);
  assert.ok(d.length <= 190, `${d.length} chars: the CPU prefix budget is tight`);
});

test("tool add with no list argument uses the list the user named ('my shopping list'), else to-do", async () => {
  const t = setup();
  const said = (userText: string) => ({ conversationId: "c", callId: "x", voice: false, userText }) as unknown as ToolContext;
  const r = (await t.tool.run({ action: "add", items: ["eggs"] }, said("add eggs to my shopping list"))) as ToolResult;
  assert.match(r.text, /Made the Shopping list\. Added eggs/);
  const d = (await t.tool.run({ action: "add", items: ["call the bank"] }, said("put call the bank on my to-do list"))) as ToolResult;
  assert.match(d.text, /to-do/i);
  t.done();
});

test("'remove milk' never deletes the list: the singular item key works, an empty remove asks which, delete is explicit", async () => {
  const t = setup();
  await t.run({ action: "add", list: "shopping", items: ["milk", "eggs", "bread"] });
  const one = await t.run({ action: "remove", list: "shopping", item: "milk" });
  assert.match(one.text, /Removed milk/);
  assert.deepEqual(t.store.get("shopping").items.map((i) => i.text), ["eggs", "bread"]);
  await assert.rejects(t.run({ action: "remove", list: "shopping" }), /Say which items to remove/);
  await assert.rejects(t.run({ action: "remove", list: "shopping", items: [""] }), /Say which items to remove/);
  assert.equal(t.store.get("shopping").items.length, 2, "still there");
  // The validator keeps `item` (it drops keys the schema doesn't name).
  const v = validateArgs(t.tool.parameters, { action: "remove", list: "shopping", item: "eggs" });
  assert.ok(v.ok && v.value.item === "eggs");
  const del = await t.run({ action: "delete", list: "shopping" });
  assert.match(del.text, /Deleted the Shopping list \(2 items\)/);
  assert.equal(t.store.all().length, 0);
  t.done();
});
