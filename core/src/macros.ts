/**
 * Macros: "automate a task I describe once". The user describes a multi-step task; Argus saves it as a named
 * procedure and reruns it by name (typed, spoken, or from a routine: set_routine with the prompt
 * `Run the macro "<name>".`).
 *
 * Tools: save_macro (always asks, showing every step) and macro (run, list, delete).
 *
 * Two kinds:
 *  • steps: fixed tool calls with their arguments ("open Spotify, set the volume to 30, switch to dark mode").
 *    A step's string arguments may use {{input}}, filled from run_macro's `input`.
 *  • recipe: instructions a model follows with a fixed list of allowed tools ("check my unread messages and
 *    summarise anything from the bank"), for tasks whose steps depend on what it finds.
 *
 * Safety:
 *  • Saving always shows the steps (or the recipe and its tools) on a card and asks, whatever the autonomy mode;
 *    the answer is never remembered.
 *  • A run never has more autonomy than the user had when saving: every step goes through the turn's tool runner
 *    (ToolContext.callTool) under the stricter of the saved autonomy mode and the current one, and dangerous steps
 *    ask every time, even in "full". A recipe can only call its listed tools.
 *  • Macros don't run or save macros (no loops).
 */
import type { AutonomyMode, JsonSchema, Risk } from "@jarvis/protocol";
import { defineTool, ToolError, type ToolContext, type ToolDef, type ToolResult } from "./tools/types.ts";
import { errMsg, shortId, truncate } from "./util/misc.ts";

export interface MacroStep {
  tool: string;
  args: Record<string, unknown>;
}

export interface Macro {
  id: string;
  name: string;
  description?: string;
  steps?: MacroStep[];
  recipe?: string;
  /** Tools a recipe may call. */
  tools?: string[];
  /** The autonomy mode when it was saved: runs never go beyond it. */
  savedMode: AutonomyMode;
  createdAt: number;
  lastRunAt?: number;
  runs: number;
}

export const MAX_MACROS = 100;
export const MAX_STEPS = 25;
const MACRO_TOOLS = new Set(["save_macro", "macro"]);

/** Persisted list (core: the db's meta table, key "macros"). */
export class MacroStore {
  private items: Macro[] = [];
  constructor(private store: { load(): string | null; save(json: string): void }) {
    try {
      const raw = store.load();
      const list = raw ? (JSON.parse(raw) as Macro[]) : [];
      if (Array.isArray(list)) this.items = list.filter((m) => m && typeof m.name === "string" && (Array.isArray(m.steps) || typeof m.recipe === "string"));
    } catch {}
  }

  list(): Macro[] {
    return [...this.items].sort((a, b) => a.name.localeCompare(b.name));
  }

  /** By exact name (case-insensitive), then a unique partial match. */
  find(name: string): { hit?: Macro; options: Macro[] } {
    const w = normName(name);
    const exact = this.items.find((m) => normName(m.name) === w);
    if (exact) return { hit: exact, options: [exact] };
    const part = this.items.filter((m) => normName(m.name).includes(w) || (w.length > 3 && w.includes(normName(m.name))));
    return part.length === 1 ? { hit: part[0], options: part } : { options: part };
  }

  put(m: Omit<Macro, "id" | "createdAt" | "runs">): { macro: Macro; replaced: boolean } {
    const i = this.items.findIndex((x) => normName(x.name) === normName(m.name));
    if (i < 0 && this.items.length >= MAX_MACROS) throw new ToolError(`There are already ${MAX_MACROS} macros; delete one first.`);
    const macro: Macro = { ...m, id: i >= 0 ? this.items[i]!.id : shortId("mac_"), createdAt: Date.now(), runs: 0 };
    if (i >= 0) this.items[i] = macro;
    else this.items.push(macro);
    this.save();
    return { macro, replaced: i >= 0 };
  }

  remove(id: string): boolean {
    const n = this.items.length;
    this.items = this.items.filter((m) => m.id !== id);
    if (this.items.length !== n) this.save();
    return this.items.length !== n;
  }

