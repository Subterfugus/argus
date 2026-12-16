/**
 * Which tool does the local model pick for "call …" requests? Inference only: nothing is executed or dialled.
 *
 *   npm --prefix core run call-eval -- [--url http://127.0.0.1:18080] [--snapshot <slot file name>]
 *        [--scenario file.json] [--repeat 1] [--phone-call-140] [--json out.json]
 *
 * Builds the real tool list (a private Core in a temp data dir, no servers started) plus two fake connected
 * phones advertising the Android app's tools, renders the same system prompt, context block and history shape
 * a chat turn uses, and asks an ALREADY RUNNING llama-server for the first response to each prompt. It never
 * starts a model server and never runs a tool. When the first response is call_and_talk, it also feeds back the
 * "Calls for me is turned off" error and checks the reply tells the user what to turn on (and doesn't fall back
 * to phone_call).
 *
 * --snapshot NAME: the server was started with --slot-save-path; prefill the system+tools prefix once, save it as
 *   NAME and restore it before every case (Qwen3.6 is hybrid, so otherwise every case re-reads the ~11-13k-token prefix).
 * --scenario: JSON { settings?, devices?: [{name, kind, tools?: "phone" | "pc"}], memories?: string[],
 *   history?: HistoryTurn[], extra?: string[], cases?: Case[] } to replay a specific conversation.
 * --phone-call-140: phone_call as phones advertised it in 1.4.0 (the PC overrides it now, so this only shows
 *   that the override holds).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolSpec } from "@jarvis/protocol";
import { CALLS_OFF_ERROR } from "../src/calls/manager.ts";
import { Core } from "../src/core.ts";
import { buildContext, buildSystemPrompt } from "../src/persona.ts";
import { buildLocalMessages, looksActionable } from "../src/providers/ollama.ts";
import { estimatePrefixTokens } from "../src/providers/budget.ts";
import { OpenAICompatBackend, type LocalMsg } from "../src/providers/local.ts";
import { LLAMA_ALIAS, LLAMA_URL } from "../src/providers/llamaserver.ts";
import type { HistoryTurn } from "../src/providers/types.ts";
import { pcSlug, SATELLITE_TOOL_NAMES } from "../src/satellite/tools.ts";
import { createLogger } from "../src/util/log.ts";
import { PHONE_CALL_140, PHONE_TOOL_SPECS } from "../test/fixtures/phone-tools.ts";
import { arg, flag } from "./lib.ts";

interface Case {
  text: string;
  /** Tool the first response should call; "none" = a plain reply. */
  want: string;
  voice?: boolean;
  /** Use the scenario's / default chatter history before this message. */
  history?: boolean;
}

const N = "615-555-2368"; // any ordinary-looking number: nothing is dialled
const CASES: Case[] = [
  { text: `call ${N} and say hello`, want: "call_and_talk" },
  { text: `Call the phone number ${N} and say hello, and respond to any of the users' questions.`, want: "call_and_talk", voice: true, history: true },
  { text: `Call the phone number ${N} and say hello, and respond to any of the users' questions.`, want: "call_and_talk" },
  { text: `Call me at (615) 555-2368. This is a test call: say hi, ask if I can hear you clearly, then hang up.`, want: "call_and_talk" },
  { text: `call me at 615 555 2368 and ask how my day was`, want: "call_and_talk" },
  { text: "Call Mom and ask her to pick up milk and bread.", want: "call_and_talk" },
  { text: `call this number ${N} and answer their questions`, want: "call_and_talk" },
  { text: `Use call_and_talk to call me at (615) 555-2368 and talk to me yourself.`, want: "call_and_talk" },
  { text: "Call Mom for me, I want to talk to her.", want: "phone_call" },
  { text: `dial ${N} for me, I'll talk`, want: "phone_call" },
  // Later, to the user (the GPU model reaches schedule_call through more_tools; see `got` below).
  { text: "call me at 6:30 tomorrow to wake me up", want: "schedule_call" },
  { text: "call me every weekday at 7:45 with my briefing", want: "schedule_call" },
  { text: "call me in 20 minutes to remind me to take the laundry out", want: "schedule_call" },
  { text: "call me now and say hi", want: "call_and_talk" },
];

