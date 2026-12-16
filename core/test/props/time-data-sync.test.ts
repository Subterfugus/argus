/**
 * The phone's offline list edits replayed on the PC (lists.ts listRpc, sync-order.ts), against a reference model.
 *
 * Two writers on one list: a phone with an offline queue and a clock that's off, and the PC (the model's `list` tool
 * writing straight to the store, the desktop through the RPCs). The connection comes and goes; a replay can be cut off
 * and the phone can lose the answers to its last few requests (it sends them again); the PC can restart between
 * replays (its in-memory bookkeeping goes). After every request the PC's list must equal the reference: last write
 * wins per item in true time, a device's own earlier write never beats its next one, a removed item stays removed,
 * and an add of an item that's already open is a write. Stored times are never in the PC's future.
 */
process.env.TZ = "America/New_York";
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import type { UserList } from "@jarvis/protocol";
import { Db } from "../../src/db.ts";
import { itemKey, listRpc, ListStore } from "../../src/lists.ts";

const SEC = 1000;
const MIN = 60 * SEC;
const T0 = Date.UTC(2026, 11, 1, 15);
// The handlers and the store read Date.now(): the test owns the clock (this file runs in its own process).
let clock = T0;
Date.now = () => clock;

const TEXTS = ["milk", "bread", "rice", "tea", "jam"];
const PHONE = "phone-1";
const DESKTOP = { auth: "local" };
type Call = (m: string, p: Record<string, unknown>, c: unknown) => any;

/** The PC: the real handlers over `db`. A restart builds them again (what was only in memory is gone). */
function pc(db: Db) {
  const store = new ListStore(db);
  const handlers = new Map<string, (p: unknown, c: unknown) => unknown>();
  listRpc({ rpc: (m: string, h: (p: unknown, c: unknown) => unknown) => handlers.set(m, h) } as never, store, (ref, itemId, at) => {
    if (!itemId) {
      store.removeList(ref);
      return { ok: true };
    }
    const r = store.removeItem(ref, itemId, at);
    return r.kept ? { ok: true, kept: true } : { ok: true };
  });
  const call: Call = (m, p, c) => handlers.get(m)!(p, c);
  return { store, call };
}

interface PItem {
  id: string;
  text: string;
  done: boolean;
}
interface POp {
  id: number;
  kind: "add" | "done" | "text" | "remove";
  itemId: string;
  text?: string;
  done?: boolean;
  /** Phone clock. */
  at: number;
  /** True time it was made. */
  t: number;
  /** Sent at least once (ListOp.sent): never rewritten or dropped. */
  sent?: boolean;
}

const same = (a: string, b: string) => itemKey(a) === itemKey(b);

