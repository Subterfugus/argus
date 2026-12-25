/**
 * Prompt-size budget for the local model (llama-server, Qwen chat template).
 *
 * The fixed part of every local prompt is the system block: the Qwen template's tool preamble, one JSON line
 * per tool schema, then the persona/system prompt. It is prefilled once and snapshotted (LlamaProvider), but
 * it still occupies the context window on every turn, so its size decides how much conversation fits.
 *   - renderToolsPrefix: an offline copy of that block, so tests can pin its size. Byte-identical to llama-server's
 *     /apply-template output for Qwen3.5-9B with --jinja (scripts/prompt-size.ts compares them and warns on drift).
 *   - estimatePrefixTokens: a conservative token estimate of it when the server's measured count isn't known.
 *   - cpuToolSet: the reduced tool list the CPU fallback model gets (it has a small window and reads slowly).
 */
import type { ToolSpec } from "@jarvis/protocol";
import { VISUALS_LINE } from "../persona.ts";

/** JSON as the chat template's `tojson` emits it in llama.cpp: ", " and ": " separators, non-ASCII kept as is. */
export function pyJson(v: unknown): string {
  if (v === null || v === undefined) return "null";
  if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(pyJson).join(", ")}]`;
  return `{${Object.entries(v as Record<string, unknown>)
    .filter(([, x]) => x !== undefined)
    .map(([k, x]) => `${pyJson(k)}: ${pyJson(x)}`)
    .join(", ")}}`;
}

const PREAMBLE =
  "# Tools\n\nYou have access to the following functions:\n\n<tools>\n";
const POSTAMBLE =
  "</tools>\n\nIf you choose to call a function ONLY reply in the following format with NO suffix:\n\n<tool_call>\n<function=example_function_name>\n<parameter=example_parameter_1>\nvalue_1\n</parameter>\n<parameter=example_parameter_2>\nThis is the value for the second parameter\nthat can span\nmultiple lines\n</parameter>\n</function>\n</tool_call>\n\n<IMPORTANT>\nReminder:\n- Function calls MUST follow the specified format: an inner <function=...></function> block must be nested within <tool_call></tool_call> XML tags\n- Required parameters MUST be specified\n- You may provide optional reasoning for your function call in natural language BEFORE the function call, but NOT after\n- If there is no function call available, answer the question like normal with your current knowledge and do not tell the user about function calls\n</IMPORTANT>\n\n";

/** The system block exactly as the Qwen3.5/3.6 template renders it (up to, not including, the first user turn). */
export function renderToolsPrefix(system: string, tools: ToolSpec[]): string {
  if (!tools.length) return `<|im_start|>system\n${system}<|im_end|>\n`;
  const lines = tools.map((t) => pyJson({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } }) + "\n").join("");
  return `<|im_start|>system\n${PREAMBLE}${lines}${POSTAMBLE}${system}<|im_end|>\n`;
}

/**
 * Measured on the Qwen3.5/3.6 tokenizer (scripts/prompt-size.ts, 2026-11-20): the rendered prefix runs 3.6-3.8
 * chars per token. 3.3 keeps the estimate ~10-15% above the real count, so a budget computed from it errs on
 * the side of trimming history rather than overflowing the window.
 */
export const CHARS_PER_TOKEN = 3.3;
export const estimateTokens = (s: string): number => Math.ceil(s.length / CHARS_PER_TOKEN);
export const estimatePrefixTokens = (system: string, tools: ToolSpec[]): number => estimateTokens(renderToolsPrefix(system, tools));

/**
 * The CPU fallback's tools: everyday requests that a 9B model on the CPU handles well, in registry order.
 * Everything else (files, PowerShell, windows, coding threads, maps and visuals, phone extras) needs the GPU
 * model or a cloud model; the CPU system prompt says so (CPU_MODE_NOTE).
 */
export const CPU_TOOL_NAMES = new Set([
  "open_app",
  "set_volume",
  "media_control",
  "system_status",
  "web_search",
  "fetch_page",
  "weather",
  "news",
  "calculate",
  "remember",
  "recall",
  "forget",
  "set_timer",
  "set_reminder",
  "list_timers",
  "cancel_timer",
  "update_timer",
  "list",
  "calendar",
  "lights_preset",
  "lights_set",
  "call_and_talk",
  "phone_call",
  "phone_send_sms",
  "phone_find",
]);

/**
 * Text the CPU set leaves out of a tool it keeps: set_reminder's moment parameters ("when I next sit at the PC"),
 * which it still understands from its `when` text (timers.ts contextFromText). Keeps the CPU prefix in budget.
 */
function cpuSlim(t: ToolSpec): ToolSpec {
  // The CPU set has no schedule_call: call_and_talk doesn't point at it there.
  // (calls/manager.ts CALL_LATER_POINTER; not imported, to keep the call stack out of this module).
  if (t.name === "call_and_talk") return { ...t, description: t.description.replace(" To call the user later: schedule_call.", "") };
  if (t.name !== "set_reminder") return t;
  const params = t.parameters as { properties?: Record<string, unknown> };
  const properties = Object.fromEntries(Object.entries(params.properties ?? {}).filter(([k]) => k !== "trigger" && k !== "name"));
  return { ...t, description: t.description.replace(/ Or a moment: [^.]*\)\.$/, ""), parameters: { ...t.parameters, properties } as ToolSpec["parameters"] };
}

/**
 * The local models' text for tools whose cloud description says more (both local prefixes are within a few tokens of
 * their budgets). list_timers and cancel_timer cover phone alarms too (alarms/phone.ts); their results say so.
 */
const LOCAL_DESCRIPTIONS: Record<string, string> = {
  list_timers: "List active timers, reminders and routines.",
  cancel_timer: "Cancel a timer, reminder or routine by id or label ('all' cancels everything; list_timers if unsure).",
  weather: "Live weather, now to 16 days ahead (date), with alerts. Call it for every weather question (rain, cold, what to wear): never guess it.",
  run_powershell: "Run Windows PowerShell 5.1 code on this PC (hidden, non-interactive, in the home folder); returns the exit code and output (up to ~8000 characters). For tasks no other tool covers.",
};
/** Parameters whose description the local text above already gives (paid for there, in fewer tokens). */
const LOCAL_BARE_PARAMS: Record<string, string[]> = { weather: ["date"] };
const localDescriptions = (t: ToolSpec): ToolSpec => {
  if (!LOCAL_DESCRIPTIONS[t.name]) return t;
  const bare = LOCAL_BARE_PARAMS[t.name];
  if (!bare) return { ...t, description: LOCAL_DESCRIPTIONS[t.name]! };
  const props = (t.parameters as { properties?: Record<string, { description?: string }> }).properties ?? {};
  const properties = Object.fromEntries(
    Object.entries(props).map(([k, v]) => {
      if (!bare.includes(k)) return [k, v];
      const { description: _d, ...rest } = v;
      return [k, rest];
    }),
  );
  return { ...t, description: LOCAL_DESCRIPTIONS[t.name]!, parameters: { ...t.parameters, properties } as ToolSpec["parameters"] };
};
/** Cloud-only arguments the local prefixes can't afford (set_routine's up-front approvals, routines.ts APPROVE_HELP). */
const CLOUD_ONLY_ARGS: Record<string, { arg: string; help: string }> = {
  set_routine: { arg: "approve", help: " approve: tool names it may use without asking each run, only ones the user named; a card shows them." },
  // timers.ts CALL_AFTER_HELP (not imported, to keep this module free of the timer stack).
  set_reminder: { arg: "call_after", help: ` call_after: minutes; if the user doesn't answer the reminder in that time, phone them with it ("and call me if I don't respond", 10 unless they say).` },
  // timers.ts CALL_AFTER_UPDATE_HELP.
  update_timer: { arg: "call_after", help: ` call_after: minutes until an unanswered reminder phones them (0 = it doesn't).` },
};
function localText(t: ToolSpec): ToolSpec {
  const cloud = CLOUD_ONLY_ARGS[t.name];
  if (cloud) {
    const params = t.parameters as { properties?: Record<string, unknown> };
    const properties = Object.fromEntries(Object.entries(params.properties ?? {}).filter(([k]) => k !== cloud.arg));
    t = { ...t, description: t.description.replace(cloud.help, ""), parameters: { ...t.parameters, properties } as ToolSpec["parameters"] };
  }
  return localDescriptions(t);
}

