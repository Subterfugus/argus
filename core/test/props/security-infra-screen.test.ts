/**
 * Computer use's screen geometry and key parsing (src/screen/geometry.ts, keys.ts).
 *
 * A click the model aims at image pixel (x, y) must land on the physical pixel it saw there, on every monitor size
 * and position; and the keys that belong to the user (the stop key Ctrl+Alt+End, Ctrl+Alt+Delete, Win+L) are never
 * pressed, however the combination is written.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import fc from "fast-check";
import { fitScale, frameFor, inImage, MAX_LONG_SIDE, MAX_PIXELS, regionToPhysical, toImage, toPhysical, unionRect, type Frame } from "../../src/screen/geometry.ts";
import { parseCombo, refusedCombo } from "../../src/screen/keys.ts";

// ───────────── geometry ─────────────

/** Monitor sizes people have, and the unions of two side by side. */
const SIZES: [number, number][] = [
  [640, 480], [800, 600], [1024, 768], [1280, 720], [1280, 800], [1280, 1024], [1360, 768], [1366, 768], [1440, 900],
  [1536, 864], [1600, 900], [1680, 1050], [1920, 1080], [1920, 1200], [2048, 1152], [2160, 1440], [2256, 1504],
  [2560, 1080], [2560, 1440], [2560, 1600], [2736, 1824], [2880, 1800], [3000, 2000], [3440, 1440], [3840, 1080],
  [3840, 1600], [3840, 2160], [3840, 2400], [5120, 1440], [5120, 2160], [5120, 2880], [6016, 3384], [7680, 2160],
  [7680, 4320], [1080, 1920], [1440, 2560], [2160, 3840], [3840, 1080 * 2], [1920 * 3, 1080],
];

function checkFrame(f: Frame): string | null {
  for (let x = 0; x < f.imageWidth; x++) {
    const p = toPhysical(f, x, 0);
    const back = toImage(f, p.x, p.y);
    if (!back || back.x !== x) return `x=${x} → ${p.x} → ${back?.x}`;
  }
  for (let y = 0; y < f.imageHeight; y++) {
    const p = toPhysical(f, 0, y);
    const back = toImage(f, p.x, p.y);
    if (!back || back.y !== y) return `y=${y} → ${p.y} → ${back?.y}`;
  }
  return null;
}

test("proof (exhaustive, floating point): every image pixel maps back to itself on every listed monitor size and offset", () => {
  for (const [w, h] of SIZES) {
    for (const [ox, oy] of [[0, 0], [-w, 0], [1920, -317]] as const) {
      const f = frameFor({ x: ox, y: oy, width: w, height: h }, "monitor");
      const bad = checkFrame(f);
      assert.equal(bad, null, `${w}×${h} at ${ox},${oy}: ${bad}`);
    }
  }
});

test("proof (exhaustive, floating point): every pixel of every 16:9, 16:10 and 21:9 size from 1 to 8192 wide maps back", () => {
  for (const [rw, rh] of [[16, 9], [16, 10], [21, 9]] as const) {
    for (let w = 1; w <= 8192; w++) {
      const f = frameFor({ x: 0, y: 0, width: w, height: Math.max(1, Math.round((w * rh) / rw)) }, "monitor");
      const bad = checkFrame(f);
      if (bad) assert.fail(`${w}×${f.height}: ${bad}`);
    }
  }
});

const dim = fc.integer({ min: 1, max: 8192 });

test("property: on any rectangle up to 8K, a click lands inside it and maps back to the pixel aimed at", () => {
  fc.assert(
    fc.property(dim, dim, fc.integer({ min: -8192, max: 8192 }), fc.integer({ min: -8192, max: 8192 }), fc.nat(), fc.nat(), (w, h, ox, oy, rx, ry) => {
      const f = frameFor({ x: ox, y: oy, width: w, height: h }, "all");
      const x = rx % f.imageWidth;
      const y = ry % f.imageHeight;
      const p = toPhysical(f, x, y);
      if (p.x < ox || p.y < oy || p.x >= ox + w || p.y >= oy + h) return false;
      const back = toImage(f, p.x, p.y);
      return !!back && back.x === x && back.y === y;
    }),
    { numRuns: 20_000 },
  );
});

