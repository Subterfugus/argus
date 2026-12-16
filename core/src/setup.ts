import { spawn } from "node:child_process";
import type { HardwareInfo, LocalTier, SetupStatus } from "@jarvis/protocol";
import type { LlmInstaller } from "./llm-install.ts";
import type { Machine } from "./hardware.ts";
import type { Logger } from "./util/log.ts";
import { errMsg, sleep } from "./util/misc.ts";
import { run } from "./util/proc.ts";
import { requiredOllamaModels } from "./providers/catalog.ts";
import { findOllamaExe, type OllamaProvider } from "./providers/ollama.ts";
import type { LlamaServer } from "./providers/llamaserver.ts";
import type { VoiceService } from "./voice/types.ts";

export interface SetupDeps {
  log: Logger;
  ollama: OllamaProvider;
  llama: LlamaServer;
  voice: () => VoiceService | null;
  fastModel: () => string;
  /** Any Claude account signed in; with `account`, that one. */
  claudeOk: (force?: boolean, account?: string) => Promise<boolean>;
  /** The Claude account a sign-in without one goes to (the first in Settings). */
  firstClaudeAccount: () => string;
  codexOk: (force?: boolean) => Promise<boolean>;
  /** How to run each CLI (null = not installed). */
  cli: (p: "claude" | "codex") => { cmd: string; pre: string[] } | null;
  /** Environment that points the CLI at Argus' own sign-in folder (accounts.ts). */
  cliEnv: (p: "claude" | "codex", account?: string) => NodeJS.ProcessEnv;
  /** Settings.ollamaHelpers, and its setter for setup.install's `helpers`. */
  helpers: () => boolean;
  setHelpers: (on: boolean) => void;
  llm: LlmInstaller;
  machine: () => Promise<Machine>;
  /** A local model tier finished installing: point Settings.localLlm at it. */
  onLlmInstalled: (tier: LocalTier) => void;
  t3Ok: () => boolean;
  onboarded: () => boolean;
  emit: (s: SetupStatus) => void;
  onModelsInstalled: () => void;
}

/**
 * Run a CLI sign-in in its own console window, so the user can see its prompts (some flows show a code
 * to paste). `start /wait` gives it a new console even though core has none, and keeps cmd alive until
 * the window closes, so the caller can tell when the user gave up.
 */
