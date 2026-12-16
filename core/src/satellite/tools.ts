/**
 * Tools of a paired PC (satellite), as seen by the MAIN PC's brain.
 *
 * A satellite advertises its own PC tools in hello.tools under their plain names ("open_app",
 * "run_powershell", …). The main PC exposes each one under a per-device prefix — a short slug of the
 * device name, e.g. "laptop_open_app" — so they never collide with the main PC's own tools or another
 * PC's, and the description says which machine it acts on. Calls are proxied over the hub (tool.invoke)
 * and the satellite runs them with its own tool implementations.
 *
 * Autonomy and confirmation are decided HERE, on the main PC (it knows the model tier), with the
 * advertised risk floored by the main PC's own risk table for well-known names; a dangerous call may be
 * approved on the main PC or on the satellite it runs on (ConfirmRequest.approveDevice).
 */
import type { Risk, ToolSpec } from "@jarvis/protocol";
import type { PhoneInvoker, PhoneToolSource } from "../tools/runner.ts";
import { describeArgs, humanize } from "../tools/runner.ts";
import { ToolError, type ToolDef } from "../tools/types.ts";

/** Tools a satellite PC offers to the main PC (screenshot is left out: tool.result carries text only). */
export const SATELLITE_TOOL_NAMES = new Set([
  "open_app",
  "open_target",
  "system_status",
  "set_volume",
  "media_control",
  "clipboard_read",
  "clipboard_write",
  "list_windows",
  "focus_window",
  "type_text",
  "lock_pc",
  "sleep_pc",
  "run_powershell",
  "find_files",
  "read_file",
  "write_file",
]);

/** Minimum risk on the main PC for well-known PC tools, whatever the satellite advertises. */
const MIN_RISK: Record<string, Risk> = {
  run_powershell: "dangerous",
  sleep_pc: "dangerous",
  write_file: "risky",
  lock_pc: "risky",
  type_text: "risky",
  clipboard_write: "risky",
};
const RISK_ORDER: Risk[] = ["safe", "risky", "dangerous"];
const maxRisk = (a: Risk, b: Risk): Risk => (RISK_ORDER.indexOf(a) >= RISK_ORDER.indexOf(b) ? a : b);

const TOOL_NAME_RE = /^[a-z][a-z0-9_]{1,40}$/;

/**
 * Short, model-friendly prefix from a device name: lowercase letters/digits, ≤ 12 chars. Never "phone…"
 * (phone_ tools have their own approval rules) and never empty.
 */
