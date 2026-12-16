/**
 * Calling in (calls/incoming.ts, docs/calls.md → "Calling in"): whose ring is picked up, when the Google Voice window
 * is watched at all, and the setting. The call itself is in calls-scheduled.test.ts ("calling in: …"). No browser,
 * no call: the watcher is a fake, and every number is a fictional 555-2xxx one.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import type { Settings } from "@jarvis/protocol";
import { numbersIn, ringIsFrom, ringNames, shapeOf, WATCH_SIGNED_OUT, type WatchHandlers } from "../src/calls/gvweb/page.ts";
import { linesOf, signature, threadUrl, unanswered, unreadIn, type TextLine } from "../src/calls/gvweb/texts.ts";
import { answerMeOn, IncomingCalls, TEXTS_BUSY_MS, TEXTS_RETRY_MS, TEXTS_START_MS, textMeOn } from "../src/calls/incoming.ts";
import { INCOMING_MINUTES, incomingMinutes } from "../src/calls/manager.ts";
import { callLevel } from "../src/calls/scheduled.ts";
import { phoneSettingsPatch } from "../src/core.ts";
import { defaultSettings, sanitizeSettings } from "../src/settings.ts";
import { createLogger } from "../src/util/log.ts";

const MY = "+14155552100";
const log = createLogger("calls-incoming-test");

/** The ringing call's panel as Google Voice writes it: who is calling, then the buttons' labels. */
const panel = (who: string) => `${who}\nIncoming call\nAnswer call\nEnd call\nAnswer call \nEnd call `;

test("whose ring it is: the one number the ringing call names, however it's written; never a lookalike, two numbers, or none", () => {
  assert.deepEqual(numbersIn("(415) 555-2100"), ["4155552100"]);
  assert.deepEqual(numbersIn("+1 415-555-2100 is calling"), ["4155552100"]);
  assert.deepEqual(numbersIn("Call + 1 4 1 5 5 5 5 2 1 0 0"), ["4155552100"]);
  assert.deepEqual(numbersIn("Incoming call 00:07 · 3 new"), [], "a clock and a count aren't numbers");
  assert.deepEqual(numbersIn("(415) 555-2100\n+14155552100"), ["4155552100"], "the same number twice is one caller");

  // As Google Voice writes it: the visible number inside direction marks, and spelled out in a label.
  const gv = "‪(415) 555-2100‬\nIncoming call from 4 1 5 5 5 5 2 1 0 0.";
  assert.deepEqual(numbersIn(gv), ["4155552100"]);
  assert.deepEqual(numbersIn("(415) 555-2100 12:17 PM"), ["4155552100"], "a time after the number isn't part of it");
  assert.equal(shapeOf(gv), "‪(###) ###-####‬ Incoming call from # # # # # # # # # #.", "what the log keeps: the shape, no digits");

  for (const who of ["(415) 555-2100", "+1 415-555-2100", "1 (415) 555-2100", "Casey\n(415) 555-2100", "415.555.2100", gv, "(415) 555-2100 12:17 PM"]) assert.equal(ringIsFrom(panel(who), MY), true, who);
  for (const who of [
    "(415) 555-2101", // one digit off
    "(415) 555-210", // short
    "+44 20 4235 552100", // ends the same, another country
    "+44 415 555 2100", // holds the same ten digits, another country
    "4155552100123", // inside a longer run of digits
    "Casey", // a saved contact shown by name only
    "Unknown caller",
    "",
    "(415) 555-2100\n(415) 555-2199", // two different numbers on the panel
  ])
    assert.equal(ringIsFrom(panel(who), MY), false, who || "(empty)");
  assert.equal(ringIsFrom(panel("(415) 555-2100"), ""), false, "no number of the user's: nobody is them");
  assert.equal(ringIsFrom(panel("555-2100"), "5552100"), false, "a seven-digit setting matches nothing");
});

