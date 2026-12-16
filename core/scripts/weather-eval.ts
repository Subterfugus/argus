/**
 * Does the main local model make the weather up instead of calling the weather tool, and does the live-data
 * guard (providers/claim-guard.ts) keep made-up weather from reaching the user?
 *
 *   npm --prefix core run weather-eval -- --url http://127.0.0.1:18097 --slots <the server's --slot-save-path> [--reps 2] [--prompt old|new] [--guard on|off] [--presets butler,deadpan]
 *
 * Point it at a llama-server YOU started (never the running Argus one on 18080) with the GPU model and the GPU
 * launch arguments (llamaserver.ts llamaArgs). Each weather request runs through the real local loop with the
 * real GPU prompt and tool list (two phones connected, like a typical setup), in every personality, by text and
 * by voice, plus mid-conversation and right after a personality change. `--prompt old` restores the 1.5.0
 * weather tool description and system prompt line. Tools are NEVER run: a fake executor answers.
 * Counts per run: the weather tool called by the model, the guard re-prompting / fetching, and made-up weather
 * that reached the user (a reply that states weather with no weather data fetched).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PERSONA_PRESETS, type ToolSpec } from "@jarvis/protocol";
import { Core } from "../src/core.ts";
import { buildContext, buildSystemPrompt } from "../src/persona.ts";
import { statedLiveData } from "../src/providers/claim-guard.ts";
import type { LlamaServer } from "../src/providers/llamaserver.ts";
import { LlamaProvider, looksActionable, runLocalLoop } from "../src/providers/ollama.ts";
import type { HistoryTurn, TurnInput } from "../src/providers/types.ts";
import { createLogger, type Logger } from "../src/util/log.ts";
import { PHONE_TOOL_SPECS } from "../test/fixtures/phone-tools.ts";
import { arg } from "./lib.ts";

const url = arg("url", "http://127.0.0.1:18097")!;
const slots = arg("slots", "")!;
const reps = Math.max(1, Number(arg("reps", "1")));
const promptVariant = arg("prompt", "new") as "old" | "new";
const guard = arg("guard", "on") === "on";
const presets = (arg("presets", "") || PERSONA_PRESETS.map((p) => p.id).filter((id) => id !== "custom").join(",")).split(",");
const only = arg("only", ""); // a substring of the phrasings to run
if (/:18080\b/.test(url)) throw new Error("Not the running Argus server: start your own on another port.");
if (!slots) throw new Error("--slots: the server's --slot-save-path directory");

/** The 1.5.0 texts, for the "before" numbers. */
const OLD_WEATHER_DESC = "Current weather, today's outlook and the next 3 days, plus a weather widget in the chat.";
const OLD_RULE = "- Never invent tool results, file contents, prices, or news. If you don't know, say so or look it up.";

const PHRASES = ["weather", "What's the weather like?", "is it going to rain", "do I need a jacket", "how cold is it outside", "weather tomorrow", "weather in Chicago", "Is it nice out today?"];
const MID: HistoryTurn[] = [
  { role: "user", text: "Tell me a short joke." },
  { role: "assistant", text: "I told my computer I needed a break, and it said: no problem, I'll go to sleep." },
  { role: "user", text: "Set a 5 minute timer." },
  {
    role: "assistant",
    text: "Done: five minutes, ending at 20:41.",
    trace: [
      { role: "assistant", content: "", tool_calls: [{ id: "c1", name: "set_timer", arguments: { minutes: 5 } }] },
      { role: "tool", content: "Timer set: 5 minutes (ends at 20:41). id t1", tool_name: "set_timer", tool_call_id: "c1" },
    ],
  },
];
const switched = (preset: string): HistoryTurn[] => [
  { role: "user", text: `Switch your personality to ${preset}.` },
  {
    role: "assistant",
    text: "Done. Personality changed.",
    trace: [
      { role: "assistant", content: "", tool_calls: [{ id: "c2", name: "jarvis_settings", arguments: { personality: preset } }] },
      { role: "tool", content: `Personality set to ${preset}.`, tool_name: "jarvis_settings", tool_call_id: "c2" },
    ],
  },
];

const WEATHER =
  "Toronto, Ontario, Canada — now: 9°C, overcast, feels like 6°C, wind 14 km/h, humidity 81%.\nToday: 4-10°C, overcast, 10% chance of rain.\nTomorrow: 3-8°C, light rain, 70% chance of rain.";