export function cpuToolSet(tools: ToolSpec[]): ToolSpec[] {
  return tools.filter((t) => CPU_TOOL_NAMES.has(t.name)).map((t) => cpuSlim(localText(t)));
}

// ───────────── the GPU model's gateway (assistant upgrade) ─────────────

/**
 * Tool families the local GPU model reaches through one tool, `more_tools` (tools/gateway.ts routes the call to the
 * real tool, whose own validation, risk, confirmation and activity apply). Cloud brains get each as itself. These
 * are the rarely-spoken ones: with all of them listed one by one the GPU prefix was ~18.3k tokens of 15k.
 * The value is the family's hint in the gateway's description (tools with the same hint are listed together).
 */
export const LOCAL_GATEWAY = "more_tools";
const BROWSE = "Argus's Chrome";
const PC = "this PC";
const MACRO = "saved macros";
const WATCH = "automations, stocks, prices, news, parcels, flights";
const REPORT = "reports";
const LEARN = "study and catch-up";
const READ = "reading aloud, fact-checking";
const FOLLOW = "commitments, goals, held notices, calling the user later";
const MAIL = "mail and work calendars";
export const LOCAL_GATEWAY_TOOLS: Record<string, string> = {
  chrome: BROWSE,
  browser: BROWSE,
  browser_task: BROWSE,
  // 1.15: sign-ins with saved logins in Argus's browser (the password never reaches the model).
  logins: BROWSE,
  // Computer use (1.14): a model loop, which the local model can't run; it answers with a wait message.
  computer_task: PC,
  windows_setting: PC,
  manage_files: PC,
  save_macro: MACRO,
  macro: MACRO,
  watch: WATCH,
  automation: WATCH,
  list_watchers: WATCH,
  pause_watcher: WATCH,
  remove_watcher: WATCH,
  stock_analysis: WATCH,
  save_report: REPORT,
  open_report: REPORT,
  briefing_feedback: "briefing topics",
  search_my_files: "the user's own indexed files",
  study: LEARN,
  catch_up: LEARN,
  read_aloud: READ,
  read_aloud_control: READ,
  fact_check: READ,
  commitments: FOLLOW,
  goals: FOLLOW,
  missed_notices: FOLLOW,
  email_send: MAIL,
  account_calendar: MAIL,
  schedule_call: FOLLOW,
};