function harness(over: Partial<NonNullable<Settings["calls"]>> = {}, here = true) {
  const settings = defaultSettings();
  settings.calls = { enabled: true, maxMinutes: 3, via: "gvweb", myNumber: MY, answerMe: true, ...over };
  let on: WatchHandlers | null = null;
  const seen = { started: 0, stopped: 0, answered: 0, returned: 0, withUser: false };
  const told: { title: string; body: string; level: string }[] = [];
  const ic = new IncomingCalls({
    log,
    settings: () => settings,
    watch: (h) => {
      seen.started++;
      on = h;
      return () => {
        seen.stopped++;
        on = null;
      };
    },
    answer: async () => void seen.answered++,
    here: () => here,
    tell: (title, body, level) => told.push({ title, body, level }),
    missedWhileBusy: () => void seen.returned++,
    onCallWithUser: () => seen.withUser,
  });
  return {
    settings,
    ic,
    seen,
    told,
    ring: (who: string) => on?.ring({ ringing: true, text: panel(who) }),
    busyRing: (who: string) => on?.busyRing?.({ ringing: true, text: panel(who) }),
    state: (problem: string | null) => on?.state?.(problem),
  };
}

test("the Google Voice window is watched only while Answer when I call can work, and only after core has started", () => {
  const h = harness();
  h.ic.sync();
  assert.equal(h.seen.started, 0, "not before start()");
  h.ic.start();
  assert.deepEqual([h.seen.started, h.ic.watching()], [1, true]);
  h.ic.sync();
  assert.equal(h.seen.started, 1, "already watching");

  for (const off of [{ answerMe: false }, { enabled: false }, { myNumber: undefined }, { via: "phone" as const }]) {
    const saved = { ...h.settings.calls! };
    h.settings.calls = { ...saved, ...off };
    h.ic.sync();
    assert.equal(h.ic.watching(), false, JSON.stringify(off));
    assert.equal(answerMeOn(h.settings), false);
    h.settings.calls = saved;
    h.ic.sync();
    assert.equal(h.ic.watching(), true);
  }
  assert.equal(h.seen.started, 5);
  assert.equal(h.seen.stopped, 4);
  h.ic.dispose();
  assert.equal(h.seen.stopped, 5);
  h.ic.sync();
  assert.equal(h.ic.watching(), false, "nothing after dispose()");

  const laptop = harness({}, false);
  laptop.ic.start();
  assert.equal(laptop.seen.started, 0, "a paired laptop never answers: the main PC does");
  const def = defaultSettings();
  def.calls = { enabled: true, maxMinutes: 3, myNumber: MY };
  assert.equal(answerMeOn(def), false, "off until it's switched on");
});

test("a ring is picked up only when it's from Your number, and only while the setting is still on", () => {
  const h = harness();
  h.ic.start();
  h.ring("(415) 555-2199");
  h.ring("Unknown caller");
  h.ring("Casey");
  assert.equal(h.seen.answered, 0, "anyone else rings on to voicemail");
  h.ring("(415) 555-2100");
  assert.equal(h.seen.answered, 1);
  // Switched off between the ring being seen and judged: not answered.
  const ring = h.ring;
  h.settings.calls = { ...h.settings.calls!, answerMe: false };
  ring("(415) 555-2100");
  assert.equal(h.seen.answered, 1);
  h.ic.dispose();
});

test("can't see calls: told once with what to do, and once when it works again; nothing while it never broke", () => {
  const h = harness();
  h.ic.start();
  h.state(null);
  assert.equal(h.told.length, 0, "working from the start is no news");
  h.state(WATCH_SIGNED_OUT);
  h.state(WATCH_SIGNED_OUT);
  assert.equal(h.told.length, 1, "the same trouble is told once");
  assert.deepEqual([h.told[0]!.title, h.told[0]!.level], ["I can't pick up your calls", "warning"]);
  assert.match(h.told[0]!.body, /isn't signed in to Google Voice\. Open Argus Settings → Calls for me → Sign in to Google Voice\. Until that's sorted, a call to me goes to voicemail\./);
  assert.equal(h.ic.problem(), WATCH_SIGNED_OUT);
  h.state(null);
  assert.deepEqual([h.told[1]!.title, h.told[1]!.level], ["I can pick up your calls again", "success"]);
  assert.equal(h.ic.problem(), null);
  // Switched off while in trouble, then on again: the old trouble isn't carried.
  h.state(WATCH_SIGNED_OUT);
  h.settings.calls = { ...h.settings.calls!, answerMe: false };
  h.ic.sync();
  assert.equal(h.ic.problem(), null);
  h.ic.dispose();
});

