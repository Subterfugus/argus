import { test } from "node:test";
import assert from "node:assert/strict";

const kept = new Map();
globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, String(v)) };
const { getLook, invited, markInvited, parseLook, setLook } = await import("../src/looks/look.ts");
const { Beat, beadAt, fly, limbX, Pace, placeOf, poseFor, QUALITY_STEPS, stateWeights, STRIP, VoiceTrail } = await import("../src/looks/eclipse/motion.ts");

const SIZES = [[960, 640], [1179, 700], [1180, 760], [1440, 900], [1920, 1040], [2560, 1400], [960, 1400]];

test("an update changes nothing: the look is Classic until someone picks another", () => {
  assert.equal(getLook(), "classic");
  assert.equal(kept.size, 0);
  for (const v of [null, "", "classic", "Eclipse", "something newer"]) assert.equal(parseLook(v), "classic");
  assert.equal(parseLook("eclipse"), "eclipse");
});

test("the invitation is for someone who hasn't answered it or found the switch", () => {
  assert.equal(invited(), false);
  setLook("eclipse");
  assert.equal(invited(), true);
  assert.equal(kept.get("jarvis.look"), "eclipse");
  setLook("classic");
  assert.equal(getLook(), "classic");
  assert.equal(kept.get("jarvis.look"), "classic");
  kept.clear();
  markInvited();
  assert.equal(invited(), true);
  assert.equal(kept.has("jarvis.look"), false, "saying no doesn't store a choice");
});

test("every page has a place, and the disc stays clear of what's written there", () => {
  for (const [W, H] of SIZES) {
    for (const view of ["home", "chat", "calendar", "activity", "memory", "coding", "devices", "money", "settings", "guide", "browser"]) {
      const place = placeOf(view, W), p = poseFor(place, W, H, {});
      for (const [k, v] of Object.entries(p)) assert.ok(Number.isFinite(v), `${view} ${W}x${H}: ${k}`);
      assert.ok(p.r > 0 && p.dist > 0);
      if (place === "aside") {
        assert.ok(p.cx - p.r > 1010, `${view} at ${W}: the pages end about 1,000 px in`);
        assert.ok(p.cx + p.r <= W);
      }
      if (place === "strip") assert.ok(p.cy + p.r < STRIP + 1, `${view} ${W}x${H}: above the page's own content`);
    }
    assert.equal(placeOf("money", W), "strip", "Money fills the width");
  }
});

test("in the Calendar the disc hangs over today, whichever day that is", () => {
  for (const x of [200, 750, 1300]) assert.equal(poseFor("calendar", 1440, 900, { today: { x, top: 282 } }).cx, x);
});

test("a flight starts at one page and ends exactly at the next", () => {
  const a = poseFor("home", 1440, 900, {}), b = poseFor("activity", 1440, 900, {});
  const start = fly(a, b, 0);
  for (const k of Object.keys(a)) assert.ok(Math.abs(start[k] - a[k]) < 1e-6, k);
  assert.equal(fly(a, b, 1), b);
  assert.equal(fly(a, b, 7), b);
  let r = a.r;
  for (let k = 0.02; k <= 1; k += 0.02) {
    const p = fly(a, b, k);
    assert.ok(p.r >= r - 1e-6, "the disc only grows on the way in");
    r = p.r;
  }
});

test("a bead sits on the disc's edge, where the row's line ends", () => {
  const p = poseFor("activity", 1440, 900, {});
  for (const y of [120, 450, 880]) {
    const b = beadAt(p, y, 1, true);
    assert.ok(Math.abs(b.x ** 2 + b.y ** 2 - 1) < 1e-9);
    assert.ok(Math.abs(p.cx + b.x * p.r - limbX(p, y)) < 1e-6);
    assert.equal(b.ember, 1);
  }
});

test("the voice's trail remembers what was said and when, at any frame rate", () => {
  for (const fps of [15, 30, 60, 144]) {
    const t = new VoiceTrail();
    for (let i = 0; i < fps; i++) t.push(1, 1 / fps);
    for (let i = 0; i < fps; i++) t.push(0, 1 / fps);
    assert.equal(t.at(0), 0);
    assert.ok(t.at(0.5) < 0.05, `${fps}: quiet half a second ago`);
    assert.ok(t.at(1.5) > 0.95, `${fps}: speaking a second and a half ago`);
    assert.ok(t.at(60) >= 0, "asking for more than it keeps is fine");
  }
});

