/**
 * Tool registry (static tools + tools advertised by connected phones) and the ToolRunner that every
 * provider goes through: validation → autonomy decision → confirmation → execution with timeout →
 * UI events. Never throws; failures become readable result text for the model.
 */
import type { AutonomyMode, AutonomyTier, ImageVisual, Risk, Settings, ToolCallView, ToolSpec } from "@jarvis/protocol";
import { approvalScope, decideCall, isFileTool, phoneIsPc } from "../autonomy.ts";
import type { Logger } from "../util/log.ts";
import { errMsg, shortId, truncate } from "../util/misc.ts";
import { ToolError, toSpec, type CallCheck, type NestedCallOpts, type ToolContext, type ToolDef, type ToolResult } from "./types.ts";
import { validateArgs } from "./validate.ts";
import { LOCKED_REFUSAL, lockedRefusal } from "../locked.ts";

/** Tools inside tools (a macro running a step that is itself a browser task) stop at this depth. */
const MAX_NESTING = 3;

/** A picture bigger than this (base64 characters) stays with the model only: it is stored with the chat. */
export const MAX_SHOWN_IMAGE = 400_000;

/**
 * ADDITIVE (1.15): a tool's picture (ToolResult.images, e.g. a screenshot of a tab in Argus's Chrome) as the call's
 * in-chat visual, so the user sees what Argus saw. One picture, JPEG or PNG, at most MAX_SHOWN_IMAGE; older clients
 * skip the unknown kind. Computer use's own steps never get here (they don't go through the runner).
 */
export function imageVisual(result: ToolResult): ImageVisual | undefined {
  const img = result.images?.length === 1 ? result.images[0] : undefined;
  if (!img || !/^image\/(?:jpeg|png)$/.test(img.mime) || !img.base64 || img.base64.length > MAX_SHOWN_IMAGE) return undefined;
  // The text's first line, without what only the model needs: a tab's handle ("t2 · ") and "The image is attached."
  const alt = truncate(
    result.text
      .split("\n")[0]!
      .replace(/\bt\d+ · /, "")
      .replace(/\s*The image is attached\.?\s*$/i, "")
      .trim(),
    160,
  );
  return { kind: "image", base64: img.base64, mime: img.mime as ImageVisual["mime"], ...(alt ? { alt } : {}) };
}
const MODE_ORDER: AutonomyMode[] = ["full", "auto", "confirm-risky", "confirm-all"];
/** The stricter of two autonomy modes (a macro never runs under more autonomy than it was saved with). */
export function stricterMode(a: AutonomyMode, b: AutonomyMode): AutonomyMode {
  return MODE_ORDER.indexOf(a) >= MODE_ORDER.indexOf(b) ? a : b;
}

export interface PhoneToolSource {
  deviceId: string;
  deviceName: string;
  tools: ToolSpec[];
  connectedAt: number;
  /** ADDITIVE (satellite): prebuilt proxy tools (a paired PC's namespaced tools). When set, they are
   *  used instead of turning `tools` into phone_ tools, and never replace a built-in tool. */
  defs?: ToolDef[];
}

export type PhoneInvoker = (deviceId: string, name: string, args: Record<string, unknown>, signal: AbortSignal, timeoutMs: number) => Promise<{ ok: boolean; result: string }>;

/** Minimum risk for well-known phone tools, regardless of what the phone advertises. */
const PHONE_MIN_RISK: Record<string, Risk> = {
  phone_send_sms: "dangerous",
  phone_reply: "dangerous",
  phone_call: "risky",
  phone_shell: "dangerous",
};
/** Phone tools whose results are other people's words (ToolDef.untrusted). */
const PHONE_UNTRUSTED: Record<string, string> = {
  phone_messages: "messages someone sent you",
  phone_notifications: "your phone's notifications",
};
/**
 * Descriptions the PC gives well-known phone tools, whatever the phone's app version advertises. phone_call is
 * the user-talks half of the calls split (call_and_talk, calls/manager.ts, is the Argus-talks half): phones up to
 * 1.4.0 described it as a generic "Place a phone call … to a contact name or a phone number", which the local
 * model read as THE call tool (and dialled the phone's own number for "call me and say hi"). Same text as
 * PhoneTools.kt; pinned by calls-routing.test.ts.
 */