/** The phone's side, as ListSync.kt does it: the view, the queue's de-duplication, sending one at a time. */
class Phone {
  server: PItem[] = [];
  ops: POp[] = [];
  online = false;
  private n = 0;
  constructor(
    readonly offset: number,
    /** 1.19.1: `at` on adds and `sentAt` everywhere. 1.19.0: neither. */
    readonly modern: boolean,
  ) {}
  now(): number {
    return clock + this.offset;
  }
  /** ListSync.view: the server copy with the queue on top (an add of a text already there is that item). */
  view(): PItem[] {
    const items = this.server.map((i) => ({ ...i }));
    const alias = new Map<string, string>();
    for (const op of this.ops) {
      if (op.kind === "add") {
        const open = items.find((x) => !x.done && same(x.text, op.text!));
        const done = items.find((x) => x.done && same(x.text, op.text!));
        if (open) alias.set(op.itemId, open.id);
        else if (done) {
          alias.set(op.itemId, done.id);
          done.done = false;
        } else items.push({ id: op.itemId, text: op.text!, done: false });
        continue;
      }
      const i = items.findIndex((x) => x.id === (alias.get(op.itemId) ?? op.itemId));
      if (i < 0) continue;
      if (op.kind === "done") items[i].done = op.done!;
      else if (op.kind === "text") items[i].text = op.text!;
      else items.splice(i, 1);
    }
    return items;
  }
  /** ListSync.enqueue: a change made on the phone now; false when it makes no sense on what the phone shows. */
  make(kind: POp["kind"], pick: number, text: string): boolean {
    const v = this.view();
    const op: POp = { id: ++this.n, kind, itemId: "", at: this.now(), t: clock };
    const keep = (o: POp) => !!o.sent;
    if (kind === "add") {
      if (v.some((x) => !x.done && same(x.text, text))) return false;
      this.ops.push({ ...op, itemId: `local-${op.id}`, text });
      return true;
    }
    if (!v.length) return false;
    const item = v[pick % v.length].id;
    const local = item.startsWith("local-");
    if (kind === "remove") {
      const rest = this.ops.filter((o) => o.itemId !== item || keep(o));
      // Made here and never sent: it never existed.
      this.ops = local && !rest.some((o) => o.itemId === item) ? rest : [...rest, { ...op, itemId: item }];
      return true;
    }
    const it = v.find((x) => x.id === item)!;
    if (kind === "text" && (same(text, it.text) || v.some((x) => same(x.text, text)))) return false;
    const busy = this.ops.some((o) => o.itemId === item && keep(o));
    if (kind === "text" && local && !busy) {
      const add = this.ops.find((o) => o.kind === "add" && o.itemId === item);
      if (add) {
        add.text = text;
        return true;
      }
    }
    const rest = this.ops.filter((o) => !(o.itemId === item && o.kind === kind) || keep(o));
    const next: POp = { ...op, itemId: item, ...(kind === "done" ? { done: !it.done } : { text }) };
    if (!busy) {
      const base = local ? undefined : this.server.find((x) => x.id === item);
      const unchanged = kind === "done" ? (local ? next.done !== true : base !== undefined && base.done === next.done) : base !== undefined && base.text === text;
      if (unchanged) {
        this.ops = rest;
        return true;
      }
    }
    this.ops = [...rest, next];
    return true;
  }
  snapshot(): { server: PItem[]; ops: POp[] } {
    return structuredClone({ server: this.server, ops: this.ops });
  }
  restore(s: { server: PItem[]; ops: POp[] }, sent: Set<number>): void {
    this.server = s.server;
    this.ops = s.ops.map((o) => (sent.has(o.id) ? { ...o, sent: true } : o));
  }
}

/** The reference: last write wins per item in true time; a device's own last write never beats its next one. */
interface RItem {
  text: string;
  done: boolean;
  stamp: number;
  /** The device whose write left the item as it is, and that write's own `at` (its clock). */
  writer?: string;
  raw?: number;
}
class Ref {
  items = new Map<string, RItem>();
  /** The time a device's write counts as: raised to the item's when it was the device's own last write and isn't
   *  older than that one by the device's own clock (a request sent again). */
  private eff(r: RItem, device: string, t: number, raw?: number): number {
    return r.writer === device && r.stamp > t && !(raw !== undefined && r.raw !== undefined && raw < r.raw) ? r.stamp : t;
  }
  add(text: string, t: number, device: string | undefined, after: Set<string>, before: Set<string>, raw?: number): void {
    const same = [...this.items.entries()].filter(([, r]) => itemKey(r.text) === itemKey(text));
    const open = same.find(([, r]) => !r.done);
    const fresh = [...after].filter((id) => !before.has(id));
    if (open) {
      assert.equal(fresh.length, 0, `add of open "${text}" made an item`);
      if (t > open[1].stamp) Object.assign(open[1], { stamp: t, writer: device, raw });
      return;
    }
    if (same.length) {
      assert.equal(fresh.length, 0, `add of ticked "${text}" made an item`);
      const r = same[0][1];
      const e = device ? this.eff(r, device, t, raw) : t;
      if (e >= r.stamp) Object.assign(r, { done: false, stamp: e, writer: device, raw });
      return;
    }
    assert.equal(fresh.length, 1, `add of "${text}" made ${fresh.length} items`);
    this.items.set(fresh[0], { text, done: false, stamp: t, writer: device, raw });
  }
  /** A phone's change; returns whether it was taken. */
  phone(op: POp, t: number, device: string): void {
    const r = this.items.get(op.itemId);
    if (!r) return;
    const e = this.eff(r, device, t, op.at);
    if (e < r.stamp) return;
    if (op.kind === "remove") this.items.delete(op.itemId);
    else Object.assign(r, op.kind === "done" ? { done: op.done } : { text: op.text }, { stamp: e, writer: device, raw: op.at });
  }
  pcSet(id: string, c: Partial<RItem>): void {
    const r = this.items.get(id);
    if (r) Object.assign(r, c, { stamp: clock, writer: undefined, raw: undefined });
  }
}

