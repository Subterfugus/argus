import { test } from "node:test";
import assert from "node:assert/strict";

const kept = new Map();
globalThis.localStorage = { getItem: (k) => kept.get(k) ?? null, setItem: (k, v) => void kept.set(k, String(v)) };
const { getLook, invited, markInvited, parseLook, setLook } = await import("../src/looks/look.ts");
const { beadAt, fly, limbX, Pace, placeOf, poseFor, stateWeights, STRIP, VoiceTrail } = await import("../src/looks/eclipse/motion.ts");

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

test("a hitch keeps the scene, two seconds of trouble step it down", () => {
  const run = (p, gap, ms, asked = 0) => {
    for (let t = 0; t < ms; t += gap) if (p.frame(gap, asked)) return true;
    return false;
  };
  const p = new Pace();
  assert.equal(run(p, 16.7, 1000), false);
  assert.equal(run(p, 120, 1500), false, "a second and a half of stutter");
  assert.equal(run(p, 16.7, 3000), false, "and it's forgotten");
  assert.equal(run(p, 33.4, 60_000, 1000 / 30), false, "resting at 30 frames a second is on time");
  assert.equal(run(p, 66.7, 60_000, 1000 / 15), false, "so is 15 behind another window");
  assert.equal(run(p, 5000, 60_000), false, "the PC slept");
  assert.equal(run(p, 120, 4000), true);
  assert.equal(run(p, 120, 1000), false, "the next step waits its turn");
});