export const PHONE_CALL_DESCRIPTION =
  "Dial a phone number or contact on the user's phone and hand the call to the USER, who talks on it themselves; Argus says nothing on this call. " +
  'Only for "call X for me" / "I want to talk to X". If you should say, ask or tell the person anything, use call_and_talk instead.';
/** Shorter text for the wordiest phone tools (phones advertise ~2-3x this); every token here is in every local prompt. */
const PHONE_SHELL_DESCRIPTION =
  "Run a shell command on the user's Android phone (sh -c, toybox) and return the exit code and output (last ~8000 characters). " +
  "It runs in the Argus app's sandbox with no root or adb privileges: getprop, df, ps, ping and /proc reads work; pm, am, cmd, settings, dumpsys, input and other apps' data are blocked. " +
  "Non-interactive. Prefer the dedicated phone_* tools.";
const PHONE_LOCATION_DESCRIPTION = "The phone's current location: latitude/longitude, accuracy, fix age and street address (it says so when only approximate location is allowed).";
const PHONE_DESCRIPTIONS: Record<string, string> = { phone_call: PHONE_CALL_DESCRIPTION, phone_shell: PHONE_SHELL_DESCRIPTION, phone_location: PHONE_LOCATION_DESCRIPTION };
const phoneDescription = (name: string, spec: ToolSpec) => PHONE_DESCRIPTIONS[name] ?? spec.description;
/** The confirm card's title: a chat reply names who and which app (the detail lists the exact text). */
function phoneConfirmTitle(name: string, a: Record<string, unknown>, deviceName: string): string {
  if (name === "phone_reply" && typeof a.to === "string" && typeof a.app === "string") return `Reply to ${a.to} on ${a.app} (${deviceName})?`;
  return `${humanize(name.replace(/^phone_/, ""))} on ${deviceName}?`;
}

/**
 * Phone round-trip budget: phone_shell runs up to its own timeout_seconds (max 120 s) plus slack; a text waits out
 * the phone's 5 s Undo and then up to 30 s for the network's answer.
 */
export function phoneInvokeTimeoutMs(name: string, args: Record<string, unknown>): number {
  if (name === "phone_send_sms") return 40_000;
  if (name !== "phone_shell") return 25_000;
  const s = Math.max(1, Math.min(120, Math.round(Number(args.timeout_seconds) || 20)));
  return (s + 10) * 1000;
}
const RISK_ORDER: Risk[] = ["safe", "risky", "dangerous"];
const maxRisk = (a: Risk, b: Risk): Risk => (RISK_ORDER.indexOf(a) >= RISK_ORDER.indexOf(b) ? a : b);

function phoneToolDef(spec: ToolSpec, src: PhoneToolSource, invoke: PhoneInvoker): ToolDef {
  const name = spec.name.startsWith("phone_") ? spec.name : `phone_${spec.name}`;
  const risk = maxRisk(RISK_ORDER.includes(spec.risk) ? spec.risk : "risky", PHONE_MIN_RISK[name] ?? "safe");
  const params = spec.parameters?.type === "object" ? spec.parameters : { type: "object" as const, properties: {} };
  return {
    name,
    deviceId: src.deviceId,
    deviceName: src.deviceName,
    description: `${phoneDescription(name, spec)} (Runs on ${src.deviceName}.)`,
    parameters: params as ToolDef["parameters"],
    risk,
    ...(PHONE_UNTRUSTED[name] ? { untrusted: PHONE_UNTRUSTED[name] } : {}),
    label: () => `${humanize(name.replace(/^phone_/, ""))} on ${src.deviceName}`,
    confirm: (a) => ({ title: phoneConfirmTitle(name, a, src.deviceName), detail: describeArgs(a) }),
    timeoutMs: name === "phone_shell" ? 135_000 : name === "phone_send_sms" ? 45_000 : 30_000,
    async run(args, ctx) {
      // The phone executes its own (unprefixed or prefixed) name exactly as advertised.
      const r = await invoke(src.deviceId, spec.name, args, ctx.signal, phoneInvokeTimeoutMs(name, args));
      if (!r.ok) throw new ToolError(r.result || "The phone couldn't do that.");
      return r.result || "Done.";
    },
  };
}

