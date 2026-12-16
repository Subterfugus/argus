/**
 * Run the SAFE PC/web tools for real and print output + cold/warm latency.
 *   node --experimental-strip-types --no-warnings scripts/tools-try.ts            # tools
 *   node --experimental-strip-types --no-warnings scripts/tools-try.ts --stats 60 # stats sampler CPU cost over 60 s
 *   add --only=name1,name2 to run a subset.
 *
 * Never launches apps, changes volume, types, focuses windows, locks/sleeps, or writes outside a temp folder.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Settings } from "@jarvis/protocol";
import type { ToolContext, ToolDef, ToolResult } from "../src/tools/types.ts";
import type { Logger } from "../src/util/log.ts";
import { pcTools, warmPcTools } from "../src/tools/pc.ts";
import { webTools } from "../src/tools/web.ts";
import { appIndex, resolveApp } from "../src/tools/pc/apps.ts";
import { psw } from "../src/util/psworker.ts";
import { StatsSampler } from "../src/stats.ts";
import { powershell } from "../src/util/proc.ts";

const quiet: Logger = {
  debug() {},
  info() {},
  warn: (m, d) => console.error("  [warn]", m, d ? JSON.stringify(d) : ""),
  error: (m, d) => console.error("  [error]", m, d ? JSON.stringify(d) : ""),
  child: () => quiet,
};

const dataDir = path.join(os.tmpdir(), "jarvis-tools-try");
const tmp = path.join(dataDir, "scratch");
fs.mkdirSync(tmp, { recursive: true });

const settings = { units: "metric", location: { name: "New York", lat: 40.7128, lon: -74.006 } } as unknown as Settings;
const ctx = (): ToolContext => ({
  conversationId: "try",
  callId: "c" + Math.random().toString(36).slice(2),
  signal: new AbortController().signal,
  log: quiet,
  dataDir,
  settings: () => settings,
  voice: false,
  services: {},
});

const all = new Map<string, ToolDef>([...pcTools, ...webTools].map((t) => [t.name, t]));
const only = process.argv.find((a) => a.startsWith("--only="))?.slice(7).split(",");

const show = (r: string | ToolResult): string => {
  if (typeof r === "string") return r;
  const imgs = (r.images ?? []).map((i) => `[image ${i.mime}, ${Math.round((i.base64.length * 3) / 4 / 1024)} KB]`).join(" ");
  return `${r.text} ${imgs}`;
};

async function call(name: string, args: Record<string, unknown>, label = "") {
  const t = all.get(name);
  if (!t) throw new Error(`no tool ${name}`);
  const t0 = performance.now();
  try {
    const r = await t.run(args, ctx());
    return { ms: performance.now() - t0, out: show(r) };
  } catch (e) {
    return { ms: performance.now() - t0, out: `ERROR (${(e as Error).name}): ${(e as Error).message}` };
  }
}

async function tryTool(name: string, args: Record<string, unknown>, runs = 2, printFull = true) {
  if (only && !only.includes(name)) return;
  const res = [];
  for (let i = 0; i < runs; i++) res.push(await call(name, args));
  const lat = res.map((r, i) => `${i === 0 ? "cold" : "warm"} ${r.ms.toFixed(0)} ms`).join(", ");
  console.log(`\n━━ ${name} ${JSON.stringify(args)}  →  ${lat}`);
  const out = res[res.length - 1].out;
  console.log(printFull ? out : out.slice(0, 900) + (out.length > 900 ? `\n… (${out.length} chars)` : ""));
}

async function statsCost(seconds: number) {
  const s = new StatsSampler(quiet);
  const cpu0 = process.cpuUsage();
  const t0 = Date.now();
  s.start();
  await new Promise((r) => setTimeout(r, 3000));
  const pids = s.childPids();
  console.log("feeder pids:", pids, "first sample:", JSON.stringify(s.latest()));
  // Child CPU is read at the end (cumulative since spawn).
  const samples: string[] = [];
  const iv = setInterval(() => samples.push(JSON.stringify(s.latest())), 2000);
  await new Promise((r) => setTimeout(r, seconds * 1000 - 3000));
  clearInterval(iv);
  const r = await powershell(`(Get-Process -Id ${pids.join(",") || "0"} -ErrorAction SilentlyContinue | ForEach-Object { '{0}={1}' -f $_.ProcessName, $_.CPU }) -join ' '`);
  const node = process.cpuUsage(cpu0);
  const wall = (Date.now() - t0) / 1000;
  s.stop();
  const nodeSec = (node.user + node.system) / 1e6;
  const kids = r.stdout
    .trim()
    .split(" ")
    .filter(Boolean)
    .map((kv) => kv.split("="));
  const kidSec = kids.reduce((a, [, v]) => a + Number(v || 0), 0);
  const ncpu = os.cpus().length;
  console.log("last samples:", samples.slice(-3).join("\n              "));
  console.log(`wall ${wall.toFixed(1)} s | node ${nodeSec.toFixed(3)} s CPU | children ${kids.map(([k, v]) => `${k} ${Number(v).toFixed(3)} s`).join(", ")}`);
  const total = nodeSec + kidSec;
  console.log(
    `→ ${((100 * total) / wall).toFixed(2)}% of one core, ${((100 * total) / wall / ncpu).toFixed(3)}% of the whole ${ncpu}-thread CPU (node part includes this script's own overhead)`,
  );
}

async function main() {
  const statsIdx = process.argv.indexOf("--stats");
  if (statsIdx >= 0) {
    await statsCost(Number(process.argv[statsIdx + 1] ?? 60));
    return;
  }
  await warmPcTools(dataDir, quiet);

  // App index: build + resolve only (no launching)
  if (!only || only.includes("open_app")) {
    appIndex.configure(dataDir, quiet);
    const t0 = performance.now();
    const idx = await appIndex.rebuild();
    const build = performance.now() - t0;
    const t1 = performance.now();
    const cached = await appIndex.get();
    console.log(`\n━━ open_app index: ${idx.apps.length} apps, build ${build.toFixed(0)} ms, cached get ${(performance.now() - t1).toFixed(1)} ms`);
    for (const q of ["chrome", "vscode", "spotify", "settings", "notepad", "discord", "steam", "terminal", "calculator", "visual studio", "photoshop", "obs", "zzqqx"]) {
      const t2 = performance.now();
      const r = resolveApp(q, cached.apps);
      const ms = (performance.now() - t2).toFixed(2);
      const desc = r.kind === "launch" ? `launch ${r.app.name} (${r.app.kind}: ${r.app.target})` : `${r.kind}: ${r.options.map((o) => o.name).join(", ")}`;
      console.log(`  ${q.padEnd(14)} → ${desc}  [${ms} ms]`);
    }
  }

  // PC (safe reads)
  await tryTool("system_status", {});
  await tryTool("list_windows", {}, 2, false);
  await tryTool("clipboard_read", {}, 2, false);
  await tryTool("set_volume", { action: "get" });
  await tryTool("find_files", { query: "package.json", limit: 5 });
  await tryTool("find_files", { query: "readme", folder: path.resolve("."), limit: 5 });
  await tryTool("find_files", { query: "zzqq_nonexistent_name" }, 1);
  await tryTool("read_file", { path: path.resolve("package.json"), start_line: 1, end_line: 8 });
  await tryTool("read_file", { path: "C:\\Windows\\System32\\notepad.exe" }, 1);
  await tryTool("read_file", { path: path.resolve("src") }, 1, false);
  if (!only || only.includes("write_file")) {
    const f = path.join(tmp, `try-${Date.now()}.txt`);
    for (const [args, label] of [
      [{ path: f, content: "line 1\nline 2\n" }, "create"],
      [{ path: f, content: "again" }, "create-existing (expect error)"],
      [{ path: f, content: "line 3\n", mode: "append" }, "append"],
    ] as const) {
      const r = await call("write_file", args);
      console.log(`\n━━ write_file ${label} → ${r.ms.toFixed(0)} ms\n${r.out}`);
    }
    console.log("confirm():", JSON.stringify(all.get("write_file")!.confirm!({ path: f, content: "a\nb" })));
    console.log("read back:", JSON.stringify(fs.readFileSync(f, "utf8")));
    fs.rmSync(f, { force: true });
  }
  await tryTool("run_powershell", { command: "Get-Date -Format 'yyyy-MM-dd'" }, 1);
  await tryTool("screenshot", {}, 2);
  await tryTool("screenshot", { scope: "all" }, 1);

  // Web
  await tryTool("web_search", { query: "node.js 24 release date", max_results: 3 }, 2);
  await tryTool("fetch_page", { url: "https://en.wikipedia.org/wiki/Jarvis", max_chars: 1200 }, 2);
  await tryTool("fetch_page", { url: "https://nodejs.org/en/blog", max_chars: 800 }, 1);
  await tryTool("weather", {}, 2);
  await tryTool("weather", { location: "Paris, France" }, 1);
  await tryTool("weather", { location: "Austin TX" }, 1);
  await tryTool("weather", { location: "Qwxzzzville" }, 1);
  await tryTool("news", { count: 5 }, 2);
  await tryTool("news", { topic: "technology", count: 3 }, 1);
  await tryTool("news", { query: "NVIDIA", count: 3 }, 1);
}

try {
  await main();
} finally {
  psw.dispose();
}
