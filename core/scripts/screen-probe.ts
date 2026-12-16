/**
 * Screen layer probe (read-only, nothing is clicked or typed): monitors, screenshot latency per monitor (cold and
 * warm), windows, cursor, UI Automation at the cursor. Saves nothing.
 *   cd core; node --experimental-transform-types --no-warnings scripts/screen-probe.ts
 */
import { WindowsScreen } from "../src/screen/screen.ts";
import { frameFor, unionRect } from "../src/screen/geometry.ts";

const s = new WindowsScreen();
const ms0 = performance.now();
const monitors = await s.monitors();
console.log(`monitors (cold, incl. loading the helper): ${Math.round(performance.now() - ms0)} ms`);
for (const m of monitors) console.log(`  ${m.index}: ${m.width}×${m.height} at ${m.x},${m.y} dpi ${m.dpi}${m.primary ? " primary" : ""}`);
const rects = [...monitors.map((m) => ({ r: m as { x: number; y: number; width: number; height: number }, what: `monitor ${m.index}` })), { r: unionRect(monitors), what: "all" }];
for (const { r, what } of rects) {
  const f = frameFor(r, "monitor");
  const times: number[] = [];
  let kb = 0;
  for (let i = 0; i < 6; i++) {
    const t = performance.now();
    const b = await s.capture(r, f.imageWidth, f.imageHeight);
    times.push(Math.round(performance.now() - t));
    kb = Math.round((b.length * 3) / 4 / 1024);
  }
  console.log(`screenshot ${what}: ${f.imageWidth}×${f.imageHeight}, ${kb} KB JPEG, ms: ${times.join(", ")}`);
}
const time = async <T>(what: string, fn: () => Promise<T>, show: (v: T) => unknown = (v) => v) => {
  const t = performance.now();
  const v = await fn();
  console.log(`${what}: ${Math.round(performance.now() - t)} ms`, show(v));
  return v;
};
await time("windows", () => s.windows(), (w) => `${w.length} windows`);
const c = await time("cursor", () => s.cursor());
await time("idle", () => s.idle());
await time("foreground", () => s.foreground(), (w) => w?.process);
await time("element at cursor (cold)", () => s.element(c), (e) => e && `${e.type} "${e.name.slice(0, 40)}"`);
await time("element at cursor (warm)", () => s.element(c), (e) => e && `${e.type}`);
await time("focused element", () => s.element(null), (e) => e && `${e.type} password=${e.password}`);
s.dispose();