/**
 * The same phone tool advertised by two or more connected phones: one tool with a `device` argument,
 * so the model can pick the phone the user named ("on my S21 FE"). Without it, the phone that connected
 * most recently runs it. (Before 1.3 only the most recently connected phone's tools existed at all.)
 */
function multiPhoneToolDef(spec: ToolSpec, srcs: PhoneToolSource[], invoke: PhoneInvoker): ToolDef {
  const base = phoneToolDef(spec, srcs[0]!, invoke);
  const names = srcs.map((s) => s.deviceName);
  const pick = (a: Record<string, unknown>): PhoneToolSource => {
    const want = typeof a.device === "string" ? a.device.trim().toLowerCase() : "";
    if (!want) return srcs[0]!;
    const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9+]/g, "");
    const w = norm(want);
    const hit =
      srcs.find((s) => s.deviceName.toLowerCase() === want) ??
      srcs.find((s) => norm(s.deviceName) === w) ??
      srcs.find((s) => w && (norm(s.deviceName).includes(w) || w.includes(norm(s.deviceName))));
    if (!hit) throw new ToolError(`There's no connected phone called "${a.device}". Connected: ${names.join(", ")}.`);
    return hit;
  };
  const strip = (a: Record<string, unknown>) => {
    const { device: _d, ...rest } = a;
    return rest;
  };
  const props = (base.parameters.properties ?? {}) as Record<string, unknown>;
  return {
    ...base,
    description: `${phoneDescription(base.name, spec)} (Runs on ${names.join(" or ")}: set device when the user names one, default ${names[0]}.)`,
    parameters: {
      ...base.parameters,
      properties: { ...props, device: { type: "string", enum: names } },
    } as ToolDef["parameters"],
    label: (a) => {
      let n = names[0];
      try {
        n = pick(a).deviceName;
      } catch {}
      return `${humanize(base.name.replace(/^phone_/, ""))} on ${n}`;
    },
    confirm: (a) => {
      let n = names[0];
      try {
        n = pick(a).deviceName;
      } catch {}
      return { title: phoneConfirmTitle(base.name, a, n), detail: describeArgs(strip(a)) };
    },
    async run(args, ctx) {
      const src = pick(args);
      const r = await invoke(src.deviceId, spec.name, strip(args), ctx.signal, phoneInvokeTimeoutMs(base.name, args));
      if (!r.ok) throw new ToolError(r.result || `${src.deviceName} couldn't do that.`);
      return r.result || "Done.";
    },
  };
}

export function humanize(name: string): string {
  const s = name.replace(/_/g, " ");
  return s.charAt(0).toUpperCase() + s.slice(1);
}

export function describeArgs(a: Record<string, unknown>): string {
  return Object.entries(a)
    .map(([k, v]) => `${humanize(k)}: ${typeof v === "string" ? v : JSON.stringify(v)}`)
    .join("\n");
}

export class ToolRegistry {
  private staticTools = new Map<string, ToolDef>();

  constructor(
    private phones: () => PhoneToolSource[],
    private invoke: PhoneInvoker,
  ) {}

  register(tools: ToolDef[]): void {
    for (const t of tools) this.staticTools.set(t.name, t);
  }

