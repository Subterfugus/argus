#!/usr/bin/env node
/**
 * Makes the files the Eclipse look draws from (src/looks/eclipse/baked): the land and its colours, the
 * corona, the clouds, the face of the moon and the stars. All of it comes from noise, worked out here once, so the app
 * only loads it. Same seed, same files.
 *   node dev/eclipse-bake.mjs [land,corona,sky,moon]     about a minute for everything
 * What a number in here means to the picture is in scene.ts, which reads the layouts written below.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateSync } from "node:zlib";

const OUT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "looks", "eclipse", "baked");
mkdirSync(OUT, { recursive: true });
const only = process.argv[2]?.split(",");
const TAU = Math.PI * 2;
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));
const mix = (a, b, k) => a + (b - a) * k;
const step = (a, b, v) => ((v = clamp((v - a) / (b - a))), v * v * (3 - 2 * v));
const wrap = (v, n) => ((v % n) + n) % n;
const rng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
  return ((x ^ (x >>> 14)) >>> 0) / 4294967296;
};

// ───────── noise that repeats ─────────
const PERM = (() => {
  const r = rng(11), p = Uint16Array.from({ length: 4096 }, (_, i) => i);
  for (let i = 4095; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [p[i], p[j]] = [p[j], p[i]];
  }
  return p;
})();
const VAL = ((r) => Float64Array.from({ length: 4096 }, () => r() * 2 - 1))(rng(3));
const at = (x, y, z = 0) => PERM[(PERM[(PERM[x & 4095] + y) & 4095] + z) & 4095];
const ease = (f) => f * f * f * (f * (f * 6 - 15) + 10);
/** Value noise, 0..1, in three dimensions; periods in cells, 0 = doesn't repeat. */
function vn(x, y, z, px = 0, py = 0, pz = 0) {
  const s = (f) => f * f * (3 - 2 * f), xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const u = s(x - xi), v = s(y - yi), w = s(z - zi), P = (i, p) => (p ? wrap(i, p) : i);
  const X0 = P(xi, px), X1 = P(xi + 1, px), Y0 = P(yi, py), Y1 = P(yi + 1, py);
  const face = (k) => mix(mix(VAL[at(X0, Y0, k)], VAL[at(X1, Y0, k)], u), mix(VAL[at(X0, Y1, k)], VAL[at(X1, Y1, k)], u), v);
  return mix(face(P(zi, pz)), face(P(zi + 1, pz)), w) * 0.5 + 0.5;
}
/** Five octaves of it, each twice as fine, mostly within 0.27..0.72. */
function clouds(x, y, z, px = 0, py = 0, pz = 0, octaves = 5) {
  let v = 0, a = 0.52;
  for (let o = 0; o < octaves; o++, a /= 2) {
    v += a * vn(x + o * 17, y + o * 31, z + o * 5, px, py, pz);
    x *= 2; y *= 2; z *= 2; px *= 2; py *= 2; pz *= 2;
  }
  return v;
}

// ───────── files ─────────
function png(name, w, h, channels, data) {
  const crc32 = (buf) => {
    let c = ~0;
    for (const b of buf) c = CRC[(c ^ b) & 255] ^ (c >>> 8);
    return ~c >>> 0;
  };
  const chunk = (type, body) => {
    const b = Buffer.concat([Buffer.from(type), body]), out = Buffer.alloc(b.length + 8);
    out.writeUInt32BE(body.length);
    b.copy(out, 4);
    out.writeUInt32BE(crc32(b), b.length + 4);
    return out;
  };
  const line = w * channels, raw = Buffer.alloc((line + 1) * h), row = Buffer.alloc(line);
  for (let y = 0; y < h; y++) {
    // Up or Paeth, whichever leaves the smaller numbers.
    let best = Infinity;
    for (const f of [1, 2, 4]) {
      let sum = 0;
      for (let i = 0; i < line; i++) {
        const v = data[y * line + i], a = i >= channels ? data[y * line + i - channels] : 0, b = y ? data[(y - 1) * line + i] : 0, c = i >= channels && y ? data[(y - 1) * line + i - channels] : 0;
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        const d = (v - (f === 1 ? a : f === 2 ? b : pa <= pb && pa <= pc ? a : pb <= pc ? b : c)) & 255;
        row[i] = d;
        sum += d < 128 ? d : 256 - d;
      }
      if (sum < best) {
        best = sum;
        raw[y * (line + 1)] = f;
        row.copy(raw, y * (line + 1) + 1);
      }
    }
  }
  const head = Buffer.alloc(13);
  head.writeUInt32BE(w);
  head.writeUInt32BE(h, 4);
  head[8] = 8;
  head[9] = { 1: 0, 3: 2, 4: 6 }[channels];
  save(name, Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", head), chunk("IDAT", deflateSync(raw, { level: 9 })), chunk("IEND", Buffer.alloc(0))]));
}
const CRC = Uint32Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1;
  return n;
});
function save(name, buf) {
  writeFileSync(path.join(OUT, name), buf);
  console.log(`${name}: ${(buf.length / 1e6).toFixed(2)} MB`);
}
const byte = (v) => clamp(Math.round(v * 255), 0, 255);