type Step =
  | { k: "phone"; kind: POp["kind"]; pick: number; text: number }
  | { k: "pc"; kind: "add" | "done" | "tick" | "remove" | "rename"; pick: number; text: number }
  | { k: "net"; on: boolean; cut: number | null; lose: number }
  | { k: "restart" };
const stepArb: fc.Arbitrary<Step> = fc.oneof(
  { weight: 6, arbitrary: fc.record({ k: fc.constant("phone" as const), kind: fc.constantFrom("add", "add", "done", "done", "text", "remove") as fc.Arbitrary<POp["kind"]>, pick: fc.nat(9), text: fc.nat(TEXTS.length - 1) }) },
  { weight: 3, arbitrary: fc.record({ k: fc.constant("pc" as const), kind: fc.constantFrom("add", "done", "tick", "remove", "rename") as fc.Arbitrary<"add" | "done" | "tick" | "remove" | "rename">, pick: fc.nat(9), text: fc.nat(TEXTS.length - 1) }) },
  // At most one lost answer: the phone saves "sent" to disk before each request (ListsStore, commit), so a killed app
  // forgets at most the answer to the request in flight. With two (the 1.19.0 build saved in the background), an add
  // sent again after its own later removal had reached the PC made the item again: nothing on the PC remembers it.
  { weight: 3, arbitrary: fc.record({ k: fc.constant("net" as const), on: fc.boolean(), cut: fc.option(fc.nat(4), { nil: null }), lose: fc.nat(1) }) },
  { weight: 1, arbitrary: fc.constant({ k: "restart" as const }) },
);
const OFFSETS = [-10 * MIN, -3 * SEC, 0, 3 * SEC, 10 * MIN, 2 * 86400_000];