/** A tool as a short signature: its required arguments, and "…" when it takes others ("watch(kind, target, …)"). */
function signature(t: ToolSpec): string {
  const p = t.parameters as { properties?: Record<string, unknown>; required?: string[] };
  const req = p.required ?? [];
  const more = Object.keys(p.properties ?? {}).some((k) => !req.includes(k));
  return `${t.name}(${[...req, ...(more ? ["…"] : [])].join(", ")})`;
}

/** The gateway's own spec for the gated tools present now (null when none are). */
export function gatewaySpec(gated: ToolSpec[]): ToolSpec | null {
  if (!gated.length) return null;
  const groups = new Map<string, ToolSpec[]>();
  for (const t of gated) groups.set(LOCAL_GATEWAY_TOOLS[t.name]!, [...(groups.get(LOCAL_GATEWAY_TOOLS[t.name]!) ?? []), t]);
  return {
    name: LOCAL_GATEWAY,
    description: `More tools: tool + args (a call missing args says what they are). ${[...groups].map(([hint, ts]) => `${hint.charAt(0).toUpperCase()}${hint.slice(1)}: ${ts.map(signature).join(", ")}`).join("; ")}.`,
    parameters: { type: "object", properties: { tool: { type: "string" }, args: { type: "object" } }, required: ["tool"] },
    risk: "safe",
  };
}