// ───────── the land ─────────
/** One stretch of it, `LONG` deep, that joins up with itself, `WIDE` across; `CELL` is the grid it is shaped on. */
const LONG = 184, WIDE = 200, CELL = 1 / 8;
const GW = WIDE / CELL + 1, GH = LONG / CELL;

/**
 * The noise of the first Eclipse's mountains, number for number: the owner fell for those, so these are the same ones.
 * (It was worked out on the graphics card, hence the 32-bit arithmetic.)
 */
const hash = (x, y) => {
  let a = (Math.imul(x + 30000, 1664525) + 1013904223) | 0, b = (Math.imul(y + 30000, 1664525) + 1013904223) | 0;
  a = (a + Math.imul(b, 1664525)) | 0;
  b = (b + Math.imul(a, 1664525)) | 0;
  a ^= a >>> 16;
  b ^= b >>> 16;
  a = (a + Math.imul(b, 1664525)) | 0;
  b = (b + Math.imul(a, 1664525)) | 0;
  return [((a ^ (a >>> 16)) >>> 0) * (2 / 4294967295) - 1, ((b ^ (b >>> 16)) >>> 0) * (2 / 4294967295) - 1];
};
const hashes = new Map();
function hn(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y), fx = x - xi, fy = y - yi, u = ease(fx), v = ease(fy);
  const g = (i, j) => {
    const key = (xi + i) * 65536 + yi + j;
    let h = hashes.get(key);
    if (!h) hashes.set(key, (h = hash(xi + i, yi + j)));
    return h[0] * (fx - i) + h[1] * (fy - j);
  };
  return mix(mix(g(0, 0), g(1, 0), u), mix(g(0, 1), g(1, 1), u), v);
}
/** The land opens at 0 and is flown over towards the lower numbers; this far behind the opening it begins to join up. */
const END = -160, JOIN = 26;
/** `f(x, z)` over the whole stretch, joined up with itself; `z` in 0..LONG. */
const joined = (f) => (x, z) => {
  const s = z > LONG + END ? z - LONG : z, k = step(0, JOIN, s - END);
  return k < 1 ? mix(f(x, s + LONG), f(x, s), k) : f(x, s);
};
const height = joined((x, z) => {
  const side = step(2, 30, Math.abs(x - 4 * Math.sin(z * 0.041 + 0.6) - 1.6 * Math.sin(z * 0.11)));
  let u = x * 0.052, v = z * 0.052;
  const du = 0.42 * hn(u * 1.2 + 3.1, v * 1.2 + 3.1), dv = 0.42 * hn(u * 1.2 + 19.2, v * 1.2 + 19.2);
  u += du;
  v += dv;
  const a = hn(u + 1.7, v + 1.7), b = hn(u * 2.15 + 5, v * 2.15 + 31), c = hn(u * 4.4 + 11, v * 4.4 + 3);
  const r1 = Math.max(0, 1 - 1.75 * Math.sqrt(a * a + 0.0016)), r2 = Math.max(0, 1 - 1.7 * Math.sqrt(b * b + 0.0022)), r3 = 1 - 1.7 * Math.sqrt(c * c + 0.004);
  return side * (0.6 + 8.6 * r1 * r1 + 3.1 * r2 * r1 + 0.55 * r3 * r2) + (1 - side) * (0.75 * r2 + 0.22 * c) + 0.00192 * Math.min(Math.abs(x), 62) ** 2 + 0.06 * Math.max(0, Math.abs(x) - 62);
});
const hues = [[0.045, 40, 40], [0.09, 7, 80], [0.06, 90, 3]].map(([f, a, b]) => joined((x, z) => hn(x * f + a, z * f + b)));

const read = (grid, x, z) => {
  const gx = clamp((x + WIDE / 2) / CELL, 0, GW - 1.001), gz = wrap(z / CELL, GH), i = Math.floor(gx), j = Math.floor(gz) % GH, u = gx - i, v = gz - Math.floor(gz), a = j * GW + i, b = ((j + 1) % GH) * GW + i;
  return mix(mix(grid[a], grid[a + 1], u), mix(grid[b], grid[b + 1], u), v);
};