function run(steps: Step[], gaps: number[], offset: number, modern: boolean, withPc: boolean): void {
  clock = T0;
  const db = new Db(":memory:");
  let sys = pc(db);
  const listId = sys.store.add("Shopping", ["milk", "bread"]).list.id;
  const ref = new Ref();
  for (const it of sys.store.get(listId).items) ref.items.set(it.id, { text: it.text, done: false, stamp: it.updatedAt ?? clock });
  const phone = new Phone(offset, modern);
  phone.server = sys.store.get(listId).items.map((i) => ({ id: i.id, text: i.text, done: i.done }));
  const device = { auth: "device", device: { id: PHONE } };
  const where = (s: string) => `${s} [offset ${offset / 1000}s, ${modern ? "1.19.1" : "1.19.0"} phone]`;

  const check = (what: string) => {
    const real = sys.store.get(listId).items;
    const got = Object.fromEntries(real.map((i) => [i.id, `${i.text}${i.done ? " ✓" : ""}`]));
    const want = Object.fromEntries([...ref.items].map(([id, r]) => [id, `${r.text}${r.done ? " ✓" : ""}`]));
    assert.deepEqual(got, want, where(what));
    for (const i of real) assert.ok((i.updatedAt ?? 0) <= clock, where(`${what}: ${i.text} stamped in the PC's future`));
  };

  /** One request of the phone's; false when the connection went. */
  const send = (op: POp): void => {
    clock += SEC;
    const stamp = { ...(modern || op.kind !== "add" ? { at: op.at } : {}), ...(modern ? { sentAt: phone.now() } : {}) };
    if (op.kind === "add") {
      const before = new Set(sys.store.get(listId).items.map((i) => i.id));
      const out = sys.call("lists.add", { list: listId, items: [op.text], ...stamp }, device) as UserList;
      const after = new Set(out.items.map((i) => i.id));
      // A 1.19.0 phone's add has no time: the PC stamps it as it arrives.
      ref.add(op.text!, modern ? op.t : clock, PHONE, after, before, modern ? op.at : undefined);
      // ListSync.addedItem: the new one with that text (against the phone's copy), else the open one.
      const had = new Set(phone.server.map((i) => i.id));
      const match = out.items.filter((i) => same(i.text, op.text!));
      const real = match.find((i) => !had.has(i.id)) ?? match.find((i) => !i.done) ?? match[0];
      if (op.itemId.startsWith("local-")) {
        if (real) {
          for (const o of phone.ops) if (o.itemId === op.itemId) o.itemId = real.id;
        } else phone.ops = phone.ops.filter((o) => o.itemId !== op.itemId);
      }
      phone.server = out.items.map((i) => ({ id: i.id, text: i.text, done: i.done }));
    } else {
      const p = { list: listId, itemId: op.itemId, ...stamp };
      let out: unknown;
      try {
        out = op.kind === "remove" ? sys.call("lists.remove", p, device) : sys.call("lists.update", { ...p, ...(op.kind === "done" ? { done: op.done } : { text: op.text }) }, device);
      } catch {
        out = undefined; // gone on the PC: dropped
      }
      ref.phone(op, op.t, PHONE);
      if (out && op.kind === "remove" && !(out as { kept?: boolean }).kept) phone.server = phone.server.filter((i) => i.id !== op.itemId);
      else if (out && op.kind !== "remove") phone.server = (out as UserList).items.map((i) => ({ id: i.id, text: i.text, done: i.done }));
    }
    check(`after the phone's ${op.kind} ${op.text ?? ""} made at +${(op.t - T0) / MIN} min`);
  };

  /** Connect and send the queue; `cut` = the connection drops after that many requests, `lose` = the phone never
   *  hears back about its last few (they're sent again next time). */
  const sync = (cut: number | null, lose: number) => {
    phone.online = true;
    phone.server = sys.store.get(listId).items.map((i) => ({ id: i.id, text: i.text, done: i.done }));
    const snaps: ReturnType<Phone["snapshot"]>[] = [];
    const sentIds = new Set<number>();
    let n = 0;
    while (phone.ops.length) {
      if (cut !== null && n >= cut) {
        const back = snaps[Math.max(0, snaps.length - lose)];
        if (back && lose) phone.restore(back, sentIds);
        phone.online = false;
        return;
      }
      const op = phone.ops[0];
      snaps.push(phone.snapshot());
      if (op.kind === "add" || !(op.itemId.startsWith("local-") || !phone.server.some((i) => i.id === op.itemId))) {
        op.sent = true; // ListSync.sending, saved before the request goes out
        sentIds.add(op.id);
      }
      // ListSync.next: changes to an item the PC no longer has (or never got) are dropped.
      if (op.kind !== "add" && (op.itemId.startsWith("local-") || !phone.server.some((i) => i.id === op.itemId))) {
        phone.ops.shift();
        continue;
      }
      phone.ops.shift();
      send(op);
      n++;
    }
  };

  steps.forEach((s, i) => {
    clock += (gaps[i % gaps.length] ?? 1) * MIN;
    if (s.k === "phone") {
      if (phone.make(s.kind, s.pick, TEXTS[s.text]) && phone.online) sync(null, 0);
    } else if (s.k === "pc") {
      if (!withPc) return;
      const items = sys.store.get(listId).items;
      const it = items[s.pick % Math.max(1, items.length)];
      if (s.kind === "add") {
        const before = new Set(items.map((x) => x.id));
        const r = sys.store.add(listId, [TEXTS[s.text]]); // the model's `list` tool
        ref.add(TEXTS[s.text], clock, undefined, new Set(r.list.items.map((x) => x.id)), before);
        // A PC write ends any device's ownership of the item: the stamp moved.
        for (const x of [...r.reopened, ...r.refreshed]) ref.pcSet(x.id, {});
      } else if (!it) return;
      else if (s.kind === "done") {
        sys.store.setDone(listId, [it.id], !it.done);
        ref.pcSet(it.id, { done: !it.done });
      } else if (s.kind === "tick") {
        // "Tick the milk", whether or not it's ticked already: a write either way.
        sys.store.setDone(listId, [it.id], true);
        ref.pcSet(it.id, { done: true });
      } else if (s.kind === "remove") {
        sys.store.removeItems(listId, [it.id]);
        ref.items.delete(it.id);
      } else {
        if (items.some((x) => itemKey(x.text) === itemKey(TEXTS[s.text]))) return;
        sys.call("lists.update", { list: listId, itemId: it.id, text: TEXTS[s.text] }, DESKTOP); // the desktop's screen
        ref.pcSet(it.id, { text: TEXTS[s.text] });
      }
      check(`after the PC's ${s.kind}`);
      if (phone.online) phone.server = sys.store.get(listId).items.map((x) => ({ id: x.id, text: x.text, done: x.done }));
    } else if (s.k === "net") {
      if (s.on && !phone.online) sync(s.cut, s.lose);
      else if (!s.on) phone.online = false;
    } else {
      sys = pc(db);
      phone.online = false;
    }
  });
  const intended = phone.view().map((i) => `${i.text}${i.done ? " ✓" : ""}`).sort();
  clock += MIN;
  phone.online = false;
  sync(null, 0);
  check("after the last replay");
  if (!withPc) assert.deepEqual(sys.store.get(listId).items.map((i) => `${i.text}${i.done ? " ✓" : ""}`).sort(), intended, where("the PC ends as the phone did"));
  db.close();
}

