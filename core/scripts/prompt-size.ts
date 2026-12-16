/**
 * How big is the local model's fixed prompt (system prompt + tool schemas), and which tools cost the most?
 *
 *   npm --prefix core run prompt-size -- [--url http://127.0.0.1:18091] [--phones 2] [--pc] [--top 25] [--json out.json]
 *
 * Builds the real tool list (a private Core in a temp data dir, nothing started) with fake connected phones
 * advertising the Android app's tools (and, with --pc, a paired PC), then renders the prefix exactly as
 * LlamaProvider snapshots it: /apply-template up to the first non-system message. Counts tokens with the
 * server's /tokenize when one answers at --url; otherwise uses the offline estimate (estimatePrefixTokens).
 * Reports both tool sets: "full" (GPU model) and "cpu" (the reduced set the CPU fallback gets).
 * It never starts a model server and never runs a tool.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ToolSpec } from "@jarvis/protocol";
import { Core } from "../src/core.ts";
import { buildSystemPrompt } from "../src/persona.ts";
import { cpuPrompt, estimatePrefixTokens, renderToolsPrefix } from "../src/providers/budget.ts";
import { SATELLITE_TOOL_NAMES } from "../src/satellite/tools.ts";
import { createLogger } from "../src/util/log.ts";
import { PHONE_TOOL_SPECS } from "../test/fixtures/phone-tools.ts";
import { arg, flag } from "./lib.ts";

const url = arg("url", "http://127.0.0.1:18091")!;
const phones = Math.max(0, Number(arg("phones", "2")));
const top = Math.max(1, Number(arg("top", "25")));

const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-prompt-size-"));
const core = new Core({ dataDir, log: createLogger("size"), dev: true, noVoice: true, noLlm: true });
core.settings.patch({ ollamaHelpers: false, persona: { ...core.settings.get().persona, userName: "Sam" } });
const pcSpecs = core.registry.specs().filter((t) => SATELLITE_TOOL_NAMES.has(t.name));
const sources = [
  ...Array.from({ length: phones }, (_, i) => ({ deviceId: `p${i}`, deviceName: `Sam's Phone ${i + 1}`, kind: "phone", tools: PHONE_TOOL_SPECS, connectedAt: i + 1 })),
  ...(flag("pc") ? [{ deviceId: "pc", deviceName: "Laptop", kind: "pc", tools: pcSpecs, connectedAt: 99 }] : []),
];
(core.hub as { phoneToolSources: unknown }).phoneToolSources = () => sources;
const system = buildSystemPrompt(core.settings.get());
const full = core.registry.specs();
const cpu = cpuPrompt(system, full);

let live = false;
try {
  live = (await fetch(`${url}/health`, { signal: AbortSignal.timeout(1500) })).ok;
} catch {}

async function post(p: string, body: unknown): Promise<any> {
  const r = await fetch(url + p, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(60_000) });
  if (!r.ok) throw new Error(`${p} → HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
}
const count = async (s: string): Promise<number> => ((await post("/tokenize", { content: s })).tokens as unknown[]).length;

/** The rendered system block, exactly as LlamaProvider.snapshotPrefix prefills it. */
async function rendered(sys: string, tools: ToolSpec[]): Promise<string> {
  if (!live) return renderToolsPrefix(sys, tools);
  const tpl = await post("/apply-template", {
    messages: [
      { role: "system", content: sys },
      { role: "user", content: "x" },
    ],
    tools: tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.parameters } })),
    chat_template_kwargs: { enable_thinking: false },
  });
  const prompt = String(tpl.prompt);
  return prompt.slice(0, prompt.indexOf("<|im_start|>", 1));
}

async function measure(label: string, system: string, tools: ToolSpec[]) {
  const text = await rendered(system, tools);
  if (live && text !== renderToolsPrefix(system, tools)) console.log("  WARNING: the offline renderer differs from the server's template (update renderToolsPrefix in budget.ts)");
  const tokens = live ? await count(text) : estimatePrefixTokens(system, tools);
  const sysOnly = live ? await count(await rendered(system, [])) : estimatePrefixTokens(system, []);
  const lines = text.split("\n").filter((l) => l.startsWith('{"type": "function"'));
  const per: { name: string; tokens: number; chars: number }[] = [];
  for (const l of lines) {
    const name = /"name": "([^"]+)"/.exec(l)?.[1] ?? "?";
    per.push({ name, tokens: live ? await count(l + "\n") : Math.ceil((l.length + 1) / 3), chars: l.length });
  }
  per.sort((a, b) => b.tokens - a.tokens);
  const toolTokens = per.reduce((n, p) => n + p.tokens, 0);
  console.log(`\n== ${label}: ${tools.length} tools, prefix ${tokens} tokens${live ? "" : " (ESTIMATE, no server)"}; system prompt ${sysOnly}, tool schemas ${toolTokens}; ${text.length} chars (${(text.length / tokens).toFixed(2)} chars/token)`);
  for (const p of per.slice(0, top)) console.log(`  ${String(p.tokens).padStart(5)}  ${p.name}`);
  if (per.length > top) console.log(`  … ${per.length - top} more, ${per.slice(top).reduce((n, p) => n + p.tokens, 0)} tokens`);
  return { label, tools: tools.length, tokens, sysOnly, toolTokens, chars: text.length, estimate: estimatePrefixTokens(system, tools), per };
}

console.log(`${live ? `tokenizer: ${url}` : `no server at ${url}: offline estimate`}; ${phones} phone(s)${flag("pc") ? " + paired PC" : ""}`);
const out = [await measure("full (GPU model)", system, full), await measure("cpu (CPU fallback)", cpu.system, cpu.tools)];
for (const o of out) console.log(`estimate for ${o.label}: ${o.estimate} (measured ${o.tokens})`);
const j = arg("json");
if (j) fs.writeFileSync(j, JSON.stringify(out, null, 2));
core.timers.dispose();
core.db.close();
fs.rmSync(dataDir, { recursive: true, force: true });
process.exit(0);