/**
 * land.bin, little endian:
 *   u32 × 8: points, chunks, mesh columns, mesh rows, stars, motes, points across, 0;  f32 × 4: LONG, WIDE, lowest, height range
 *   per point, in chunks along the land, the ones to keep longest first:  u16 × 4 x, y, z, order;  i16 × 2 slope;  u8 × 4 colour, row
 *   per mesh corner, row by row:  u16 y, u16 0;  i16 × 2 slope
 *   per star or mote:  f32 × 4 place, seed
 */
const ROWS = 943, COLS = 900, /* every eighth row or so is a bright one */ BRIGHT = 118, CHUNKS = 23, MW = 401, MH = 460, SLOPE = 6;
function land() {
  const h = new Float32Array(GW * GH);
  for (let j = 0; j < GH; j++) for (let i = 0; i < GW; i++) h[j * GW + i] = height(i * CELL - WIDE / 2, j * CELL);
  let low = Infinity, high = -Infinity;
  for (const v of h) (low = Math.min(low, v)), (high = Math.max(high, v));
  const slope = (x, z, e = 0.16) => [(read(h, x + e, z) - read(h, x - e, z)) / (2 * e), (read(h, x, z + e) - read(h, x, z - e)) / (2 * e)];
  const n = ROWS * COLS, per = n / CHUNKS, place = new Uint16Array(n * 4), slopes = new Int16Array(n * 2), tint = new Uint8Array(n * 4);
  const bayer = (i, j) => {
    let v = 0;
    for (let k = 0; k < 6; k++) v = v * 4 + ((((i >> k) ^ (j >> k)) & 1) * 2 + ((j >> k) & 1));
    return v;
  };
  const rand = rng(7);
  for (let c = 0; c < CHUNKS; c++) {
    const list = [], from = (c * ROWS) / CHUNKS, to = ((c + 1) * ROWS) / CHUNKS;
    for (let j = from; j < to; j++) for (let i = 0; i < COLS; i++) list.push([bayer(i, j) + rand() * 0.9, i, j]);
    list.sort((a, b) => a[0] - b[0]);
    list.forEach(([, i, j], k) => {
      const at = c * per + k, spice = (k * 0.61803398875) % 1;
      // Denser near the axis, where the light falls.
      const u = ((i + 0.5) / COLS) * 2 - 1, x = u * (0.45 + 0.55 * u * u) * (WIDE / 2) * 0.995, z = ((j + 0.5) / ROWS) * LONG, row = (0.5 + 0.5 * Math.sin((TAU * BRIGHT * j) / ROWS)) ** 4;
      const [sx, sz] = slope(x, z), y = read(h, x, z), [band, band2, band3] = hues.map((f) => f(x, z));
      const warm = step(0.2, 0.42, band3) * 0.32;
      const glint = spice ** 26, ice = step(-0.22, 0.26, band), silver = clamp(0.06 + 0.7 * step(0.05, 0.36, band2) + 0.4 * glint);
      const rgb = [[0.62, 0.16, 0.95, 0.75], [0.24, 0.6, 0.97, 0.25], [1.2, 1.5, 1.18, 0.05]].map(([v, b, s, w]) => mix(mix(v, b, ice), s, silver) + w * warm);
      place.set([((x / WIDE + 0.5) * 65535) | 0, ((y - low) / (high - low)) * 65535, (wrap(z, LONG) / LONG) * 65535, k], at * 4);
      slopes.set([clamp(sx / SLOPE, -1, 1) * 32767, clamp(sz / SLOPE, -1, 1) * 32767], at * 2);
      tint.set([...rgb.map((v) => byte(v / 1.6)), byte(row)], at * 4);
    });
  }
  const corner = new Uint16Array(MW * MH * 2), bend = new Int16Array(MW * MH * 2);
  for (let j = 0; j < MH; j++) for (let i = 0; i < MW; i++) {
    const u = (i / (MW - 1)) * 2 - 1, x = u * (0.45 + 0.55 * u * u) * (WIDE / 2), z = (j / MH) * LONG, [sx, sz] = slope(x, z, 0.24), k = (j * MW + i) * 2;
    corner.set([((read(h, x, z) - low) / (high - low)) * 65535, 0], k);
    bend.set([clamp(sx / SLOPE, -1, 1) * 32767, clamp(sz / SLOPE, -1, 1) * 32767], k);
  }
  const lights = [], STARS = 2600, MOTES = 420;
  for (let i = 0; i < STARS; i++) {
    const a = (rand() - 0.5) * 3.4, y = rand() ** 1.2 * 1.05 - 0.08;
    lights.push(Math.sin(a) * 280, y * 280, -Math.cos(a) * 280, rand());
  }
  for (let i = 0; i < MOTES; i++) lights.push((rand() - 0.5) * 34, rand() * 17 - 1, -rand() * 46 + 2, 1 + rand());
  const bytes = (a) => Buffer.from(a.buffer, a.byteOffset, a.byteLength);
  save("land.bin", Buffer.concat([Uint32Array.of(n, CHUNKS, MW, MH, STARS, MOTES, COLS, 0), Float32Array.of(LONG, WIDE, low, high - low), place, slopes, tint, corner, bend, Float32Array.from(lights)].map(bytes)));
}