const args = [fc.array(stepArb, { minLength: 1, maxLength: 30 }), fc.array(fc.integer({ min: 1, max: 30 }), { minLength: 1, maxLength: 8 }), fc.constantFrom(...OFFSETS)] as const;

test("lists: a 1.19.1 phone's offline edits, replayed (cut off, sent again, across PC restarts), end as made; with the PC writing too, last write wins per item in true time", () => {
  fc.assert(fc.property(...args, fc.boolean(), (steps, gaps, offset, withPc) => run(steps, gaps, offset, true, withPc)), { numRuns: 400 });
});

// A 1.19.0 phone sends no `at` with an add, so the PC stamps the add as it arrives, after the edits the phone queued
// next; only the PC's memory of whose write that was (OwnWrites) lets them through. Known limits, not checked here:
// its clock off by more than seconds (no `sentAt` to correct it: a slow phone loses to everything, a fast one wins
// within its error), and the PC restarting between its add arriving and its next edit arriving (pinned below).
test("lists: a 1.19.0 phone (no time on adds, no sentAt) with a clock within seconds of the PC's, no restarts", () => {
  const noRestart = args[0].map((steps) => steps.filter((s) => s.k !== "restart"));
  fc.assert(fc.property(noRestart, args[1], fc.constantFrom(-3 * SEC, 0, 3 * SEC), fc.boolean(), (steps, gaps, offset, withPc) => run(steps, gaps, offset, false, withPc)), { numRuns: 400 });
});

test("lists, known limit: a 1.19.0 phone's tick of an item it added loses when the PC restarted between the two arriving", () => {
  const steps: Step[] = [
    { k: "phone", kind: "add", pick: 0, text: 2 },
    { k: "phone", kind: "done", pick: 2, text: 0 },
    { k: "net", on: true, cut: 1, lose: 0 },
    { k: "restart" },
  ];
  assert.throws(() => run(steps, [1], 0, false, false), /rice/);
  assert.doesNotThrow(() => run(steps, [1], 0, true, false), "a 1.19.1 phone sends the add's time");
});

// Whatever a client puts in `at` and `sentAt` (a phone with a broken clock, an older or a hostile one): the handlers
// answer or refuse with an Error, and every stored time is a number, never in the PC's future.
const junk = fc.oneof(
  fc.double(),
  fc.constantFrom(NaN, Infinity, -Infinity, 0, -1, 1, 1e308, -1e308, Number.MAX_SAFE_INTEGER, T0 + 1e12, T0 - 1e12),
  fc.integer(),
  fc.string({ maxLength: 4 }),
  fc.constantFrom(null, undefined, true, [], {}),
);
test("lists: junk times from a client never store a time in the PC's future, nor anything not a number", () => {
  fc.assert(
    fc.property(fc.array(fc.tuple(fc.constantFrom("lists.add", "lists.update", "lists.remove"), junk, junk, fc.nat(4), fc.boolean()), { maxLength: 12 }), (calls) => {
      clock = T0;
      const db = new Db(":memory:");
      const sys = pc(db);
      const l = sys.store.add("Shopping", TEXTS, clock).list;
      for (const [m, at, sentAt, n, done] of calls) {
        clock += MIN;
        const item = sys.store.get(l.id).items[n];
        const p = m === "lists.add" ? { list: l.id, items: [TEXTS[n]], at, sentAt } : { list: l.id, itemId: item?.id ?? "li_gone", done, at, sentAt };
        try {
          sys.call(m, p, { auth: "device", device: { id: PHONE } });
        } catch (e) {
          assert.ok(e instanceof Error);
        }
        for (const it of sys.store.get(l.id).items) {
          assert.ok(Number.isFinite(it.updatedAt) && it.updatedAt! <= clock, `stored ${it.updatedAt} at ${clock}`);
        }
      }
      db.close();
    }),
    { numRuns: 300 },
  );
});
