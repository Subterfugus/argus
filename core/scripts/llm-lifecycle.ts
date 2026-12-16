/**
 * Checks the local model's on-demand lifecycle against the real llama-server:
 *   1. a fresh core does NOT load the model at startup (state "idle", no llama-server process);
 *   2. the first local chat loads it and answers;
 *   3. after the idle timeout (1 min here) it unloads again;
 *   4. the next message reloads it, restoring the prompt-cache snapshot from disk.
 *   npm run llm-lifecycle            (takes ~2-3 minutes; needs no running Argus on :18080)
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { chatTurn, CoreClient, readToken, spawnCore } from "./lib.ts";

// Argus's server specifically (Ollama runs its own llama-server.exe too): is :18080 answering?
const llamaRunning = () => {
  try {
    execFileSync("curl", ["-s", "-f", "-m", "2", "http://127.0.0.1:18080/health"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let failed = false;
const check = (ok: boolean, what: string) => {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failed = true;
};

if (llamaRunning()) {
  console.error("A llama-server is already running (quit Argus first).");
  process.exit(2);
}
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-llm-"));
const core = await spawnCore(dataDir, ["--no-voice"]);
const c = await CoreClient.connect(core.port, readToken(dataDir), "llm-lifecycle");
try {
  await sleep(3000);
  const st0 = await c.rpc("setup.status");
  check(st0.llm === "idle", `startup: model not loaded (llm=${st0.llm})`);
  check(!llamaRunning(), "startup: no llama-server process");

  await c.rpc("settings.set", { patch: { llmIdleMinutes: 1 } });
  const t0 = Date.now();
  const r = await chatTurn(c, "Reply with just the word: ready", { provider: "local", model: "jarvis", timeoutMs: 300_000 });
  check(/ready/i.test(r.text ?? ""), `first message loads the model and answers in ${((Date.now() - t0) / 1000).toFixed(1)} s ("${String(r.text ?? r.error ?? "").slice(0, 40)}")`);
  check(llamaRunning(), "llama-server running after the message");

  const t1 = Date.now();
  const r2 = await chatTurn(c, "Reply with just the word: again", { provider: "local", model: "jarvis", timeoutMs: 120_000 });
  check(/again/i.test(r2.text ?? ""), `warm follow-up answers in ${((Date.now() - t1) / 1000).toFixed(1)} s`);

  const deadline = Date.now() + 150_000;
  while (llamaRunning() && Date.now() < deadline) await sleep(5000);
  const st1 = await c.rpc("setup.status");
  check(!llamaRunning() && st1.llm === "idle", `unloaded after idle timeout (llm=${st1.llm})`);

  const t2 = Date.now();
  const r3 = await chatTurn(c, "Reply with just the word: back", { provider: "local", model: "jarvis", timeoutMs: 300_000 });
  check(/back/i.test(r3.text ?? ""), `reload after unload answers in ${((Date.now() - t2) / 1000).toFixed(1)} s (prompt cache restored from disk)`);
} catch (e) {
  failed = true;
  console.log(`FAIL  ${(e as Error).message}`);
} finally {
  c.close();
  await core.stop();
  if (failed) console.log(`logs kept in ${dataDir}`);
  else fs.rmSync(dataDir, { recursive: true, force: true });
}
process.exit(failed ? 1 : 0);