  markRun(id: string): void {
    const m = this.items.find((x) => x.id === id);
    if (!m) return;
    m.lastRunAt = Date.now();
    m.runs++;
    this.save();
  }

  private save(): void {
    this.store.save(JSON.stringify(this.items));
  }
}

const normName = (s: string) => String(s ?? "").toLowerCase().replace(/["'“”‘’]/g, "").replace(/\bmacro\b/g, "").replace(/\s+/g, " ").trim();

/** {{input}} in a step's string arguments (nested too), filled with run_macro's input. */
export function fillInput(v: unknown, input: string): unknown {
  if (typeof v === "string") return v.replace(/\{\{\s*input\s*\}\}/gi, input);
  if (Array.isArray(v)) return v.map((x) => fillInput(x, input));
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fillInput(x, input)]));
  return v;
}

export function usesInput(m: Pick<Macro, "steps">): boolean {
  return JSON.stringify(m.steps ?? []).includes("{{");
}

/** What the tools a macro uses can do, for its card. */
export interface ToolLookup {
  /** The tool's risk, or undefined when there's no such tool. */
  risk(name: string): Risk | undefined;
  /** Validate a step's arguments; the error, or undefined when fine. */
  validate(name: string, args: unknown): string | undefined;
}

/** The card shown when saving: every step and its risk. */
export function describeMacro(m: Pick<Macro, "name" | "description" | "steps" | "recipe" | "tools">, tools: ToolLookup): string {
  const lines: string[] = [];
  if (m.description) lines.push(m.description, "");
  if (m.steps) {
    m.steps.forEach((s, i) => {
      const risk = tools.risk(s.tool);
      const args = Object.entries(s.args ?? {}).map(([k, v]) => `${k}: ${typeof v === "string" ? v : JSON.stringify(v)}`).join(", ");
      lines.push(`${i + 1}. ${s.tool}${args ? ` (${truncate(args, 160)})` : ""}${risk && risk !== "safe" ? ` [${risk}${risk === "dangerous" ? ", asks every time" : ""}]` : ""}`);
    });
  } else {
    lines.push(`Instructions: ${truncate(m.recipe ?? "", 600)}`, "", `May use: ${(m.tools ?? []).map((t) => `${t}${tools.risk(t) && tools.risk(t) !== "safe" ? ` [${tools.risk(t)}]` : ""}`).join(", ")}`);
  }
  return lines.join("\n");
}

/** Checks a macro before it is saved; throws a ToolError naming what's wrong. */
export function checkMacro(a: { name: string; steps?: MacroStep[]; recipe?: string; tools?: string[] }, tools: ToolLookup): void {
  if (!a.name?.trim()) throw new ToolError("Give the macro a name.");
  if (a.name.length > 60) throw new ToolError("Keep the macro's name under 60 characters.");
  const hasSteps = Array.isArray(a.steps) && a.steps.length > 0;
  const hasRecipe = typeof a.recipe === "string" && a.recipe.trim().length > 0;
  if (hasSteps === hasRecipe) throw new ToolError("Give either steps (fixed tool calls) or a recipe (instructions with a list of tools), not both.");
  if (hasSteps) {
    if (a.steps!.length > MAX_STEPS) throw new ToolError(`At most ${MAX_STEPS} steps.`);
    a.steps!.forEach((s, i) => {
      if (!s || typeof s.tool !== "string") throw new ToolError(`Step ${i + 1} has no tool.`);
      if (MACRO_TOOLS.has(s.tool)) throw new ToolError(`Step ${i + 1}: a macro can't ${s.tool.replace(/_/g, " ")}.`);
      if (!tools.risk(s.tool)) throw new ToolError(`Step ${i + 1}: there's no tool called ${s.tool}.`);
      // {{input}} is filled at run time; check the step with a stand-in value.
      const err = tools.validate(s.tool, fillInput(s.args ?? {}, "x"));
      if (err) throw new ToolError(`Step ${i + 1} (${s.tool}): ${err}`);
    });
  } else {
    if (a.recipe!.length > 2000) throw new ToolError("Keep the recipe under 2000 characters.");
    if (!a.tools?.length) throw new ToolError("A recipe needs the list of tools it may use.");
    if (a.tools.length > 15) throw new ToolError("At most 15 tools for a recipe.");
    for (const t of a.tools) {
      if (MACRO_TOOLS.has(t)) throw new ToolError(`A macro can't ${t.replace(/_/g, " ")}.`);
      if (!tools.risk(t)) throw new ToolError(`There's no tool called ${t}.`);
    }
  }
}

