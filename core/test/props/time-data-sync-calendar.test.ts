/**
 * The phone's offline calendar edits replayed on the PC (calendar/rpc.ts, store.ts resolve, sync-order.ts), against a
 * reference model. Smaller than the lists' (time-data-sync.test.ts): one daily series, made on the PC.
 *
 * The phone edits offline (one occurrence renamed or deleted; all of them renamed or moved to another day or hour;
 * "this and following" renamed or moved), naming occurrences by the ids it last fetched, as its screen does; its clock
 * is off. The PC does the same meanwhile. Replays can be cut off and the phone can lose the answers to its last few
 * requests (it sends them again). After every request the PC's calendar must equal the model's: last write wins per
 * series in true time, a device's own earlier write never beats its next one, an occurrence named before a move or
 * split (the phone's own or the PC's, unseen) is found where it went, an occurrence changed on its own moves with its
 * series, a series keeps its occurrences when moved, a request sent again changes nothing, a deleted occurrence stays
 * deleted. Stored times are never in the PC's future.
 *
 * Left out (accepted limits, see the review): a PC restart in the middle of a replay (the moves and who fetched when
 * are in memory); an edit of one occurrence that loses to a later PC edit of another occurrence of the same series
 * (last write wins per series, as in the model).
 */
process.env.TZ = "America/New_York";
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { Db } from "../../src/db.ts";
import { CalendarService } from "../../src/calendar/feeds.ts";
import { calendarRpc } from "../../src/calendar/rpc.ts";
import type { CalendarAlerts } from "../../src/calendar/alerts.ts";
import { addDays, daysBetween, toEpoch, wallOf } from "../../src/calendar/zone.ts";
import type { ActivityLog } from "../../src/activity.ts";
import type { Hub } from "../../src/server.ts";
import { createLogger } from "../../src/util/log.ts";

const Z = "America/New_York";
const SEC = 1000;
const MIN = 60 * SEC;
const T0 = Date.UTC(2026, 10, 20, 15);
let clock = T0;
Date.now = () => clock;

const ORIGIN = { y: 2026, m: 11, d: 23 };
/** Epoch of day `n` after 23 Nov 2026 at `h`:00, New York. */
const at = (n: number, h: number) => toEpoch({ ...addDays(ORIGIN, n), hh: h, mm: 0 }, Z);
const dayNo = (ms: number) => daysBetween(ORIGIN, wallOf(ms, Z));
const ORIGINALS = 40;
const WINDOW: [number, number] = [-3, 16];
const PHONE = { auth: "device", device: { id: "phone-1" } };
const DESKTOP = { auth: "local" };

interface Group {
  id: string;
  title: string;
  h: number;
  k: number;
  until: boolean;
  dead: boolean;
  stamp: number;
  writer: "phone" | "pc";
  raw?: number;
}
interface Orig {
  g: number;
  ot?: string;
  del: boolean;
}
interface State {
  groups: Group[];
  o: Orig[];
}
const copy = (s: State): State => ({ groups: s.groups.map((g) => ({ ...g })), o: s.o.map((x) => ({ ...x })) });

type Change = { kind: "one"; title: string } | { kind: "del" } | { kind: "all"; title?: string; dk?: number; h?: number } | { kind: "fol"; title?: string; dk?: number; h?: number };
interface Op {
  i: number;
  ch: Change;
  /** The id the phone names it by: from its last fetch. */
  eventId: string;
  occ: number;
  /** Phone clock when made, and true time. */
  at: number;
  made: number;
  /** Where the phone's screen showed it (day, hour) when made: moves are to an absolute day and hour. */
  day: number;
  hour: number;
  sent?: boolean;
}