test("property: the picture never passes the model's limits, never upscales, and is never empty", () => {
  fc.assert(
    fc.property(dim, dim, (w, h) => {
      const f = frameFor({ x: 0, y: 0, width: w, height: h }, "monitor");
      return (
        f.imageWidth >= 1 && f.imageHeight >= 1 && f.imageWidth <= w && f.imageHeight <= h &&
        Math.max(f.imageWidth, f.imageHeight) <= MAX_LONG_SIDE && f.imageWidth * f.imageHeight <= MAX_PIXELS &&
        fitScale(w, h) <= 1
      );
    }),
    { numRuns: 30_000 },
  );
});

test("property: toImage of a pixel outside the frame is null, of one inside is a pixel of the picture", () => {
  fc.assert(
    fc.property(dim, dim, fc.integer({ min: -9000, max: 17000 }), fc.integer({ min: -9000, max: 17000 }), (w, h, px, py) => {
      const f = frameFor({ x: 100, y: -50, width: w, height: h }, "zoom");
      const r = toImage(f, px, py);
      const inside = px >= 100 && py >= -50 && px < 100 + w && py < -50 + h;
      return inside ? !!r && inImage(f, r.x, r.y) : r === null;
    }),
    { numRuns: 20_000 },
  );
});

test("property: a zoom region covers the physical pixel of every image pixel inside it, and stays in the frame", () => {
  fc.assert(
    fc.property(dim, dim, fc.nat(), fc.nat(), fc.nat(), fc.nat(), (w, h, a, b, c, d) => {
      const f = frameFor({ x: -w, y: 0, width: w, height: h }, "all");
      if (f.imageWidth < 3 || f.imageHeight < 3) return true;
      const [x0, x1] = [a % f.imageWidth, c % f.imageWidth].sort((p, q) => p - q) as [number, number];
      const [y0, y1] = [b % f.imageHeight, d % f.imageHeight].sort((p, q) => p - q) as [number, number];
      if (x1 - x0 < 2 || y1 - y0 < 2) return true;
      const r = regionToPhysical(f, [x1, y0, x0, y1]);
      if (r.x < f.x || r.y < f.y || r.x + r.width > f.x + w || r.y + r.height > f.y + h) return false;
      for (const [x, y] of [[x0, y0], [x1 - 1, y1 - 1], [(x0 + x1) >> 1, (y0 + y1) >> 1]] as const) {
        const p = toPhysical(f, x, y);
        if (p.x < r.x || p.y < r.y || p.x >= r.x + r.width || p.y >= r.y + r.height) return false;
      }
      return true;
    }),
    { numRuns: 10_000 },
  );
});

test("property: the virtual screen contains every monitor", () => {
  const rect = fc.record({ x: fc.integer({ min: -8000, max: 8000 }), y: fc.integer({ min: -8000, max: 8000 }), width: dim, height: dim });
  fc.assert(
    fc.property(fc.array(rect, { minLength: 1, maxLength: 6 }), (rs) => {
      const u = unionRect(rs);
      return rs.every((r) => r.x >= u.x && r.y >= u.y && r.x + r.width <= u.x + u.width && r.y + r.height <= u.y + u.height);
    }),
  );
});

// ───────────── keys ─────────────

/** Would the agent press it? A refusal or a parse error (too long, unknown key) both mean no. */
function pressed(s: string): boolean {
  try {
    return refusedCombo(parseCombo(s)) === null;
  } catch {
    return false;
  }
}