/** How a recipe runs: a model loop limited to its tools (core supplies it), or why there's none. */
export type RecipeBrain = { label: string; run(r: { prompt: string; tools: string[]; exec(name: string, args: unknown): Promise<{ ok: boolean; result: ToolResult }>; signal: AbortSignal }): Promise<string> } | { wait: string };

export const RECIPE_MAX_CALLS = 30;

export function macroTools(store: MacroStore, d: { tools: ToolLookup; recipeBrain: (choice?: ToolContext["taskModel"]) => Promise<RecipeBrain> }): ToolDef[] {
  const stepSchema: JsonSchema = {
    type: "object",
    properties: {
      tool: { type: "string" },
      args: { type: "object", description: "The tool's arguments; strings may use {{input}}" },
    },
    required: ["tool"],
  };
  const save = defineTool<{ name: string; description?: string; steps?: MacroStep[]; recipe?: string; tools?: string[] }>({
    name: "save_macro",
    description:
      "Save a task as a named macro: steps (fixed tool calls; string args may use {{input}}), or recipe + tools (instructions, only those tools) when steps depend on what it finds. The user approves it. Scheduled: set_routine with prompt 'Run the macro \"<name>\".'",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string" },
        steps: { type: "array", items: stepSchema },
        recipe: { type: "string" },
        tools: { type: "array", items: { type: "string" } },
      },
      required: ["name"],
    },
    risk: "risky",
    alwaysConfirm: true,
    async prepare(a) {
      checkMacro(a, d.tools);
      const replaced = !!store.find(a.name).hit && store.find(a.name).hit!.name.toLowerCase() === a.name.trim().toLowerCase();
      return { title: `${replaced ? "Replace" : "Save"} the macro "${a.name.trim()}"?`, detail: describeMacro(a, d.tools) };
    },
    label: (a) => `Saving the macro ${String(a.name ?? "")}`,
    async run(a, ctx) {
      checkMacro(a, d.tools);
      const { macro, replaced } = store.put({
        name: a.name.trim(),
        ...(a.description?.trim() ? { description: a.description.trim() } : {}),
        ...(a.steps?.length ? { steps: a.steps.map((s) => ({ tool: s.tool, args: s.args ?? {} })) } : { recipe: a.recipe!.trim(), tools: [...new Set(a.tools)] }),
        savedMode: ctx.settings().autonomy,
      });
      const n = macro.steps ? `${macro.steps.length} step${macro.steps.length === 1 ? "" : "s"}` : `a recipe with ${macro.tools!.length} tool${macro.tools!.length === 1 ? "" : "s"}`;
      return { text: `${replaced ? "Replaced" : "Saved"} the macro "${macro.name}" (${n}). Run it with the macro tool${usesInput(macro) ? ", giving input" : ""}.`, summary: `Saved the macro ${macro.name}` };
    },
  });

  const macro = defineTool<{ action: "run" | "list" | "delete"; name?: string; input?: string }>({
    name: "macro",
    description: "Run a saved macro by name (input fills its {{input}}), list them, or delete one.",
    parameters: {
      type: "object",
      properties: { action: { type: "string", enum: ["run", "list", "delete"] }, name: { type: "string" }, input: { type: "string" } },
      required: ["action"],
    },
    risk: "safe",
    check: (a) => (a.action === "delete" ? { risk: "risky" as const } : undefined),
    timeoutMs: 15 * 60_000,
    label: (a) => (a.action === "list" ? "Listing macros" : `${a.action === "delete" ? "Deleting" : "Running"} the macro ${String(a.name ?? "")}`),
    async run(a, ctx) {
      if (a.action === "list") {
        const all = store.list();
        if (!all.length) return "No macros saved yet.";
        return all.map((m) => `• ${m.name}${m.description ? ` — ${m.description}` : ""}: ${m.steps ? m.steps.map((s) => s.tool).join(" → ") : `recipe using ${(m.tools ?? []).join(", ")}`}${m.runs ? ` (run ${m.runs}×)` : ""}`).join("\n");
      }
      if (!a.name?.trim()) throw new ToolError("Which macro?");
      const { hit, options } = store.find(a.name!);
      if (!hit) throw new ToolError(options.length ? `Which macro? ${options.map((m) => m.name).join(", ")}.` : `There's no macro called "${a.name}".${store.list().length ? ` Saved: ${store.list().map((m) => m.name).join(", ")}.` : ""}`);
      if (a.action === "delete") {
        store.remove(hit.id);
        return { text: `Deleted the macro "${hit.name}".`, summary: `Deleted the macro ${hit.name}` };
      }
      if (!ctx.callTool) throw new ToolError("Macros only run inside a chat.");
      const limits = { stricter: hit.savedMode, askDangerous: true };
      store.markRun(hit.id);
      if (hit.steps) {
        if (usesInput(hit) && !a.input?.trim()) throw new ToolError(`The macro "${hit.name}" needs input (what to fill in for {{input}}).`);
        const done: string[] = [];
        for (const [i, step] of hit.steps.entries()) {
          if (ctx.signal.aborted) return `Stopped after ${i} of ${hit.steps.length} steps.`;
          const r = await ctx.callTool(step.tool, fillInput(step.args, a.input ?? ""), limits);
          done.push(`${i + 1}. ${step.tool}: ${truncate(r.result.text.replace(/\s+/g, " "), 200)}`);
          if (!r.ok) return `The macro "${hit.name}" stopped at step ${i + 1} of ${hit.steps.length}.\n${done.join("\n")}`;
        }
        return { text: `Ran the macro "${hit.name}" (${hit.steps.length} steps).\n${done.join("\n")}`, summary: `Ran the macro ${hit.name}` };
      }
      const brain = await d.recipeBrain(ctx.taskModel);
      if ("wait" in brain) throw new ToolError(`Can't run the macro "${hit.name}" now: ${brain.wait}`);
      let calls = 0;
      const allow = new Set(hit.tools ?? []);
      const prompt = `Follow this saved procedure for the user now, using only the tools you have. Don't ask questions; if something is missing, stop and say what.\n\nProcedure "${hit.name}": ${hit.recipe}${a.input ? `\n\nInput: ${a.input}` : ""}\n\nWhen done, reply in under 100 words with what you did and found.`;
      try {
        const text = await brain.run({
          prompt,
          tools: [...allow],
          signal: ctx.signal,
          exec: async (name, args) => {
            if (++calls > RECIPE_MAX_CALLS) return { ok: false, result: { text: `Limit of ${RECIPE_MAX_CALLS} tool calls reached; finish now.` } };
            return ctx.callTool!(name.replace(/^mcp__[^_]+__/, ""), args, { ...limits, allow });
          },
        });
        return { text: `${text.trim() || "Done."}\n\n(The macro "${hit.name}", ${calls} tool call${calls === 1 ? "" : "s"}, ${brain.label}.)`, summary: `Ran the macro ${hit.name}` };
      } catch (e) {
        throw new ToolError(`The macro "${hit.name}" failed: ${errMsg(e)}`);
      }
    },
  });

  return [save, macro] as ToolDef[];
}