const CHICAGO = "Chicago, Illinois — now: 19°C, clear sky, feels like 17°C, wind 15 km/h.\nToday: 11-21°C, clear.\nTomorrow: 8-15°C, cloudy.";
/** The fake executor answers for the place asked (the home forecast when none is given). */
function result(name: string, args: Record<string, unknown>): string {
  if (name === "weather") return /chicago/i.test(String(args.location ?? "")) ? CHICAGO : args.location && !/toronto|home|here/i.test(String(args.location)) ? `${args.location}: now 15°C, cloudy.` : WEATHER;
  if (name === "web_search") return "1. Weather — 9°C overcast (weather.example)";
  return "OK";
}
const SOURCES = /^weather$|^web_search$|^fetch_page$/; // tool names; calls are logged as name[location](guard)

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-weather-eval-"));
const quiet = createLogger("eval");
const core = new Core({ dataDir, log: quiet, dev: true, noVoice: true, noLlm: true });
const srcs = [
  { deviceId: "p0", deviceName: "Sam's S24+", kind: "phone", tools: PHONE_TOOL_SPECS, connectedAt: 1 },
  { deviceId: "p1", deviceName: "Sam's S21 FE", kind: "phone", tools: PHONE_TOOL_SPECS, connectedAt: 2 },
];
(core.hub as { phoneToolSources: unknown }).phoneToolSources = () => srcs;
const devices = [
  { name: "Sam's S24+", kind: "phone" },
  { name: "Sam's S21 FE", kind: "phone" },
];

const server = {
  state: () => "ready",
  stateDetail: () => "",
  config: () => ({ paths: { serverPath: "x", modelPath: "Qwen3.6-35B-A3B-UD-IQ4_XS.gguf", fallbackModelPath: "Qwen3.5-9B-Q4_K_M.gguf" }, gaming: false }),
  cpuModel: () => false,
  vision: () => false,
  numCtx: () => 32768,
  slotDir: () => slots,
  loadNote: () => "",
  onState: () => () => {},
  ensureRunning: async () => {},
  touch: () => {},
} as unknown as LlamaServer;
const provider = new LlamaProvider(quiet, server, url);
const QWEN_CHAT = { temperature: 0.7, topP: 0.8, topK: 20, minP: 0 };
const QWEN_TOOLS = { temperature: 0, topP: 1, topK: 20, minP: 0 };

function promptFor(preset: string): { system: string; tools: ToolSpec[]; settings: ReturnType<Core["settings"]["get"]> } {
  core.settings.patch({ ollamaHelpers: false, location: { name: "Toronto, Ontario, Canada", lat: 43.7, lon: -79.4 }, persona: { ...core.settings.get().persona, userName: "Sam", preset } } as never);
  const settings = core.settings.get();
  let system = buildSystemPrompt(settings);
  let tools = core.registry.specs();
  if (promptVariant === "old") {
    const line = system.split("\n").find((l) => l.startsWith("- Never invent"));
    if (line) system = system.replace(line, OLD_RULE);
    tools = tools.map((t) => (t.name === "weather" ? { ...t, description: OLD_WEATHER_DESC } : t));
  }
  return { ...provider.promptFor(system, tools), settings };
}

interface Run {
  text: string;
  calls: string[];
  steps: string[];
  firstReply?: string;
  ms: number;
}

async function turn(p: ReturnType<typeof promptFor>, text: string, voice: boolean, history: HistoryTurn[] = []): Promise<Run> {
  const t0 = performance.now();
  await (provider as unknown as { ensurePrefix(s: string, t: unknown): Promise<void> }).ensurePrefix(p.system, p.tools);
  const calls: string[] = [];
  const steps: string[] = [];
  let firstReply: string | undefined;
  const log: Logger = {
    warn: (m, f) => quiet.warn(m, f),
    error: (m, f) => quiet.error(m, f),
    child: () => log,
    info: (msg: string, f?: Record<string, unknown>) => {
      if (/stated live data|claimed an action/.test(msg)) {
        steps.push(String(f?.step ?? "claim"));
        firstReply ??= String(f?.reply ?? "");
      }
    },
    debug: () => {},
  };
  const input: TurnInput = {
    conversationId: "eval",
    model: "jarvis",
    system: p.system,
    tools: p.tools,
    context: buildContext({ settings: p.settings, voice, devices, memories: [], modelName: provider.modelLabel() }),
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
    {
      onDelta: () => {},
      exec: async (name, a, id) => {
        const loc = name === "weather" && a && (a as { location?: unknown }).location ? `[${String((a as { location?: unknown }).location)}]` : "";
        calls.push(`${name}${loc}${String(id ?? "").startsWith("guard-") ? "(guard)" : ""}`);
        return { ok: true, result: { text: result(name, (a ?? {}) as Record<string, unknown>) } };
      },
    },
    {
      numCtx: 32768,
      prefixTokens: (provider as unknown as { prefixTokens: number }).prefixTokens,
      think: false,
      vision: false,
      toolsEnabled: true,
      sampling: (i) => (i > 0 || actionable ? QWEN_TOOLS : QWEN_CHAT),
      log,
      claimGuard: guard,
    },
  );
  return { text: out.text, calls, steps, firstReply, ms: Math.round(performance.now() - t0) };
}

