/**
 * What one call to the user can set up (calls/scheduled.ts action()): whatever the model writes, in any order and
 * any number, a call sets at most one call-back, two new calls, three reminders, four follow-ups and ten list items;
 * every call it sets is between 30 s and 60 days away, and a call-back is 1-60 minutes away. There's no card on a
 * call, so these bounds are the only check. See docs/invariants/voice-calls.md.
 */
import { test } from "node:test";
import fc from "fast-check";
import { MAX_CALL_AHEAD_MS, MAX_CALLS_PER_CALL, MAX_FOLLOWS_PER_CALL, MAX_LIST_ITEMS_PER_CALL, MAX_REMINDERS_PER_CALL, MAX_SNOOZE_MIN, MAX_SNOOZES, ScheduledCalls } from "../../src/calls/scheduled.ts";
import type { CallAction } from "../../src/calls/brain.ts";
import type { Logger } from "../../src/util/log.ts";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
const NOW = Date.UTC(2026, 10, 24, 15, 0); // a Tuesday afternoon

type Made = { kind: string; at: number; call?: { snoozed?: number } };

function rig() {
  const made: Made[] = [];
  let lists = 0;
  let follows = 0;
  const svc = new ScheduledCalls({
    log: quiet,
    settings: () => ({}) as never,
    timers: {
      create: (kind: string, label: string, at: number, opts: { call?: { snoozed?: number } } = {}) => {
        made.push({ kind, at, ...(opts.call ? { call: opts.call } : {}) });
        return { id: `t${made.length}`, kind, label, dueAt: at } as never;
      },
    } as never,
    lists: {
      add: (list: string, items: string[]) => {
        lists++;
        return { list: { name: list }, added: items, reopened: [] } as never;
      },
    },
    calls: { ownerCallProblem: async () => null, placeOwnerCall: async () => ({}) as never },
    context: async () => undefined,
    conversation: () => "c1",
    post: () => {},
    record: () => {},
    notify: () => {},
    followUps: {
      on: () => true,
      add: () => {
        follows++;
        return { note: "Noted.", ok: true };
      },
    },
    clock: () => NOW,
  });
  return { svc, made, lists: () => lists, follows: () => follows };
}

const WHEN = fc.constantFrom("in 5 minutes", "in 20 seconds", "in 1 minute", "tomorrow 9am", "in 3 hours", "friday 6pm", "in 59 days", "in 61 days", "in 90 days", "5pm", "yesterday 9am", "no idea", "", "next year");
const action: fc.Arbitrary<CallAction> = fc.oneof(
  fc.oneof(fc.integer({ min: 0, max: 100_000 }), fc.constant(Number.NaN), fc.constant(Number.POSITIVE_INFINITY), fc.constant(-5)).map((minutes) => ({ kind: "snooze" as const, minutes })),
  fc.tuple(WHEN, fc.constantFrom("wake you up", "go over the move", "", "call you back")).map(([when, purpose]) => ({ kind: "call" as const, when, purpose })),
  fc.tuple(WHEN, fc.constantFrom("dry cleaning", "ring the dentist")).map(([when, text]) => ({ kind: "remind" as const, when, text })),
  fc.constantFrom("milk", "eggs").map((item) => ({ kind: "list" as const, list: "shopping", item })),
  fc.tuple(fc.constantFrom("friday", ""), fc.constantFrom("send the invoice", "call Sam")).map(([when, text]) => ({ kind: "follow" as const, when, text })),
);

test("a call's actions stay within the per-call limits and time bounds, in any order and number", () => {
  fc.assert(
    fc.property(fc.array(action, { maxLength: 30, size: "max" }), fc.integer({ min: 0, max: MAX_SNOOZES + 1 }), fc.boolean(), fc.boolean(), (acts, snoozed, incoming, text) => {
      const r = rig();
      const run = {
        t: { id: "r1", label: "Wake up", conversationId: "c1" },
        call: { purpose: "wake me up", kind: "wake", ...(snoozed ? { snoozed } : {}) },
        dueAt: NOW,
        failed: 0,
        rang: 0,
        ...(incoming ? { incoming: true, ...(text ? { text: true } : {}) } : {}),
      };
      const counts = { snooze: 0, remind: 0, list: 0, call: 0, follow: 0, look: 0, do: 0 };
      for (const a of acts) (r.svc as unknown as { action(run: unknown, a: CallAction, c: typeof counts): unknown }).action(run, a, counts);
      const calls = r.made.filter((m) => m.kind === "routine");
      const callBacks = calls.filter((m) => m.call?.snoozed !== undefined);
      const reminders = r.made.filter((m) => m.kind === "reminder");
      return (
        calls.length <= MAX_CALLS_PER_CALL + (incoming ? 0 : 1) &&
        callBacks.length <= (incoming ? 0 : 1) &&
        callBacks.every((m) => m.at >= NOW + 60_000 && m.at <= NOW + MAX_SNOOZE_MIN * 60_000) &&
        calls.every((m) => m.at >= NOW + 30_000 && m.at <= NOW + MAX_CALL_AHEAD_MS) &&
        // A call-back (the same call again) is 1-60 minutes out and one deeper than this call, never past MAX_SNOOZES.
        calls.every((m) => m.call?.snoozed === undefined || m.call.snoozed === (snoozed || 0) + 1) &&
        calls.every((m) => (m.call?.snoozed ?? 0) <= MAX_SNOOZES) &&
        reminders.length <= MAX_REMINDERS_PER_CALL &&
        reminders.every((m) => m.at >= NOW - 1000) &&
        r.lists() <= MAX_LIST_ITEMS_PER_CALL &&
        r.follows() <= MAX_FOLLOWS_PER_CALL
      );
    }),
    { numRuns: 800 },
  );
});

test("wake-up backup alarm time (scheduled.ts, transcribed): a whole minute, 60-120 s ahead, proved for every millisecond of a minute", () => {
  // dacb13b: now + 60 s set at 05:00:59.5 reached the phone after 05:01 began, so its clock app rang the next day.
  const at = (now: number) => Math.ceil((now + 60_000) / 60_000) * 60_000;
  const base = Date.UTC(2026, 10, 24, 5, 0);
  for (let ms = 0; ms < 60_000; ms++) {
    const now = base + ms;
    const a = at(now);
    if (a % 60_000 !== 0 || a < now + 60_000 || a >= now + 120_000) throw new Error(`${ms}: ${a - now}`);
  }
});
