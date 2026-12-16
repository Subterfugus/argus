/**
 * Screen geometry for computer use: how big a screenshot the model gets, and how its coordinates map back to
 * physical pixels. Pure (no Windows calls), so it's unit-tested exactly.
 *
 * Everything native is in physical pixels of the virtual screen (the capture worker is per-monitor DPI aware, so a
 * 150% monitor's 2560×1440 really is 2560×1440 here, and monitors left of or above the primary have negative x/y).
 * The model sees a scaled picture (long side ≤ 1568 px and ≤ ~1.15 MP, as Anthropic's computer-use guidance
 * recommends: larger pictures are downscaled by the API anyway, which would break the mapping). Each picture's
 * Frame remembers where it came from and its exact per-axis scale, so a click at image (x, y) lands on the physical
 * pixel the model saw there.
 */

export const MAX_LONG_SIDE = 1568;
export const MAX_PIXELS = 1_150_000;

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MonitorInfo extends Rect {
  /** 1-based, left to right then top to bottom (what the model calls it). */
  index: number;
  primary: boolean;
  /** Effective DPI (96 = 100%). */
  dpi: number;
  name: string;
}

/** What one picture the model got shows: a physical rectangle and the picture's size. */
export interface Frame extends Rect {
  kind: "monitor" | "all" | "zoom";
  /** The monitor's index, for kind "monitor". */
  monitor?: number;
  imageWidth: number;
  imageHeight: number;
  /** imageWidth / width and imageHeight / height (exact, per axis). */
  sx: number;
  sy: number;
}

/** The scale (≤ 1) that fits w×h into the model's limits. */
export function fitScale(w: number, h: number, maxLong = MAX_LONG_SIDE, maxPixels = MAX_PIXELS): number {
  if (w <= 0 || h <= 0) return 1;
  return Math.min(1, maxLong / Math.max(w, h), Math.sqrt(maxPixels / (w * h)));
}

/** A frame for a physical rectangle, scaled to fit the limits. */
export function frameFor(r: Rect, kind: Frame["kind"], monitor?: number, maxLong = MAX_LONG_SIDE, maxPixels = MAX_PIXELS): Frame {
  const s = fitScale(r.width, r.height, maxLong, maxPixels);
  const imageWidth = Math.max(1, Math.min(r.width, Math.floor(r.width * s)));
  const imageHeight = Math.max(1, Math.min(r.height, Math.floor(r.height * s)));
  return { kind, ...(monitor !== undefined ? { monitor } : {}), x: r.x, y: r.y, width: r.width, height: r.height, imageWidth, imageHeight, sx: imageWidth / r.width, sy: imageHeight / r.height };
}

/** Is (x, y) a pixel of the frame's picture? */
export function inImage(f: Frame, x: number, y: number): boolean {
  return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && y >= 0 && x < f.imageWidth && y < f.imageHeight;
}

/** The physical pixel under image pixel (x, y): the centre of the area that image pixel was made from. */
export function toPhysical(f: Frame, x: number, y: number): { x: number; y: number } {
  const px = Math.floor((x + 0.5) / f.sx);
  const py = Math.floor((y + 0.5) / f.sy);
  return { x: f.x + Math.max(0, Math.min(f.width - 1, px)), y: f.y + Math.max(0, Math.min(f.height - 1, py)) };
}

/** Where physical (px, py) shows in the frame's picture, or null when it's outside it. */
export function toImage(f: Frame, px: number, py: number): { x: number; y: number } | null {
  const dx = px - f.x;
  const dy = py - f.y;
  if (dx < 0 || dy < 0 || dx >= f.width || dy >= f.height) return null;
  return { x: Math.min(f.imageWidth - 1, Math.floor((dx + 0.5) * f.sx)), y: Math.min(f.imageHeight - 1, Math.floor((dy + 0.5) * f.sy)) };
}

/** The physical rectangle of an image-space region [x0, y0, x1, y1] (corners in any order), clipped to the frame. */
export function regionToPhysical(f: Frame, region: number[]): Rect {
  if (region.length !== 4 || region.some((v) => !Number.isFinite(v))) throw new Error("region must be [x0, y0, x1, y1]");
  const [a, b, c, d] = region as [number, number, number, number];
  const x0 = Math.max(0, Math.min(a, c));
  const y0 = Math.max(0, Math.min(b, d));
  const x1 = Math.min(f.imageWidth, Math.max(a, c));
  const y1 = Math.min(f.imageHeight, Math.max(b, d));
  if (x1 - x0 < 2 || y1 - y0 < 2) throw new Error("region is empty or outside the screenshot");
  const left = f.x + Math.floor(x0 / f.sx);
  const top = f.y + Math.floor(y0 / f.sy);
  const right = Math.min(f.x + f.width, f.x + Math.ceil(x1 / f.sx));
  const bottom = Math.min(f.y + f.height, f.y + Math.ceil(y1 / f.sy));
  return { x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, bottom - top) };
}

/** The bounding box of all monitors (the virtual screen). */
export function unionRect(rs: Rect[]): Rect {
  if (!rs.length) return { x: 0, y: 0, width: 0, height: 0 };
  const x = Math.min(...rs.map((r) => r.x));
  const y = Math.min(...rs.map((r) => r.y));
  const right = Math.max(...rs.map((r) => r.x + r.width));
  const bottom = Math.max(...rs.map((r) => r.y + r.height));
  return { x, y, width: right - x, height: bottom - y };
}

function overlap(a: Rect, b: Rect): number {
  const w = Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x);
  const h = Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y);
  return w > 0 && h > 0 ? w * h : 0;
}

/** The monitor showing most of a rectangle (a window), or the one containing its centre; undefined when none. */
export function monitorForRect(ms: MonitorInfo[], r: Rect): MonitorInfo | undefined {
  let best: MonitorInfo | undefined;
  let area = 0;
  for (const m of ms) {
    const a = overlap(m, r);
    if (a > area) {
      area = a;
      best = m;
    }
  }
  return best;
}

/** The monitor containing a physical point. */
export function monitorAt(ms: MonitorInfo[], x: number, y: number): MonitorInfo | undefined {
  return ms.find((m) => x >= m.x && y >= m.y && x < m.x + m.width && y < m.y + m.height);
}

/** Number the monitors as the model sees them: left to right, then top to bottom, from 1. */
export function numberMonitors<T extends Rect>(ms: T[]): (T & { index: number })[] {
  return [...ms].sort((a, b) => a.x - b.x || a.y - b.y).map((m, i) => ({ ...m, index: i + 1 }));
}
