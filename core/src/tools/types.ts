/**
 * Tool contract. Every tool (PC, web, memory, T3, timers, phone proxy, ask_frontier) implements ToolDef.
 * Arguments are validated against `parameters` (see validate.ts) BEFORE `run` is called, and coerced
 * where safe ("5" → 5 for numbers, "true" → true), so `run` can trust the declared types.
 */
import type { AutonomyMode, ChatMessage, JsonSchema, MemoryItem, Risk, Settings, TaskModel, TaskEffort, ToolSpec, Visual } from "@jarvis/protocol";
import type { Logger } from "../util/log.ts";

export interface ToolImage {
  /** base64 (no data: prefix) */
  base64: string;
  mime: "image/png" | "image/jpeg";
}

export interface ToolResult {
  /** LLM/human readable result. Keep it compact; it is fed back to the model. */
  text: string;
  /** Optional images (e.g. screenshot) for vision-capable models. */
  images?: ToolImage[];
  /** Optional in-chat visual (map, chart, card…) shown with the reply. Never sent to the model. */
  visual?: Visual;
  /** Activity log: how to reverse this call (activity.undo). Never sent to the model. */
  undo?: UndoSpec;
  /** Activity log: past-tense summary ("Wrote C:\\notes\\todo.md"); defaults to the call's label. */
  summary?: string;
  /** Activity log: leave this call out (a read through a tool that also changes things, e.g. list show). */
  noActivity?: boolean;
  /** This result carries outside text (like ToolDef.untrusted, decided per call): what it read, e.g. "a downloaded file". */
  untrusted?: string;
}

/** What activity.undo needs to reverse a call (stored with the activity row, never sent to clients). */
export type UndoSpec =
  /** write_file: restore `backup` (a file under <dataDir>/undo) or delete the file when it was new.
   *  `hash` = sha256 of the file right after the write (undo refuses if it changed since). */
  | { kind: "file"; path: string; existed: boolean; backup?: string; hash: string }
  /** clipboard_write: put the previous clipboard text back. */
  | { kind: "clipboard"; text: string }
  /** set_timer / set_reminder / set_routine: cancel it. */
  | { kind: "timer"; id: string }
  /** cancel_timer (and timers.cancel / timers.skip from a UI): bring the cancelled items back. */
  | { kind: "timerRestore"; ids: string[] }
  /** remember: forget it. */
  | { kind: "memory"; id: string }
  /** forget: put the removed memories back. */
  | { kind: "memory_restore"; items: MemoryItem[] }
  /** list remove / clear_done (and lists.remove / lists.clearDone): put the items (or the whole list) back. */
  | { kind: "list_restore"; list: { id: string; name: string; createdAt: number }; items: StoredListItem[]; whole?: boolean }
  /** list add: take the added items back out (and the list, when the add made it). */
  | { kind: "list_unadd"; listId: string; ids: string[]; createdList?: boolean }
  /** calendar add/update/delete (and calendar.* from a UI): put the series' rows back as they were (`rows`, stored
   *  calendar_events rows) and delete the rows the change made (`created`). */
  | { kind: "calendar_restore"; rows: object[]; created: string[] }
  /** jarvis_settings: patch `before` back in, if the keys still hold `after` (null = the key was absent). */
  | { kind: "settings"; before: Record<string, unknown>; after: Record<string, unknown> }
  /** errand: cancel it (if it hasn't finished). */
  | { kind: "errand"; id: string }
  /** Several of the above, from one call (remember a birthday: the memory and its calendar date). Undone last first. */
  | { kind: "multi"; items: UndoSpec[] };

/** A list item as kept in an undo spec. */
export interface StoredListItem {
  id: string;
  text: string;
  done: boolean;
  createdAt: number;
  doneAt?: number;
  ord: number;
}

export interface ToolContext {
  /** Set by the core, never by model arguments. Inherited by nested browser jobs and recipes. */
  taskModel?: TaskModel & { effort: TaskEffort };
  conversationId: string;
  callId: string;
  signal: AbortSignal;
  log: Logger;
  dataDir: string;
  settings(): Settings;
  /** True when the current turn is a voice turn (answers should be brief). */
  voice: boolean;
  /** Arbitrary core services (memory, timers, hub, providers). Typed in services.ts. */
  services: unknown;
  /** ADDITIVE (calls): the user's own message for this turn (what they actually asked). */
  userText?: string;
  /** Where the turn's message came from ("system" = a routine or the briefing, not the user). */
  source?: ChatMessage["source"];
  /** The user approved this very call (or autonomy is "full"); set by the runner. A tool that asked for a
   *  reason in `check` may then do what it asked about (fetch_page: a page on the home network). */
  approved?: boolean;
  /** ADDITIVE (1.18): the user approved this call on its card, which showed its details (not "full", not approved up
   *  front, not by voice on a phone call). schedule_call then trusts the purpose as the user's own (ScheduledCall.vetted). */
  confirmed?: boolean;
  /** ADDITIVE (2026-11-24): the turn has read outside text before this call: what it read ("a web page"). Set by the
   *  runner. A tool that's safe on its own can raise its risk for such a call in `check` (remember: a web page
   *  mustn't plant a lasting memory without the user seeing it). */
  tainted?: string;
  /** ADDITIVE (1.18): the turn came from a phone that is still locked (locked.ts). Set by the runner. A tool that
   *  lists or changes the owner's things keeps to what this chat made (timers.ts list_timers, cancel_timer). */
  locked?: boolean;
  /** ADDITIVE (browser agent): ask the user about one step inside this call (a payment, an order, a message).
   *  Always asks, whatever the autonomy mode, and is never remembered. Absent outside a chat turn (errands):
   *  treat that as a no. Set by the runner. */
  confirm?(card: { title: string; detail: string; risk: Risk }): Promise<boolean>;
  /** ADDITIVE (macros, browser agent): run another tool inside this call, in the same turn, with every rule of a
   *  direct call (validation, risk, `check`, the autonomy decision, outside-text taint, confirmations, activity).
   *  `stricter`: an autonomy mode that may only tighten the user's current one (a macro saved under "auto" never
   *  runs a step under "full"); `askDangerous`: dangerous steps ask even in "full". Set by the runner. */
  callTool?(name: string, args: unknown, opts?: NestedCallOpts): Promise<{ ok: boolean; result: ToolResult }>;
  /** ADDITIVE (1.14, computer use): replace this call's one-line label in the chat while it runs ("Using your screen:
   *  … · step 12, typing"), so a long tool shows progress on one quiet line instead of a line per step. Set by the
   *  runner; absent elsewhere. */
  progress?(label: string): void;
}