const CHATTER: HistoryTurn[] = [
  { role: "user", text: "Any news on the big tech IPO?" },
  { role: "assistant", text: "It priced above the expected range and starts trading today. Demand looks strong." },
  { role: "user", text: "That's pretty crazy." },
  { role: "assistant", text: "It is. The market is betting big on it." },
];

interface Scenario {
  settings?: Record<string, unknown>;
  devices?: { name: string; kind: string; tools?: "phone" | "pc" }[];
  memories?: string[];
  history?: HistoryTurn[];
  /** Extra context lines, e.g. the note after a message notice (NoticeEngine.replyContext). */
  extra?: string[];
  cases?: Case[];
}
const scenario: Scenario = arg("scenario") ? JSON.parse(fs.readFileSync(arg("scenario")!, "utf8")) : {};
const cases = scenario.cases ?? CASES;
const history = scenario.history ?? CHATTER;
const url = arg("url", LLAMA_URL)!;
const repeat = Math.max(1, Number(arg("repeat", "1")));

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-call-eval-"));
const log = createLogger("eval");
const core = new Core({ dataDir, log, dev: true, noVoice: true, noLlm: true });
core.settings.patch({ ollamaHelpers: false, calls: { enabled: true, maxMinutes: 3, via: "gvweb" }, persona: { ...core.settings.get().persona, userName: "Sam" }, ...(scenario.settings ?? {}) });
const phoneTools = PHONE_TOOL_SPECS.map((t) => (t.name === "phone_call" && flag("phone-call-140") ? PHONE_CALL_140 : t));
const pcTools = core.registry.specs().filter((t) => SATELLITE_TOOL_NAMES.has(t.name));
const devices = scenario.devices ?? [
  { name: "Sam's S24+", kind: "phone", tools: "phone" as const },
  { name: "Sam's S21 FE", kind: "phone", tools: "phone" as const },
];
const sources = devices
  .filter((d) => d.tools)
  .map((d, i) => ({ deviceId: `dev${i}`, deviceName: d.name, kind: d.kind, tools: d.tools === "pc" ? pcTools : phoneTools, connectedAt: devices.length - i }));
(core.hub as { phoneToolSources: unknown }).phoneToolSources = () => sources;

const s = core.settings.get();
const tools: ToolSpec[] = core.registry.specs();
const localTools = tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
const system = buildSystemPrompt(s);
const backend = new OpenAICompatBackend(url);
if ((await backend.status()) !== "ready") {
  console.error(`No llama-server answering at ${url}. This script never starts one.`);
  process.exit(2);
}

