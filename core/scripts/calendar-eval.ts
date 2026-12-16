/**
 * Which tool and action does the local model pick for calendar requests, and what does it say after the calendar
 * tool answers? Runs the CPU fallback's prompt (cpuPrompt: everyday tools + low-memory note) against an ALREADY
 * RUNNING llama-server; never starts one.
 *
 *   JARVIS_LLAMA_PORT=18091 npm --prefix core run calendar-eval -- [--url http://127.0.0.1:18091] [--json out.json]
 *
 * A private Core in a temp data dir (no servers started) holds a few Argus events. Only the calendar tool is ever
 * run (against that temp calendar); any other tool the model picks is reported, not run.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Core } from "../src/core.ts";
import { buildContext, buildSystemPrompt } from "../src/persona.ts";
import { buildLocalMessages, looksActionable } from "../src/providers/ollama.ts";
import { cpuPrompt } from "../src/providers/budget.ts";
import { OpenAICompatBackend, type LocalMsg } from "../src/providers/local.ts";
import { LLAMA_ALIAS, LLAMA_URL } from "../src/providers/llamaserver.ts";
import { claimedAction } from "../src/providers/claim-guard.ts";
import type { ToolContext } from "../src/tools/types.ts";
import { createLogger } from "../src/util/log.ts";
import { arg } from "./lib.ts";

interface Case {
  text: string;
  /** Tool the first response should call ("none" = a plain reply). */
  want: string;
  /** calendar: the action it should use. */
  action?: string;
}

const CASES: Case[] = [
  { text: "Add a dentist appointment next Tuesday at 3pm", want: "calendar", action: "add" },
  { text: "What's on my calendar tomorrow?", want: "calendar", action: "find" },
  { text: "Put gym on my calendar every other Friday at 6pm", want: "calendar", action: "add" },
  { text: "Move my dentist appointment to Friday at 4", want: "calendar", action: "update" },
  { text: "Cancel the team standup on Monday", want: "calendar", action: "delete" },
  { text: "When am I free on Thursday afternoon for an hour?", want: "calendar", action: "free" },
  { text: "Do I have anything scheduled this weekend?", want: "calendar", action: "find" },
  { text: "Remind me to call mom at 6", want: "set_reminder" },
  { text: "Book lunch with Ana on the 3rd at 12:30 at Nando's", want: "calendar", action: "add" },
  { text: "Delete the standup", want: "calendar", action: "delete" },
];

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-calendar-eval-"));
const log = createLogger("eval");
const core = new Core({ dataDir, log, dev: true, noVoice: true, noLlm: true });
core.settings.patch({ ollamaHelpers: false, persona: { ...core.settings.get().persona, userName: "Sam" } });

// A few events, relative to today.
const day = (n: number, h = 0, m = 0) => {
  const d = new Date();
  d.setHours(0, 0, 0, 0);
  d.setDate(d.getDate() + n);
  d.setHours(h, m, 0, 0);
  return d.getTime();
};
const nextDow = (dow: number) => {
  const d = new Date();
  return ((dow - d.getDay() + 7) % 7) || 7;
};
const zone = core.calendar.zone();
const { defFromInput } = await import("../src/calendar/store.ts");
const mk = (inp: Parameters<typeof defFromInput>[0]) => core.calendar.jarvis.create(defFromInput({ alerts: [15], ...inp }, zone));
mk({ title: "Dentist", start: day(nextDow(2), 10), end: day(nextDow(2), 11) });
mk({ title: "Team standup", start: day(nextDow(1), 9, 30), end: day(nextDow(1), 9, 45), repeat: { freq: "weekly", days: [1, 2, 3, 4, 5] } });
mk({ title: "Physics study group", start: day(1, 16), end: day(1, 17, 30), location: "Library" });
mk({ title: "Haircut", start: day(nextDow(4), 14), end: day(nextDow(4), 14, 45) });

