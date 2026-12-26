import assert from "node:assert/strict";
import { test } from "node:test";

test("the Latin-1 pass handles deeply nested minified bundles and preserves regex escapes", async () => {
  const script = "../scripts/latin1.mjs";
  const { toLatin1 } = await import(script);
  const chain = " && x".repeat(14000);
  const input = "// →\nconst ok = /→/u.test(x)" + chain + "; // ✓";
  assert.deepEqual(toLatin1(input), {
    text: "// ?\nconst ok = /\\u2192/u.test(x)" + chain + "; // ?",
    comments: 2, regex: 1, left: [],
  });
});