/** The model: `ch` applied to original `i` as the store does; returns the new group's index for a split, or "gone". */
function applyModel(s: State, i: number, ch: Change, who: "phone" | "pc", stampAt: number, raw: number | undefined, from?: { day: number; hour: number }): "gone" | "kept" | "ok" {
  const o = s.o[i];
  const g = s.groups[o.g];
  // Deleting one that's already deleted is taken (nothing to see, the series' time moves on); anything else is refused.
  if (g.dead || (o.del && ch.kind !== "del")) return "gone";
  if (who === "phone") {
    const eff = g.writer === "phone" && g.stamp > stampAt && !(raw !== undefined && g.raw !== undefined && raw < g.raw) ? g.stamp : stampAt;
    if (g.stamp > eff) return "kept";
    stampAt = eff;
  }
  const mark = (x: Group) => Object.assign(x, { stamp: Math.min(stampAt, clock), writer: who, raw: who === "phone" ? raw : undefined });
  const inG = (gi: number) => s.o.map((x, j) => ({ x, j })).filter(({ x }) => x.g === gi);
  // A move names where the occurrence goes (the day and hour the phone's screen showed, moved): absolute.
  const moveTo = (x: Group, c: { dk?: number; h?: number }) => {
    if (c.dk === undefined && c.h === undefined) return;
    if (from) x.k = from.day + (c.dk ?? 0) - i;
    else if (c.dk) x.k += c.dk;
    if (c.h !== undefined) x.h = c.h;
  };
  if (ch.kind === "one") {
    o.ot = ch.title;
    mark(g);
  } else if (ch.kind === "del") {
    o.del = true;
    mark(g);
    if (g.until && inG(o.g).every(({ x }) => x.del)) g.dead = true;
  } else if (ch.kind === "all" || (ch.kind === "fol" && Math.min(...inG(o.g).map(({ j }) => j)) === i)) {
    if (ch.title !== undefined) {
      g.title = ch.title;
      for (const { x } of inG(o.g)) x.ot = undefined;
    }
    moveTo(g, ch);
    mark(g);
  } else {
    const t: Group = { ...g, id: "?", until: g.until };
    if (ch.title !== undefined) t.title = ch.title;
    moveTo(t, ch);
    mark(t);
    g.until = true;
    mark(g);
    s.groups.push(t);
    const ti = s.groups.length - 1;
    for (const { x, j } of inG(o.g)) {
      if (j < i) continue;
      x.g = ti;
      if (ch.title !== undefined) x.ot = undefined;
    }
  }
  return "ok";
}

function view(s: State): string[] {
  const out: string[] = [];
  s.o.forEach((x, i) => {
    const g = s.groups[x.g];
    if (x.del || g.dead) return;
    const d = i + g.k;
    if (d >= WINDOW[0] && d < WINDOW[1]) out.push(`${d} ${g.h}:00 ${x.ot ?? g.title}`);
  });
  return out.sort();
}

type Step =
  | { t: "phone"; pick: number; ch: Change }
  | { t: "pc"; pick: number; ch: Change }
  | { t: "net"; on: boolean; cut: number; lose: number };

const title = fc.constantFrom("A", "B", "C", "D");
const change = (phone: boolean): fc.Arbitrary<Change> =>
  fc.oneof(
    fc.record({ kind: fc.constant("one" as const), title }),
    fc.constant({ kind: "del" as const }),
    fc.record({ kind: fc.constant("all" as const), title }),
    fc.record({ kind: fc.constant("all" as const), h: fc.constantFrom(7, 8, 9) }),
    fc.record({ kind: fc.constant("all" as const), dk: fc.constantFrom(-1, 1, 2), h: fc.constantFrom(7, 8, 9) }),
    fc.record({ kind: fc.constant("fol" as const), title }),
    fc.record({ kind: fc.constant("fol" as const), h: fc.constantFrom(7, 9) }),
  ) as fc.Arbitrary<Change>;
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 5, arbitrary: fc.record({ t: fc.constant("phone" as const), pick: fc.nat(), ch: change(true) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("pc" as const), pick: fc.nat(), ch: change(false) }) },
  { weight: 2, arbitrary: fc.record({ t: fc.constant("net" as const), on: fc.boolean(), cut: fc.nat(6), lose: fc.nat(3) }) },
);