test("a ring from Your number while Argus is on a call with someone else is returned afterwards; not another caller's, not while the call is with you", () => {
  assert.equal(ringNames(panel("(415) 555-2100"), MY), true);
  assert.equal(ringNames(panel("(415) 555-2199"), MY), false);
  assert.equal(ringNames(panel("Unknown caller"), MY), false);
  assert.equal(ringNames(panel("(415) 555-2100"), ""), false);
  const h = harness();
  h.ic.start();
  h.busyRing("(415) 555-2199");
  h.busyRing("Unknown caller");
  assert.equal(h.seen.returned, 0);
  h.busyRing("(415) 555-2100");
  assert.equal(h.seen.returned, 1);
  assert.equal(h.seen.answered, 0, "a second call is never picked up over the first");
  h.seen.withUser = true;
  h.busyRing("(415) 555-2100");
  assert.equal(h.seen.returned, 1, "the call that's up is theirs: the panel naming their number isn't a second call");
  h.seen.withUser = false;
  h.settings.calls = { ...h.settings.calls!, answerMe: false };
  h.busyRing("(415) 555-2100");
  assert.equal(h.seen.returned, 1, "not with the setting off");
  h.ic.dispose();
});

test("Answer when I call is stored only when on; a phone can't switch it; a call in runs up to ten minutes", () => {
  const kept = (v: unknown) => sanitizeSettings({ calls: { enabled: true, answerMe: v } } as never).calls!.answerMe;
  assert.equal(kept(true), true);
  assert.equal(kept(false), undefined);
  assert.equal(kept("yes"), undefined);
  assert.equal(sanitizeSettings({}).calls!.answerMe, undefined);
  assert.equal((phoneSettingsPatch({ calls: { answerMe: true } }) as { calls?: unknown }).calls, undefined, "calls settings are the PC's");
  // On a call with you: "look" and "basic" are stored, everything (the default) isn't; a phone can't change it.
  const level = (v: unknown) => sanitizeSettings({ calls: { enabled: true, onCall: v } } as never);
  assert.deepEqual([level("basic").calls!.onCall, level("look").calls!.onCall, level("all").calls!.onCall, level("everything").calls!.onCall], ["basic", "look", undefined, undefined]);
  assert.deepEqual([callLevel(level("basic")), callLevel(level("look")), callLevel(level("all")), callLevel(defaultSettings())], ["basic", "look", "all", "all"]);
  assert.equal((phoneSettingsPatch({ calls: { onCall: "all" } }) as { calls?: unknown }).calls, undefined);
  const s = defaultSettings();
  s.calls = { enabled: true, maxMinutes: 3 };
  assert.equal(incomingMinutes(s), INCOMING_MINUTES);
  s.calls.maxMinutes = 1;
  assert.equal(incomingMinutes(s), 10);
});

// ───────────── texts (Answer my texts) ─────────────

const them = (text: string): TextLine => ({ mine: false, text });
const me = (text: string): TextLine => ({ mine: true, text });

/** An IncomingCalls whose Google Voice window, clock and reply are fakes. `thread` is the user's conversation. */
function texting(over: Partial<NonNullable<Settings["calls"]>> = {}) {
  const settings = defaultSettings();
  settings.calls = { enabled: true, maxMinutes: 3, via: "gvweb", myNumber: MY, textMe: true, ...over };
  let on: WatchHandlers | null = null;
  const x = {
    thread: [] as TextLine[],
    reads: [] as string[],
    answered: [] as string[][],
    busy: false,
    fail: 0,
    timers: [] as { ms: number; fn: () => void }[],
    picked: 0,
    told: [] as string[],
    /** Held open while set: a reply that takes a while. */
    gate: null as Promise<void> | null,
  };
  const ic = new IncomingCalls({
    log,
    settings: () => settings,
    watch: (h) => {
      on = h;
      return () => void (on = null);
    },
    answer: async () => void x.picked++,
    tell: (title) => x.told.push(title),
    texts: {
      read: async (number) => {
        x.reads.push(number);
        if (x.fail > 0) {
          x.fail--;
          throw new Error("the conversation didn't open.");
        }
        return x.thread.slice();
      },
      answer: async (lines) => {
        x.answered.push(unanswered(lines));
        await x.gate;
        // Argus's reply joins the conversation.
        x.thread = [...x.thread, me("ok")];
      },
      busy: () => x.busy,
    },
    after: (ms, fn) => void x.timers.push({ ms, fn }),
  });
  const settle = () => new Promise((r) => setTimeout(r, 5));
  return {
    settings,
    ic,
    x,
    /** Run the timers waiting now (not ones they set). */
    tick: async () => {
      for (const t of x.timers.splice(0)) t.fn();
      await settle();
    },
    /** The unread count went up. */
    text: async (unread = 1) => {
      on?.texts?.(unread);
      await settle();
    },
    ring: (who: string) => on?.ring({ ringing: true, text: panel(who) }),
    state: (problem: string | null) => on?.state?.(problem),
    settle,
  };
}