  all(): ToolDef[] {
    const out = new Map<string, ToolDef>();
    for (const t of this.staticTools.values()) {
      try {
        if (t.available && !t.available()) continue;
      } catch {
        continue;
      }
      out.set(t.name, t);
    }
    const phones = [...this.phones()].sort((a, b) => a.connectedAt - b.connectedAt);
    for (const p of phones)
      if (p.defs)
        for (const d of p.defs) {
          if (!out.has(d.name)) out.set(d.name, d);
          // A PC named like a built-in tool ("Calendar"): its one tool becomes "calendar_pc" rather than vanish.
          else if (d.route && !out.has(`${d.name}_pc`)) out.set(`${d.name}_pc`, { ...d, name: `${d.name}_pc` });
        }
    // Phone tools: one per name. When several phones offer it, the tool takes a `device` argument;
    // the most recently connected phone is the default (and its spec is the one described).
    const byName = new Map<string, { spec: ToolSpec; srcs: PhoneToolSource[] }>();
    for (const p of [...phones].reverse()) {
      if (p.defs) continue;
      for (const s of p.tools ?? []) {
        if (!s || typeof s.name !== "string") continue;
        // The call path's phone tools (dial/hang up for a call Argus talks on) and phone_core_* (place
        // reminders, parking) are for core only.
        if (s.name.startsWith("phone_callbridge_") || s.name.startsWith("phone_core_")) continue;
        const name = s.name.startsWith("phone_") ? s.name : `phone_${s.name}`;
        const g = byName.get(name);
        if (!g) byName.set(name, { spec: s, srcs: [p] });
        else if (!g.srcs.some((x) => x.deviceId === p.deviceId)) g.srcs.push(p);
      }
    }
    for (const [name, g] of byName) out.set(name, g.srcs.length > 1 ? multiPhoneToolDef(g.spec, g.srcs, this.invoke) : phoneToolDef(g.spec, g.srcs[0]!, this.invoke));
    return [...out.values()];
  }

  get(name: string): ToolDef | undefined {
    return this.all().find((t) => t.name === name);
  }

  /** What the model is offered (hidden tools stay callable through their dispatcher). */
  specs(filter?: (t: ToolDef) => boolean): ToolSpec[] {
    return this.all()
      .filter((t) => !t.hidden && (!filter || filter(t)))
      .map(toSpec);
  }
}

export interface TurnToolState {
  taskModel?: ToolContext["taskModel"];
  conversationId: string;
  /** ADDITIVE (calls): the user's message for this turn. */
  userText?: string;
  /** Where the turn's message came from (ToolContext.source). */
  source?: ToolContext["source"];
  messageId: string;
  tier: AutonomyTier;
  /** The turn came from a paired phone or PC (decideCall: standard tier, PC-side dangerous calls approved here). */
  fromDevice?: boolean;
  /** That device (a paired PC may approve its own tools). */
  deviceId?: string;
  /** Set once the turn has read outside text: what it read (ToolDef.untrusted). The runner sets it; chat.ts may
   *  start a turn with it set (a shared file, the briefing's feeds). */
  tainted?: string;
  voice: boolean;
  signal: AbortSignal;
  calls: ToolCallView[];
  emit(call: ToolCallView): void;
  /** Ask the user. Resolves true when approved, false when declined (or stopped), "timeout" when nobody answered. */
  confirm(req: { toolName: string; title: string; detail: string; risk: Risk }): Promise<boolean | "timeout">;
  /**
   * ADDITIVE (2026-11-24): tools the user approved up front for this turn (a routine's, set_routine `approve`): they
   * run without a card until the turn reads something from outside (`readOutside`); then they ask like any other
   * call. alwaysConfirm tools always ask.
   */
  preApproved?: { tools: ReadonlySet<string>; /** ADDITIVE (1.17): every risky (not dangerous) call, the user having said yes to the whole request on a phone call. */ risky?: boolean; /** ADDITIVE (1.17): these tools too, although they always ask or are rated dangerous (autonomy.ts CALL_VOICE_OK). */ named?: ReadonlySet<string> };
  /** ADDITIVE (1.17): the turn was asked for on a phone call (CallFacts.viaCall). */
  viaCall?: boolean;
  /** ADDITIVE (2026-11-24): what this turn itself has read from outside (set by the runner and the provider's own
   *  web tools), as opposed to `tainted`, which may be carried in from before the turn. */
  readOutside?: string;
  /** ADDITIVE (1.18): sent from a phone that is still locked (locked.ts): only LOCKED_TOOLS, only safe calls. */
  locked?: boolean;
}

/** What the model is told when a card ran out with nobody answering (not the same as the user saying no). */
export const NO_ANSWER =
  "No answer: nobody approved this in time (the user may not be at the PC), so it didn't run. Don't retry it now; say it's waiting for their OK and they can ask again.";

