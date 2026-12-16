/**
 * `more_tools`: the local GPU model's way to the tool families it sees folded into one (providers/budget.ts
 * LOCAL_GATEWAY_TOOLS keeps them out of its 15k prompt). Hidden: cloud brains never see it, they get each tool as
 * itself. A dispatcher (ToolDef.route), so the real tool's validation, risk, confirmation, taint and activity apply
 * exactly as if it had been called directly.
 */
import { LOCAL_GATEWAY, LOCAL_GATEWAY_TOOLS } from "../providers/budget.ts";
import { ToolError, type ToolDef } from "./types.ts";

const parse = (v: unknown): unknown => {
  if (typeof v !== "string") return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
};

/** `lookup`: the registry's get (to say what a tool takes when the call left its arguments out). */
export function localGatewayTool(lookup: (name: string) => ToolDef | undefined): ToolDef {
  const names = Object.keys(LOCAL_GATEWAY_TOOLS);
  return {
    name: LOCAL_GATEWAY,
    description: "More tools (the local model's gateway).",
    parameters: { type: "object", properties: { tool: { type: "string", enum: names }, args: { type: "object" } }, required: ["tool"] },
    risk: "safe",
    hidden: true,
    label: () => "Working",
    route(raw) {
      const a = parse(raw);
      if (!a || typeof a !== "object" || Array.isArray(a)) throw new ToolError(`Say which tool (${names.join(", ")}) and its args.`);
      const { tool, args, ...rest } = a as Record<string, unknown>;
      const name = String(tool ?? "").trim();
      if (!Object.hasOwn(LOCAL_GATEWAY_TOOLS, name)) throw new ToolError(`No tool "${name}" here. Tools: ${names.join(", ")}.`);
      const t = lookup(name);
      if (!t) throw new ToolError(`"${name}" isn't available right now.`);
      let inner = parse(args);
      if (inner === undefined || inner === null || inner === "") inner = rest;
      const req = (t.parameters as { required?: string[] }).required ?? [];
      const given = inner && typeof inner === "object" ? Object.keys(inner as object) : [];
      if (req.some((k) => !given.includes(k))) {
        // The model only saw a signature: give it the real parameters to try again with.
        throw new ToolError(`${name} needs ${req.join(", ")}. Its parameters: ${JSON.stringify((t.parameters as { properties?: unknown }).properties ?? {}).slice(0, 1200)}. ${t.description.slice(0, 400)}`);
      }
      return { name, args: inner };
    },
    async run() {
      throw new ToolError("Say which tool to use.");
    },
  };
}
