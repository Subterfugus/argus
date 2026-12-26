/**
 * Codex provider via `codex exec --json` on the user's installed, logged-in Codex CLI (no API key).
 * Argus tools are exposed through the token-protected streamable-HTTP MCP endpoint on 127.0.0.1
 * (see mcp-http.ts) passed with `-c mcp_servers.jarvis.*` overrides. The user's own config.toml is
 * ignored (--ignore-user-config) so their MCP servers/hooks don't load; auth comes from Argus' own
 * CODEX_HOME (accounts.ts), never ~/.codex. Built-in shell runs in a read-only sandbox. Conversations continue with
 * `codex exec resume <thread_id>`.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import type { ProviderInfo } from "@jarvis/protocol";
import type { Logger } from "../util/log.ts";
import { errMsg } from "../util/misc.ts";
import { run } from "../util/proc.ts";
import type { CliAccounts } from "./accounts.ts";
import { CODEX_MODELS_FALLBACK, modelTier } from "./catalog.ts";
import type { McpHttpEndpoint } from "./mcp-http.ts";
import type { BrainNotice, Provider, TurnHooks, TurnInput, TurnOutput } from "./types.ts";
import { historyTranscript, throwIfCancelled } from "./types.ts";
import { BrainNotices } from "./brain-notices.ts";
import { askCodexAppServer, isSignInRefusal, listedModels } from "./codex-appserver.ts";
import { killTree } from "../util/proc.ts";

export function findCodex(): { cmd: string; pre: string[] } | null {
  const appdata = process.env.APPDATA ?? path.join(os.homedir(), "AppData", "Roaming");
  const js = path.join(appdata, "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
  if (fs.existsSync(js)) return { cmd: process.execPath, pre: [js] };
  const exe = process.env.JARVIS_CODEX_PATH;
  if (exe && fs.existsSync(exe)) return { cmd: exe, pre: [] };
  // winget's OpenAI.Codex (native exe, linked into WinGet\Links).
  const local = process.env.LOCALAPPDATA ?? path.join(os.homedir(), "AppData", "Local");
  const linked = path.join(local, "Microsoft", "WinGet", "Links", "codex.exe");
  if (fs.existsSync(linked)) return { cmd: linked, pre: [] };
  return null;
}

const tomlStr = (s: string) => JSON.stringify(s); // TOML basic strings accept JSON escapes

export class CodexProvider implements Provider {
  readonly lazyHistory = true;
  readonly id = "codex" as const;
  private status: { at: number; ok: boolean; detail: string } | null = null;
  private checking: Promise<{ ok: boolean; detail: string }> | null = null;
  /** The models the installed Codex last listed for this account (model/list); before that, its cache file. */
  private live: { id: string; label: string }[] | null = null;
  /** Talks to `codex app-server` (replaced in tests). */
  appServer: typeof askCodexAppServer = askCodexAppServer;
  /** Where the Codex CLI is, for the sign-in check (replaced in tests). */
  findCli: typeof findCodex = findCodex;
  /** Thread id → whether its rollout is in Argus' own Codex home (looked up once per thread, off the main thread). */
  private threads = new Map<string, boolean>();
  private notices: BrainNotices;

  constructor(
    private log: Logger,
    private cwd: string,
    private mcp: McpHttpEndpoint,
    private localPort: () => number,
    private accounts: CliAccounts,
    /** Codex stopped working (signed out, usage limit): one notice per cause. */
    onNotice?: (n: BrainNotice) => void,
  ) {
    this.notices = new BrainNotices(onNotice);
  }

  /** Remember the sign-in state; a sign-in that worked and now doesn't is announced once. */
  private setStatus(res: { ok: boolean; detail: string }): void {
    const was = this.status?.ok;
    this.status = { at: Date.now(), ...res };
    if (res.ok) this.notices.clear("codex:auth");
    else if (was) this.notices.raise({ key: "codex:auth", title: "Codex signed out", body: "Codex isn't signed in for Argus any more, so it can't answer. Sign in again in Settings → Models." });
  }

  async checkStatus(force = false): Promise<{ ok: boolean; detail: string }> {
    if (!force && this.status && Date.now() - this.status.at < 5 * 60_000) return this.status;
    if (this.checking) return this.checking;
    const check = this.checkNow().finally(() => {
      if (this.checking === check) this.checking = null;
    });
    this.checking = check;
    return check;
  }

  private async checkNow(): Promise<{ ok: boolean; detail: string }> {
    const c = this.findCli();
    let res: { ok: boolean; detail: string };
    if (!c) res = { ok: false, detail: "Codex isn't installed yet. Sign in to install it" };
    else {
      const env = this.accounts.codexEnv();
      const r = await run(c.cmd, [...c.pre, "login", "status"], { timeoutMs: 15_000, env });
      const out = `${r.stdout}\n${r.stderr}`;
      const hasLogin = /logged in/i.test(out) && !/not logged in/i.test(out);
      // `login status` only finds the sign-in file. Ask Codex itself: the models this account gets (new ones show up
      // without waiting for a Codex turn), and, with a sign-in, one real request so a revoked one is seen as signed out.
      const [models, limits] = await this.appServer(c, env, [{ method: "model/list", params: {} }, ...(hasLogin ? [{ method: "account/rateLimits/read" }] : [])]);
      const live = listedModels(models?.result);
      if (live.length) this.live = live.map((m) => ({ id: m.id, label: m.label === m.id ? prettyGpt(m.id) : m.label }));
      if (!hasLogin) res = { ok: false, detail: "Not signed in to Codex for Argus. Sign in from Settings → Models" };
      else if (limits?.error && isSignInRefusal(limits.error.message)) {
        this.log.info("codex sign-in refused by ChatGPT", { err: limits.error.message.slice(0, 160) });
        res = { ok: false, detail: "Codex signed Argus out. Sign in again from Settings → Models" };
      }
      // A network problem or an older Codex without the request: go by the sign-in file, as before.
      else res = { ok: true, detail: out.trim().split(/\r?\n/)[0] };
    }
    this.setStatus(res);
    return res;
  }

  /** The ChatGPT plan from Argus' own Codex sign-in (id token claims; read locally, never sent anywhere). */
  plan(): string | undefined {
    try {
      const j = JSON.parse(fs.readFileSync(path.join(this.accounts.codexHome, "auth.json"), "utf8")) as { auth_mode?: string; tokens?: { id_token?: string } };
      return codexPlan(j);
    } catch {
      return undefined;
    }
  }

  models(): { id: string; label: string }[] {
    if (this.live?.length) return this.live;
    try {
      const file = path.join(this.accounts.codexHome, "models_cache.json");
      const j = JSON.parse(fs.readFileSync(file, "utf8")) as { models?: { slug: string; display_name?: string; visibility?: string }[] };
      const list = (j.models ?? []).filter((m) => m.visibility !== "hide" && /^gpt-/.test(m.slug));
      if (list.length) return list.map((m) => ({ id: m.slug, label: m.display_name || prettyGpt(m.slug) }));
    } catch {}
    return CODEX_MODELS_FALLBACK;
  }

  modelName(model: string): string {
    return this.models().find((m) => m.id === model)?.label ?? prettyGpt(model);
  }

  async info(force = false): Promise<ProviderInfo> {
    const st = await this.checkStatus(force);
    const plan = st.ok ? this.plan() : undefined;
    return {
      id: "codex",
      label: "Codex",
      available: st.ok,
      detail: st.detail,
      ...(plan ? { plan } : {}),
      models: this.models().map((m) => ({ id: m.id, label: m.label, tier: modelTier("codex", m.id) })),
    };
  }

  async runTurn(input: TurnInput, hooks: TurnHooks): Promise<TurnOutput> {
    throwIfCancelled(input.signal);
    const c = findCodex();
    if (!c) throw new Error("Codex CLI not found.");
    const t0 = performance.now();
    const saved = input.session?.codexThreadId;
    // Older turns saved their rollouts under the shared Codex home. Seed from Argus' history instead. Threads
    // started in Argus' own home say so in the session (codexOwnHome), so they need no look at the disk.
    const threadId = typeof saved === "string" && (input.session?.codexOwnHome === true || (await this.threadSaved(saved))) ? saved : undefined;
    throwIfCancelled(input.signal);
    fs.mkdirSync(this.cwd, { recursive: true });
    const binding = this.mcp.bind({ tools: input.tools, hooks });
    const cfg: string[] = [
      `mcp_servers.jarvis.url=${tomlStr(`http://127.0.0.1:${this.localPort()}/mcp`)}`,
      `mcp_servers.jarvis.bearer_token_env_var="JARVIS_MCP_TOKEN"`,
      `mcp_servers.jarvis.tool_timeout_sec=150`,
      // Argus tools carry their own autonomy/confirmation policy (ToolRunner), so Codex must not gate
      // them again — with approval_policy=never it would otherwise refuse every non-read-only call.
      `mcp_servers.jarvis.default_tools_approval_mode="approve"`,
      `model_reasoning_effort=${tomlStr((input.taskEffort && input.effort) || process.env.JARVIS_CODEX_EFFORT || input.effort || (input.voice ? "low" : "medium"))}`,
      `developer_instructions=${tomlStr(input.system)}`,
      `approval_policy="never"`,
      `sandbox_mode="read-only"`,
      // No built-in shell/browser: Codex acts only through Argus tools, which enforce autonomy and the
      // sensitive-path policy (a read-only shell could still read credential files).
      `features.shell_tool=false`,
      `features.unified_exec=false`,
      `features.browser_use=false`,
      `features.in_app_browser=false`,
      `web_search=${input.builtinWeb === false ? '"disabled"' : '"live"'}`,
    ];
    const args = [...c.pre, "exec"];
    if (threadId) args.push("resume", threadId);
    args.push("--json", "--skip-git-repo-check", "--ignore-user-config", "-m", input.model);
    if (!threadId) args.push("-C", this.cwd);
    for (const kv of cfg) args.push("-c", kv);
    // Images: write to temp files for -i.
    const tmpImgs: string[] = [];
    for (const [i, img] of (input.user.images ?? []).entries()) {
      const f = path.join(os.tmpdir(), `jarvis-img-${Date.now()}-${i}.${img.startsWith("/9j") ? "jpg" : "png"}`);
      fs.writeFileSync(f, Buffer.from(img, "base64"));
      tmpImgs.push(f);
      args.push("-i", f);
    }
    args.push("-"); // prompt on stdin
    const seed = threadId ? "" : historyTranscript(input.loadHistory?.() ?? input.history); // fresh thread: carry the conversation over
    const prompt = seed + (input.context ? `<context>\n${input.context}\n</context>\n\n${input.user.text}` : input.user.text);

    let text = "";
    let ttft: number | undefined;
    let newThread = threadId;
    let error: string | undefined;
    let stderr = "";
    await new Promise<void>((resolve) => {
      const child = spawn(c.cmd, args, {
        cwd: this.cwd,
        windowsHide: true,
        env: { ...this.accounts.codexEnv(), JARVIS_MCP_TOKEN: binding.token, NO_COLOR: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const onAbort = () => killTree(child); // the codex launcher spawns the real CLI as a child
      input.signal.addEventListener("abort", onAbort, { once: true });
      if (input.signal.aborted) onAbort(); // stopped while it was starting: the listener above never fires
      let buf = "";
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", (d: string) => {
        buf += d;
        let nl: number;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line.startsWith("{")) continue;
          let ev: { type?: string; thread_id?: string; item?: { type?: string; text?: string; item_type?: string }; error?: { message?: string }; message?: string };
          try {
            ev = JSON.parse(line);
          } catch {
            continue;
          }
          if (ev.type === "thread.started" && ev.thread_id) {
            newThread = ev.thread_id;
            this.threads.set(ev.thread_id, true);
          }
          else if (ev.type === "item.completed" && ev.item && (ev.item.type === "agent_message" || ev.item.item_type === "assistant_message") && ev.item.text) {
            if (ttft === undefined) ttft = performance.now() - t0;
            const d = (text ? "\n\n" : "") + ev.item.text;
            text += d;
            hooks.onDelta(d);
          } else if ((ev.type === "item.started" || ev.type === "item.completed") && ev.item && /web_?search/i.test(`${ev.item.type ?? ""} ${ev.item.item_type ?? ""}`)) {
            // Codex's own web search never passes the ToolRunner: tell the turn outside text is coming in.
            hooks.onOutside?.("web search results");
          } else if (ev.type === "turn.failed" || ev.type === "error") {
            error = ev.error?.message ?? ev.message ?? "Codex turn failed";
          }
        }
      });
      child.stderr.setEncoding("utf8");
      child.stderr.on("data", (d: string) => {
        if (stderr.length < 20_000) stderr += d;
      });
      child.on("error", (e) => {
        error = errMsg(e);
        resolve();
      });
      child.on("close", (code) => {
        input.signal.removeEventListener("abort", onAbort);
        if (code !== 0 && !error && !input.signal.aborted) error = stderr.trim().split(/\r?\n/).slice(-3).join(" ") || `codex exited with ${code}`;
        resolve();
      });
      child.stdin.on("error", () => {});
      child.stdin.end(prompt);
    });
    binding.dispose();
    for (const f of tmpImgs) fs.rmSync(f, { force: true });
    if (error && !input.signal.aborted) {
      this.log.warn("codex turn failed", { err: error.slice(0, 500) });
      this.noticeFor(error);
      throw new Error(friendlyCodexError(error));
    }
    if (!input.signal.aborted) {
      this.notices.clear("codex:limit");
      this.notices.clear("codex:auth");
      if (this.status && !this.status.ok) this.status = null; // it answered: check the sign-in again next time it's asked
    }
    return { text: text.trim(), session: newThread ? { codexThreadId: newThread, codexOwnHome: true } : input.session, stats: { ttftMs: ttft, totalMs: performance.now() - t0 } };
  }

  /** A failed turn that means Codex can't answer at all for now: say so once. */
  private noticeFor(error: string): void {
    const kind = codexErrorKind(error);
    if (kind === "limit") {
      const when = codexRetryWhen(error);
      this.notices.raise({ key: "codex:limit", title: "Codex has hit its usage limit", body: `Codex can't answer until its usage limit resets${when ? `; it says to try again ${when}` : ""}.` });
    } else if (kind === "auth") {
      // A turn refused for its sign-in: the brain the user picked can't answer, whatever the last check said.
      this.status = { at: Date.now(), ok: false, detail: "Not signed in to Codex for Argus. Sign in from Settings → Models" };
      this.notices.raise({ key: "codex:auth", title: "Codex signed out", body: "Codex isn't signed in for Argus any more, so it can't answer. Sign in again in Settings → Models." });
    }
  }

  /** Whether a rollout for thread `id` exists in Argus' Codex home. Asynchronous, and once per thread id. */
  private async threadSaved(id: string): Promise<boolean> {
    if (!/^[\w-]+$/.test(id)) return false;
    const known = this.threads.get(id);
    if (known !== undefined) return known;
    let found = false;
    try {
      for await (const entry of fs.promises.glob(`{sessions,archived_sessions}/**/rollout-*-${id}.jsonl`, { cwd: this.accounts.codexHome, withFileTypes: true })) {
        if (entry.isFile()) {
          found = true;
          break;
        }
      }
    } catch {}
    this.threads.set(id, found);
    return found;
  }
}