test("each voice state's parts add up to one", () => {
  for (const s of ["off", "idle", "listening", "transcribing", "thinking", "speaking", "disconnected"])
    for (const on of [true, false]) assert.ok(Math.abs(stateWeights(s, on).reduce((a, b) => a + b) - 1) < 1e-9, s);
});

/** Feeds `ms` of frames; stops at the first change of step and says when. */
const run = (p, gap, ms, asked = 0) => {
  for (let t = 0; t < ms; t += gap) if (p.frame(gap, asked)) return t;
  return null;
};

test("a hitch keeps the scene, two seconds of trouble step it down", () => {
  const p = new Pace();
  assert.equal(run(p, 4.17, 1000), null, "a 240 Hz screen");
  assert.equal(run(p, 120, 1500), null, "a second and a half of stutter");
  assert.equal(run(p, 16.7, 3000), null, "and it's forgotten");
  assert.equal(run(p, 33.4, 60_000, 1000 / 30), null, "30 behind another window is on time");
  assert.equal(run(p, 16.7, 60_000, 1000 / 60), null, "so is 60 on battery");
  assert.equal(run(p, 5000, 60_000), null, "the PC slept");
  assert.equal(p.step, 0);
  assert.notEqual(run(p, 60, 4000), null);
  assert.equal(p.step, 1);
  assert.equal(run(p, 60, 1000), null, "the next step waits its turn");
});

test("a PC that can't draw it at all ends at the simple version", () => {
  const p = new Pace();
  for (let i = 1; i <= QUALITY_STEPS; i++) {
    assert.notEqual(run(p, 90, 5000), null);
    assert.equal(p.step, i);
  }
});

/** The same, with a gap for each step, through every change; the steps it went through. */
const steps = (p, gaps, ms) => {
  const seen = [p.step];
  for (let t = 0; t < ms; t += gaps[p.step] ?? 1) if (p.frame(gaps[p.step], 0)) seen.push(p.step);
  return seen;
};

test("a slow screen isn't taken for a slow PC", () => {
  const p = new Pace();
  assert.deepEqual(steps(p, [33.3, 33.3, 33.3, 33.3], 600_000), [0, 1, 2, 3, 0], "drawing less changed nothing, so it's the screen");
  assert.deepEqual(steps(p, [16.7, 16.7, 16.7, 16.7], 60_000), [0], "the window moved to a faster one");
  assert.equal(steps(p, [40, 16.7, 16.7, 16.7], 20_000).at(-1), 1, "where being late counts again");
});

test("a slow PC isn't taken for a slow screen, though a synced screen hides the first step's gain", () => {
  const p = new Pace();
  assert.deepEqual(steps(p, [33.3, 33.3, 16.7, 16.7], 60_000), [0, 1, 2]);
  assert.deepEqual(steps(new Pace(), [70, 55, 42, 33.3], 900_000), [0, 1, 2, 3], "the coarsest helped, so it stays");
});

test("two slowdowns with a good minute between them are two, not one", () => {
  const p = new Pace();
  run(p, 40, 5000);
  assert.equal(p.step, 1);
  run(p, 16.7, 60_000);
  run(p, 40, 5000);
  assert.equal(p.step, 2);
  assert.notEqual(run(p, 50, 5000), null);
});

test("60 a second is as near to it as the screen allows", () => {
  for (const [hz, want] of [[60, 60], [75, 75], [100, 50], [120, 60], [144, 72], [165, 55], [240, 60]]) {
    const b = new Beat();
    let last = 0, drawn = 0;
    for (let i = 1; i <= hz * 10; i++) if (b.due((i * 1000) / hz, last, 1000 / 60)) [last, drawn] = [(i * 1000) / hz, drawn + 1];
    assert.ok(Math.abs(drawn / 10 - want) < 1, `${hz} Hz: ${drawn / 10}`);
  }
});

test("the finer step gets another try, less often each time it fails", () => {
  const p = new Pace(), waits = [];
  run(p, 40, 5000);
  for (let i = 0; i < 3; i++) {
    assert.equal(p.step, 1);
    waits.push(run(p, 8, 3_600_000));
    assert.equal(p.step, 0);
    run(p, 40, 5000);
  }
  assert.ok(waits[1] > waits[0] * 1.8 && waits[2] > waits[1] * 1.8, String(waits));
  run(p, 8, 3_600_000);
  assert.equal(p.step, 0);
  assert.equal(run(p, 8, 600_000), null, "once it keeps up, it stays");
});