async function run(steps: Step[], offset: number): Promise<void> {
  clock = T0;
  const svc = new CalendarService(new Db(":memory:"), createLogger("test"), async () => ({ status: 200, text: "" }), { zone: () => Z, clock: () => clock });
  const handlers = new Map<string, (p: unknown, c: unknown) => unknown>();
  calendarRpc({ rpc: (m: string, h: (p: unknown, c: unknown) => unknown) => handlers.set(m, h) } as unknown as Hub, svc, { pending: () => [] } as unknown as CalendarAlerts, { record: () => ({ id: "a" }) } as unknown as ActivityLog);
  const call = async (m: string, p: Record<string, unknown>, c: unknown): Promise<Record<string, any>> => {
    try {
      return (await handlers.get(m)!(p, c)) as Record<string, any>;
    } catch (e) {
      return { error: String(e) };
    }
  };
  const made = svc.jarvis.create({ title: "Meet", start: { ...ORIGIN, hh: 8, mm: 0 }, end: { ...ORIGIN, hh: 8, mm: 30 }, tz: Z, allDay: false, alerts: [], repeat: { freq: "daily" } });
  const model: State = { groups: [{ id: made.instance.eventId, title: "Meet", h: 8, k: 0, until: false, dead: false, stamp: clock, writer: "pc" }], o: Array.from({ length: ORIGINALS }, () => ({ g: 0, del: false })) };
  // The phone reads the calendar (core.ts calendar.events), as it does after every replay.
  const fetch = () => svc.events(at(-35, 0), at(190, 0), { seenBy: PHONE.device.id });
  await fetch();
  /** The phone's copy as last fetched, and its screen (that copy with its queued changes on top). */
  let fetched = copy(model);
  let screen = copy(model);
  let queue: Op[] = [];
  let online = true;
  const real = () =>
    svc.jarvis
      .events(at(WINDOW[0], 0), at(WINDOW[1], 0))
      .map((e) => `${dayNo(e.start)} ${wallOf(e.start, Z).hh}:00 ${e.title}`)
      .sort();
  const check = (what: string) => {
    assert.deepEqual(real(), view(model), what);
    for (const g of model.groups) {
      const r = svc.jarvis.row(g.id);
      if (r) assert.ok(Number(r.updated_at) <= clock, "stamp in the PC's future");
    }
  };
  const idOf = (s: State, i: number) => ({ eventId: s.groups[s.o[i].g].id, occ: at(i + s.groups[s.o[i].g].k, s.groups[s.o[i].g].h) });
  const params = (op: Op) => {
    const p: Record<string, unknown> = { eventId: op.eventId, occurrence: op.occ, at: op.at, sentAt: clock + offset };
    const ch = op.ch;
    if (ch.kind === "del") return { ...p, scope: "one" };
    const changes: Record<string, unknown> = {};
    if ("title" in ch && ch.title !== undefined) changes.title = ch.title;
    if ((ch.kind === "all" || ch.kind === "fol") && (ch.dk !== undefined || ch.h !== undefined)) {
      const start = at(op.day + (ch.dk ?? 0), ch.h ?? op.hour);
      Object.assign(changes, { start, end: start + 30 * MIN });
    }
    return { ...p, scope: ch.kind === "one" ? "one" : ch.kind === "all" ? "all" : "following", changes };
  };
  /** One request of the queue: the PC's answer, the model's verdict, both checked. */
  const deliver = async (op: Op, again: boolean) => {
    clock += SEC;
    const r = await call(op.ch.kind === "del" ? "calendar.delete" : "calendar.update", params(op), PHONE);
    const before = model.groups.length;
    // On the PC's clock: a skew over 5 s is taken out (sentAt), a smaller one stays.
    const pcAt = Math.abs(offset) > 5 * SEC ? op.made : op.made + offset;
    const v = again ? "again" : applyModel(model, op.i, op.ch, "phone", pcAt, op.at, { day: op.day, hour: op.hour });
    if (v === "gone") assert.ok(r.error, `gone, but the PC answered ${JSON.stringify(r)}`);
    else if (v === "kept") assert.ok(r.kept && !r.error, `kept, but the PC answered ${JSON.stringify(r)}`);
    else if (v === "ok") assert.ok(!r.kept && !r.error, `applied, but the PC answered ${JSON.stringify(r)}`);
    if (model.groups.length > before) model.groups[model.groups.length - 1].id = r.event?.eventId;
    check(`after ${again ? "resending " : ""}${JSON.stringify(op.ch)} on ${op.i}`);
  };
  const sync = async (cut: number, lose: number) => {
    const sent: Op[] = [];
    while (queue.length && sent.length < cut) {
      const op = queue.shift()!;
      await deliver(op, !!op.sent);
      op.sent = true;
      sent.push(op);
    }
    if (queue.length || lose) {
      // Cut off: the answers to the last `lose` never came back; the phone sends them again next time.
      queue = [...sent.slice(sent.length - Math.min(lose, sent.length)), ...queue];
      return;
    }
    await fetch();
    fetched = copy(model);
    screen = copy(model);
  };

  for (const s of steps) {
    clock += MIN;
    if (s.t === "net") {
      online = s.on;
      if (online) await sync(s.cut, s.lose);
      continue;
    }
    if (s.t === "pc") {
      const live = model.o.map((x, i) => ({ x, i })).filter(({ x, i }) => !x.del && !model.groups[x.g].dead && i < 14);
      if (!live.length) continue;
      const i = live[s.pick % live.length].i;
      const { eventId, occ } = idOf(model, i);
      let ch = s.ch;
      const gk = model.groups[model.o[i].g].k;
      if (ch.kind === "all" && ch.dk !== undefined && (gk + ch.dk < -2 || gk + ch.dk > 2)) ch = { kind: "all", h: ch.h };
      const changes: Record<string, unknown> = {};
      if ("title" in ch && ch.title !== undefined) changes.title = ch.title;
      if ((ch.kind === "all" || ch.kind === "fol") && (ch.h !== undefined || ch.dk !== undefined)) {
        const start = at(i + gk + (ch.kind === "all" ? (ch.dk ?? 0) : 0), ch.h ?? model.groups[model.o[i].g].h);
        Object.assign(changes, { start, end: start + 30 * MIN });
      }
      const r =
        ch.kind === "del"
          ? await call("calendar.delete", { eventId, occurrence: occ, scope: "one" }, DESKTOP)
          : await call("calendar.update", { eventId, occurrence: occ, scope: ch.kind === "one" ? "one" : ch.kind === "all" ? "all" : "following", changes }, DESKTOP);
      assert.ok(!r.error, String(r.error));
      const before = model.groups.length;
      applyModel(model, i, ch, "pc", clock, undefined);
      if (model.groups.length > before) model.groups[model.groups.length - 1].id = r.event?.eventId;
      check(`after the PC's ${JSON.stringify(ch)} on ${i}`);
      continue;
    }
    // The phone: an occurrence its screen shows, named by the id it last fetched.
    let ch = s.ch;
    const live = screen.o.map((x, i) => ({ x, i })).filter(({ x, i }) => !x.del && !screen.groups[x.g].dead && i < 14);
    if (!live.length) continue;
    const i = live[s.pick % live.length].i;
    const g = screen.groups[screen.o[i].g];
    if (ch.kind === "all" && ch.dk !== undefined) {
      const k = i + g.k + ch.dk - i;
      if (k < -2 || k > 2) ch = { kind: "all", h: ch.h };
    }
    const { eventId, occ } = idOf(fetched, i);
    const op: Op = { i, ch, eventId, occ, at: clock + offset, made: clock, day: i + g.k, hour: g.h };
    applyModel(screen, i, ch, "phone", Number.MAX_SAFE_INTEGER, undefined, { day: op.day, hour: op.hour });
    queue.push(op);
    if (online) await sync(Infinity, 0);
  }
  online = true;
  await sync(Infinity, 0);
}

