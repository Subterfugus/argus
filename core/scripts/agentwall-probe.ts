/**
 * Runs the agent wall service against this PC's real transcripts, without the rest of Argus, and prints what it
 * would show: per tile its source, state, how many hunks/commands, and timings. Titles are printed only with
 * --titles (they are the user's thread names). Measures CPU and memory while it runs.
 *   node --experimental-transform-types --no-warnings scripts/agentwall-probe.ts [--seconds 60] [--titles]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { AgentWallUpdate } from "@jarvis/protocol";
import { defaultRoots } from "../src/agentwall/discover.ts";
import { AgentWall } from "../src/agentwall/wall.ts";
import { createLogger } from "../src/util/log.ts";

const args = process.argv.slice(2);
const seconds = Number(args[args.indexOf("--seconds") + 1] || 0) || 20;
const titles = args.includes("--titles");
/** --latency: also watch a throwaway transcript (synthetic, in the temp folder) and time edit → update. */
const latency = args.includes("--latency");
let updates = 0;
let bytes = 0;
let lastUpdate: { order: string[]; more: number } | null = null;
let onUpdate: ((u: AgentWallUpdate) => void) | null = null;
const probeProjects = latency ? fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-wall-probe-")) : null;
const probeFile = probeProjects ? path.join(probeProjects, "C--probe", "probe-session.jsonl") : null;
const PROBE_TITLE = "Latency probe (synthetic)";
if (probeFile) {
  fs.mkdirSync(path.dirname(probeFile), { recursive: true });
  const now = new Date().toISOString();
  fs.writeFileSync(probeFile, JSON.stringify({ type: "user", cwd: "C:\\probe", sessionId: "probe-session", timestamp: now, message: { role: "user", content: PROBE_TITLE } }) + "\n");
}
const wall = new AgentWall({
  log: createLogger("probe"),
  alive: () => true,
  ...(probeProjects ? { roots: () => { const r = defaultRoots(); return { ...r, claude: [...r.claude, { projects: probeProjects }] }; } } : {}),
  send: (_ids, u) => {
    updates++;
    bytes += JSON.stringify(u).length;
    lastUpdate = u;
    onUpdate?.(u);
  },
});
const mem0 = process.memoryUsage();
const cpu0 = process.cpuUsage();
const t0 = performance.now();
const full = await wall.watch("probe", true);
const openMs = performance.now() - t0;
const show = (agents: NonNullable<typeof full>["agents"]) =>
  agents.map((a) => ({
    source: a.source,
    state: a.state,
    ...(titles ? { title: a.title, parent: a.parentTitle, project: a.project } : { titleLen: a.title.length, hasParent: !!a.parentTitle, project: !!a.project }),
    model: a.model,
    account: a.account,
    signIn: a.signIn,
    family: a.family?.slice(0, 4),
    hunks: a.hunks.length,
    cmds: a.commands.length,
    edits: a.edits,
    checkout: a.checkout,
    activity: !!a.activity,
  }));
console.log(JSON.stringify({ openMs: Math.round(openMs), tracked: wall.trackedCount, tiles: full?.order.length, more: full?.more, bytes: JSON.stringify(full).length }));
console.table(show(full?.agents ?? []));
const cpuOpen = process.cpuUsage(cpu0);
const cpu1 = process.cpuUsage();
const t1 = performance.now();
await new Promise((r) => setTimeout(r, seconds * 1000));
const cpu = process.cpuUsage(cpu1);
const wallMs = performance.now() - t1;
const mem1 = process.memoryUsage();
console.log(
  JSON.stringify({
    seconds,
    openCpuMs: Math.round((cpuOpen.user + cpuOpen.system) / 1000),
    steadyCpuPct: +(((cpu.user + cpu.system) / 1000 / wallMs) * 100).toFixed(2),
    updates,
    updateBytes: bytes,
    rssMB: +(mem1.rss / 1e6).toFixed(1),
    heapUsedDeltaMB: +((mem1.heapUsed - mem0.heapUsed) / 1e6).toFixed(1),
    tracked: wall.trackedCount,
    tiles: (lastUpdate as { order: string[] } | null)?.order.length ?? full?.order.length,
  }),
);
if (probeFile) {
  // Ten synthetic edits, 1.5 s apart; each is timed from the append to the update that carries it.
  const times: number[] = [];
  for (let i = 0; i < 10; i++) {
    const id = `probe-${i}`;
    const t = new Date().toISOString();
    const base = { cwd: "C:\\probe", sessionId: "probe-session", timestamp: t };
    const use = { ...base, type: "assistant", message: { model: "claude-haiku-5-5", role: "assistant", content: [{ type: "tool_use", id, name: "Edit", input: { file_path: "C:\\probe\\a.ts" } }], stop_reason: "tool_use" } };
    const result = {
      ...base,
      type: "user",
      message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "ok" }] },
      toolUseResult: { filePath: "C:\\probe\\a.ts", structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [`-const n = ${i};`, `+const n = ${i + 1};`] }] },
    };
    const marker = `const n = ${i + 1};`;
    const got = new Promise<number>((resolve) => {
      onUpdate = (u) => {
        if (u.agents.some((a) => a.hunks.some((h) => h.lines.some((l) => l.includes(marker))))) resolve(performance.now());
      };
    });
    const t0 = performance.now();
    fs.appendFileSync(probeFile, JSON.stringify(use) + "\n" + JSON.stringify(result) + "\n");
    const t1 = await Promise.race([got, new Promise<number>((r) => setTimeout(() => r(NaN), 10_000))]);
    times.push(t1 - t0);
    await new Promise((r) => setTimeout(r, 1500));
  }
  onUpdate = null;
  const ok = times.filter((x) => !Number.isNaN(x)).sort((a, b) => a - b);
  console.log(JSON.stringify({ latencyMs: { n: ok.length, missed: times.length - ok.length, min: Math.round(ok[0] ?? NaN), median: Math.round(ok[Math.floor(ok.length / 2)] ?? NaN), max: Math.round(ok.at(-1) ?? NaN) } }));
}
await wall.watch("probe", false);
if (probeProjects) fs.rmSync(probeProjects, { recursive: true, force: true });
console.log("after close: tracked", wall.trackedCount, "watching", wall.watching);