function prettyGpt(slug: string): string {
  return slug.replace(/^gpt-/, "GPT-").replace(/-(\w)/g, (_, c: string) => " " + c.toUpperCase());
}

export function codexErrorKind(m: string): "limit" | "auth" | undefined {
  if (/usage limit|rate limit|429/i.test(m)) return "limit";
  if (/not logged in|unauthorized|401|login/i.test(m)) return "auth";
  return undefined;
}

/** "… or try again in 2 days 3 hours." → "in 2 days 3 hours" (when Codex says when its limit resets). */
export function codexRetryWhen(m: string): string | undefined {
  const w = /try again (in|at|after) ([^.\n]{1,60})/i.exec(m);
  return w ? `${w[1]!.toLowerCase()} ${w[2]!.trim()}` : undefined;
}

function friendlyCodexError(m: string): string {
  const kind = codexErrorKind(m);
  if (kind === "limit") return "Codex's usage limit has been reached for now.";
  if (kind === "auth") return "Codex isn't signed in. Sign in again in Settings → Models.";
  return `Codex error: ${m.slice(0, 300)}`;
}

export function codexPlan(auth: { auth_mode?: string; tokens?: { id_token?: string } }): string | undefined {
  const tok = auth.tokens?.id_token;
  if (tok) {
    try {
      const claims = JSON.parse(Buffer.from(tok.split(".")[1] ?? "", "base64url").toString("utf8")) as Record<string, { chatgpt_plan_type?: string } | undefined>;
      const plan = claims["https://api.openai.com/auth"]?.chatgpt_plan_type;
      if (plan && /^[a-z_ -]{2,24}$/i.test(plan)) return `ChatGPT ${plan.replace(/[_-]+/g, " ").replace(/\b\w/g, (c) => c.toUpperCase())}`;
    } catch {}
  }
  if (/api/i.test(auth.auth_mode ?? "")) return "API key";
  return undefined;
}