export function pcSlug(name: string): string {
  let s = String(name ?? "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[^a-z0-9]+/g, "");
  if (/laptop|notebook/.test(s) && s.length > 12) s = "laptop";
  s = s.slice(0, 12);
  if (!s || /^[0-9]/.test(s)) s = `pc${s}`.slice(0, 12);
  if (s.startsWith("phone")) s = `pc${s}`.slice(0, 12);
  return s;
}

export type PcToolDef = ToolDef & { deviceId: string };

/** One proxied tool. `spec` is what the satellite advertised (plain name). */
export function pcToolDef(spec: ToolSpec, slug: string, src: { deviceId: string; deviceName: string }, invoke: PhoneInvoker): PcToolDef {
  const name = `${slug}_${spec.name}`;
  const risk = maxRisk(RISK_ORDER.includes(spec.risk) ? spec.risk : "risky", MIN_RISK[spec.name] ?? "safe");
  const params = spec.parameters?.type === "object" ? spec.parameters : { type: "object" as const, properties: {} };
  const who = src.deviceName;
  const long = spec.name === "run_powershell" || spec.name === "find_files" || spec.name === "open_app";
  return {
    name,
    hidden: true,
    deviceId: src.deviceId,
    deviceName: src.deviceName,
    baseName: spec.name,
    description: `Acts on ${who}, the user's other PC (NOT this one). ${String(spec.description ?? "").slice(0, 1500)}`,
    parameters: params as ToolDef["parameters"],
    risk,
    label: () => `${humanize(spec.name)} on ${who}`,
    confirm: (a) => ({ title: `${humanize(spec.name)} on ${who}?`, detail: describeArgs(a) }),
    timeoutMs: long ? 135_000 : 45_000,
    async run(args, ctx) {
      const r = await invoke(src.deviceId, spec.name, args, ctx.signal, long ? 130_000 : 40_000);
      if (!r.ok) throw new ToolError((r.result || `${who} couldn't do that.`).replace(/\bthe phone\b/gi, who));
      return r.result || "Done.";
    },
  };
}

/**
 * The one tool the model sees for a paired PC: `on_<slug>` with the name of one of this PC's own tools and the
 * arguments it takes here. The runner routes the call to the hidden `<slug>_<tool>` def, whose risk, confirmation
 * and activity apply unchanged. Lenient about what small models send: "laptop_open_app" or "Open App" for the
 * tool, args as a JSON string, or the arguments put next to `tool` instead of inside `args`.
 */
export function pcDispatchDef(slug: string, deviceName: string, defs: PcToolDef[], deviceId?: string): ToolDef {
  const names = defs.map((d) => d.baseName!);
  const norm = (s: string) => s.toLowerCase().replace(/[\s-]+/g, "_");
  return {
    name: slug,
    ...(deviceId ? { deviceId, deviceName } : {}),
    description: `Anything the user asks to do on ${deviceName}, their other PC (not this one): open apps or links, volume, media, lock, sleep, battery and status, windows, typing, clipboard, files, PowerShell. tool: the tool you'd use here; args: its arguments, e.g. tool "open_app", args {"name": "spotify"}.`,
    parameters: {
      type: "object",
      properties: {
        tool: { type: "string", enum: names },
        args: { type: "object" },
      },
      required: ["tool"],
    },
    risk: "safe",
    label: () => `Using ${deviceName}`,
    route(raw) {
      let a: unknown = raw;
      if (typeof a === "string") {
        try {
          a = JSON.parse(a);
        } catch {}
      }
      if (!a || typeof a !== "object" || Array.isArray(a)) throw new ToolError(`Say which tool to use on ${deviceName} (tool) and its arguments (args).`);
      const { tool, args, ...rest } = a as Record<string, unknown>;
      let base = norm(String(tool ?? "").trim());
      for (const p of [`${slug}_`, `on_${slug}_`]) if (base.startsWith(p)) base = base.slice(p.length);
      if (!names.includes(base)) throw new ToolError(`${deviceName} has no tool "${String(tool ?? "")}". Its tools: ${names.join(", ")}.`);
      let inner: unknown = args;
      if (typeof inner === "string") {
        try {
          inner = JSON.parse(inner);
        } catch {}
      }
      if (inner === undefined || inner === null || inner === "") inner = rest;
      return { name: `${slug}_${base}`, args: inner };
    },
    async run() {
      throw new ToolError(`Say which tool to use on ${deviceName}.`);
    },
  };
}

/**
 * Safety net for "lock my laptop" answered with this PC's own lock_pc: when the user's message names exactly one
 * paired PC (a word of its name that isn't also in this PC's name) and doesn't point at this PC ("this PC", "here"),
 * a call to this PC's version of one of that PC's tools goes to that PC instead. Returns the hidden tool's name.
 */
export function pcRedirect(name: string, userText: string | undefined, dispatchers: ToolDef[], selfName: string): string | undefined {
  if (!userText || !SATELLITE_TOOL_NAMES.has(name) || !dispatchers.length) return undefined;
  const text = userText.toLowerCase();
  if (/\b(this|my main|the main) (pc|computer|machine|desktop)\b|\bhere\b/.test(text)) return undefined;
  const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 4);
  const self = new Set(words(selfName));
  const hits = dispatchers.filter((d) => {
    const ws = words(d.deviceName ?? "").filter((w) => !self.has(w));
    return ws.some((w) => new RegExp(`\\b${w}('?s)?\\b`).test(text));
  });
  if (hits.length !== 1) return undefined;
  const d = hits[0]!;
  const enumOf = (d.parameters.properties?.tool as { enum?: string[] } | undefined)?.enum ?? [];
  return enumOf.includes(name) ? `${d.name}_${name}` : undefined;
}

/**
 * Turn the hub's device tool sources into registry sources: phones pass through unchanged; each paired
 * PC (kind "pc", newest connection per device) gets a unique slug and prebuilt proxy defs.
 */
export function withPcTools(sources: (PhoneToolSource & { kind?: string })[], invoke: PhoneInvoker): PhoneToolSource[] {
  const out: PhoneToolSource[] = [];
  const pcs = new Map<string, PhoneToolSource & { kind?: string }>();
  for (const s of sources) {
    if (s.kind !== "pc") {
      out.push(s);
      continue;
    }
    const prev = pcs.get(s.deviceId);
    if (!prev || prev.connectedAt < s.connectedAt) pcs.set(s.deviceId, s);
  }
  const used = new Set<string>();
  // Oldest connection keeps the plain slug; later PCs with the same name get "2", "3", …
  for (const s of [...pcs.values()].sort((a, b) => a.connectedAt - b.connectedAt)) {
    const base = pcSlug(s.deviceName);
    let slug = base;
    for (let n = 2; used.has(slug); n++) slug = `${base.slice(0, 10)}${n}`;
    used.add(slug);
    const defs = s.tools.filter((t) => t && typeof t.name === "string" && TOOL_NAME_RE.test(t.name) && SATELLITE_TOOL_NAMES.has(t.name)).map((t) => pcToolDef(t, slug, s, invoke));
    out.push({ ...s, defs: defs.length ? [pcDispatchDef(slug, s.deviceName, defs, s.deviceId), ...defs] : defs });
  }
  return out;
}
