import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { terrain } from "../src/looks/eclipse/terrain.ts";

test("Eclipse grid matches every vertex and triangle of the original terrain", () => {
  const header = readFileSync(new URL("../src/looks/eclipse/baked/land.bin", import.meta.url));
  const cols = header.readUInt32LE(8), rows = header.readUInt32LE(12);
  const width = header.readFloatLE(36), length = header.readFloatLE(32);
  const all = Math.ceil(rows * (1.02 + 144 / length));
  const { spot, index } = terrain({ cols, rows, all, width, length });
  let k = 0;
  for (let j = 0; j < all; j++) for (let i = 0; i < cols; i++) {
    const u = (i / (cols - 1)) * 2 - 1, v = j * cols + i;
    assert.equal(spot[2 * v], Math.fround((u * (0.45 + 0.55 * u * u) * width) / 2));
    assert.equal(spot[2 * v + 1], Math.fround((j / rows) * length));
    if (i < cols - 1 && j < all - 1) for (const original of [v, v + cols, v + 1, v + 1, v + cols, v + cols + 1])
      assert.equal(index[k++], original);
  }
  assert.equal(index.length, k);
});