export function openLoginWindow(title: string, cli: { cmd: string; pre: string[] }, args: string[], env: NodeJS.ProcessEnv) {
  const q = (s: string) => `"${s.replace(/"/g, "")}"`; // Windows paths can't contain quotes anyway
  const line = `start ${q(title)} /wait ${[cli.cmd, ...cli.pre].map(q).join(" ")} ${args.join(" ")}`;
  const child = spawn(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", `"${line}"`], { windowsVerbatimArguments: true, windowsHide: true, stdio: "ignore", env });
  child.unref();
  return child;
}

export class SetupManager {
  private pulling = new Map<string, number>(); // model → progress 0..1
  private installing: Promise<void> | null = null;
  private last: SetupStatus | null = null;
  private emitTimer: NodeJS.Timeout | null = null;
  private connecting: SetupStatus["connect"] | null = null;

  constructor(private d: SetupDeps) {}

  async hardware(): Promise<HardwareInfo> {
    return this.d.llm.hardwareInfo(await this.d.machine());
  }

  async status(): Promise<SetupStatus> {
    const [ollama, installed, claude, codex] = await Promise.all([
      this.d.ollama.status(),
      this.d.ollama.installedModels(),
      this.d.claudeOk().catch(() => false),
      this.d.codexOk().catch(() => false),
    ]);
    const have = new Set(installed.map((m) => m.id));
    const helpers = this.d.helpers();
    const want = helpers ? requiredOllamaModels(this.d.fastModel()) : [];
    const models = want.map((id) => {
      const p = this.pulling.get(id);
      if (p !== undefined) return { id, state: "pulling" as const, progress: p };
      return { id, state: have.has(id) || have.has(`${id}:latest`) ? ("ready" as const) : ("missing" as const) };
    });
    const voice = this.d.voice();
    const s: SetupStatus = {
      ollama,
      models,
      voiceModels: voice ? voice.modelsStatus() : [],
      claude,
      codex,
      t3: this.d.t3Ok(),
      onboarded: this.d.onboarded(),
      llm: this.d.llama.state(),
      llmDetail: this.d.llama.stateDetail() || undefined,
      llmDownload: this.d.llm.status(),
      claudeInstalled: !!this.d.cli("claude"),
      codexInstalled: !!this.d.cli("codex"),
      connect: this.connecting ?? undefined,
      helpers,
    };
    this.last = s;
    return s;
  }

  /** Throttled status broadcast (progress updates arrive very frequently). */
  private emitSoon(): void {
    if (this.emitTimer) return;
    this.emitTimer = setTimeout(async () => {
      this.emitTimer = null;
      try {
        this.d.emit(await this.status());
      } catch {}
    }, 400);
  }

  isInstalling(): boolean {
    return !!this.installing;
  }

  install(opts: { llm?: LocalTier; helpers?: boolean } = {}): Promise<void> {
    if (typeof opts.helpers === "boolean" && opts.helpers !== this.d.helpers()) this.d.setHelpers(opts.helpers);
    if (opts.llm) void this.installLlm(opts.llm);
    if (!this.installing) {
      this.installing = this.doInstall().finally(() => {
        this.installing = null;
        this.emitSoon();
      });
    }
    return this.installing;
  }

  /** Download a local model tier (alongside the voice/Ollama downloads: different hosts). */
  private async installLlm(tier: LocalTier): Promise<void> {
    if (this.d.llm.busy()) return;
    try {
      await this.d.llm.install(tier, await this.d.machine());
      this.d.onLlmInstalled(tier);
    } catch (e) {
      this.d.log.error("local model install failed", { tier, err: errMsg(e) });
    } finally {
      this.emitSoon();
    }
  }

  /** Something setup.status shows changed (e.g. the Google voice key). */
  changed(): void {
    this.emitSoon();
  }

  /** Progress from the local model installer. */
  llmChanged(): void {
    this.emitSoon();
  }

  /**
   * Make Claude Code / Codex usable: install the CLI with winget if it's missing, then open its sign-in in
   * a console window (it opens the browser; the window shows a code to paste if the browser can't call
   * back) and wait until the CLI reports signed in.
   */
  connect(provider: "claude" | "codex", account?: string): void {
    // Installing can't be restarted; a sign-in can (the window was closed, or the browser tab lost).
    if (this.connecting?.phase === "installing") return;
    void this.doConnect(provider, provider === "claude" ? (account ?? this.d.firstClaudeAccount()) : undefined);
  }
  private connectGen = 0;

  private async doConnect(provider: "claude" | "codex", account?: string): Promise<void> {
    const label = provider === "claude" ? "Claude Code" : "Codex";
    const ok = provider === "claude" ? (force?: boolean) => this.d.claudeOk(force, account) : this.d.codexOk;
    const setPhase = (phase: NonNullable<SetupStatus["connect"]>["phase"] | null, detail?: string) => {
      this.connecting = phase ? { provider, phase, ...(detail ? { detail } : {}), ...(account ? { account } : {}) } : null;
      this.emitSoon();
    };
    try {
      let cli = this.d.cli(provider);
      if (!cli) {
        setPhase("installing", `Installing ${label}…`);
        const id = provider === "claude" ? "Anthropic.ClaudeCode" : "OpenAI.Codex";
        const r = await run("winget", ["install", "--id", id, "--exact", "--source", "winget", "--silent", "--accept-package-agreements", "--accept-source-agreements"], { timeoutMs: 15 * 60_000 });
        cli = this.d.cli(provider);
        if (!cli) {
          this.d.log.error("cli install failed", { provider, code: r.code, out: (r.stdout + r.stderr).slice(-400) });
          const site = provider === "claude" ? "claude.com/code" : "developers.openai.com/codex";
          return setPhase("error", `Couldn't install ${label} automatically. Install it from ${site}, then try again.`);
        }
      }
      if (await ok(true)) return setPhase(null);
      setPhase("signing-in", "Finish signing in in your browser.");
      const gen = ++this.connectGen;
      const child = openLoginWindow(`Sign in to ${label}`, cli, provider === "claude" ? ["auth", "login"] : ["login"], this.d.cliEnv(provider, account));
      let exited = false;
      child.on("exit", () => (exited = true));
      child.on("error", () => (exited = true));
      const deadline = Date.now() + 10 * 60_000;
      let graceUntil = 0;
      while (Date.now() < deadline) {
        await sleep(2000);
        if (gen !== this.connectGen) return; // superseded by "Try again"
        if (await ok(true)) return setPhase(null);
        if (exited) {
          graceUntil ||= Date.now() + 6000; // credentials can land a moment after the window closes
          if (Date.now() > graceUntil) break;
        }
      }
      if (gen === this.connectGen) setPhase("error", `${label} sign-in didn't finish. Try again.`);
    } catch (e) {
      setPhase("error", errMsg(e));
    }
  }

  private async doInstall(): Promise<void> {
    const log = this.d.log;
    const voice = this.d.voice();
    // Voice models download in parallel with Ollama pulls (different bottlenecks: CDN vs registry).
    const voiceJob = voice
      ? voice.installModels(() => this.emitSoon()).catch((e) => log.error("voice model install failed", { err: errMsg(e) }))
      : Promise.resolve();
    try {
      if (!this.d.helpers()) return; // no Ollama wanted: titles and memory search work without it
      let st = await this.d.ollama.status();
      if (st === "missing") {
        await this.installOllama();
        st = await this.d.ollama.status();
      }
      if (st === "not-running") {
        await this.startOllama();
        st = await this.d.ollama.status();
      }
      if (st === "ready") {
        const s = await this.status();
        for (const m of s.models.filter((x) => x.state === "missing")) {
          this.pulling.set(m.id, 0);
          this.emitSoon();
          try {
            await this.d.ollama.ollama.pull!(m.id, (p) => {
              if (p.total) this.pulling.set(m.id, Math.min(0.999, (p.completed ?? 0) / p.total));
              this.emitSoon();
            });
            log.info("model pulled", { model: m.id });
          } catch (e) {
            log.error("model pull failed", { model: m.id, err: errMsg(e) });
          } finally {
            this.pulling.delete(m.id);
            this.emitSoon();
          }
        }
        this.d.ollama.invalidate();
        this.d.onModelsInstalled();
      }
    } finally {
      await voiceJob;
    }
  }

  /**
   * Launch Ollama headless (`ollama serve`) if installed but not running. Not the tray app: since 0.40 it
   * opens a full window, which is jarring when Argus starts at login.
   */
  async startOllama(): Promise<boolean> {
    const exe = findOllamaExe();
    if (!exe) return false;
    try {
      const child = spawn(exe, ["serve"], { detached: true, stdio: "ignore", windowsHide: true });
      child.unref();
    } catch (e) {
      this.d.log.warn("couldn't start ollama", { err: errMsg(e) });
      return false;
    }
    for (let i = 0; i < 30; i++) {
      await sleep(500);
      if ((await this.d.ollama.status()) === "ready") return true;
    }
    return false;
  }

  private async installOllama(): Promise<void> {
    this.d.log.info("installing Ollama via winget");
    const r = await run("winget", ["install", "--id", "Ollama.Ollama", "--exact", "--source", "winget", "--silent", "--accept-package-agreements", "--accept-source-agreements"], { timeoutMs: 15 * 60_000 });
    if (r.code !== 0) this.d.log.error("winget install failed", { code: r.code, out: r.stdout.slice(-400) });
    await this.startOllama();
  }

  lastStatus(): SetupStatus | null {
    return this.last;
  }
}