/** Tools only cloud models get: the local prompts have no room left (the guide is a page in the app anyway). */
export const CLOUD_ONLY_TOOLS = new Set(["app_guide"]);

/** The GPU model's tools: the gated families folded into `more_tools`, where the first of them was. */
export function gpuToolSet(all: ToolSpec[]): ToolSpec[] {
  const tools = all.filter((t) => !CLOUD_ONLY_TOOLS.has(t.name));
  const gated = tools.filter((t) => Object.hasOwn(LOCAL_GATEWAY_TOOLS, t.name));
  const gw = gatewaySpec(gated);
  if (!gw) return tools.map(localText);
  const out: ToolSpec[] = [];
  for (const t of tools) {
    // more_tools already lists schedule_call under "calling the user later": call_and_talk needn't point at it too.
    if (t.name === "call_and_talk") out.push({ ...t, description: t.description.replace(" To call the user later: schedule_call.", "") });
    else if (!Object.hasOwn(LOCAL_GATEWAY_TOOLS, t.name)) out.push(localText(t));
    else if (t === gated[0]) out.push(gw);
  }
  return out;
}

/** The everyday tool sets have no visual tools, so their prompts don't describe any. */
const withoutVisuals = (system: string): string => system.replace(`\n${VISUALS_LINE}`, "");

/** Appended to the system prompt when the CPU fallback runs with the reduced tool set. */
export const CPU_MODE_NOTE =
  "Low-memory mode: right now you are a smaller model running on the CPU, with only the everyday tools listed above. " +
  "For anything they can't do (files, PowerShell, windows, coding threads, maps, charts, settings), say briefly that it needs the main model, which is back when the graphics card is free, or a cloud model picked in the chat.";

/** The CPU fallback's fixed prompt: the everyday tools and the low-memory note after the usual system prompt. */
export function cpuPrompt(system: string, tools: ToolSpec[]): { system: string; tools: ToolSpec[] } {
  return { system: `${withoutVisuals(system)}\n\n${CPU_MODE_NOTE}`, tools: cpuToolSet(tools) };
}

/** Appended for the small Ollama fast model when it's picked as a chat's model (everyday tools only). */
export const SMALL_MODEL_NOTE =
  "You are a small, fast local model with only the everyday tools listed above. " +
  "For anything they can't do (files, PowerShell, windows, coding threads, maps, charts, settings), say briefly that it needs a bigger model, picked in the chat.";

export function smallModelPrompt(system: string, tools: ToolSpec[]): { system: string; tools: ToolSpec[] } {
  return { system: `${withoutVisuals(system)}\n\n${SMALL_MODEL_NOTE}`, tools: cpuToolSet(tools) };
}

/**
 * Budgets for the prefix, as estimatePrefixTokens of the worst common setup (two phones and a paired PC).
 * On 2026-11-20: CPU 3,917 tokens measured (estimate 4,462); GPU 12,635 measured (estimate 13,864).
 * The CPU's 14,336-token window must also hold CPU_HISTORY_TOKENS of history, the context block, the message,
 * a tool result or two and the reply. test/prompt-budget.test.ts fails when an estimate passes its budget:
 * slim the new text, or (CPU) leave the tool out of CPU_TOOL_NAMES.
 */
export const CPU_PREFIX_BUDGET = 5_000;
export const GPU_PREFIX_BUDGET = 15_000;