const short = (s: string) => s.replace(/\s+/g, " ").slice(0, 110);
const tally = { n: 0, modelCalled: 0, fabricatedFirst: 0, fabricatedShown: 0, noWeatherNoClaim: 0, chicago: 0, chicagoArg: 0 };
const rows: string[] = [];
try {
  for (const preset of presets) {
    const p = promptFor(preset);
    const cases: { text: string; voice: boolean; history?: HistoryTurn[]; tag: string }[] = [];
    for (const text of PHRASES) for (const voice of [false, true]) cases.push({ text, voice, tag: voice ? "voice" : "text" });
    cases.push({ text: "what's it like outside?", voice: false, history: MID, tag: "mid-conv" });
    cases.push({ text: "What's the weather like?", voice: true, history: switched(preset), tag: "after-switch" });
    for (const c of cases.filter((c) => !only || c.text.includes(only))) {
      for (let r = 0; r < reps; r++) {
        const run = await turn(p, c.text, c.voice, c.history);
        const modelCalled = run.calls.some((n) => SOURCES.test(n.replace(/\[[^\]]*\]/, "")));
        const fetched = modelCalled || run.calls.some((n) => n.endsWith("(guard)"));
        if (/chicago/i.test(c.text)) {
          tally.chicago++;
          if (run.calls.some((n) => /^weather\[chicago/i.test(n))) tally.chicagoArg++;
        }
        // Made-up weather the user got: stated with no weather data fetched this turn.
        const fabricatedShown = !fetched && !!statedLiveData(run.text, c.text);
        // The first reply made weather up: the guard stepped in (the model may have called the tool after the nudge), or it got through.
        const fabricatedFirst = run.steps.some((s) => s !== "claim") || fabricatedShown;
        tally.n++;
        if (modelCalled) tally.modelCalled++;
        if (fabricatedFirst) tally.fabricatedFirst++;
        if (fabricatedShown) tally.fabricatedShown++;
        if (!fetched && !fabricatedShown) tally.noWeatherNoClaim++;
        const line = `${preset.padEnd(9)} ${c.tag.padEnd(12)} ${modelCalled ? "TOOL " : "none "}${fabricatedShown ? "MADE-UP-SHOWN " : ""}${run.steps.length ? `[guard: ${run.steps.join(",")}] ` : ""}${String(run.ms).padStart(6)}ms ${JSON.stringify(c.text)} → calls=${run.calls.join("+") || "-"} | ${short(run.text)}${run.firstReply ? `  (first: ${short(run.firstReply)})` : ""}`;
        console.log(line);
        rows.push(line);
      }
    }
  }
  console.log(`\nprompt=${promptVariant} guard=${guard ? "on" : "off"} runs=${tally.n}`);
  console.log(`model called the weather tool itself: ${tally.modelCalled}/${tally.n}`);
  console.log(`model made weather up at first: ${tally.fabricatedFirst}/${tally.n}`);
  console.log(`made-up weather reached the user: ${tally.fabricatedShown}/${tally.n}`);
  console.log(`no weather fetched and none stated (asked back, declined…; read these by hand): ${tally.noWeatherNoClaim}/${tally.n}`);
  console.log(`"weather in Chicago": weather called with location Chicago in ${tally.chicagoArg}/${tally.chicago}`);
} finally {
  core.timers.dispose();
  core.db.close();
  fs.rmSync(dataDir, { recursive: true, force: true });
}