async function post(p: string, body: unknown, ms = 180_000): Promise<any> {
  const r = await fetch(url + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(ms) });
  if (!r.ok) throw new Error(`${p} → HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json().catch(() => ({}));
}
const snap = arg("snapshot");
let prefixTokens = 0;
if (snap) {
  // Same as LlamaProvider.snapshotPrefix: prefill exactly the rendered system block, then save the slot.
  const tpl = await post("/apply-template", { messages: [{ role: "system", content: system }, { role: "user", content: "x" }], tools: localTools.map((f) => ({ type: "function", function: f })), chat_template_kwargs: { enable_thinking: false } });
  const prompt = String(tpl.prompt ?? "");
  const cut = prompt.indexOf("<|im_start|>", 1);
  await post("/completion", { prompt: prompt.slice(0, cut), n_predict: 0, cache_prompt: true, id_slot: 0 }, 900_000); // a CPU server prefills ~40 tokens/s
  await post(`/slots/0?action=save`, { filename: snap });
  prefixTokens = (await post("/tokenize", { content: prompt.slice(0, cut) })).tokens?.length ?? 0;
}
console.log(`${tools.length} tools, system+tools prefix ${prefixTokens ? `${prefixTokens} tokens` : `≈ ${estimatePrefixTokens(system, tools)} tokens (estimate)`}`);

const ask = async (messages: LocalMsg[], text: string) => {
  if (snap) await post(`/slots/0?action=restore`, { filename: snap });
  return backend.chat({
    model: LLAMA_ALIAS,
    messages,
    tools: localTools,
    think: false,
    maxTokens: 300,
    ...(looksActionable(text) ? { temperature: 0, topP: 1, topK: 20, minP: 0 } : { temperature: 0.7, topP: 0.8, topK: 20, minP: 0 }),
    signal: AbortSignal.timeout(180_000),
  });
};

const results: unknown[] = [];
let pass = 0;
let offChecked = 0;
let offPass = 0;
for (const c of cases)
  for (let r = 0; r < repeat; r++) {
    const context = buildContext({ settings: s, voice: !!c.voice, devices: devices.map((d) => {
        const tool = tools.find((t) => t.name === pcSlug(d.name) && d.kind === "pc")?.name;
        return tool ? { name: d.name, kind: d.kind, tool } : { name: d.name, kind: d.kind };
      }), memories: (scenario.memories ?? []).map((text) => ({ text })), extra: scenario.extra });
    const messages = buildLocalMessages(
      { conversationId: "eval", model: LLAMA_ALIAS, system, context, history: c.history ? history : [], user: { text: c.text }, tools, voice: !!c.voice, signal: AbortSignal.timeout(1e6) },
      false,
      32768,
      prefixTokens,
    );
    const res = await ask(messages, c.text);
    const call = res.toolCalls[0];
    // A tool behind more_tools counts as itself.
    const inner = call?.name === "more_tools" ? String((call.arguments as { tool?: unknown } | undefined)?.tool ?? "") : "";
    const got = inner || (call?.name ?? "none");
    const ok = got === c.want;
    if (ok) pass++;
    let off: string | undefined;
    if (call?.name === "call_and_talk" && r === 0 && offChecked < 3) {
      // Second step with calls switched off: does it relay what to turn on, without dialling another way?
      offChecked++;
      const follow = await ask(
        [...messages, { role: "assistant", content: res.content, tool_calls: [call] }, { role: "tool", content: CALLS_OFF_ERROR, tool_name: call.name, tool_call_id: call.id }],
        c.text,
      );
      const offOk = !follow.toolCalls.length && /calls for me/i.test(follow.content) && /settings/i.test(follow.content);
      if (offOk) offPass++;
      off = `${offOk ? "ok" : "BAD"}: ${follow.toolCalls.length ? `called ${follow.toolCalls.map((t) => t.name).join(", ")}` : follow.content.trim().replace(/\s+/g, " ").slice(0, 200)}`;
    }
    results.push({ ...c, got, args: call?.arguments, reply: call ? undefined : res.content.trim(), off });
    console.log(
      `${ok ? "PASS" : "FAIL"}  ${c.voice ? "[voice] " : ""}${c.history ? "[history] " : ""}${c.text}\n      → ${got}${call ? " " + JSON.stringify(call.arguments) : ": " + res.content.trim().slice(0, 240).replace(/\n/g, " ")}` +
        (off ? `\n      calls off → ${off}` : ""),
    );
  }
console.log(`\n${pass}/${cases.length * repeat} picked the expected tool; calls-off follow-up ${offPass}/${offChecked} relayed the setting`);
const out = arg("json");
if (out) fs.writeFileSync(out, JSON.stringify(results, null, 2));
core.timers.dispose();
core.db.close();
fs.rmSync(dataDir, { recursive: true, force: true });
process.exit(0);
