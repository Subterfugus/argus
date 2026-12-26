/**
 * Claude provider via @anthropic-ai/claude-agent-sdk, driving the user's installed and logged-in
 * `claude` CLI (a subscription login, or an API key; see below). Argus tools are exposed as an in-process SDK MCP
 * server; built-in coding tools are disabled except WebSearch/WebFetch. Each conversation keeps a
 * long-lived streaming-input session (no process spawn per turn); idle sessions close after 10 min
 * and are resumed by session id later (survives core restarts).
 *
 * Several Claude subscriptions can be signed in (Settings.claudeAccounts, each with its own sign-in folder).
 * A turn uses the first account that is signed in and under its usage limit. When an account hits its limit
 * before anything was said or done, the same turn moves to the next account, which picks up the
 * conversation from its transcript.
 *
 * An account can also be a Claude API key (kind "apiKey"): the same Claude Code session runs with
 * ANTHROPIC_API_KEY set, so it's billed to the key's API credits. An account can be limited to some models
 * (e.g. an API key that only takes Haiku turns) and can set its own effort for typed turns.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { z } from "zod";
import Anthropic from "@anthropic-ai/sdk";
import { createSdkMcpServer, query, type Query, type SDKMessage, type SDKUserMessage } from "@anthropic-ai/claude-agent-sdk";
import type { ClaudeAccountInfo, ClaudeAccountRef, JsonSchema, ProviderInfo, ToolSpec } from "@jarvis/protocol";
import type { Logger } from "../util/log.ts";
import { errMsg } from "../util/misc.ts";
import { run } from "../util/proc.ts";
import { keyHint, type CliAccounts } from "./accounts.ts";
import { CLAUDE_MODELS, modelTier } from "./catalog.ts";
import { webFetchGate } from "./claude-webfetch.ts";
import type { BrainNotice, PrewarmInput, Provider, TurnHooks, TurnInput, TurnOutput } from "./types.ts";
import { historyTranscript, throwIfCancelled } from "./types.ts";
import { BrainNotices } from "./brain-notices.ts";

const IDLE_CLOSE_MS = 10 * 60_000;
/**
 * Every idle session but the one used last closes this long after another chat's turn ends (each CLI holds ~200-270 MB; a routine, the
 * briefing or a call chat used to leave one open for 10 minutes beside the user's own). A closed one is resumed from its
 * saved session id by its chat's next turn, which pays the CLI start (~0.7 s) like any turn after 10 minutes.
 */
export const OTHER_IDLE_CLOSE_MS = 60_000;
/**
 * A CLI started ahead of a turn (prewarm) waits this long for it, then closes. Starting the CLI is ~0.5-0.8 s of every
 * turn that has no open session, which with a few requests a day is most of them (scripts/turn-latency.ts).
 */
export const SPARE_IDLE_MS = 5 * 60_000;

/**
 * Haiku: the user's hard rule is that a Haiku chat never sends more than ~100k tokens of context (its cost climbs
 * steeply past that). Claude Code compacts at its auto-compact window minus 33k (a 20k reply reserve and a 13k
 * summary buffer; checked in CLI 2.1.326) and won't take a window under 100k. A 120k window compacts at 87k, which
 * leaves room for one capped tool result before the next request, so no request (the compaction's own included)
 * passes ~99k. HAIKU_CONTEXT_STOP ends a turn that still gets there (the CLI can put off compacting within one turn).
 */
export const HAIKU_COMPACT_WINDOW = 120_000;
export const HAIKU_CONTEXT_STOP = 95_000;
/** One Argus tool result in a Haiku chat, in characters (~8k tokens). */
export const HAIKU_TOOL_RESULT_CHARS = 32_000;
/** An in-place effort switch the CLI hasn't confirmed by then is given up: the session is reopened at the new effort. */
export const EFFORT_SWITCH_MS = 5_000;
export const isHaiku = (model: string): boolean => /haiku/i.test(model);

/** Effort for a session: the turn's own, else low for voice and medium for text. */
export function claudeEffort(input: Pick<TurnInput, "effort" | "voice" | "taskEffort">): "low" | "medium" | "high" {
  if (input.taskEffort && input.effort) return input.effort;
  const env = process.env.JARVIS_CLAUDE_EFFORT;
  if (env === "low" || env === "medium" || env === "high") return env;
  return input.effort ?? (input.voice ? "low" : "medium");
}

/** The CLI's environment for a session on `model`: Haiku gets the compaction window above. */
export function sessionEnv(base: NodeJS.ProcessEnv, model: string): NodeJS.ProcessEnv {
  if (!isHaiku(model)) return base;
  const { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: _p, DISABLE_AUTO_COMPACT: _d, ...rest } = base;
  return { ...rest, CLAUDE_CODE_AUTO_COMPACT_WINDOW: String(HAIKU_COMPACT_WINDOW) };
}

/**
 * Same key = the open session can take the turn (model, system prompt and tool set unchanged). Effort isn't in it
 * (2026-11-24): a chat going from a voice turn (low) to a typed one (medium) keeps its session and switches effort
 * in place (applyFlagSettings), instead of closing the CLI and resuming in a new one each time.
 */
export function sessionKey(input: Pick<TurnInput, "model" | "system" | "tools" | "builtinWeb">): string {
  const toolNames = input.tools.map((t) => t.name).sort().join(",");
  // The CLI's own web tools are fixed when it starts (openSession): a turn without them can't use one that has them.
  const web = input.builtinWeb === false ? "\nno-web" : "";
  return createHash("sha1").update(`${input.model}\n${input.system}\n${toolNames}${web}`).digest("hex");
}

/** A fresh turn's own session, beside the chat's (TurnInput.fresh). */
const FRESH_SUFFIX = "\u0000fresh";

/** Tokens of context an API call carried (what the next one starts from). */
export function contextTokens(u: { input_tokens?: number; cache_creation_input_tokens?: number; cache_read_input_tokens?: number } | undefined): number {
  return (u?.input_tokens ?? 0) + (u?.cache_creation_input_tokens ?? 0) + (u?.cache_read_input_tokens ?? 0);
}
/** How long to skip an account whose limit didn't say when it resets. */
const LIMIT_GUESS_MS = 30 * 60_000;
/** API rate limits are per minute: an API key account that hit one is skipped briefly. */
const API_LIMIT_GUESS_MS = 2 * 60_000;

/** Whether `account` takes turns on `model` (no model list = every model). */
export function accountTakes(account: Pick<ClaudeAccountRef, "models">, model: string): boolean {
  return !account.models?.length || account.models.includes(model);
}