/** Limits a nested call (ToolContext.callTool) runs under. */
export interface NestedCallOpts {
  stricter?: AutonomyMode;
  askDangerous?: boolean;
  /** Only these tools may be called (anything else is refused before it runs). */
  allow?: ReadonlySet<string>;
}

/** What `check` found about one call before it runs. */
export interface CallCheck {
  /** Raise this call's risk (never lowers the tool's own). */
  risk?: Risk;
  /** Ask the user first whatever the autonomy rule says (except "full"), and say why on the card. */
  ask?: string;
  /** ADDITIVE (1.15): ask about THIS call every time, "full" included, and never remember the answer (alwaysConfirm,
   *  decided per call: a sign-in from the password vault asks unless the site is on the owner's always-OK list). */
  always?: boolean;
  /**
   * ADDITIVE (1.18): this risky call only ever reaches the owner themselves (it rings Settings.calls.myNumber, or
   * locks this PC), so on the owner's own request it is just done in "auto", whatever the model's tier. Every other
   * rule still asks: outside text read this turn, a paired PC's (or untrusted phone's) turn, a turn from a phone
   * call, "confirm-risky"/"confirm-all", the tool's own `ask` / `always` (autonomy.ts decideCall).
   */
  ownerOnly?: boolean;
}

export interface ToolDef<A extends Record<string, unknown> = Record<string, any>> {
  name: string;
  /** Crisp, model-facing description: what it does, when to use it, what it returns. */
  description: string;
  parameters: JsonSchema & { type: "object" };
  risk: Risk;
  /** Short present-progressive label for UI chips, e.g. "Opening Spotify". */
  label(args: A): string;
  /** Title/detail for confirmation cards. Defaults to label + JSON args. */
  confirm?(args: A): { title: string; detail: string };
  /** Work that must happen BEFORE the user is asked (e.g. look up exactly who a name refers to, check
   *  the setup), returning the confirmation card. A ToolError here fails the call without asking. */
  prepare?(args: A, ctx: ToolContext): Promise<{ title: string; detail: string }>;
  /** Ask every single time, whatever the autonomy mode or model tier, and never remember the answer
   *  (calls Argus places and talks on for the user). */
  alwaysConfirm?: boolean;
  /** Look at this call's arguments before deciding whether to ask (a file type that runs code, an address on the
   *  home network). Runs after validation, before the autonomy decision. A ToolError fails the call. */
  check?(args: A, ctx: ToolContext): CallCheck | undefined | Promise<CallCheck | undefined>;
  /** Its results carry text from outside (a web page, a message someone sent): what it reads, for the card
   *  ("a web page"). Once one comes in, the rest of the turn asks before risky or dangerous tools, even when the
   *  autonomy rule wouldn't (prompt injection). */
  untrusted?: string;
  run(args: A, ctx: ToolContext): Promise<string | ToolResult>;
  /** Default 30 s. */
  timeoutMs?: number;
  /** Return false to hide the tool (e.g. missing dependency). */
  available?(): boolean;
  /** Proxy tools (phone / paired PC): the device that runs it. */
  deviceId?: string;
  deviceName?: string;
  /** Paired-PC tools: the plain name on that PC ("laptop_write_file" → "write_file"). */
  baseName?: string;
  /** Callable by name but left out of the model's tool list (a paired PC's tools: the model reaches them
   *  through that PC's one `on_<pc>` tool, which keeps ~2k tokens of near-duplicate schemas out of the prompt). */
  hidden?: boolean;
  /** A dispatcher: the call is really another tool's. Gets the RAW arguments (before validation) and returns the
   *  real tool's name and arguments; that tool's validation, risk, confirmation and activity then apply as if it
   *  had been called directly. Throws ToolError for a bad request. `run` is never called. */
  route?(raw: unknown): { name: string; args: unknown };
}

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ToolError";
  }
}

export function toSpec(t: ToolDef): ToolSpec {
  return { name: t.name, description: t.description, parameters: t.parameters, risk: t.risk };
}

export function defineTool<A extends Record<string, unknown>>(t: ToolDef<A>): ToolDef<A> {
  return t;
}

/** Mark a tool defined elsewhere as reading outside text (ToolDef.untrusted), only while `when()` holds. */
export function withUntrusted<A extends Record<string, unknown>>(t: ToolDef<A>, what: string, when: () => boolean): ToolDef<A> {
  return {
    ...t,
    async run(args, ctx) {
      const out = await t.run(args, ctx);
      let outside = false;
      try {
        outside = when();
      } catch {}
      if (!outside) return out;
      return typeof out === "string" ? { text: out, untrusted: what } : { ...out, untrusted: out.untrusted ?? what };
    },
  };
}