test("texts on the page: the unread count, a conversation's address, whose turn it is", () => {
  assert.deepEqual([unreadIn("Messages"), unreadIn("Messages: 1 unread"), unreadIn("Messages: 12 unread"), unreadIn("")], [0, 1, 12, 0]);
  assert.equal(threadUrl("https://voice.google.com", MY), "https://voice.google.com/u/0/messages?itemId=t.%2B14155552100");
  assert.equal(threadUrl("https://voice.google.com", MY, 2), "https://voice.google.com/u/2/messages?itemId=t.%2B14155552100");
  assert.throws(() => threadUrl("https://voice.google.com", "4155552100"), /E\.164/);
  // What still wants an answer: their messages after the last one sent from here.
  assert.deepEqual(unanswered([them("a"), me("b"), them("c"), them("d")]), ["c", "d"]);
  assert.deepEqual(unanswered([them("a"), me("b")]), []);
  assert.deepEqual(unanswered([them("a")]), ["a"]);
  assert.deepEqual(unanswered([]), []);
  // A message whose direction can't be told ends the reading; an empty one (a picture) is skipped.
  assert.deepEqual(linesOf([{ way: "in", text: "hi" }, { way: "in", text: "" }, { way: "out", text: "yo" }]), [them("hi"), me("yo")]);
  assert.equal(linesOf([{ way: "in", text: "hi" }, { way: "", text: "?" }]), null);
  // A signature holds none of the words, and changes with any of them.
  const sig = signature([them("what's the weather")]);
  assert.match(sig, /^[0-9a-f]{32}$/);
  assert.notEqual(sig, signature([them("what's the weather?")]));
  assert.notEqual(sig, signature([me("what's the weather")]));
});

test("Answer my texts: watched with that switch alone, and a ring is still left alone without Answer when I call", async () => {
  const h = texting();
  assert.deepEqual([textMeOn(h.settings), answerMeOn(h.settings)], [true, false]);
  h.ic.start();
  assert.equal(h.ic.watching(), true);
  h.ring("(415) 555-2100");
  assert.equal(h.x.picked, 0, "texts on doesn't mean calls are picked up");
  for (const off of [{ textMe: false }, { enabled: false }, { myNumber: undefined }, { via: "phone" as const }]) {
    const saved = { ...h.settings.calls! };
    h.settings.calls = { ...saved, ...off };
    h.ic.sync();
    assert.deepEqual([h.ic.watching(), textMeOn(h.settings)], [false, false], JSON.stringify(off));
    h.settings.calls = saved;
    h.ic.sync();
  }
  // Trouble with the window is worded for what's on.
  h.state(WATCH_SIGNED_OUT);
  assert.equal(h.x.told.at(-1), "I can't see your texts");
  h.state(null);
  assert.equal(h.x.told.at(-1), "I can see your texts again");
  h.settings.calls = { ...h.settings.calls!, answerMe: true };
  h.state(WATCH_SIGNED_OUT);
  assert.equal(h.x.told.at(-1), "I can't pick up your calls");
  h.ic.dispose();
  const kept = (v: unknown) => sanitizeSettings({ calls: { enabled: true, textMe: v } } as never).calls!.textMe;
  assert.deepEqual([kept(true), kept(false), kept("yes"), sanitizeSettings({}).calls!.textMe], [true, undefined, undefined, undefined]);
  assert.equal((phoneSettingsPatch({ calls: { textMe: true } }) as { calls?: unknown }).calls, undefined, "calls settings are the PC's");
});