/** A turn on `account`: the account's own effort for typed turns, else the turn's. */
export function accountEffort<T extends Pick<TurnInput, "effort" | "voice" | "taskEffort">>(input: T, account: Pick<ClaudeAccountRef, "effort"> | undefined): T {
  return account?.effort && !input.voice && !input.taskEffort ? { ...input, effort: account.effort } : input;
}
const MCP_NAME = "jarvis";

export function findClaudeExe(): string | null {
  const home = os.homedir();
  const npm = process.env.APPDATA && path.join(process.env.APPDATA, "npm", "node_modules", "@anthropic-ai", "claude-code");
  const cands = [
    process.env.JARVIS_CLAUDE_PATH,
    path.join(home, ".local", "bin", "claude.exe"),
    path.join(home, ".claude", "local", "claude.exe"),
    path.join(process.env.LOCALAPPDATA ?? path.join(home, "AppData", "Local"), "Microsoft", "WinGet", "Links", "claude.exe"),
    npm && path.join(npm, "bin", "claude.exe"),
    npm && path.join(npm, "cli.js"),
  ].filter(Boolean) as string[];
  for (const c of cands) if (fs.existsSync(c)) return c;
  return null;
}

/** The CLI to launch for auth commands. Older npm installs use a Node entry point. */
export function claudeCli(): { cmd: string; pre: string[] } | null {
  const exe = findClaudeExe();
  if (!exe) return null;
  return /\.[mc]?js$/i.test(exe) ? { cmd: process.execPath, pre: [exe] } : { cmd: exe, pre: [] };
}

/** JsonSchema subset → zod raw shape (the SDK's MCP tool() wants zod). */
export function jsonSchemaToZod(s: JsonSchema): z.ZodTypeAny {
  let t: z.ZodTypeAny;
  switch (s.type) {
    case "string":
      t = s.enum?.length ? z.enum(s.enum.map(String) as [string, ...string[]]) : z.string();
      break;
    case "number":
      t = z.number();
      break;
    case "integer":
      t = z.number().int();
      break;
    case "boolean":
      t = z.boolean();
      break;
    case "array":
      t = z.array(s.items ? jsonSchemaToZod(s.items) : z.any());
      break;
    case "object":
    default:
      t = z.object(shapeOf(s)).passthrough();
  }
  return s.description ? t.describe(s.description) : t;
}

export function shapeOf(s: JsonSchema): Record<string, z.ZodTypeAny> {
  const shape: Record<string, z.ZodTypeAny> = {};
  const req = new Set(s.required ?? []);
  for (const [k, v] of Object.entries(s.properties ?? {})) {
    const zt = jsonSchemaToZod(v);
    shape[k] = req.has(k) ? zt : zt.optional();
  }
  return shape;
}

