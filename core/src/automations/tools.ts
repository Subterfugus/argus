import type { AutomationRule, JsonSchema } from "@jarvis/protocol";
import { defineTool, ToolError, type ToolDef } from "../tools/types.ts";
import type { Automations } from "./index.ts";
import { cleanRule, describeRule } from "./rules.ts";

const str: JsonSchema = { type: "string" };
const bool: JsonSchema = { type: "boolean" };
const integer: JsonSchema = { type: "integer" };
const choice = (...values: string[]): JsonSchema => ({ type: "string", enum: values });

const schema: JsonSchema = {
  type: "object", required: ["label", "trigger", "actions"],
  properties: {
    label: str,
    trigger: {
      type: "object", required: ["kind"], properties: {
        kind: choice("download", "app", "game", "place", "agent", "mail"),
        name: { ...str, description: "App process name, or optional substring of download filename or T3 project/thread." },
        where: choice("home", "work"), on: choice("arrive", "leave"),
        state: choice("finished", "failed", "waiting"), count: { ...integer, description: "Consecutive failures on one T3 thread (1-10)." },
        from: { ...str, description: "Exact sender email." }, subject: { ...str, description: "Subject contains." },
      },
    },
    actions: {
      type: "array", description: "1-5 ordered steps. notify: optional text. gaming: enabled until changed. quiet: minutes. lights: room and on. save_pdfs: new mail only, to Receipts.",
      items: { type: "object", required: ["kind"], properties: {
        kind: choice("notify", "gaming", "quiet", "lights", "save_pdfs"),
        text: str, enabled: bool, minutes: integer, room: str, on: bool,
      } },
    },
    once: { ...bool, description: "True for 'this download' or 'next time'. Otherwise repeats." },
    days: { type: "array", items: integer, description: "Sunday=0 ... Saturday=6." },
    start: { ...str, description: "Optional local HH:MM window, also set end." }, end: str,
  },
};

interface Args extends Record<string, unknown> {
  action: "create" | "list" | "test" | "pause" | "resume" | "remove";
  id?: string;
  rule?: AutomationRule;
}

export function automationTool(service: Automations): ToolDef {
  const find = (a: Args) => {
    const item = service.list().find((s) => s.id === a.id);
    if (!item) throw new ToolError("Use automation list to find the exact automation id.");
    return item;
  };
  const rule = (a: Args) => {
    if (!a.rule) throw new ToolError("Give the event rule to create or test.");
    return cleanRule(a.rule);
  };
  const reviewed = new WeakMap<Args, string>();
  return defineTool<Args>({
    name: "automation",
    description: "When an event happens, automatically run fixed actions on the main PC. Use for new downloads, opening apps, games, arriving/leaving, T3 agent changes or incoming mail. Use set_routine for schedules. Test only previews. List before changing by id.",
    parameters: { type: "object", required: ["action"], properties: {
      action: choice("create", "list", "test", "pause", "resume", "remove"), id: str, rule: schema,
    } },
    risk: "safe",
    label: (a) => a.action === "list" ? "Checking automations" : a.action === "test" ? "Previewing an automation" : "Changing automations",
    check: (a) => a.action === "list" || a.action === "test" ? undefined : { risk: "risky", always: true },
    async prepare(a) {
      if (a.action === "list" || a.action === "test") return { title: "Check automations?", detail: a.action === "test" ? describeRule(rule(a)) : "List saved rules." };
      const r = a.action === "create" ? rule(a) : find(a);
      const summary = describeRule(r);
      reviewed.set(a, summary);
      const verb = { create: "Create", pause: "Pause", resume: "Resume", remove: "Remove" }[a.action];
      const auto = a.action === "create" || a.action === "resume";
      return { title: `${verb} “${r.label}”?`, detail: `${summary}${auto ? "\n\nThese steps will run automatically without asking again." : ""}` };
    },
    timeoutMs: 45_000,
    async run(a, ctx) {
      if (a.action === "list") {
        const rows = service.list().map((s) => `${s.id} · ${s.label}${s.paused ? " (paused)" : ""} · ${s.summary}${s.history.length ? " · Last run " + s.history[0].status : ""}`);
        return { text: rows.join("\n") || "No automations set.", noActivity: true };
      }
      if (a.action === "test") return { text: service.preview(rule(a)), noActivity: true };
      if (!ctx.confirmed) throw new ToolError("Approve the automation on its card first.");
      if (a.action === "create") {
        const item = await service.save(rule(a), undefined, ctx.signal);
        return `Created ${item.label} (${item.id}). ${item.summary}. Manage it in Activity → Automations.`;
      }
      const s = find(a);
      if (s.summary !== reviewed.get(a)) throw new ToolError("That automation changed while waiting for approval. Review it again.");
      if (a.action === "remove") service.remove(s.id);
      else service.pause(s.id, a.action === "pause");
      return `${s.label} ${a.action === "remove" ? "removed" : a.action === "pause" ? "paused" : "resumed"}.`;
    },
  });
}