test("texts: what was there before isn't answered; a new one is, once; one that comes during a reply gets its own look", async () => {
  const h = texting();
  h.x.thread = [them("old question nobody answered")];
  h.ic.start();
  assert.deepEqual(h.x.timers.map((t) => t.ms), [TEXTS_START_MS], "the conversation is looked at once, soon after the watching starts");
  await h.tick();
  assert.deepEqual([h.x.reads, h.x.answered], [[MY], []], "only the user's conversation is read, and where it stood isn't answered");

  // Someone else's text raises the count: the user's conversation hasn't changed, so nothing is answered.
  await h.text(1);
  assert.equal(h.x.answered.length, 0);

  h.x.thread.push(them("what's on my calendar?"));
  await h.text(2);
  assert.deepEqual(h.x.answered, [["old question nobody answered", "what's on my calendar?"]], "everything since Argus's last message is theirs to answer");
  await h.text(3);
  assert.equal(h.x.answered.length, 1, "Argus's own reply isn't a new text");

  // A text that arrives while a reply is being made is looked at when that reply is done.
  let open!: () => void;
  h.x.gate = new Promise<void>((r) => (open = r));
  h.x.thread.push(them("and tomorrow?"));
  await h.text(1);
  assert.equal(h.x.answered.length, 2);
  const reads = h.x.reads.length;
  await h.text(2);
  await h.text(3);
  assert.equal(h.x.reads.length, reads, "one look at a time");
  h.x.gate = null;
  open();
  await h.settle();
  assert.equal(h.x.reads.length, reads + 1, "looked again once the reply was done");
  assert.equal(h.x.answered.length, 2, "and nothing new was there");
  h.x.thread.push(them("thanks"));
  await h.text(1);
  assert.deepEqual(h.x.answered.at(-1), ["thanks"]);

  // Switched off: nothing is read.
  const before = h.x.reads.length;
  h.settings.calls = { ...h.settings.calls!, textMe: false };
  h.ic.sync();
  h.x.thread.push(them("hello?"));
  await h.text(1);
  assert.equal(h.x.reads.length, before);
  // On again: where it stands now is the new starting point.
  h.settings.calls = { ...h.settings.calls!, textMe: true };
  h.ic.sync();
  await h.tick();
  assert.equal(h.x.reads.length, before + 1);
  assert.equal(h.x.answered.length, 3, "the text sent while it was off isn't answered late");
  h.ic.dispose();
});

test("texts: nothing is read during a call; a conversation that won't open is tried again, and the next text is still answered", async () => {
  const h = texting();
  h.ic.start();
  await h.tick();
  h.x.busy = true;
  h.x.thread.push(them("lock my PC"));
  const reads = h.x.reads.length;
  await h.text(1);
  assert.equal(h.x.reads.length, reads, "the window is the call's while one is up");
  assert.deepEqual(h.x.timers.map((t) => t.ms), [TEXTS_BUSY_MS]);
  await h.tick();
  assert.equal(h.x.answered.length, 0, "still on the call");
  h.x.busy = false;
  await h.tick();
  assert.deepEqual(h.x.answered, [["lock my PC"]], "answered once the call is over");

  // The conversation doesn't open: two more tries, then it waits for the next text.
  h.x.fail = 3;
  h.x.thread.push(them("are you there?"));
  await h.text(1);
  assert.deepEqual(h.x.timers.map((t) => t.ms), [TEXTS_RETRY_MS]);
  await h.tick();
  await h.tick();
  assert.equal(h.x.timers.length, 0, "given up for now");
  assert.equal(h.x.answered.length, 1);
  await h.text(2);
  assert.deepEqual(h.x.answered.at(-1), ["are you there?"]);
  h.ic.dispose();

  // The very first look fails every time: the first text after that is answered all the same.
  const cold = texting();
  cold.x.fail = 3;
  cold.ic.start();
  await cold.tick();
  await cold.tick();
  await cold.tick();
  cold.x.thread.push(them("hi"));
  await cold.text(1);
  assert.deepEqual(cold.x.answered, [["hi"]]);
  cold.ic.dispose();
});