/** A finished call, reported to the activity log (which decides what to keep). */
export interface ActivityReport {
  conversationId: string;
  tool: ToolDef;
  name: string;
  label: string;
  status: "done" | "error" | "denied";
  /** Result or error text. */
  detail: string;
  result?: ToolResult;
}

export interface RunnerDeps {
  registry: ToolRegistry;
  /** Activity log hook (never throws into the runner). */
  onActivity?(r: ActivityReport): void;
  log: Logger;
  dataDir: string;
  settings(): Settings;
  isGranted(toolName: string): boolean;
  services: unknown;
  /** A call the model aimed at the wrong tool, by the user's own words (pcRedirect): the tool to run instead. */
  redirect?(name: string, turn: TurnToolState): string | undefined;
}

export class ToolRunner {
  constructor(private d: RunnerDeps) {}

  /** ToolDef.untrusted; a paired PC's tool reads what the same tool here reads (laptop_read_file is read_file). */
  private untrustedSource(tool: ToolDef): string | undefined {
    if (tool.untrusted) return tool.untrusted;
    if (!tool.baseName) return undefined;
    const local = this.d.registry.get(tool.baseName);
    return local && !local.baseName ? local.untrusted : undefined;
  }

  async exec(turn: TurnToolState, name: string, rawArgs: unknown, providerCallId?: string, nested?: NestedCallOpts & { depth: number }): Promise<{ ok: boolean; result: ToolResult }> {
    let tool = this.d.registry.get(name);
    // A dispatcher (on_laptop) becomes the tool it names, so that tool's own rules decide everything below.
    let routeError: string | undefined;
    if (tool && !tool.route && !tool.hidden && this.d.redirect) {
      try {
        const to = this.d.redirect(name, turn);
        const inner = to ? this.d.registry.get(to) : undefined;
        if (to && inner) {
          this.d.log.info("tool redirected", { from: name, to });
          name = to;
          tool = inner;
        }
      } catch {}
    }
    if (tool?.route) {
      try {
        const r = tool.route(rawArgs);
        const inner = this.d.registry.get(r.name);
        if (!inner || inner.route) throw new ToolError(`"${r.name}" isn't available right now.`);
        name = r.name;
        rawArgs = r.args;
        tool = inner;
      } catch (e) {
        routeError = e instanceof ToolError ? e.message : `${humanize(name)} failed: ${errMsg(e)}`;
      }
    }
    if (turn.taskModel && name === "ask_frontier") routeError = "Use the model chosen for this task.";
    if (nested?.allow && tool && !nested.allow.has(name)) {
      routeError = `${name} isn't one of the tools allowed here (${[...nested.allow].join(", ")}).`;
    }
    const callId = providerCallId || shortId("tc_");
    const view: ToolCallView = { id: callId, name, label: name, args: rawArgs, status: "running" };
    const upsert = () => {
      const i = turn.calls.findIndex((c) => c.id === view.id);
      if (i >= 0) turn.calls[i] = { ...view };
      else turn.calls.push({ ...view });
      turn.emit({ ...view });
    };
    const report = (status: ActivityReport["status"], detail: string, result?: ToolResult) => {
      if (!tool || !this.d.onActivity) return;
      try {
        this.d.onActivity({ conversationId: turn.conversationId, tool, name, label: view.label, status, detail, result });
      } catch {}
    };
    const fail = (msg: string, status: ToolCallView["status"] = "error", record = false) => {
      view.status = status;
      view.result = truncate(msg, 300);
      upsert();
      if (record) report(status === "denied" ? "denied" : "error", msg);
      return { ok: false, result: { text: msg } };
    };

    // A cancelled turn starts nothing new — not even the next call in a batch the model already returned.
    if (turn.signal.aborted) return fail("Cancelled before it ran.", "denied");
    if (!tool) {
      const names = this.d.registry.specs().map((t) => t.name);
      return fail(`Unknown tool "${name}". Available tools: ${names.join(", ")}`);
    }
    if (routeError) return fail(routeError);
    // A locked phone's turn: only the few tools locked.ts allows (judged on the raw arguments, so an argument it
    // refuses is refused in any form), before validation, the tool's own check or anything else can run.
    const lockedNo = turn.locked ? lockedRefusal(name, rawArgs) : null;
    if (lockedNo) {
      this.d.log.info("tool refused: the phone is locked", { tool: name });
      return fail(lockedNo, "denied", true);
    }
    const v = validateArgs(tool.parameters, rawArgs);
    if (!v.ok) return fail(`Invalid arguments for ${name}: ${v.error}. Parameters: ${JSON.stringify(tool.parameters.properties ?? {})}`);
    const args = v.value;
    view.args = args;
    try {
      view.label = tool.label(args as never) || humanize(name);
    } catch {
      view.label = humanize(name);
    }

    const settings = this.d.settings();
    const mode: AutonomyMode = nested?.stricter ? stricterMode(settings.autonomy, nested.stricter) : settings.autonomy;
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    turn.signal.addEventListener("abort", onAbort, { once: true });
    const ctx: ToolContext = {
      ...(turn.taskModel ? { taskModel: turn.taskModel } : {}),
      conversationId: turn.conversationId,
      callId,
      signal: ac.signal,
      log: this.d.log.child(name),
      dataDir: this.d.dataDir,
      settings: this.d.settings,
      voice: turn.voice,
      services: this.d.services,
      ...(turn.userText !== undefined ? { userText: turn.userText } : {}),
      ...(turn.source !== undefined ? { source: turn.source } : {}),
      ...(turn.tainted ? { tainted: turn.tainted } : {}),
      ...(turn.locked ? { locked: true } : {}),
      confirm: (card) => turn.confirm({ toolName: name, ...card }).then((r) => r === true),
      callTool: (n, a, o) => {
        const depth = (nested?.depth ?? 0) + 1;
        if (depth > MAX_NESTING) return Promise.resolve({ ok: false, result: { text: "Too many tools inside tools; stopped." } });
        const allow = nested?.allow && o?.allow ? new Set([...o.allow].filter((x) => nested.allow!.has(x))) : (o?.allow ?? nested?.allow);
        const stricter = nested?.stricter && o?.stricter ? stricterMode(nested.stricter, o.stricter) : (o?.stricter ?? nested?.stricter);
        return this.exec(turn, n, a, undefined, { depth, askDangerous: !!(o?.askDangerous || nested?.askDangerous), ...(stricter ? { stricter } : {}), ...(allow ? { allow } : {}) });
      },
      progress: (label) => {
        if (view.status !== "running" || !label) return;
        view.label = truncate(label, 140);
        upsert();
      },
    };
    let prepared: { title: string; detail: string } | undefined;
    let checked: CallCheck | undefined;
    if (tool.check || tool.prepare) {
      try {
        upsert();
        if (tool.check) checked = await tool.check(args as never, ctx);
        if (tool.prepare) prepared = await tool.prepare(args as never, ctx);
      } catch (e) {
        turn.signal.removeEventListener("abort", onAbort);
        const msg = e instanceof ToolError ? e.message : `${humanize(name)} failed: ${errMsg(e)}`;
        return fail(msg, "error", !turn.signal.aborted);
      }
    }
    const risk: Risk = checked?.risk ? maxRisk(tool.risk, checked.risk) : tool.risk;
    // ...and nothing on a locked phone's turn that would ask first, whatever the mode, the model or trustPhone.
    if (turn.locked && (risk !== "safe" || checked?.always || checked?.ask || tool.alwaysConfirm)) {
      turn.signal.removeEventListener("abort", onAbort);
      this.d.log.info("tool refused: the phone is locked", { tool: name, risk });
      return fail(LOCKED_REFUSAL, "denied", true);
    }
    // A paired PC's own tool may be approved on that PC, so it isn't "this PC only" for that PC's own turns.
    const ownTool = !!turn.deviceId && !!tool.baseName && tool.deviceId === turn.deviceId;
    const { decision, why } = decideCall({
      mode,
      tier: turn.tier,
      risk,
      granted: risk === "risky" && tool.risk === "risky" && this.d.isGranted(name),
      alwaysConfirm: tool.alwaysConfirm || checked?.always === true || (!!nested?.askDangerous && risk === "dangerous"),
      fromDevice: turn.fromDevice,
      pcScoped: approvalScope(name, risk) === "desktop" && !ownTool,
      phoneMayApprove: settings.phoneApproval === true || phoneIsPc(settings),
      tainted: turn.tainted,
      ask: checked?.ask,
      fileTool: isFileTool(tool),
      ...(turn.viaCall ? { viaCall: true } : {}),
      ...(checked?.ownerOnly ? { ownerOnly: true } : {}),
    });
    // Approved up front (a routine the user made with this tool allowed), and the turn has read nothing new since.
    const pre = turn.preApproved;
    const preOk =
      decision === "confirm" &&
      !!pre &&
      !checked?.always &&
      !nested?.askDangerous &&
      !turn.readOutside &&
      (!!pre.named?.has(name) || (!tool.alwaysConfirm && (pre.tools.has(name) || (!!pre.risky && risk === "risky"))));
    if (preOk) this.d.log.info("tool approved up front", { tool: name });
    if (decision === "confirm" && !preOk) {
      view.status = "pending-confirmation";
      upsert();
      let title = `${humanize(name)}?`;
      let detail = describeArgs(args);
      try {
        if (prepared) ({ title, detail } = prepared);
        else if (tool.confirm) ({ title, detail } = tool.confirm(args as never));
      } catch {}
      if (why) detail = detail ? `${why}\n\n${detail}` : why;
      const answer = await turn.confirm({ toolName: name, title, detail, risk });
      const approved = answer === true;
      if (turn.signal.aborted || !approved) turn.signal.removeEventListener("abort", onAbort);
      if (turn.signal.aborted) return fail("Cancelled before it ran.", "denied");
      if (answer === "timeout") {
        this.d.log.info("tool unanswered", { tool: name });
        return fail(NO_ANSWER, "denied", true);
      }
      if (!approved) {
        this.d.log.info("tool denied", { tool: name });
        return fail("The user declined this action. Do not retry it; acknowledge briefly.", "denied", true);
      }
      view.status = "running";
      upsert();
      ctx.approved = true;
      if (!turn.viaCall) ctx.confirmed = true;
    } else {
      upsert();
      if (mode === "full" || preOk) ctx.approved = true;
    }

    if (turn.signal.aborted) {
      turn.signal.removeEventListener("abort", onAbort);
      return fail("Cancelled before it ran.", "denied");
    }
    const timeoutMs = tool.timeoutMs ?? 30_000;
    let timer: NodeJS.Timeout | undefined;
    const t0 = performance.now();
    try {
      const out = await Promise.race([
        tool.run(args as never, ctx),
        new Promise<never>((_, rej) => {
          timer = setTimeout(() => {
            ac.abort();
            rej(new ToolError(`${humanize(name)} timed out after ${Math.round(timeoutMs / 1000)} s.`));
          }, timeoutMs);
        }),
      ]);
      const result: ToolResult = typeof out === "string" ? { text: out } : out;
      if (!result.text) result.text = "Done.";
      // Outside text is now in the model's context: the rest of this turn asks before acting (decideCall).
      const outside = result.untrusted ?? this.untrustedSource(tool);
      if (outside && !turn.tainted) turn.tainted = outside;
      if (outside) turn.readOutside ??= outside;
      view.status = "done";
      view.result = truncate(result.text, 500);
      if (result.visual) view.visual = result.visual;
      else {
        // A picture the tool took (a Chrome tab's screenshot): shown with the reply too (1.15), not only to the model.
        const shown = imageVisual(result);
        if (shown) view.visual = shown;
      }
      upsert();
      this.d.log.info("tool ok", { tool: name, ms: Math.round(performance.now() - t0) });
      report("done", result.text, result);
      const { undo: _u, summary: _s, untrusted: _t, ...forModel } = result;
      return { ok: true, result: forModel };
    } catch (e) {
      const msg = e instanceof ToolError ? e.message : `${humanize(name)} failed: ${errMsg(e)}`;
      this.d.log.warn("tool failed", { tool: name, err: errMsg(e), ms: Math.round(performance.now() - t0) });
      return fail(msg, "error", !turn.signal.aborted);
    } finally {
      if (timer) clearTimeout(timer);
      turn.signal.removeEventListener("abort", onAbort);
    }
  }
}