const OFFSETS = [-10 * MIN, -3 * SEC, 0, 3 * SEC, 10 * MIN, 2 * 24 * 60 * MIN];

test("calendar: the phone's offline edits replayed on the PC end as the model says, whatever its clock", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(step, { maxLength: 30 }), fc.constantFrom(...OFFSETS), async (steps, offset) => {
      await run(steps, offset);
    }),
    { numRuns: 200 },
  );
});

const junk = fc.oneof(
  fc.double(),
  fc.constantFrom(NaN, Infinity, -Infinity, 0, -1, 1, 1e308, -1e308, Number.MAX_SAFE_INTEGER, T0 + 1e12, T0 - 1e12),
  fc.integer(),
  fc.string({ maxLength: 4 }),
  fc.constantFrom(null, undefined, true, [], {}),
);
test("calendar: junk times and occurrences from a client never store a time in the PC's future, nor anything not a number", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(fc.tuple(fc.boolean(), junk, junk, fc.oneof(junk, fc.nat(12)), fc.constantFrom("one", "all", "following")), { maxLength: 10 }), async (calls) => {
      clock = T0;
      const svc = new CalendarService(new Db(":memory:"), createLogger("test"), async () => ({ status: 200, text: "" }), { zone: () => Z, clock: () => clock });
      const handlers = new Map<string, (p: unknown, c: unknown) => unknown>();
      calendarRpc({ rpc: (m: string, h: (p: unknown, c: unknown) => unknown) => handlers.set(m, h) } as unknown as Hub, svc, { pending: () => [] } as unknown as CalendarAlerts, { record: () => ({ id: "a" }) } as unknown as ActivityLog);
      const id = svc.jarvis.create({ title: "Meet", start: { ...ORIGIN, hh: 8, mm: 0 }, end: { ...ORIGIN, hh: 8, mm: 30 }, tz: Z, allDay: false, alerts: [], repeat: { freq: "daily" } }).instance.eventId;
      for (const [del, at_, sentAt, occ, scope] of calls) {
        clock += MIN;
        const occurrence = typeof occ === "number" && Number.isInteger(occ) && occ >= 0 && occ <= 12 ? at(occ, 8) : occ;
        const p = del ? { eventId: id, occurrence, scope, at: at_, sentAt } : { eventId: id, occurrence, scope, at: at_, sentAt, changes: { title: "X" } };
        try {
          await handlers.get(del ? "calendar.delete" : "calendar.update")!(p, PHONE);
        } catch (e) {
          assert.ok(e instanceof Error, String(e));
        }
        for (const r of svc.jarvis.allRows()) assert.ok(Number.isFinite(Number(r.updated_at)) && Number(r.updated_at) <= clock, `stored ${r.updated_at} at ${clock}`);
      }
    }),
    { numRuns: 80 },
  );
});