// ───────── light and air ─────────
/** Once round the disc (across) by a stretch of its life that joins up with itself (down). */
function corona() {
  const c01 = (v) => step(0.27, 0.72, v);
  const ring = (w, h, freqs, loop) => {
    const out = new Uint8Array(w * h * 4);
    for (let x = 0; x < w; x++) {
      const a = (x / w) * TAU, c = Math.cos(a), s = Math.sin(a);
      for (let y = 0; y < h; y++) freqs.forEach((f, k) => (out[(y * w + x) * 4 + k] = byte(c01(clouds(c * f + 60 * k + 300, s * f + 90 * k + 300, (y / h) * loop, 0, 0, loop)))));
    }
    return out;
  };
  // Broad shapes: long streamers, short ones, how the field leans, and where flames stand.
  png("corona-broad.png", 1024, 128, 4, ring(1024, 128, [1.65, 4.2, 2.1, 6.5], 6));
  // Threads, from coarse to hair.
  png("corona-fine.png", 4096, 256, 4, ring(4096, 256, [13, 44, 128, 250], 8));
}
/** Clouds that repeat every 16 units both ways: red the slow bodies, green the torn edges, blue thin high streaks. */
function sky() {
  const N = 1536, P = 16, out = new Uint8Array(N * N * 3);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const x = (i / N) * P, y = (j / N) * P, k = (j * N + i) * 3;
    const w = clouds(x * 0.5, y * 0.5, 3, P / 2, P / 2, 0, 5), body = clouds(x + w * 2, y + w * 2, 0, P, P, 0, 6);
    const torn = clouds(x * 2.75 + body * 3, y * 2.75 + body * 3, 9, P * 2.75, P * 2.75, 0, 5);
    const thin = clouds(x * 0.75 + body * 1.4, y * 3 + w * 3, 20, P * 0.75, P * 3, 0, 5);
    out[k] = byte(body);
    out[k + 1] = byte(torn);
    out[k + 2] = byte(thin);
  }
  png("sky.png", N, N, 3, out);
}
/** The dark side: seas, uplands and craters, for the breath of earthshine on it. */
function moon() {
  const N = 640, out = new Uint8Array(N * N), r = rng(21), pits = Array.from({ length: 420 }, () => [r() * 2 - 1, r() * 2 - 1, 0.008 + 0.075 * r() ** 5]);
  for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
    const x = (i / (N - 1)) * 2 - 1, y = (j / (N - 1)) * 2 - 1, sea = step(0.42, 0.6, clouds(x * 1.5 + 4, y * 1.5 + 9, 1)), land = clouds(x * 9 + 3, y * 9, 4);
    out[j * N + i] = byte(0.2 + 0.42 * sea + 0.3 * land);
  }
  for (const [px, py, pr] of pits) for (let j = Math.max(0, ((py - pr * 3 + 1) / 2) * N) | 0; j < Math.min(N, ((py + pr * 3 + 1) / 2) * N); j++) for (let i = Math.max(0, ((px - pr * 3 + 1) / 2) * N) | 0; i < Math.min(N, ((px + pr * 3 + 1) / 2) * N); i++) {
    const x = (i / (N - 1)) * 2 - 1 - px, y = (j / (N - 1)) * 2 - 1 - py, d = Math.hypot(x, y) / pr;
    const v = d < 1 ? -26 * (1 - d * d) : 20 * Math.exp(-(d - 1) * 3.2);
    out[j * N + i] = clamp(out[j * N + i] + v, 0, 255);
  }
  png("moon.png", N, N, 1, out);
}

const jobs = { land, corona, sky, moon };
for (const [name, job] of Object.entries(jobs)) {
  if (only && !only.includes(name)) continue;
  const at = Date.now();
  job();
  console.log(`  ${name}: ${((Date.now() - at) / 1000).toFixed(1)} s`);
}
