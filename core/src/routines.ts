/**
 * Routines beyond the timer itself (2026-11-24):
 *  - approvals up front: set_routine may list tools the routine can use without a card each run (`approve`), like a
 *    macro saves its autonomy. Making such a routine always shows a card naming them; at run time they skip the
 *    card only until the run reads something from outside (runner.ts preApproved). alwaysConfirm tools (calls,
 *    sending email) and safe tools aren't listed.
 *  - one chat per routine: each run goes into the routine's chat (a fresh native session, a short history) instead
 *    of a new chat every time; after ROUTINE_CHAT_MAX messages it starts another.
 *  - promises: a dated "I'll check back tomorrow" from Argus becomes a one-off routine that does the check in the
 *    chat where it was promised (instead of a "Shall I do it now?" toast); its run marks the commitment done.
 * The stores are plain meta keys, so nothing here touches the timers table.
 */
import type { Db } from "./db.ts";
import { humanize } from "./tools/runner.ts";
import { defineTool, type ToolDef, type ToolResult } from "./tools/types.ts";

/** A routine's chat is used for this many messages (about 30 runs), then the next run starts a new one. */
export const ROUTINE_CHAT_MAX = 60;
/** At most this many tools approved up front. */
const MAX_APPROVED = 8;
/** The cloud-only description suffix (budget.ts strips it, and the parameter, for the local models). */
export const APPROVE_HELP = " approve: tool names it may use without asking each run, only ones the user named; a card shows them.";

const APPROVED_KEY = "routines.approved";
const CHAT_KEY = "routines.chat";
const PROMISE_KEY = "routines.promise";

/** Saved with a waiting turn. A one-off timer and its store entries can be gone by the time the turn runs. */
export interface RoutineRun {
  id: string;
  label: string;
  approved?: readonly string[];
  commitmentId?: string;
  late?: boolean;
}

/** What a promise's routine is asked to do (it runs in the chat where Argus promised it). */
export function promisePrompt(text: string): string {
  return `Earlier in this chat you said you'd ${text.replace(/[.!]+$/, "")}. It's time: do it now, then tell the user what you found in a few sentences.`;
}

function readMap<T>(db: Db, key: string): Record<string, T> {
  try {
    const v = JSON.parse(db.getMeta(key) ?? "{}") as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, T>) : {};
  } catch {
    return {};
  }
}

export class RoutineStore {
  constructor(private readonly db: Db) {}

  approved(timerId: string): string[] {
    const v = readMap<unknown>(this.db, APPROVED_KEY)[timerId];
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string").slice(0, MAX_APPROVED) : [];
  }

  setApproved(timerId: string, tools: string[]): void {
    const m = readMap<string[]>(this.db, APPROVED_KEY);
    if (tools.length) m[timerId] = tools.slice(0, MAX_APPROVED);
    else delete m[timerId];
    this.db.setMeta(APPROVED_KEY, JSON.stringify(m));
  }

  chat(timerId: string): string | undefined {
    const v = readMap<unknown>(this.db, CHAT_KEY)[timerId];
    return typeof v === "string" ? v : undefined;
  }

  setChat(timerId: string, conversationId: string): void {
    const m = readMap<string>(this.db, CHAT_KEY);
    m[timerId] = conversationId;
    this.db.setMeta(CHAT_KEY, JSON.stringify(m));
  }

  /** The commitment a promise's routine keeps (undefined for an ordinary routine). */
  promise(timerId: string): string | undefined {
    const v = readMap<unknown>(this.db, PROMISE_KEY)[timerId];
    return typeof v === "string" ? v : undefined;
  }

  setPromise(timerId: string, commitmentId: string): void {
    const m = readMap<string>(this.db, PROMISE_KEY);
    m[timerId] = commitmentId;
    this.db.setMeta(PROMISE_KEY, JSON.stringify(m));
  }

  /** Drop entries for routines that no longer exist (called now and then). */
  prune(alive: (timerId: string) => boolean): void {
    for (const key of [APPROVED_KEY, CHAT_KEY, PROMISE_KEY]) {
      const m = readMap<unknown>(this.db, key);
      const keep = Object.fromEntries(Object.entries(m).filter(([id]) => alive(id)));
      if (Object.keys(keep).length !== Object.keys(m).length) this.db.setMeta(key, JSON.stringify(keep));
    }
  }
}

/** The tools in `names` that can be approved up front: known, not safe anyway, not ones that always ask. */
export function approvable(names: unknown, known: (name: string) => ToolDef | undefined): { ok: string[]; refused: string[] } {
  const ok: string[] = [];
  const refused: string[] = [];
  if (!Array.isArray(names)) return { ok, refused };
  for (const raw of names) {
    const name = typeof raw === "string" ? raw.trim() : "";
    if (!name || ok.includes(name) || refused.includes(name)) continue;
    const t = known(name);
    if (!t || t.alwaysConfirm || t.route || name === "set_routine") refused.push(name);
    else if (t.risk !== "safe" && ok.length < MAX_APPROVED) ok.push(name);
  }
  return { ok, refused };
}

const list = (names: string[]) => names.map((n) => humanize(n)).join(", ");

/** set_routine with `approve`: the card when it lists tools, and the list saved with the new routine. */
export function withRoutineApprovals(def: ToolDef, d: { known: (name: string) => ToolDef | undefined; store: RoutineStore }): ToolDef {
  const props = (def.parameters.properties ?? {}) as Record<string, unknown>;
  return defineTool({
    ...def,
    description: `${def.description}${APPROVE_HELP}`,
    parameters: { ...def.parameters, properties: { ...props, approve: { type: "array", items: { type: "string" } } } } as ToolDef["parameters"],
    check: async (a, ctx) => {
      const base = await def.check?.(a, ctx);
      const { ok } = approvable(a.approve, d.known);
      if (!ok.length) return base;
      return { ...(base ?? {}), ask: `It lets the routine use ${list(ok)} without asking you each time it runs.` };
    },
    prepare: async (a) => {
      const { ok } = approvable(a.approve, d.known);
      const when = [a.when, a.repeat].filter((x) => typeof x === "string" && x.trim()).join(", ");
      return {
        title: `Schedule the routine "${String(a.label ?? "Routine")}"?`,
        detail: [
          `${String(a.prompt ?? "")}${when ? `\nWhen: ${when}` : ""}`,
          ok.length ? `Runs without asking: ${list(ok)}. Everything else still asks, and so do these once a run has read a web page, an email or a message.` : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      };
    },
    async run(a, ctx) {
      const { approve, ...rest } = a as Record<string, unknown>;
      const { ok, refused } = approvable(approve, d.known);
      const out = await def.run(rest, ctx);
      const res: ToolResult = typeof out === "string" ? { text: out } : out;
      const id = res.undo && res.undo.kind === "timer" ? res.undo.id : undefined;
      if (id && ok.length) {
        d.store.setApproved(id, ok);
        res.text += ` It may use ${list(ok)} without asking.`;
      }
      if (refused.length) res.text += ` Not approved up front (they always ask, or don't exist): ${refused.join(", ")}.`;
      return res;
    },
  });
}