const CTRL = ["ctrl", "control", "ctl", "lctrl", "rctrl", "control_l", "control_r", "CTRL", "Ctrl"];
const ALT = ["alt", "lalt", "ralt", "alt_l", "alt_r", "altgr", "option", "ALT"];
const WIN = ["win", "windows", "super", "super_l", "super_r", "meta", "cmd", "command", "lwin", "rwin", "start", "WIN"];
const SHIFT = ["shift", "lshift", "rshift", "shift_l", "shift_r"];
const END = ["end", "End", "END"];
const DEL = ["delete", "del", "kp_delete", "Delete", "DEL"];

/** A combination written any way: the keys in any order, repeated, any spelling, any spacing. */
function combo(groups: string[][], extra: string[][]) {
  return fc
    .tuple(
      ...groups.map((g) => fc.array(fc.constantFrom(...g), { minLength: 1, maxLength: 2 })),
      extra.length ? fc.array(fc.constantFrom(...extra.flat()), { maxLength: 2 }) : fc.constant([] as string[]),
      fc.constantFrom("+", " + ", "+ ", " +"),
      fc.nat(),
    )
    .map((parts) => {
      const sep = parts[parts.length - 2] as string;
      const seed = parts[parts.length - 1] as number;
      const keys = (parts.slice(0, -2) as string[][]).flat();
      // A deterministic shuffle from the seed.
      for (let i = keys.length - 1; i > 0; i--) {
        const j = (seed + i * 7919) % (i + 1);
        [keys[i], keys[j]] = [keys[j]!, keys[i]!];
      }
      return keys.join(sep);
    });
}

test("property: Ctrl+Alt+End (the stop key) and Ctrl+Alt+Delete are refused however they are written, with any extra keys", () => {
  fc.assert(
    fc.property(combo([CTRL, ALT, END], [SHIFT, WIN, ["a", "f4"]]), (s) => pressed(s) === false),
    { numRuns: 3000 },
  );
  fc.assert(
    fc.property(combo([CTRL, ALT, DEL], [SHIFT, WIN]), (s) => pressed(s) === false),
    { numRuns: 3000 },
  );
});

test("property: Win+L is refused however it is written, repeats and left/right Win included (bug: 'win+l+l', 'lwin+rwin+l' got through)", () => {
  fc.assert(
    fc.property(combo([WIN, ["l", "L"]], []), (s) => pressed(s) === false),
    { numRuns: 3000 },
  );
  assert.notEqual(refusedCombo(parseCombo("win+l+l")), null);
  assert.notEqual(refusedCombo(parseCombo("lwin+rwin+l")), null);
});

test("property: ordinary shortcuts are not refused, and parseCombo puts the modifiers first", () => {
  fc.assert(
    fc.property(combo([CTRL], [SHIFT, ["a", "s", "t", "tab", "f5", "enter", "l"]]), (s) => {
      const c = parseCombo(s);
      const firstRest = c.names.findIndex((n) => !["ctrl", "alt", "shift", "win"].includes(n));
      const ok = firstRest < 0 || c.names.slice(firstRest).every((n) => !["ctrl", "alt", "shift", "win"].includes(n));
      return ok && refusedCombo(c) === null;
    }),
    { numRuns: 2000 },
  );
});

test("property: parseCombo either throws an Error or returns integer key codes and string names (bug: '__proto__', 'constructor' returned objects)", () => {
  fc.assert(
    fc.property(fc.oneof(fc.string({ maxLength: 70 }), fc.array(fc.constantFrom("ctrl", "+", " ", "a", "f25", "kp_1", "😀", "", "end", "__proto__", "constructor", "toString", "hasOwnProperty", "valueOf"), { maxLength: 8 }).map((a) => a.join(""))), (s) => {
      try {
        const c = parseCombo(s);
        return c.vks.length === c.names.length && c.vks.length > 0 && c.vks.every((v) => Number.isInteger(v) && v !== 0) && c.names.every((n) => typeof n === "string");
      } catch (e) {
        return e instanceof Error;
      }
    }),
    { numRuns: 5000 },
  );
});