/** Async queue used as the streaming prompt for a long-lived session. */
class InputQueue implements AsyncIterable<SDKUserMessage> {
  private items: SDKUserMessage[] = [];
  private waiters: ((r: IteratorResult<SDKUserMessage>) => void)[] = [];
  private closed = false;
  push(m: SDKUserMessage) {
    const w = this.waiters.shift();
    if (w) w({ value: m, done: false });
    else this.items.push(m);
  }
  close() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }
  [Symbol.asyncIterator](): AsyncIterator<SDKUserMessage> {
    return {
      next: () => {
        const it = this.items.shift();
        if (it) return Promise.resolve({ value: it, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((r) => this.waiters.push(r));
      },
    };
  }
}

type Outcome = { text: string; error?: string; kind?: "limit" | "auth" };

interface ActiveTurn {
  hooks: TurnHooks;
  text: string;
  needSep: boolean;
  t0: number;
  ttft?: number;
  /** An Argus tool ran this turn, so retrying it on another account could repeat an action. */
  toolsRan?: boolean;
  /** The account hit its usage limit / lost its sign-in during this turn. */
  blocked?: "limit" | "auth";
  /** A Haiku turn stopped at HAIKU_CONTEXT_STOP. */
  capped?: boolean;
  resolve: (o: Outcome) => void;
}

/** A turn that failed because its account is unusable; `retry` = nothing was said or done yet. */
/** A turn that has Claude's own WebSearch isn't also offered Argus's web_search (the other engines). */
export function withClaudeSearch<T extends Pick<TurnInput, "builtinWeb" | "tools">>(input: T): T {
  return input.builtinWeb !== false && input.tools.some((t) => t.name === "web_search") ? { ...input, tools: input.tools.filter((t) => t.name !== "web_search") } : input;
}

export class AccountUnavailable extends Error {
  constructor(
    readonly kind: "limit" | "auth",
    readonly account: string,
    readonly retry: boolean,
    message: string,
  ) {
    super(message);
  }
}

/** How long a sign-in check counts as fresh. Older ones are still used for picking an account (and refreshed in the background). */
const STATUS_FRESH_MS = 5 * 60_000;

type SignIn = { ok: boolean; detail: string; plan?: string };

interface AccountState {
  status?: { at: number; ok: boolean; detail: string; plan?: string };
  /** A sign-in check in progress (shared by everyone who asks meanwhile). */
  checking?: Promise<SignIn>;
  limitedUntil?: number;
  /** API key accounts: the limit is the key's credits running out. */
  noCredits?: boolean;
  usage?: { window: string; percent: number; resetsAt?: number };
}

interface Session {
  key: string;
  model: string;
  account: string;
  conversationId: string;
  q: Query;
  input: InputQueue;
  sessionId?: string;
  turn: ActiveTurn | null;
  idle: NodeJS.Timeout | null;
  dead: boolean;
  toolNames: string;
  /** The effort the session runs at now (switched in place by runOn). */
  effort?: "low" | "medium" | "high";
  /** The saved session it was started to resume (none: a fresh one). */
  resume?: string;
  /** When its last turn ended (idle since), and whether its idle time was cut short by another chat's turn. */
  idleSince?: number;
  shortened?: boolean;
}

export class ClaudeProvider implements Provider {
  readonly lazyHistory = true;
  readonly id = "claude" as const;
  private sessions = new Map<string, Session>();
  /** A CLI started ahead of the next turn (prewarm), not yet given to a conversation. */
  private spare: Session | null = null;
  /** dispose() ran: nothing more is started (a prewarm arriving during shutdown would leave a CLI behind). */
  private disposed = false;
  private state = new Map<string, AccountState>();
  private lastUsed: string | undefined;
  private notices: BrainNotices;

  constructor(
    private log: Logger,
    private cwd: string,
    private accounts: CliAccounts,
    /** Settings.claudeAccounts: the accounts to use, in order. */
    private accountList: () => ClaudeAccountRef[] = () => [{ id: "1", label: "Claude 1" }],
    /** Something about the accounts changed (limit hit, switched, signed out): refresh the UI. */
    private onAccountsChanged: () => void = () => {},
    /** Claude stopped working (an account signed out, every account limited): one notice per cause. */
    onNotice?: (n: BrainNotice) => void,
  ) {
    // SDK host debug logging reads the parent environment and writes under its Claude config dir.
    delete process.env.DEBUG_CLAUDE_AGENT_SDK;
    this.notices = new BrainNotices(onNotice);
  }

  private label(id: string): string {
    return this.ref(id)?.label ?? `Claude ${id}`;
  }

  /** A turn on `id` was refused for its sign-in: remember it (pick skips it) and say so once. */
  private signedOut(id: string): void {
    this.st(id).status = { at: Date.now(), ok: false, detail: "Claude signed this account out. Sign in again from Settings → Models" };
    this.noticeSignedOut(id);
    this.onAccountsChanged();
  }

  private noticeSignedOut(id: string): void {
    const others = this.accountList().filter((a) => a.id !== id && this.state.get(a.id)?.status?.ok);
    const body = others.length
      ? `${this.label(id)} isn't signed in any more. Argus uses ${others[0]!.label} meanwhile. Sign in again in Settings → Models.`
      : `${this.label(id)} isn't signed in any more, so Claude can't answer. Sign in again in Settings → Models.`;
    this.notices.raise({ key: `claude:auth:${id}`, title: "Claude signed out", body });
  }

  private st(id: string): AccountState {
    let a = this.state.get(id);
    if (!a) this.state.set(id, (a = {}));
    return a;
  }

  private ref(id: string): ClaudeAccountRef | undefined {
    return this.accountList().find((a) => a.id === id);
  }

  private isApiKey(id: string): boolean {
    return this.ref(id)?.kind === "apiKey";
  }

  private limited(id: string, now = Date.now()): boolean {
    return (this.state.get(id)?.limitedUntil ?? 0) > now;
  }

  /** `noCredits`: an API key account's credits ran out (rather than a rate or usage limit). */
  private markLimited(id: string, until?: number, noCredits = false): void {
    const a = this.st(id);
    const guess = this.isApiKey(id) && !noCredits ? API_LIMIT_GUESS_MS : LIMIT_GUESS_MS;
    a.limitedUntil = until && until > Date.now() ? until : Date.now() + guess;
    a.noCredits = noCredits;
    this.log.info(noCredits ? "claude api key is out of credits" : "claude account hit its usage limit", { account: id, until: new Date(a.limitedUntil).toISOString() });
    this.onAccountsChanged();
  }

  /** Forget a usage limit (the user pressed "Try now", or gave the account a new key). */
  clearLimit(id: string): void {
    const a = this.state.get(id);
    if (a) {
      delete a.limitedUntil;
      delete a.noCredits;
    }
    this.onAccountsChanged();
  }

  /** A new or replaced API key: check it again, close sessions started with the old one, forget its limits. */
  apiKeyChanged(id: string): void {
    const a = this.state.get(id);
    if (a) delete a.status;
    for (const s of [...this.sessions.values()]) if (s.account === id) this.closeSession(s.conversationId);
    if (this.spare?.account === id) this.dropSpare();
    this.clearLimit(id);
  }

  /** Sign-in state of one account (cached for 5 minutes; one check at a time per account). */
  async accountStatus(id: string, force = false): Promise<SignIn> {
    const a = this.st(id);
    if (!force && a.status && Date.now() - a.status.at < STATUS_FRESH_MS) return a.status;
    if (a.checking) return a.checking;
    const started = Date.now();
    const check = this.checkAccount(id)
      .catch((e): SignIn => ({ ok: false, detail: `Couldn't check the sign-in: ${errMsg(e).slice(0, 120)}` }))
      .then((res) => {
        const cur = this.st(id);
        if (cur.checking === check) delete cur.checking;
        // A turn may have learned something newer meanwhile (signed out mid-check): keep that.
        if (cur.status && cur.status.at > started) return cur.status;
        const was = cur.status?.ok;
        cur.status = { at: Date.now(), ...res };
        if (res.ok) this.notices.clear(`claude:auth:${id}`);
        else if (was && this.ref(id)) this.noticeSignedOut(id);
        return res;
      });
    a.checking = check;
    return check;
  }

  /** The real check: `claude auth status` for a subscription, a free API call for a key. */
  private async checkAccount(id: string): Promise<SignIn> {
    const cli = claudeCli();
    if (!cli) return { ok: false, detail: "Claude Code isn't installed yet. Sign in to install it" };
    if (this.isApiKey(id)) return checkApiKey(this.accounts.apiKey(id));
    const r = await run(cli.cmd, [...cli.pre, "auth", "status"], { timeoutMs: 15_000, env: this.accounts.claudeEnv(id) });
    try {
      const j = JSON.parse(r.stdout) as { loggedIn?: boolean; authMethod?: string; subscriptionType?: string };
      return j.loggedIn ? { ok: true, detail: `Signed in (${j.authMethod ?? "claude.ai"})`, plan: claudePlan(j.authMethod, j.subscriptionType) } : { ok: false, detail: "Not signed in to Claude for Argus. Sign in from Settings → Models" };
    } catch {
      return { ok: false, detail: "Couldn't check the Claude sign-in" };
    }
  }

  /**
   * Sign-in state for picking an account, without waiting when anything is known: a stale check is used as it is
   * and refreshed in the background (a lapsed sign-in shows up as an auth failure on the turn, which marks the
   * account at once). Only an account never checked since core started waits for its check.
   */
  private async knownStatus(id: string): Promise<SignIn> {
    const a = this.st(id);
    if (!a.status) return this.accountStatus(id);
    if (Date.now() - a.status.at >= STATUS_FRESH_MS && !a.checking) void this.accountStatus(id, true).catch(() => {});
    return a.status;
  }

  /** Overall: usable when any account is signed in. With `account`, that one account. */
  async checkStatus(force = false, account?: string): Promise<{ ok: boolean; detail: string; plan?: string }> {
    if (account) return this.accountStatus(account, force);
    const list = this.accountList();
    const all = await Promise.all(list.map((a) => this.accountStatus(a.id, force)));
    return all.find((r) => r.ok) ?? all[0] ?? { ok: false, detail: "Not signed in to Claude for Argus. Sign in from Settings → Models" };
  }

  /** Signed out of Argus (account removed): drop its live sessions and remembered state. */
  forgetAccount(id: string): void {
    for (const s of [...this.sessions.values()]) if (s.account === id) this.closeSession(s.conversationId);
    if (this.spare?.account === id) this.dropSpare();
    this.state.delete(id);
    if (this.lastUsed === id) this.lastUsed = undefined;
  }

  async accountInfos(force = false): Promise<ClaudeAccountInfo[]> {
    const list = this.accountList();
    const stats = await Promise.all(list.map((a) => this.accountStatus(a.id, force)));
    const now = Date.now();
    return list.map((a, i) => {
      const st = this.state.get(a.id);
      const key = a.kind === "apiKey" ? this.accounts.apiKey(a.id) : undefined;
      return {
        ...a,
        signedIn: stats[i].ok,
        ...(key ? { keyHint: keyHint(key) } : {}),
        ...(st?.noCredits && this.limited(a.id, now) ? { outOfCredits: true } : {}),
        ...(stats[i].plan ? { plan: stats[i].plan } : {}),
        ...(stats[i].ok ? {} : { detail: stats[i].detail }),
        ...(this.limited(a.id, now) ? { limitedUntil: st!.limitedUntil } : {}),
        ...(st?.usage ? { usage: st.usage } : {}),
        ...(this.lastUsed === a.id ? { inUse: true } : {}),
      };
    });
  }

  modelName(model: string): string {
    return CLAUDE_MODELS.find((m) => m.id === model)?.label ?? model;
  }

  async info(force = false): Promise<ProviderInfo> {
    const accounts = await this.accountInfos(force);
    const signed = accounts.filter((a) => a.signedIn);
    const free = signed.filter((a) => !a.limitedUntil);
    const first = free[0] ?? signed[0];
    let detail = first ? `Signed in (${first.label})` : (accounts[0]?.detail ?? "Not signed in");
    if (signed.length && !free.length) detail = limitMessage(signed);
    return {
      id: "claude",
      label: "Claude Code",
      available: signed.length > 0,
      detail,
      ...(first?.plan ? { plan: first.plan } : {}),
      models: CLAUDE_MODELS.map((m) => ({ id: m.id, label: m.label, tier: modelTier("claude", m.id) })),
      accounts,
    };
  }

  /**
   * The account for the next try: the first signed-in one that isn't over its limit, skipping `tried`.
   * When every account is over its limit, the first try still goes to whichever resets soonest (the
   * guess may be stale); a retry after a limit only goes to accounts that are free. Accounts that don't take
   * `model` are skipped. Stops at the first usable account, using what is known of each sign-in (knownStatus), so a
   * turn after a quiet spell doesn't wait for every account to be checked first.
   */
  private async pick(tried: Set<string>, model: string): Promise<string | null> {
    const signed: string[] = [];
    for (const a of this.accountList()) {
      if (tried.has(a.id) || !accountTakes(a, model) || !(await this.knownStatus(a.id)).ok) continue;
      if (!this.limited(a.id)) return a.id;
      signed.push(a.id);
    }
    if (tried.size || !signed.length) return null;
    return signed.sort((x, y) => (this.state.get(x)?.limitedUntil ?? 0) - (this.state.get(y)?.limitedUntil ?? 0))[0];
  }

  private mcpServer(session: () => Session | undefined, tools: ToolSpec[]) {
    return createSdkMcpServer({
      name: MCP_NAME,
      version: "1.0.0",
      tools: tools.map((t) => ({
        name: t.name,
        description: t.description,
        inputSchema: shapeOf(t.parameters),
        handler: async (args: Record<string, unknown>) => {
          const s = session();
          const turn = s?.turn;
          if (!turn) return { content: [{ type: "text" as const, text: "No active turn." }], isError: true };
          turn.needSep = true;
          turn.toolsRan = true;
          const r = await turn.hooks.exec(t.name, args);
          let text = r.result.text;
          if (s && isHaiku(s.model) && text.length > HAIKU_TOOL_RESULT_CHARS) text = `${text.slice(0, HAIKU_TOOL_RESULT_CHARS)}\n[… cut to keep this chat's context small]`;
          const content: ({ type: "text"; text: string } | { type: "image"; data: string; mimeType: string })[] = [{ type: "text", text }];
          for (const im of r.result.images ?? []) content.push({ type: "image", data: im.base64, mimeType: im.mime });
          return { content, isError: !r.ok };
        },
      })),
    });
  }

  /** Starts the CLI. `register` false: a spare, not yet any conversation's (prewarm). */
  private openSession(input: PrewarmInput, account: string, register = true): Session {
    const exe = findClaudeExe();
    if (!exe) throw new Error(NOT_SET_UP);
    const toolNames = input.tools.map((t) => t.name).sort().join(",");
    const key = sessionKey(input);
    const iq = new InputQueue();
    const resume = typeof input.session?.claudeSessionId === "string" ? (input.session.claudeSessionId as string) : undefined;
    let self: Session | undefined;
    const q = query({
      prompt: iq,
      options: {
        pathToClaudeCodeExecutable: exe,
        // Argus' own sign-in folder for this account, never ~/.claude (see accounts.ts).
        env: sessionEnv(this.accounts.claudeEnv(account), input.model),
        model: input.model,
        systemPrompt: input.system,
        cwd: this.cwd,
        // Only read-only web built-ins, and none under confirm-all: everything else goes through Argus tools.
        tools: input.builtinWeb === false ? [] : ["WebSearch", "WebFetch"],
        // Argus' own ToolRunner enforces autonomy/confirmation for every Argus tool, so every call is allowed here.
        // No allowedTools list on top: its entries skipped this callback and the SDK warned about that every session.
        canUseTool: async (_name, toolInput) => ({ behavior: "allow", updatedInput: toolInput }),
        // WebFetch runs on this PC, so it gets fetch_page's home-network check first (claude-webfetch.ts).
        hooks: { PreToolUse: [{ matcher: "WebFetch", hooks: [webFetchGate] }] },
        mcpServers: { [MCP_NAME]: this.mcpServer(() => self, input.tools) },
        settingSources: [],
        strictMcpConfig: true,
        includePartialMessages: true,
        effort: claudeEffort(input),
        maxTurns: 24,
        ...(resume ? { resume } : {}),
        stderr: (d: string) => this.log.debug("claude stderr", { d: d.slice(0, 300) }),
      },
    });
    const s: Session = { key, model: input.model, account, conversationId: input.conversationId, q, input: iq, sessionId: resume, turn: null, idle: null, dead: false, toolNames, effort: claudeEffort(input), resume };
    self = s;
    if (register) this.sessions.set(input.conversationId, s);
    void this.pump(s);
    return s;
  }

  /**
   * Start the CLI for a turn that hasn't been asked yet, so that turn doesn't wait for it. Only when the turn would
   * start one anyway (no open session for the chat); the spare closes after SPARE_IDLE_MS unused. No model call: the
   * CLI just starts and waits. `conversationId` "" = a new chat.
   */
  async prewarm(raw: PrewarmInput): Promise<void> {
    try {
      if (this.disposed) return;
      const input0 = withClaudeSearch(raw);
      if (input0.conversationId && this.sessions.get(input0.conversationId)?.dead === false) return;
      // Only on a sign-in already checked (the app checks at start): getting ready never starts a check of its own,
      // so no pick() (it checks an account never checked, and refreshes a stale one). Synchronous from here on: a
      // turn can't open the chat's session between the check above and the spare below.
      const account = this.knownAccount(input0.model);
      if (!account) return;
      const input = accountEffort(input0, this.ref(account));
      const key = sessionKey(input);
      const resume = this.resumable(input.session, account);
      const effort = claudeEffort(input);
      const sp = this.spare;
      if (sp && !sp.dead && sp.key === key && sp.account === account && sp.resume === resume && sp.effort === effort && sp.conversationId === input.conversationId) {
        this.armSpare(sp); // the same turn is still expected: keep it a while longer
        return;
      }
      this.dropSpare();
      const { claudeSessionId: _id, ...rest } = input.session ?? {};
      const fresh = this.openSession({ ...input, session: resume ? { ...rest, claudeSessionId: resume } : rest }, account, false);
      this.spare = fresh;
      this.armSpare(fresh);
      this.log.debug("claude spare session started", { model: input.model, resume: !!resume, chat: input.conversationId || "new" });
    } catch (e) {
      this.log.debug("claude prewarm failed", { err: errMsg(e) });
    }
  }

  /**
   * The account pick() would choose for `model`, from what is already known of each sign-in (no check started).
   * None when every such account is limited: a spare would only wait for a turn that can't run.
   */
  private knownAccount(model: string): string | null {
    for (const a of this.accountList()) {
      if (!accountTakes(a, model)) continue;
      const st = this.state.get(a.id)?.status;
      if (!st) return null; // pick() would check this one first: don't guess past it
      if (st.ok && !this.limited(a.id)) return a.id;
    }
    return null;
  }

  private armSpare(s: Session): void {
    if (s.idle) clearTimeout(s.idle);
    s.idle = setTimeout(() => {
      if (this.spare === s) this.dropSpare();
    }, SPARE_IDLE_MS);
    s.idle.unref?.();
  }

  private dropSpare(): void {
    const sp = this.spare;
    if (!sp) return;
    this.spare = null;
    if (sp.idle) clearTimeout(sp.idle);
    sp.input.close();
    try {
      sp.q.close();
    } catch {}
  }

  /** The spare, when it was started for exactly this turn: it becomes the conversation's session. */
  private takeSpare(conversationId: string, key: string, account: string, resume: string | undefined): Session | undefined {
    const sp = this.spare;
    if (!sp || sp.dead || sp.key !== key || sp.account !== account || sp.resume !== resume) return undefined;
    if (sp.conversationId && sp.conversationId !== conversationId) return undefined;
    this.spare = null;
    if (sp.idle) clearTimeout(sp.idle);
    sp.idle = null;
    sp.conversationId = conversationId;
    this.sessions.set(conversationId, sp);
    return sp;
  }

  /** The saved session a new CLI for this chat would resume on `account`, if any (see runOn). */
  private resumable(session: Record<string, unknown> | undefined, account: string): string | undefined {
    const id = session?.claudeSessionId;
    if (typeof id !== "string") return undefined;
    const savedAccount = typeof session?.claudeAccount === "string" ? session.claudeAccount : "1";
    return savedAccount === account && this.sessionSaved(id, account) ? id : undefined;
  }

  /** Switch a live session's effort in place; false when the CLI refused or didn't answer (the caller reopens). */
  private async switchEffort(s: Session, effort: "low" | "medium" | "high", conversationId: string): Promise<boolean> {
    if (s.effort === effort) return true;
    if (s.idle) clearTimeout(s.idle); // it must not close the session while the switch is on its way
    s.idle = null;
    let wait: NodeJS.Timeout | undefined;
    try {
      // Bounded: the turn's Stop isn't wired up yet, so a CLI that never answers would hang the chat for good.
      await Promise.race([
        s.q.applyFlagSettings({ effortLevel: effort }),
        new Promise<never>((_, rej) => {
          wait = setTimeout(() => rej(new Error("no answer from the CLI")), EFFORT_SWITCH_MS);
          wait.unref?.();
        }),
      ]).finally(() => clearTimeout(wait));
      if (s.dead || this.sessions.get(conversationId) !== s) throw new Error("the session closed meanwhile");
      this.log.debug("claude effort switched in place", { from: s.effort, to: effort });
      s.effort = effort;
      return true;
    } catch (e) {
      this.log.info("claude effort switch refused; reopening the session", { err: errMsg(e) });
      return false;
    }
  }

  private async pump(s: Session): Promise<void> {
    try {
      for await (const m of s.q as AsyncIterable<SDKMessage>) this.onMessage(s, m);
    } catch (e) {
      this.log.warn("claude session ended with error", { err: errMsg(e) });
      const kind = s.turn?.blocked ?? claudeErrorKind(errMsg(e));
      if (kind === "limit" && !this.limited(s.account)) this.markLimited(s.account);
      if (s.turn) s.turn.resolve({ text: s.turn.text, error: friendlyClaudeError(errMsg(e)), kind });
    } finally {
      s.dead = true;
      if (this.spare === s) this.spare = null;
      if (s.turn) s.turn.resolve({ text: s.turn.text, error: s.turn.text ? undefined : "Claude stopped before it finished." });
      s.turn = null;
      if (this.sessions.get(s.conversationId) === s) this.sessions.delete(s.conversationId);
    }
  }

  private onMessage(s: Session, m: SDKMessage): void {
    const anyM = m as { session_id?: string };
    if (anyM.session_id) s.sessionId = anyM.session_id;
    if (m.type === "rate_limit_event") {
      this.onRateLimit(s, (m as { rate_limit_info?: RateLimitInfo }).rate_limit_info);
      return;
    }
    const turn = s.turn;
    if (!turn) return;
    if (m.type === "assistant") {
      // Haiku's hard context rule: a turn still growing at HAIKU_CONTEXT_STOP ends here; the next prompt compacts first.
      const usage = (m as { message?: { usage?: Parameters<typeof contextTokens>[0] } }).message?.usage;
      if (isHaiku(s.model) && !m.parent_tool_use_id && !turn.capped && contextTokens(usage) >= HAIKU_CONTEXT_STOP) {
        turn.capped = true;
        this.log.info("haiku context at the stop; ending the turn", { tokens: contextTokens(usage) });
        s.q.interrupt().catch(() => {});
      }
      const outside = builtinWebUse((m as { message?: { content?: unknown } }).message?.content);
      if (outside) turn.hooks.onOutside?.(outside);
      const err = (m as { error?: string }).error;
      if (err === "rate_limit") {
        turn.blocked = "limit";
        if (!this.limited(s.account)) this.markLimited(s.account);
      } else if (err === "billing_error" && this.isApiKey(s.account)) {
        // An API key with no credits left: skip it like a usage limit until the user adds credits.
        turn.blocked = "limit";
        this.markLimited(s.account, undefined, true);
      } else if (err === "authentication_failed" || err === "oauth_org_not_allowed" || err === "account_on_hold" || err === "billing_error") {
        turn.blocked = "auth";
        this.signedOut(s.account);
      }
      return;
    }
    if (m.type === "stream_event") {
      if (m.parent_tool_use_id) return;
      const ev = m.event as { type: string; delta?: { type: string; text?: string } };
      if (ev.type === "content_block_delta" && ev.delta?.type === "text_delta" && ev.delta.text) {
        if (turn.ttft === undefined) turn.ttft = performance.now() - turn.t0;
        let d = ev.delta.text;
        if (turn.needSep && turn.text && !/\s$/.test(turn.text)) d = "\n\n" + d;
        turn.needSep = false;
        turn.text += d;
        turn.hooks.onDelta(d);
      }
      return;
    }
    if (m.type === "result") {
      const r = m as { subtype: string; result?: string; is_error?: boolean; errors?: string[] };
      if (turn.blocked) {
        // The CLI's own "you've hit your limit" text is not an answer.
        const limitText = this.st(s.account).noCredits ? NO_CREDITS : "Claude's usage limit has been reached for now.";
        turn.resolve({ text: turn.text, error: turn.blocked === "limit" ? limitText : SIGNED_OUT, kind: turn.blocked });
      } else if (turn.capped) {
        // Stopped at HAIKU_CONTEXT_STOP: keep what was said; the next message compacts and carries on.
        const note = "I stopped there to keep this chat small. Say \"continue\" and I'll pick it up.";
        turn.text = turn.text.trim() ? `${turn.text.trimEnd()}\n\n${note}` : note;
        turn.hooks.onDelta(turn.text === note ? note : `\n\n${note}`);
        turn.resolve({ text: turn.text });
      } else if (r.subtype === "success" && !r.is_error) {
        // If partial streaming missed text (e.g. older CLI), fall back to the final result.
        if (!turn.text && r.result) {
          turn.text = r.result;
          turn.hooks.onDelta(r.result);
        }
        turn.resolve({ text: turn.text });
      } else {
        const msg = r.errors?.join("; ") || r.result || r.subtype;
        if (this.isApiKey(s.account) && isNoCredits(msg)) {
          this.markLimited(s.account, undefined, true);
          turn.resolve({ text: turn.text, error: NO_CREDITS, kind: "limit" });
          return;
        }
        const kind = claudeErrorKind(msg);
        if (kind === "limit" && !this.limited(s.account)) this.markLimited(s.account);
        turn.resolve({ text: turn.text, error: friendlyClaudeError(msg), kind });
      }
    }
  }

  /** Claude reports each account's usage as it goes; a "rejected" status means it is over its limit. */
  private onRateLimit(s: Session, info: RateLimitInfo | undefined): void {
    if (!info) return;
    const a = this.st(s.account);
    const resetsAt = typeof info.resetsAt === "number" && info.resetsAt > 0 ? (info.resetsAt < 1e12 ? info.resetsAt * 1000 : info.resetsAt) : undefined;
    if (typeof info.utilization === "number") {
      const pct = info.utilization <= 1 ? info.utilization * 100 : info.utilization;
      a.usage = { window: info.rateLimitType ?? "five_hour", percent: Math.round(Math.min(100, Math.max(0, pct))), ...(resetsAt ? { resetsAt } : {}) };
    }
    if (info.status === "rejected") {
      if (s.turn) s.turn.blocked = "limit";
      this.markLimited(s.account, resetsAt);
    } else if (this.limited(s.account)) {
      delete a.limitedUntil;
      this.onAccountsChanged();
    }
  }

  async runTurn(input: TurnInput, hooks: TurnHooks): Promise<TurnOutput> {
    throwIfCancelled(input.signal);
    // A turn with Claude's own WebSearch searches with that: Argus's web_search (other engines) isn't offered beside
    // it, so the model can't pick the weaker one. Without the built-ins (confirm-all, agent loops) it stays.
    input = withClaudeSearch(input);
    const tried = new Set<string>();
    let last: AccountUnavailable | null = null;
    for (;;) {
      const account = await this.pick(tried, input.model);
      if (!account) break;
      throwIfCancelled(input.signal); // stopped while the accounts were being checked
      tried.add(account);
      try {
        const out = await this.runOn(account, input, hooks);
        if (this.lastUsed !== account) {
          this.lastUsed = account;
          this.onAccountsChanged();
        }
        if (!input.signal.aborted) {
          this.notices.clear("claude:limit");
          this.notices.clear(`claude:auth:${account}`);
        }
        return out;
      } catch (e) {
        if (!(e instanceof AccountUnavailable)) throw e;
        last = e;
        if (e.kind === "limit" && !this.limited(account)) this.markLimited(account);
        // Only the assistant-error path marks a lapsed sign-in itself; a refused session or result says it in text.
        if (e.kind === "auth" && this.state.get(account)?.status?.ok !== false) this.signedOut(account);
        // Something was already said or done: don't run the turn again on another account.
        if (!e.retry || input.signal.aborted) break;
        this.log.info("claude account unavailable, trying the next one", { account, kind: e.kind });
      }
    }
    if (last?.kind === "limit") {
      const infos = (await this.accountInfos()).filter((a) => a.signedIn && accountTakes(a, input.model));
      if (infos.length && infos.every((a) => a.outOfCredits)) {
        this.notices.raise({ key: "claude:limit", title: "Claude API credits ran out", body: NO_CREDITS });
        throw new Error(NO_CREDITS);
      }
      const msg = limitMessage(infos);
      // Only when no account is left (a turn cut off mid-way on one account doesn't mean the others are limited).
      if (infos.length && infos.every((a) => a.limitedUntil)) this.notices.raise({ key: "claude:limit", title: "Claude has hit its usage limit", body: `${msg} Until then Claude can't answer.` });
      throw new Error(msg);
    }
    if (last) throw new Error(last.message);
    if (!this.accountList().some((a) => accountTakes(a, input.model))) throw new Error(`None of your Claude accounts is set to answer with ${this.modelName(input.model)}. Change that in Settings → Models.`);
    throw new Error(SIGNED_OUT);
  }

  /** One attempt at a turn on one account. */
  private async runOn(account: string, input: TurnInput, hooks: TurnHooks): Promise<TurnOutput> {
    input = accountEffort(input, this.ref(account));
    // A turn that must start from its history alone (a locked phone's) runs under a key of its own: the chat's open
    // session and its spare are neither taken nor replaced by it, and no session id of the chat's is carried into it
    // below (closing a session that doesn't fit carries its id over). Closed when the turn ends (see the finally).
    const fresh = !!input.fresh;
    if (fresh) input = { ...input, conversationId: `${input.conversationId}${FRESH_SUFFIX}`, session: undefined };
    let s = this.sessions.get(input.conversationId);
    const key = sessionKey(input);
    // A session belongs to one account's sign-in folder; on another account the conversation starts a
    // fresh session seeded with the transcript.
    const savedAccount = typeof input.session?.claudeAccount === "string" ? input.session.claudeAccount : "1";
    if (s && s.account !== account) {
      this.closeSession(input.conversationId);
      s = undefined;
    }
    if (!s && savedAccount !== account && input.session?.claudeSessionId) {
      const { claudeSessionId: _drop, claudeAccount: _a, ...rest } = input.session;
      input = { ...input, session: rest };
    }
    if (s && (s.dead || s.key !== key)) {
      const sid = s.sessionId;
      this.closeSession(input.conversationId);
      s = undefined;
      if (sid) input = { ...input, session: { ...(input.session ?? {}), claudeSessionId: sid } };
    }
    if (s?.turn) {
      // A superseded turn is still winding down: finish it and continue on a fresh (resumed) session.
      const sid = s.sessionId;
      s.turn.resolve({ text: s.turn.text });
      this.closeSession(input.conversationId);
      s = undefined;
      if (sid) input = { ...input, session: { ...(input.session ?? {}), claudeSessionId: sid } };
    }
    // Only the effort changed (a voice turn after a typed one): switch it on the open session. If the CLI refuses,
    // close it and resume in a new one at the new effort, as before.
    const effort = claudeEffort(input);
    let how: "warm" | "spare" | "new" | "resumed" = "warm";
    if (s && !(await this.switchEffort(s, effort, input.conversationId))) {
      const sid = s.sessionId;
      this.closeSession(input.conversationId);
      s = undefined;
      if (sid) input = { ...input, session: { ...(input.session ?? {}), claudeSessionId: sid } };
    }
    // Sessions saved under the old shared ~/.claude (before Argus had its own sign-in folder) can't be
    // resumed from Argus' folder: start a new session seeded with the transcript instead.
    const saved = input.session?.claudeSessionId;
    if (!s && typeof saved === "string" && !this.sessionSaved(saved, account)) {
      const { claudeSessionId: _drop, ...rest } = input.session ?? {};
      input = { ...input, session: rest };
    }
    // A brand-new native session knows nothing of this conversation: seed it with the transcript.
    const seed = !s && typeof input.session?.claudeSessionId !== "string" ? historyTranscript(input.loadHistory?.() ?? input.history) : "";
    throwIfCancelled(input.signal); // an already-aborted signal never fires the listener below
    if (!s) {
      // The CLI started ahead of this turn (prewarm), when it was started for exactly this: same prompt, tools,
      // model, account and saved session.
      const resume = typeof input.session?.claudeSessionId === "string" ? input.session.claudeSessionId : undefined;
      const sp = this.takeSpare(input.conversationId, key, account, resume);
      if (sp && (await this.switchEffort(sp, effort, input.conversationId))) {
        s = sp;
        how = "spare";
      } else if (sp) this.closeSession(input.conversationId);
      // Stopped during the switch: the spare isn't left open with no idle timer.
      if (s && input.signal.aborted) this.closeSession(input.conversationId);
      throwIfCancelled(input.signal);
    }
    if (!s) {
      s = this.openSession(input, account);
      how = typeof input.session?.claudeSessionId === "string" ? "resumed" : "new";
      // A spare for this chat that didn't fit (another model or tools: a browser request on Opus) loaded the saved
      // session before this turn adds to it. Taken by a later turn, it would answer without this exchange.
      if (this.spare?.conversationId === input.conversationId) this.dropSpare();
    }
    if (s.idle) clearTimeout(s.idle);
    s.idle = null;
    s.idleSince = undefined;
    s.shortened = false;
    const t0 = performance.now();
    let turnRef!: ActiveTurn;
    const done = new Promise<Outcome>((resolve) => {
      turnRef = { hooks, text: "", needSep: false, t0, resolve };
      s!.turn = turnRef;
    });
    const onAbort = () => {
      s!.q.interrupt().catch(() => {});
    };
    input.signal.addEventListener("abort", onAbort, { once: true });
    const content: ({ type: "text"; text: string } | { type: "image"; source: { type: "base64"; media_type: "image/png" | "image/jpeg"; data: string } })[] = [];
    for (const img of input.user.images ?? []) content.push({ type: "image", source: { type: "base64", media_type: img.startsWith("/9j") ? "image/jpeg" : "image/png", data: img } });
    content.push({ type: "text", text: seed + (input.context ? `<context>\n${input.context}\n</context>\n\n${input.user.text}` : input.user.text) });
    s.input.push({ type: "user", message: { role: "user", content }, parent_tool_use_id: null } as SDKUserMessage);
    let out: Outcome;
    try {
      out = await done;
    } finally {
      input.signal.removeEventListener("abort", onAbort);
      const cur = s;
      if (cur.turn === turnRef) cur.turn = null;
      // Only while this is still the chat's session and nothing else runs on it: a turn that was replaced (its
      // session closed and a new one opened) must not arm a timer that later closes the new session mid-reply.
      if (fresh) {
        if (this.sessions.get(cur.conversationId) === cur && !cur.turn) this.closeSession(cur.conversationId);
      } else if (!cur.dead && this.sessions.get(cur.conversationId) === cur && !cur.turn) {
        if (cur.idle) clearTimeout(cur.idle);
        cur.idle = setTimeout(() => {
          if (this.sessions.get(cur.conversationId) === cur && !cur.turn) this.closeSession(cur.conversationId);
        }, IDLE_CLOSE_MS);
        cur.idle.unref?.();
        cur.idleSince = Date.now();
        this.shortenOtherIdle(cur);
      }
    }
    if (out.error && !input.signal.aborted) {
      if (out.kind) {
        // The next account starts from the transcript, not from this broken attempt.
        this.closeSession(input.conversationId);
        throw new AccountUnavailable(out.kind, account, !out.text.trim() && !turnRef.toolsRan, out.error);
      }
      throw new Error(out.error);
    }
    return { text: out.text.trim(), session: !fresh && s.sessionId ? { claudeSessionId: s.sessionId, claudeAccount: account } : input.session, stats: { ttftMs: turnRef.ttft, totalMs: performance.now() - t0, session: how } };
  }

  /** Whether a Claude session transcript exists in this account's sign-in folder (projects/<cwd>/<id>.jsonl). */
  private sessionSaved(id: string, account: string): boolean {
    if (!/^[\w-]+$/.test(id)) return false;
    const root = path.join(this.accounts.claudeDirFor(account), "projects");
    try {
      return fs.globSync(`*/${id}.jsonl`, { cwd: root, withFileTypes: true }).some((entry) => entry.isFile());
    } catch {
      return false;
    }
  }

  /** The session just used keeps its 10 minutes; every other idle one closes OTHER_IDLE_CLOSE_MS from now (or sooner). */
  private shortenOtherIdle(keep: Session): void {
    for (const s of this.sessions.values()) {
      if (s === keep || s.turn || s.dead || !s.idle || s.idleSince === undefined || s.shortened) continue;
      const left = Math.min(OTHER_IDLE_CLOSE_MS, s.idleSince + IDLE_CLOSE_MS - Date.now());
      s.shortened = true;
      clearTimeout(s.idle);
      const id = s.conversationId;
      s.idle = setTimeout(
        () => {
          if (this.sessions.get(id) === s && !s.turn) this.closeSession(id);
        },
        Math.max(0, left),
      );
      s.idle.unref?.();
    }
  }

  closeSession(conversationId: string): void {
    // A spare resuming this chat's saved session was started before whatever ends here: what ends (a reset, a delete,
    // a session replaced) makes it stale, so it goes too.
    if (conversationId && this.spare?.conversationId === conversationId) this.dropSpare();
    const s = this.sessions.get(conversationId);
    if (!s) return;
    this.sessions.delete(conversationId);
    if (s.idle) clearTimeout(s.idle);
    s.input.close();
    try {
      s.q.close();
    } catch {}
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    this.dropSpare();
    for (const id of [...this.sessions.keys()]) this.closeSession(id);
  }
}

type RateLimitInfo = { status?: string; resetsAt?: number; rateLimitType?: string; utilization?: number };

const NO_CREDITS = "Your Claude API credits have run out. Add credits in the Claude Console, then press Try now in Settings → Models.";
const SIGNED_OUT = "Claude isn't signed in. Sign in again in Settings → Models.";
/** The Claude Code program Argus talks to Claude through is missing. */
const NOT_SET_UP = "Claude isn't set up on this PC yet. Set it up in Settings → Models.";

/** The API's "credit balance is too low" refusal (an API key account, not a subscription). */
export function isNoCredits(m: string): boolean {
  return /credit balance|out of credits|insufficient (credit|funds)|billing/i.test(m);
}

/**
 * Check an API key with Anthropic (listing models costs nothing). A refused key isn't used; when Anthropic can't
 * be reached the key is taken as good, so a turn still tries it and reports the real error.
 */
export async function checkApiKey(key: string | undefined): Promise<{ ok: boolean; detail: string; plan?: string }> {
  if (!key) return { ok: false, detail: "No API key saved for this account. Paste one with Change key" };
  // Only this key: no auth token or sign-in profile from the environment.
  const client = new Anthropic({ apiKey: key, authToken: null, maxRetries: 1, timeout: 15_000 });
  try {
    await client.models.list({ limit: 1 });
    return { ok: true, detail: "API key", plan: "API key" };
  } catch (e) {
    if (e instanceof Anthropic.AuthenticationError) return { ok: false, detail: "Anthropic refused this API key. Paste a new one with Change key" };
    if (e instanceof Anthropic.PermissionDeniedError) return { ok: false, detail: "This API key isn't allowed to use Claude" };
    return { ok: true, detail: `API key (couldn't check it: ${errMsg(e).slice(0, 120)})`, plan: "API key" };
  }
}

/** Errors that mean "this account can't be used right now" (as opposed to a bad request). */
export function claudeErrorKind(m: string): "limit" | "auth" | undefined {
  if (/rate.?limit|usage limit|hit your (usage )?limit|limit reached|429/i.test(m)) return "limit";
  if (/not logged in|authenticat|401|oauth|please (run )?\/?login|account (is )?on hold/i.test(m)) return "auth";
  return undefined;
}

/** "All 2 Claude accounts have hit their usage limits. Claude 2 is back at 1:00 AM." */
export function limitMessage(accounts: { label: string; limitedUntil?: number }[], now = Date.now()): string {
  const timed = accounts.filter((a) => (a.limitedUntil ?? 0) > now).sort((a, b) => a.limitedUntil! - b.limitedUntil!);
  const when = (t: number) => {
    const d = new Date(t);
    const time = d.toLocaleTimeString("en-US", { hour: "numeric", minute: "2-digit" });
    return t - now < 20 * 3600_000 ? time : `${d.toLocaleDateString("en-US", { weekday: "long" })} at ${time}`;
  };
  if (accounts.length <= 1) {
    return timed[0] ? `Claude's usage limit has been reached. It resets at ${when(timed[0].limitedUntil!)}.` : "Claude's usage limit has been reached for now.";
  }
  const head = `All ${accounts.length} Claude accounts have hit their usage limits.`;
  return timed[0] ? `${head} ${timed[0].label} is back at ${when(timed[0].limitedUntil!)}.` : head;
}

/** Starts like the texts chat.ts's friendlyTurnError passes on as written; anything else it rewords. */
function friendlyClaudeError(m: string): string {
  if (claudeErrorKind(m) === "limit") return "Claude's usage limit has been reached for now.";
  if (/not logged in|authenticat|401|login/i.test(m)) return SIGNED_OUT;
  if (/ENOENT/i.test(m)) return NOT_SET_UP;
  return `Claude error: ${m.slice(0, 300)}`;
}

/** "pro" → "Claude Pro"; an API key login has no plan. */
export function claudePlan(authMethod?: string, sub?: string): string | undefined {
  if (sub && /^[a-z_ -]{2,24}$/i.test(sub)) return `Claude ${sub.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())}`;
  if (authMethod && /api/i.test(authMethod)) return "API key";
  return undefined;
}

/** What a reply's content blocks say the CLI's own web tools are fetching ("web search results", "a web page"), if anything. */
export function builtinWebUse(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  let found: string | undefined;
  for (const b of content as { type?: string; name?: string }[]) {
    if (b?.type !== "tool_use" && b?.type !== "server_tool_use") continue;
    const name = String(b.name ?? "").toLowerCase();
    if (name === "webfetch" || name === "web_fetch") return "a web page";
    if (name === "websearch" || name === "web_search") found = "web search results";
  }
  return found;
}
