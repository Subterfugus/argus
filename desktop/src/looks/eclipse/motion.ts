/** Eclipse's movement: where the disc and the camera are on each page, and how they get there. No DOM, no 3D. */
import type { Bead, Pose } from "./scene";

export const clamp = (v: number, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const mix = (a: number, b: number, k: number) => a + (b - a) * k;
export const smooth = (k: number) => k * k * k * (k * (k * 6 - 15) + 10);

/**
 * The pages that have a place of their own; every other page shows the eclipse in the free margin beside it, or, where
 * there's none (a small window, or Money, which fills the width), low over the ridges behind the page's title.
 */
export type Place = "home" | "chat" | "calendar" | "activity" | "aside" | "strip";
export const placeOf = (view: string, W: number): Place =>
  view === "home" || view === "chat" || view === "calendar" || view === "activity" ? view : view === "money" || W < 1180 ? "strip" : "aside";
/** How far down the page the land shows on those. */
export const STRIP = 150;

/** What the page measured for the scene, in CSS px. */
export interface Spot {
  /** Home: the round button's centre and width. */
  core?: { x: number; y: number; size: number };
  /** Conversations: the thread's right edge. */
  threadRight?: number;
  /** On a narrow window the reading pages have their heading in the middle, beside the index. */
  stripX?: number;
  /** Calendar: the middle of today's column, and the top of the day names. */
  today?: { x: number; top: number };
}

/** How much of Home's round button the disc fills; the rest is corona. */
export const CORE_DISC = 0.385;
/** Activity: how far in from the left the edge of the giant disc comes at its nearest. */
export const limbInset = (w: number) => clamp(w * 0.15, 118, 250);

export function poseFor(place: Place, W: number, H: number, spot: Spot): Pose {
  switch (place) {
    case "home": {
      const c = spot.core ?? { x: W / 2, y: H * 0.345, size: Math.min(H * 0.306, W * 0.22) };
      return { cx: c.x, cy: c.y, r: Math.max(12, c.size * CORE_DISC), dist: 170, x: 0, y: 8.6, z: 7, pitch: 0.012, yaw: 0, roll: 0, fov: 43, land: 1, calm: 0, rays: 1.05, gain: 1, shaft: 0.86, give: 1 };
    }
    case "chat": {
      const right = Math.min(spot.threadRight ?? W * 0.74, W - 90);
      return { cx: (right + W) / 2 + Math.min(14, W * 0.008), cy: H * 0.285, r: Math.min(H * 0.078, (W - right) * 0.2), dist: 170, x: -9, y: 9.6, z: 4, pitch: 0.17, yaw: 0.3, roll: -0.05, fov: 46, land: 0.8, calm: 0.35, rays: 0.85, gain: 0.86, shaft: 0.86, give: 0.5 };
    }
    case "calendar":
    case "strip": {
      const t = place === "strip" ? { x: spot.stripX ?? W * 0.52, top: STRIP } : (spot.today ?? { x: W / 2, top: H * 0.26 });
      // The camera turns with the disc, so it always rises over the same low place in the ridges,
      // and looks down as far as it takes to keep the land inside the strip.
      return { cx: t.x, cy: place === "strip" ? 88 : t.top - Math.max(H * 0.072, 58), r: place === "strip" ? Math.min(H * 0.04, 30) : H * 0.04, dist: 170, x: 5, y: 13.5, z: 6, pitch: (place === "strip" ? -0.27 : -0.23) - (0.313 - t.top / H) * 0.733, yaw: -0.05 + (t.x / W - 0.52), roll: 0, fov: 42, land: 0.95, calm: 0.4, rays: 0.95, gain: 0.9, shaft: 0.8, give: 0 };
    }
    case "activity": {
      const r = Math.max(W * 0.8, H * 1.15);
      return { cx: limbInset(W) + r, cy: H * 0.5, r, dist: 2.4, x: 16, y: 17, z: 9, pitch: -0.05, yaw: 0.42, roll: 0.14, fov: 40, land: 0.8, calm: 0.75, rays: 0.5, gain: 0.4, shaft: 0.3, give: 0.02 };
    }
    case "aside": {
      // The pages end about 1,000 px in; the disc keeps to what's left.
      const r = Math.min(H * 0.1, (W - 1020) * 0.36);
      return { cx: W - r - Math.max(12, W * 0.008), cy: H * 0.3, r, dist: 170, x: -14, y: 10.5, z: 3, pitch: 0.1, yaw: 0.44, roll: -0.06, fov: 44, land: 0.62, calm: 0.6, rays: 0.7, gain: 0.7, shaft: 0.84, give: 0.4 };
    }
  }
}

/** Sizes and distances change by ratio, everything else by amount. */
const RATIO = new Set<keyof Pose>(["r", "dist"]);
export function blend(a: Pose, b: Pose, k: number): Pose {
  const out = { ...b };
  for (const key of Object.keys(b) as (keyof Pose)[]) out[key] = RATIO.has(key) ? Math.exp(mix(Math.log(a[key]), Math.log(b[key]), k)) : mix(a[key], b[key], k);
  return out;
}

/** The way from one page to another is an arc: up over the ridges, banking into the turn. */
export function fly(from: Pose, to: Pose, progress: number): Pose {
  const k = smooth(clamp(progress));
  if (k >= 1) return to;
  const out = blend(from, to, k), hump = Math.sin(Math.PI * k), turn = Math.sign(to.yaw - from.yaw) || 1;
  out.y += hump * 5.5;
  out.pitch -= hump * 0.045;
  out.roll += hump * 0.11 * turn;
  out.fov += hump * 9;
  out.z -= hump * 5;
  return out;
}

/** The bead beside a row `y` px down the page, and how far left of `x` the disc's edge is there. */
export function beadAt(pose: Pose, y: number, k: number, ember: boolean): Bead {
  const dy = clamp((y - pose.cy) / pose.r, -0.99, 0.99);
  return { x: -Math.sqrt(1 - dy * dy), y: -dy, k, ember: ember ? 1 : 0 };
}
export const limbX = (pose: Pose, y: number) => {
  const dy = clamp((y - pose.cy) / pose.r, -0.99, 0.99);
  return pose.cx - pose.r * Math.sqrt(1 - dy * dy);
};

const STEP = 1 / 36, KEEP = 132;
/** The last few seconds of the voice, so its waves can travel out over the land. */
export class VoiceTrail {
  private past = new Float32Array(KEEP);
  private head = 0;
  private spare = 0;
  private now = 0;
  push(level: number, dt: number) {
    this.spare += Math.min(dt, 4);
    const steps = Math.floor(this.spare / STEP);
    for (let i = 1; i <= steps; i++) {
      this.head = (this.head + 1) % KEEP;
      this.past[this.head] = mix(this.now, level, i / steps);
    }
    this.spare -= steps * STEP;
    this.now = level;
  }
  at = (lag: number): number => {
    if (lag <= 0) return this.now;
    if (lag < this.spare) return mix(this.now, this.past[this.head]!, lag / this.spare);
    const f = Math.min((lag - this.spare) / STEP, KEEP - 2), i = Math.floor(f);
    return mix(this.past[(this.head - i + KEEP) % KEEP]!, this.past[(this.head - i - 1 + KEEP) % KEEP]!, f - i);
  };
}

export type Weights = [idle: number, listening: number, thinking: number, speaking: number];
export function stateWeights(state: string, attentive: boolean): Weights {
  if (state === "listening") return [0, 1, 0, 0];
  if (state === "transcribing") return [0, 0.45, 0.55, 0];
  if (state === "thinking") return [0, 0, 1, 0];
  if (state === "speaking") return [0, 0, 0, 1];
  return attentive ? [0.76, 0.24, 0, 0] : [1, 0, 0, 0];
}

/** As many as scene.ts has in QUALITY. */
export const QUALITY_STEPS = 4;

/**
 * When a frame is due if fewer are wanted than the screen shows: the screen's own frame that comes closest. It learns
 * how far apart those are from the ones it lets pass, so 60 a second is 72 on a 144 Hz screen and 75 on a 75 Hz one.
 */
export class Beat {
  private step = 4;
  private passed = 0;
  due(now: number, last: number, asked: number): boolean {
    if (this.passed && now > this.passed) this.step = Math.min(now - this.passed, 40);
    const due = now - last + this.step / 2 >= asked;
    this.passed = due ? 0 : now;
    return due;
  }
}

/**
 * How finely the scene is drawn: step 0 is the finest, `steps` means this PC can't draw it at all. Two seconds of late
 * frames go one step down (a hitch, or a game loading, doesn't), and after some calm minutes the finer step gets
 * another try. Late is measured against the gap the scene itself asked for, or 60 frames a second. When not even the
 * coarsest step is any faster than the one it started from, it's the screen that's slow (30 Hz, a remote desktop), so
 * the scene goes back to where it was.
 */
export class Pace {
  private late = 0;
  private seen = 0;
  private mean = 0;
  private asked = 0;
  /** The gap that's normal here: longer than this once the screen is known to be slow. */
  private normal = 1000 / 60;
  /** Where a run of steps down began, and the mean gap there. */
  private from = 0;
  private before = 0;
  private calm = 0;
  private wait = 120_000;
  private trying = false;
  constructor(public step = 0, private steps = QUALITY_STEPS) {}

  /** After a pause: the first frames say nothing about the PC. */
  rest() {
    this.late = this.seen = this.mean = 0;
  }
  private to(step: number) {
    this.step = step;
    this.calm = 0;
    this.rest();
    return true;
  }
  /** True when `step` changed. */
  frame(gap: number, asked: number): boolean {
    if (asked !== this.asked) {
      this.asked = asked;
      this.before = 0;
      this.rest();
    }
    if (++this.seen < 12 || gap > 1000) return false; // shaders still compiling; the PC slept, or the window was dragged
    this.mean += (gap - this.mean) * (this.mean ? 0.05 : 1);
    this.late = Math.max(0, this.late + (gap > Math.max(asked, this.normal) * 1.4 ? gap : -2 * gap));
    if (this.late >= 2000) {
      if (!this.before) [this.from, this.before] = [this.step, this.mean];
      if (this.step === this.steps - 1 && this.mean < 36) {
        // The coarsest, and still under 60 a second. If it helped, it's worth keeping.
        const screen = this.step !== this.from && this.mean > this.before * 0.85;
        this.before = 0;
        if (!screen) return this.rest(), false;
        this.normal = this.mean;
        return this.to(this.from);
      }
      if (this.trying) this.wait = Math.min(this.wait * 2, 3_600_000);
      this.trying = false;
      return this.to(this.step + 1);
    }
    if (this.late) return false;
    this.calm += gap;
    if (this.calm > 5000) this.before = 0;
    if (this.seen > 120 && this.mean < this.normal * 0.7) this.normal = Math.max(1000 / 60, this.mean); // another screen
    if (this.trying && this.calm > 20_000) this.trying = false;
    if (!this.step || this.step >= this.steps || this.calm < this.wait) return false;
    this.trying = true;
    return this.to(this.step - 1);
  }
}