const s = core.settings.get();
const all = core.registry.specs();
const { system, tools } = cpuPrompt(buildSystemPrompt(s), all);
const localTools = tools.map((t) => ({ name: t.name, description: t.description, parameters: t.parameters }));
const url = arg("url", LLAMA_URL)!;
const backend = new OpenAICompatBackend(url);
if ((await backend.status()) !== "ready") {
  console.error(`No llama-server answering at ${url}. This script never starts one.`);
  process.exit(2);
}
const calTool = core.registry.get("calendar")!;
const ctx = (text: string): ToolContext => ({ conversationId: "eval", callId: "c" + Math.random().toString(36).slice(2), signal: new AbortController().signal, log, dataDir, settings: () => s, voice: false, services: {}, userText: text });
console.log(`${tools.length} tools (CPU set), calendar tool: ${calTool ? "yes" : "MISSING"}`);

const ask = (messages: LocalMsg[], text: string) =>
  backend.chat({
    model: LLAMA_ALIAS,
    messages,
    tools: localTools,
    think: false,
    maxTokens: 300,
    ...(looksActionable(text) ? { temperature: 0, topP: 1, topK: 20, minP: 0 } : { temperature: 0.7, topP: 0.8, topK: 20, minP: 0 }),
    signal: AbortSignal.timeout(600_000),
  });

const results: unknown[] = [];
let pass = 0;
for (const c of CASES) {
  const t0 = performance.now();
  const context = buildContext({ settings: s, voice: false, devices: [], memories: [] });
  const messages = buildLocalMessages({ conversationId: "eval", model: LLAMA_ALIAS, system, context, history: [], user: { text: c.text }, tools, voice: false, signal: AbortSignal.timeout(1e6) }, false, 14336, 0);
  const res = await ask(messages, c.text);
  const call = res.toolCalls[0];
  const got = call?.name ?? "none";
  const action = (call?.arguments as { action?: string } | undefined)?.action;
  const ok = got === c.want && (!c.action || action === c.action);
  if (ok) pass++;
  let toolOut: string | undefined;
  let reply: string | undefined;
  let guard: string | undefined;
  if (call?.name === "calendar") {
    // Run it against the temp calendar and let the model answer from the result.
    try {
      const r = await calTool.run(call.arguments as Record<string, unknown>, ctx(c.text));
      toolOut = typeof r === "string" ? r : r.text;
    } catch (e) {
      toolOut = `Error: ${e instanceof Error ? e.message : String(e)}`;
    }
    const follow = await ask([...messages, { role: "assistant", content: res.content, tool_calls: [call] }, { role: "tool", content: toolOut, tool_name: call.name, tool_call_id: call.id }], c.text);
    reply = follow.toolCalls.length ? `(called ${follow.toolCalls.map((t) => `${t.name} ${JSON.stringify(t.arguments)}`).join(", ")})` : follow.content.trim();
  } else if (!call) {
    // No tool called: would the claim guard catch a reply that says it was done?
    const claim = claimedAction(res.content, c.text, tools.map((t) => t.name));
    guard = claim ? `claim guard would retry (claims ${claim})` : undefined;
  }
  const secs = ((performance.now() - t0) / 1000).toFixed(0);
  results.push({ ...c, got, args: call?.arguments, toolOut, reply, guard, secs });
  console.log(
    `${ok ? "PASS" : "FAIL"}  ${c.text}  (${secs}s)\n      → ${got}${call ? " " + JSON.stringify(call.arguments) : ": " + res.content.trim().slice(0, 200).replace(/\n/g, " ")}` +
      (toolOut ? `\n      tool: ${toolOut.replace(/\s+/g, " ").slice(0, 260)}` : "") +
      (reply ? `\n      reply: ${reply.replace(/\s+/g, " ").slice(0, 260)}` : "") +
      (guard ? `\n      ${guard}` : ""),
  );
}
console.log(`\n${pass}/${CASES.length} picked the expected tool and action`);
const out = arg("json");
if (out) fs.writeFileSync(out, JSON.stringify(results, null, 2));

process.exit(0);
