/** Used video memory comes from Windows' GPU Adapter Memory counter (nvidia-smi misreports it on the main PC). */
import { test } from "node:test";
import assert from "node:assert/strict";
import { gpuUsedMiB, isGpuMemColumn, parseGpuCounterOutput } from "../src/hardware.ts";
import { freeVramMiB } from "../src/providers/llamaserver.ts";
import { parseTypeperfRow, typeperfColumns } from "../src/stats.ts";

const MiB = 1024 * 1024;
// Shape of `typeperf "\GPU Adapter Memory(*)\Dedicated Usage" -sc 1` on the main PC (two adapters).
const OUT = [
  "",
  '"(PDH-CSV 4.0)","\\\\PC\\GPU Adapter Memory(luid_0x00000000_0x00011A13_phys_0)\\Dedicated Usage","\\\\PC\\GPU Adapter Memory(luid_0x00000000_0x000133D5_phys_0)\\Dedicated Usage"',
  '"11/22/2026 03:45:01.063","1432084480.000000","0.000000"',
  "Exiting, please wait...",
  "The command completed successfully.",
].join("\r\n");

test("the adapter counter: the busiest adapter's dedicated memory, in MiB", () => {
  assert.equal(parseGpuCounterOutput(OUT), 1366);
  assert.equal(parseGpuCounterOutput("Error: No valid counters."), null);
  assert.equal(gpuUsedMiB([]), null);
  assert.equal(gpuUsedMiB([2 * MiB, 8192 * MiB]), 8192);
  assert.ok(isGpuMemColumn("\\\\PC\\GPU Adapter Memory(luid_0x1_phys_0)\\Dedicated Usage"));
  assert.ok(!isGpuMemColumn("\\\\PC\\GPU Process Memory(pid_1_luid_0x1_phys_0)\\Dedicated Usage"), "per-process counters can't be summed");
});

test("free VRAM = nvidia-smi's total minus the counter; nvidia-smi's own free figure only without the counter", async () => {
  // nvidia-smi says the card is nearly full; Windows says 1.4 GB is in use.
  const smi = async () => "512, 16376\r\n";
  assert.equal(await freeVramMiB({ smi, counters: async () => 1366 }), 15010);
  assert.equal(await freeVramMiB({ smi, counters: async () => null }), 512);
  assert.equal(await freeVramMiB({ smi: async () => null, counters: async () => 1366 }), null, "no total, no NVIDIA card");
  assert.equal(await freeVramMiB({ smi: async () => null, counters: async () => null }), null);
});

test("the stats feed reads the adapter counter from the same typeperf child as the network", () => {
  const cols = typeperfColumns('"(PDH-CSV 4.0)","\\\\PC\\Network Interface(Eth)\\Bytes Received/sec","\\\\PC\\Network Interface(Eth)\\Bytes Sent/sec","\\\\PC\\GPU Adapter Memory(luid_a_phys_0)\\Dedicated Usage","\\\\PC\\GPU Adapter Memory(luid_b_phys_0)\\Dedicated Usage"');
  assert.deepEqual(cols, [null, "rx", "tx", "vram", "vram"]);
  assert.deepEqual(parseTypeperfRow(cols, `"x","100","50","${2048 * MiB}","0"`), { down: 100, up: 50, vramUsedMiB: 2048 });
});

test("on this PC (read-only): the counter can be read quickly when it exists", { skip: process.platform !== "win32" }, async () => {
  const t0 = performance.now();
  const free = await freeVramMiB();
  const ms = performance.now() - t0;
  assert.ok(ms < 4000, `took ${Math.round(ms)} ms`);
  if (free !== null) assert.ok(free >= 0);
});
