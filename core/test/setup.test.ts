import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import { createHash, randomBytes } from "node:crypto";
import { downloadRanged, LlmInstaller, sha256File } from "../src/llm-install.ts";
import { createLogger } from "../src/util/log.ts";
import type { Machine } from "../src/hardware.ts";
import { tempDir } from "./tmp-dirs.ts";

const log = createLogger("test");

/** A range-capable server for `data`; `failAfter` cuts the connection mid-way for the first N requests. */
function serve(data: Buffer, opts: { failFirst?: number } = {}) {
  let fails = opts.failFirst ?? 0;
  let requests = 0;
  const server = http.createServer((req, res) => {
    requests++;
    const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range ?? "");
    if (!m) {
      res.writeHead(200, { "content-length": data.length });
      return res.end(data);
    }
    const start = Number(m[1]);
    const end = Math.min(Number(m[2]), data.length - 1);
    res.writeHead(206, { "content-range": `bytes ${start}-${end}/${data.length}`, "content-length": end - start + 1 });
    if (fails > 0) {
      fails--;
      res.write(data.subarray(start, start + 1000));
      return setTimeout(() => res.destroy(), 5);
    }
    res.end(data.subarray(start, end + 1));
  });
  return new Promise<{ url: string; close: () => void; requests: () => number }>((resolve) =>
    server.listen(0, "127.0.0.1", () => {
      const port = (server.address() as { port: number }).port;
      resolve({ url: `http://127.0.0.1:${port}/f`, close: () => server.close(), requests: () => requests });
    }),
  );
}

test("ranged download: parallel chunks, retries a dropped connection, resumes, verifies", async () => {
  const data = randomBytes(70 * 1024 * 1024 + 123); // 3 chunks of 32 MiB
  const want = createHash("sha256").update(data).digest("hex");
  const dir = tempDir("jarvis-dl-");
  const part = path.join(dir, "x.bin.part");
  const s = await serve(data, { failFirst: 2 });
  try {
    // Pretend a previous run finished chunk 0 only.
    fs.writeFileSync(part, Buffer.alloc(data.length));
    const fd = fs.openSync(part, "r+");
    fs.writeSync(fd, data, 0, 32 * 1024 * 1024, 0);
    fs.closeSync(fd);
    fs.writeFileSync(part + ".json", JSON.stringify({ size: data.length, chunks: [0] }));

    let last = 0;
    await downloadRanged(s.url, part, data.length, (d) => (last = d), new AbortController().signal, log);
    assert.equal(last, data.length);
    assert.equal(await sha256File(part, () => {}, new AbortController().signal), want);
    // chunk 0 was not fetched again: 2 chunks + 2 failed attempts
    assert.equal(s.requests(), 4);
  } finally {
    s.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("hardware recommendation: big NVIDIA → large, mid laptop GPU → small, no GPU → cloud", () => {
  const inst = new LlmInstaller(log);
  const base: Machine = { gpu: null, ramMiB: 32_000, cpu: "x", threads: 16, freeDiskMiB: 500_000 };
  const desktop = inst.hardwareInfo({ ...base, gpu: { name: "NVIDIA GeForce RTX 4070 Ti SUPER", vendor: "nvidia", vramMiB: 16_376 } });
  assert.equal(desktop.recommended, "large");
  const laptop = inst.hardwareInfo({ ...base, ramMiB: 16_000, gpu: { name: "NVIDIA GeForce RTX 4060 Laptop GPU", vendor: "nvidia", vramMiB: 8_188 } });
  assert.equal(laptop.recommended, "small");
  assert.equal(laptop.tiers.find((t) => t.id === "large")!.fits, false);
  const ultrabook = inst.hardwareInfo({ ...base, ramMiB: 16_000, gpu: { name: "Intel(R) Iris(R) Xe Graphics", vendor: "intel", vramMiB: 128 } });
  assert.equal(ultrabook.recommended, null);
  assert.equal(ultrabook.tiers.find((t) => t.id === "small")!.fits, true); // allowed, just slow
  const fullDisk = inst.hardwareInfo({ ...desktop, ...base, freeDiskMiB: 3_000, gpu: desktop.gpu });
  const large = fullDisk.tiers.find((t) => t.id === "large")!;
  assert.ok(large.installed || !large.fits);
});
