/**
 * Provider smoke test: spawns a throwaway core (temp data dir) and runs tiny, quota-friendly turns.
 *
 *   npm run smoke                       # local + claude + codex + t3
 *   npm run smoke -- --only local,t3    # subset
 *   npm run smoke -- --claude-model claude-haiku-5-5 --codex-model gpt-6-luna
 *
 * local : tool call (CPU), warm follow-up (prefix cache) → TTFT + tok/s
 * claude: one tiny prompt on Haiku through the Agent SDK + in-process MCP tool (list_timers)
 * codex : one tiny prompt at low reasoning effort through `codex exec` + the HTTP MCP bridge
 * t3    : read-only (t3.threads RPC + a t3_list_threads tool turn). Never starts/sends threads.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { arg, chatTurn, CoreClient, readToken, spawnCore, type TurnResult } from "./lib.ts";

const only = new Set((arg("only") ?? "local,claude,codex,t3").split(",").map((s) => s.trim()));
const claudeModel = arg("claude-model", "claude-haiku-5-5")!;
const codexModel = arg("codex-model", "gpt-6-luna")!;
process.env.JARVIS_CODEX_EFFORT ??= "low";
process.env.JARVIS_CLAUDE_EFFORT ??= "low";

const dataDir = arg("data-dir") ?? fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-smoke-"));
console.log(`data dir: ${dataDir}`);
const core = await spawnCore(dataDir, ["--no-voice", ...(only.has("local") || only.has("t3") ? [] : ["--no-llm"])]);
const c = await CoreClient.connect(core.port, readToken(dataDir), "provider-smoke");
const logFile = path.join(dataDir, "logs", "core.log");
const results: { name: string; ok: boolean; detail: string }[] = [];

function lastTurnStats(): { ttftMs?: number; tokPerSec?: number } {
  try {
    const lines = fs.readFileSync(logFile, "utf8").trim().split("\n").reverse();
    for (const l of lines) {
      const j = JSON.parse(l);
      if (j.msg === "turn done") return { ttftMs: j.ttftMs, tokPerSec: j.tokPerSec };
    }
  } catch {}
  return {};
}

function report(name: string, r: TurnResult, expectTool?: string) {
  const s = lastTurnStats();
  const toolOk = !expectTool || r.tools.some((t) => t.name === expectTool && t.status === "done");
  const ok = !r.error && !!r.text && toolOk;
  const detail = [
    `ttft ${Math.round(r.ttftMs ?? -1)} ms (client) / ${s.ttftMs ?? "?"} ms (provider)`,
    s.tokPerSec ? `${s.tokPerSec} tok/s` : "",
    `total ${(r.totalMs / 1000).toFixed(1)} s`,
    `tools [${r.tools.map((t) => `${t.name}:${t.status}`).join(", ")}]`,
    r.error ? `ERROR ${r.error}` : "",
  ]
    .filter(Boolean)
    .join(", ");
  results.push({ name, ok, detail });
  console.log(`\n[${ok ? "PASS" : "FAIL"}] ${name}: ${detail}\n  → ${(r.text ?? "").replace(/\s+/g, " ").slice(0, 220)}`);
}

async function waitLlm(timeoutMs = 180_000) {
  const t0 = Date.now();
  let last = "";
  while (Date.now() - t0 < timeoutMs) {
    const st = await c.rpc("setup.status");
    if (st.llm !== last) console.log(`llm: ${st.llm}${st.llmDetail ? ` (${st.llmDetail})` : ""}`);
    last = st.llm;
    if (st.llm === "ready") return (Date.now() - t0) / 1000;
    if (st.llm === "error" || st.llm === "missing") throw new Error(`llm ${st.llm}: ${st.llmDetail}`);
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error("llm not ready in time");
}

async function step(name: string, fn: () => Promise<void>) {
  try {
    await fn();
  } catch (e) {
    results.push({ name, ok: false, detail: String((e as Error).message ?? e) });
    console.log(`\n[FAIL] ${name}: ${(e as Error).message}`);
  }
}

try {
  const providers = await c.rpc("providers.list");
  for (const p of providers) console.log(`provider ${p.id}: ${p.available ? "available" : "unavailable"}${p.detail ? ` — ${p.detail}` : ""} (${p.models.length} models)`);

  if (only.has("local") || only.has("t3")) {
    await step("local: ready", async () => {
      const s = await waitLlm();
      results.push({ name: "local: ready", ok: true, detail: `${s.toFixed(1)} s after core ready` });
    });
    // Let the background prefix warm finish so the numbers reflect steady state.
    await new Promise((r) => setTimeout(r, 4000));
  }

  if (only.has("local")) {
    let conv: string | undefined;
    await step("local: tool call (CPU)", async () => {
      const r = await chatTurn(c, "What's my CPU usage right now?", { provider: "local" });
      conv = r.conversationId;
      report("local: tool call (CPU)", r, "system_status");
    });
    await step("local: warm follow-up", async () => {
      const r = await chatTurn(c, "Thanks. In two sentences, what is a neutron star?", { provider: "local", conversationId: conv });
      report("local: warm follow-up (same conversation)", r);
    });
    await step("local: new conversation (cached system prefix)", async () => {
      const r = await chatTurn(c, "Tell me a one-line joke about butlers.", { provider: "local" });
      report("local: new conversation (cached system prefix)", r);
    });
  }

  if (only.has("t3")) {
    await step("t3: threads (RPC, read-only)", async () => {
      const t0 = performance.now();
      const threads = await c.rpc<any[]>("t3.threads", {});
      const ms = Math.round(performance.now() - t0);
      results.push({ name: "t3: threads (RPC, read-only)", ok: Array.isArray(threads), detail: `${threads.length} threads in ${ms} ms; e.g. ${threads.slice(0, 2).map((t) => `"${t.title}" (${t.status})`).join(", ")}` });
      console.log(`\n[PASS] t3.threads: ${threads.length} threads in ${ms} ms`);
    });
    await step("t3: list threads (local model tool)", async () => {
      const r = await chatTurn(c, "Which T3 Code threads exist in the jarvis project? Just list a few titles.", { provider: "local", autoConfirm: false });
      report("t3: list threads (local model tool)", r, "t3_list_threads");
    });
  }

  if (only.has("claude")) {
    await step(`claude (${claudeModel})`, async () => {
      const r = await chatTurn(c, "Do I have any timers running? Check, then answer in one short sentence.", { provider: "claude", model: claudeModel, autoConfirm: false, timeoutMs: 180_000 });
      report(`claude (${claudeModel}) + MCP tool`, r, "list_timers");
    });
  }

  if (only.has("codex")) {
    await step(`codex (${codexModel}, low)`, async () => {
      const r = await chatTurn(c, "Do I have any timers running? Check, then answer in one short sentence.", { provider: "codex", model: codexModel, autoConfirm: false, timeoutMs: 240_000 });
      report(`codex (${codexModel}, effort low) + HTTP MCP tool`, r, "list_timers");
    });
  }
} finally {
  c.close();
  await core.stop();
}

console.log("\n──── summary ────");
for (const r of results) console.log(`${r.ok ? "PASS" : "FAIL"}  ${r.name}: ${r.detail}`);
if (!arg("data-dir")) fs.rmSync(dataDir, { recursive: true, force: true });
process.exitCode = results.every((r) => r.ok) ? 0 : 1;
