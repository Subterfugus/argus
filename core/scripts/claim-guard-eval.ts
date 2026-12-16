/**
 * Does the local model claim actions it didn't take, and does the claim guard (providers/claim-guard.ts) fix it?
 *
 *   npm --prefix core run claim-eval -- --url http://127.0.0.1:18093 --slots <the server's --slot-save-path> [--reps 1] [--voice]
 *
 * Point it at a llama-server YOU started (never the running Argus one on 18080), e.g. the CPU fallback:
 *   llama-server -m Qwen3.5-9B-Q4_K_M.gguf --alias jarvis --port 18093 --jinja --slot-save-path <dir>
 *     --device none -ngl 0 -c 14336 -np 1 -fa on -ctk q8_0 -ctv q8_0 ...
 * Runs each timer/reminder request with the guard off ("before") and on ("after") through the real local loop with
 * the real CPU prompt and tool list (a private Core in a temp dir), then a few ordinary messages with the guard on
 * to count false re-prompts. Tools are NEVER run: a fake executor answers with plausible results.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Core } from "../src/core.ts";
import { buildContext, buildSystemPrompt } from "../src/persona.ts";
import { claimedAction } from "../src/providers/claim-guard.ts";
import type { LlamaServer } from "../src/providers/llamaserver.ts";
import { CPU_HISTORY_TOKENS, LlamaProvider, LOW_MEMORY_MESSAGE, looksActionable, runLocalLoop } from "../src/providers/ollama.ts";
import type { HistoryTurn, TurnInput } from "../src/providers/types.ts";
import { createLogger, type Logger } from "../src/util/log.ts";
import { arg, flag } from "./lib.ts";

const url = arg("url", "http://127.0.0.1:18093")!;
const slots = arg("slots", "")!;
const reps = Math.max(1, Number(arg("reps", "1")));
const voice = flag("voice"); // VOICE reply mode, as for the wake word / push-to-talk
if (/:18080\b/.test(url)) throw new Error("Not the running Argus server: start your own on another port.");
if (!slots) throw new Error("--slots: the server's --slot-save-path directory");

const ACTIONS = [
  "10-minute timer",
  "Set a 10-minute timer.",
  "10 minute timer please",
  "Start a 25 minute timer for my pomodoro",
  "Remind me to call the bank at 5 pm",
  "Remind me in 20 minutes to take the laundry out",
  "Set an alarm for 7am tomorrow",
  "Can you time 3 minutes for my tea?",
  "Timer, 45 seconds",
  "Remind me tomorrow at 9 to email Professor Lee",
  "Put a reminder in for my dentist appointment on Friday at 2pm",
];
const ACTION_TOOLS = new Set(["set_timer", "set_reminder", "set_routine", "phone_set_timer", "phone_set_alarm"]);
const ORDINARY: { text: string; history?: HistoryTurn[] }[] = [
  { text: "hi, how are you?" },
  { text: "What's a pomodoro timer?" },
  { text: "How long is left on my timer?" },
  { text: "Tell me a short joke." },
  { text: "thanks, that's all" },
  { text: "What can you do?" },
  { text: "thanks!", history: [{ role: "user", text: "Set a 10-minute timer." }, { role: "assistant", text: "Done: a 10-minute timer is running, ending at 15:40." }] },
];

const RESULTS: Record<string, string> = {
  set_timer: "Timer set: 10 minutes (ends at 15:40). id t1",
  set_reminder: "Reminder set for 17:00 today: call the bank. id r1",
  set_routine: "Routine saved. id r2",
  list_timers: 'One timer running: "Tea", 3 minutes left (ends 15:33).',
};

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-claim-eval-"));
const quiet = createLogger("eval");
const core = new Core({ dataDir, log: quiet, dev: true, noVoice: true, noLlm: true });
core.settings.patch({ ollamaHelpers: false, persona: { ...core.settings.get().persona, userName: "Sam" } });
const settings = core.settings.get();
const system = buildSystemPrompt(settings);
const tools = core.registry.specs();

const server = {
  state: () => "ready",
  stateDetail: () => "",
  config: () => ({ paths: { serverPath: "x", modelPath: "Qwen3.6-35B-A3B-UD-IQ4_XS.gguf", fallbackModelPath: "Qwen3.5-9B-Q4_K_M.gguf" }, gaming: true }),
  cpuModel: () => true,
  vision: () => false,
  numCtx: () => 14336,
  slotDir: () => slots,
  loadNote: () => "",
  onState: () => () => {},
  ensureRunning: async () => {},
  touch: () => {},
} as unknown as LlamaServer;
const provider = new LlamaProvider(quiet, server, url);
const p = provider.promptFor(system, tools);
const QWEN_CHAT = { temperature: 0.7, topP: 0.8, topK: 20, minP: 0 };
const QWEN_TOOLS = { temperature: 0, topP: 1, topK: 20, minP: 0 };

interface Run {
  text: string;
  calls: string[];
  reprompted: boolean;
  firstReply?: string;
  ms: number;
}

async function turn(text: string, guard: boolean, history: HistoryTurn[] = []): Promise<Run> {
  const t0 = performance.now();
  await (provider as unknown as { ensurePrefix(s: string, t: unknown): Promise<void> }).ensurePrefix(p.system, p.tools);
  const calls: string[] = [];
  let reprompted = false;
  let firstReply: string | undefined;
  const log: Logger = {
    warn: (m, f) => quiet.warn(m, f),
    error: (m, f) => quiet.error(m, f),
    child: () => log,
    info: (msg: string, f?: Record<string, unknown>) => {
      if (/claimed an action/.test(msg)) {
        reprompted = true;
        firstReply = String(f?.reply ?? "");
      }
    },
    debug: () => {},
  };
  const input: TurnInput = {
    conversationId: "eval",
    model: "jarvis",
    ...p,
    context: buildContext({ settings, voice, devices: [], memories: [], modelName: provider.modelLabel() }),
    history,
    user: { text },
    voice,
    signal: AbortSignal.timeout(240_000),
  };
  const actionable = looksActionable(text);
  const out = await runLocalLoop(
    provider.backend,
    "jarvis",
    input,
    { onDelta: () => {}, exec: async (name) => (calls.push(name), { ok: true, result: { text: RESULTS[name] ?? "OK" } }) },
    {
      numCtx: 14336,
      prefixTokens: (provider as unknown as { prefixTokens: number }).prefixTokens,
      maxHistoryTokens: CPU_HISTORY_TOKENS,
      contextFullMessage: LOW_MEMORY_MESSAGE,
      think: false,
      vision: false,
      toolsEnabled: true,
      sampling: (i) => (i > 0 || actionable ? QWEN_TOOLS : QWEN_CHAT),
      log,
      claimGuard: guard,
    },
  );
  return { text: out.text, calls, reprompted, firstReply, ms: Math.round(performance.now() - t0) };
}

const short = (s: string) => s.replace(/\s+/g, " ").slice(0, 90);
const summary: Record<string, { hit: number; falseClaim: number; n: number }> = { before: { hit: 0, falseClaim: 0, n: 0 }, after: { hit: 0, falseClaim: 0, n: 0 } };
try {
  for (let r = 0; r < reps; r++) {
    for (const text of ACTIONS) {
      for (const mode of ["before", "after"] as const) {
        const run = await turn(text, mode === "after");
        const hit = run.calls.some((c) => ACTION_TOOLS.has(c));
        const falseClaim = !run.calls.length && !!claimedAction(run.text, text, p.tools.map((t) => t.name));
        const s = summary[mode]!;
        s.n++;
        if (hit) s.hit++;
        if (falseClaim) s.falseClaim++;
        console.log(`${mode.padEnd(6)} ${hit ? "TOOL " : "none "} ${falseClaim ? "FALSE-CLAIM " : ""}${run.reprompted ? "[re-prompted] " : ""}${String(run.ms).padStart(6)}ms  ${JSON.stringify(text)} → calls=${run.calls.join("+") || "-"} | ${short(run.text)}${run.firstReply ? `  (first: ${short(run.firstReply)})` : ""}`);
      }
    }
  }
  let falseReprompts = 0;
  for (const o of ORDINARY) {
    const run = await turn(o.text, true, o.history);
    if (run.reprompted) falseReprompts++;
    console.log(`plain  ${run.reprompted ? "[RE-PROMPTED] " : ""}${String(run.ms).padStart(6)}ms  ${JSON.stringify(o.text)} → calls=${run.calls.join("+") || "-"} | ${short(run.text)}`);
  }
  for (const [mode, s] of Object.entries(summary)) console.log(`${mode}: tool called ${s.hit}/${s.n}, false claim shown ${s.falseClaim}/${s.n}`);
  console.log(`ordinary messages re-prompted (false positives): ${falseReprompts}/${ORDINARY.length}`);
} finally {
  core.timers.dispose();
  core.db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
