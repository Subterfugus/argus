/**
 * Core-managed llama.cpp `llama-server` for the "local" provider (docs/research.md §1b).
 *  - Launches the exact benchmarked command (GPU + CPU expert offload) or, in gaming mode, the
 *    CPU-only fallback model on the same endpoint/alias.
 *  - Health-checks /health, restarts on crash with backoff, kills it on exit.
 *  - Records its pid so an orphan from a previous hard-killed core is reaped on next start.
 *  - Calls `onReady` so core can warm the stable system+tools prompt prefix.
 *  - Loads ON DEMAND (ensureRunning: first message, wake word, push-to-talk) and unloads after the
 *    configured idle time, so ~12 GB of RAM/VRAM isn't held while nobody is using Argus.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import type { Logger } from "../util/log.ts";
import { errMsg, sleep } from "../util/misc.ts";
import { run } from "../util/proc.ts";
import { gpuUsedMiBFromCounters } from "../hardware.ts";

/**
 * 18080 in every shipped build. JARVIS_LLAMA_PORT (dev/testing only) lets a second core from source run its own
 * llama-server beside an installed Argus without either one adopting the other's server as "external".
 */
export const LLAMA_PORT = /^\d{4,5}$/.test(process.env.JARVIS_LLAMA_PORT ?? "") ? Number(process.env.JARVIS_LLAMA_PORT) : 18080;
export const LLAMA_URL = `http://127.0.0.1:${LLAMA_PORT}`;
export const LLAMA_ALIAS = "jarvis";

/** idle = installed but not loaded (it loads on demand). */
export type LlmState = "missing" | "idle" | "starting" | "ready" | "error";

export interface LlamaPaths {
  serverPath: string;
  modelPath: string;
  fallbackModelPath: string;
  /** "small" = a dense model that fits in VRAM (no expert offload). Unset = the large MoE profile. */
  tier?: "large" | "small";
}

/** Dense (small tier) or the 35B MoE with experts in RAM. Hand-installed setups have no tier: infer it. */
export function isDense(p: LlamaPaths): boolean {
  return p.tier ? p.tier === "small" : p.modelPath === p.fallbackModelPath;
}

/**
 * The vision projector that lets a model see images, next to the model file: "Qwen3.6-35B-A3B-UD-IQ4_XS.gguf"
 * → "mmproj-Qwen3.6-35B-A3B-F16.gguf" (llm-install.ts downloads it with the large tier).
 */
export function visionPathFor(modelPath: string): string {
  const name = path.basename(modelPath).replace(/\.gguf$/i, "").replace(/-(UD-)?(IQ|Q)\d.*$/i, "");
  return path.join(path.dirname(modelPath), `mmproj-${name}-F16.gguf`);
}

/** Physical cores, roughly (llama.cpp is fastest at one thread per core), capped at 8. */
function cpuThreads(): number {
  const n = os.availableParallelism?.() ?? os.cpus().length;
  return Math.max(2, Math.min(8, Math.round(n / 2)));
}

/** The local model's folder: .jarvis-llm where it was installed before 1.20 (the models, 30 GB, stay there), else .argus-llm. */
export function llmDir(home: string = os.homedir(), exists: (p: string) => boolean = fs.existsSync): string {
  const old = path.join(home, ".jarvis-llm");
  return exists(old) ? old : path.join(home, ".argus-llm");
}

export function defaultLlamaPaths(): LlamaPaths {
  const base = llmDir();
  return {
    serverPath: path.join(base, "llama.cpp", "llama-server.exe"),
    modelPath: path.join(base, "models", "Qwen3.6-35B-A3B-UD-IQ4_XS.gguf"),
    fallbackModelPath: path.join(base, "models", "Qwen3.5-9B-Q4_K_M.gguf"),
  };
}

/**
 * Context window (tokens) for a launch. The MoE profile runs 32k: Qwen3.6 is hybrid (few full-attention
 * layers), so 16k → 32k costs ~0.1 GB of VRAM and no speed (measured 2026-11-19 on the 4070 Ti SUPER: 12.6 GB
 * board VRAM either way, 92-107 tok/s).
 *
 * The fixed system+tools prefix (measured with `npm --prefix core run prompt-size`, 2026-11-20, Qwen tokenizer):
 *   - GPU, full tool list: 12,635 tokens with two phones and a paired PC (86 tools), 10,722 with two phones
 *     (70), 8,104 with none (54). It was 15,791 for 86 tools before the descriptions were slimmed. That leaves
 *     ~19-23k of the 32k for the conversation.
 *   - CPU fallback: 3,917 tokens (the 23 everyday tools, budget.ts cpuToolSet, plus the low-memory note). With
 *     the full list it was 15,791: more than this whole 14,336 window, so the CPU model couldn't answer at all.
 * The CPU window stays 14,336: it reads only ~45-70 tok/s (measured 43 tok/s on 2k tokens, i.e. each 1k of
 * history adds ~15-25 s to every turn), so its history is capped at CPU_HISTORY_TOKENS (ollama.ts) and the rest
 * of the window is headroom for tool results within a turn. A bigger window would only be slower to fill.
 */
export function llamaCtx(gaming: boolean, dense: boolean): number {
  return gaming ? 14336 : dense ? 16384 : 32768;
}

/** Exact launch arguments from research §1b. */
export function llamaArgs(modelPath: string, gaming: boolean, slotDir?: string, dense = false, visionPath?: string): string[] {
  const t = String(cpuThreads());
  // --slot-save-path enables /slots/0?action=save|restore: Qwen3.6 is a hybrid (recurrent) model, so llama.cpp
  // can only reuse a cached prefix from an exact snapshot; LlamaProvider snapshots the system+tools prefix.
  const common = ["-m", modelPath, "--alias", LLAMA_ALIAS, "--host", "127.0.0.1", "--port", String(LLAMA_PORT), "--jinja", ...(slotDir ? ["--slot-save-path", slotDir] : [])];
  if (gaming) {
    return [...common, "--device", "none", "-ngl", "0", "-c", String(llamaCtx(true, false)), "-np", "1", "-fa", "on", "-ctk", "q8_0", "-ctv", "q8_0", "-t", t, "-tb", t, "-b", "1024", "-ub", "512", "--cache-ram", "1024", "--ctx-checkpoints", "2", "--fit", "off", "--perf"];
  }
  if (dense) {
    // Small tier: the whole 9B on the graphics card.
    return [...common, "-ngl", "all", "-c", String(llamaCtx(false, true)), "-np", "1", "-fa", "on", "-ctk", "q8_0", "-ctv", "q8_0", "-t", t, "-tb", t, "-b", "1024", "-ub", "512", "--cache-ram", "1024", "--ctx-checkpoints", "2", "--fit", "off", "--perf"];
  }
  // --mmproj: the vision projector, so screenshots and photos are actually seen (~1 GB more VRAM; measured
  // 2026-11-19: 14.1 GB board total, reads a dense 1568 px textbook page correctly in ~7 s, generation speed
  // and slot save/restore unchanged). Only on this GPU profile: on the CPU an image would take minutes.
  // -lm none: read the CPU experts into RAM instead of memory-mapping the 17.7 GB file. Same load time, and
  // measured 98-107 tok/s instead of 51-91 (mmap pages the experts in lazily), and free RAM no longer
  // dips to ~0.4 GB under the mapped file's page cache (stays ~4 GB on a 32 GB PC).
  return [
    ...common,
    ...(visionPath ? ["--mmproj", visionPath] : []),
    "-ngl", "all", "--n-cpu-moe", "28", "--moe-cache-mib", "4096", "-lm", "none",
    "-c", String(llamaCtx(false, false)), "-np", "1", "-fa", "on", "-ctk", "q8_0", "-ctv", "q8_0",
    "-t", t, "-tb", t, "-b", "1024", "-ub", "512",
    "--cache-ram", "1024", "--ctx-checkpoints", "2", "--fit", "off", "--perf",
  ];
}

export interface LlamaConfig {
  paths: LlamaPaths;
  gaming: boolean;
}

/**
 * Below this much free VRAM another app (ComfyUI, a game) is clearly holding the card, so the CPU model is
 * used. Not the full ~11-12 GB the GPU launch allocates: WDDM pages idle apps' VRAM out, and the main model
 * loads fine next to a normal desktop showing ~11 GB free. A load that still fails falls back to the CPU too.
 */
export const GPU_NEED_MIB = 9_000;
/** Same for the small tier: ~5.7 GB of weights plus KV cache and buffers. */
export const GPU_NEED_SMALL_MIB = 6_500;

/**
 * System RAM the MoE profile needs free: its CPU experts are read into RAM (-lm none, ~10 GB) plus the 4 GB
 * --moe-cache-mib working set, partly backed by what's already resident. Measured ~12 GB of working set.
 */
export const RAM_NEED_MIB = 12_000;

/**
 * The note shown while the GPU model loads short of free RAM, or "" when there's enough. It still loads: Windows
 * pages other apps out to make room, so it works, just slowly (first load and the first replies), while the CPU
 * fallback would answer worse and needs ~6 GB itself. The note tells the user why it's slow.
 */
export function lowRamNote(freeMiB: number, needMiB = RAM_NEED_MIB): string {
  if (!(freeMiB >= 0) || freeMiB >= needMiB) return "";
  return `low on memory (${(freeMiB / 1024).toFixed(1)} GB free of the ~${Math.round(needMiB / 1024)} GB it needs), so loading and the first replies may be slow; closing other apps helps`;
}

/** Available physical memory in MiB (on Windows this counts the standby cache, which is given up on demand). */
export const freeRamMiB = (): number => os.freemem() / 1024 / 1024;

/**
 * Free VRAM on the first NVIDIA GPU in MiB, or null if it can't be read: the card's total from nvidia-smi minus
 * what Windows' counters say is in use (nvidia-smi's own used/free figures are wrong on some PCs, see hardware.ts).
 * nvidia-smi's free figure is the fallback when the counters can't be read. Both are read at once.
 */
export async function freeVramMiB(read: { smi?: () => Promise<string | null>; counters?: () => Promise<number | null> } = {}): Promise<number | null> {
  const smi = read.smi ?? (async () => (await run("nvidia-smi", ["--query-gpu=memory.free,memory.total", "--format=csv,noheader,nounits"], { timeoutMs: 5000 }).catch(() => null))?.stdout ?? null);
  const [out, used] = await Promise.all([smi().catch(() => null), (read.counters ?? gpuUsedMiBFromCounters)().catch(() => null)]);
  const [free, total] = String(out ?? "").trim().split(/\r?\n/)[0]!.split(",").map((s) => Number(s.trim()));
  if (used !== null && Number.isFinite(total) && total! > 0) return Math.max(0, Math.round(total! - used));
  return Number.isFinite(free) && String(out ?? "").trim() ? free! : null;
}

/**
 * Rough memory the loaded profile holds (MiB), for "Loaded: … · 11 GB". From the measurements above: the MoE
 * profile ~11 GB of VRAM (+~1.5 GB with the vision projector) and ~12 GB of RAM for its CPU experts; the dense
 * 9B on the card ~6.5 GB of VRAM; the CPU model ~6 GB of RAM.
 */
export function llamaFootprint(onCpu: boolean, dense: boolean, vision: boolean): { vramMiB: number; ramMiB: number } {
  if (onCpu) return { vramMiB: 0, ramMiB: 6_000 };
  if (dense) return { vramMiB: 6_500, ramMiB: 1_000 };
  return { vramMiB: vision ? 12_500 : 11_000, ramMiB: RAM_NEED_MIB };
}

export class LlamaServer {
  private child: ChildProcess | null = null;
  private st: LlmState = "missing";
  private detail = "";
  private cfg: LlamaConfig | null = null;
  private stopping = false;
  private restarts: number[] = [];
  private healthTimer: NodeJS.Timeout | null = null;
  private generation = 0;
  private listeners = new Set<(s: LlmState) => void>();
  private lastUse = 0;
  /** What is actually loaded: the CPU model also runs when the GPU is too busy for the main one. */
  private onCpu = false;
  private idleTimer: NodeJS.Timeout | null = null;
  onReady: () => void = () => {};

  constructor(
    private log: Logger,
    private dataDir: string,
  ) {}

  state(): LlmState {
    return this.st;
  }
  stateDetail(): string {
    return this.detail;
  }
  config(): LlamaConfig | null {
    return this.cfg;
  }
  /** Can the loaded model see images (launched with its vision projector)? */
  vision(): boolean {
    return this.withVision;
  }
  private withVision = false;
  /** Is the CPU fallback model the one loaded (gaming mode, or the GPU was busy)? */
  cpuModel(): boolean {
    return this.onCpu;
  }
  /** Where llama-server saves/restores slot snapshots. */
  slotDir(): string {
    return path.join(this.dataDir, "llama-slots");
  }
  /** Context window of the running configuration (tokens). */
  numCtx(): number {
    return llamaCtx(this.onCpu, !!this.cfg && isDense(this.cfg.paths));
  }
  onState(cb: (s: LlmState) => void): () => void {
    this.listeners.add(cb);
    return () => {
      this.listeners.delete(cb);
    };
  }

  private set(s: LlmState, detail = "") {
    const changed = s !== this.st || detail !== this.detail;
    this.st = s;
    this.detail = detail;
    if (changed) {
      this.log.info("llama-server state", { state: s, detail });
      for (const l of this.listeners) l(s);
    }
  }

  private pidFile() {
    return path.join(this.dataDir, "llama-server.pid");
  }

  /** Kill a llama-server left behind by a previous core that died without cleanup. */
  private async reapOrphan(): Promise<void> {
    let pid = 0;
    try {
      pid = Number(fs.readFileSync(this.pidFile(), "utf8").trim());
    } catch {
      return;
    }
    if (!pid) return;
    const r = await run("tasklist", ["/FI", `PID eq ${pid}`, "/FO", "CSV", "/NH"], { timeoutMs: 5000 });
    if (/llama-server/i.test(r.stdout)) {
      this.log.warn("reaping orphaned llama-server", { pid });
      await run("taskkill", ["/PID", String(pid), "/T", "/F"], { timeoutMs: 5000 });
      await sleep(500);
    }
    fs.rmSync(this.pidFile(), { force: true });
  }

  /** Is something else already serving our port (e.g. a manually started server)? */
  private async externalHealthy(): Promise<boolean> {
    try {
      const r = await fetch(`${LLAMA_URL}/health`, { signal: AbortSignal.timeout(800) });
      return r.ok;
    } catch {
      return false;
    }
  }

  /** Lifecycle transitions (start/stop/restart) run strictly one after another. */
  private lifecycle: Promise<void> = Promise.resolve();
  private serial(fn: () => Promise<void>): Promise<void> {
    const p = this.lifecycle.then(fn, fn);
    this.lifecycle = p.catch(() => {});
    return p;
  }

  start(cfg: LlamaConfig): Promise<void> {
    return this.serial(() => this.startNow(cfg));
  }

  /** Why this config can't run, or null if it can. */
  private problem(cfg: LlamaConfig): { state: LlmState; detail: string } | null {
    const model = cfg.gaming ? cfg.paths.fallbackModelPath : cfg.paths.modelPath;
    if (!fs.existsSync(cfg.paths.serverPath)) return { state: "missing", detail: `llama-server not found at ${cfg.paths.serverPath}` };
    if (!/llama-server(.exe)?$/i.test(path.basename(cfg.paths.serverPath))) return { state: "error", detail: "The configured server must be llama-server.exe." };
    if (!fs.existsSync(model)) return { state: "missing", detail: `Model file not found: ${model}` };
    return null;
  }

  /**
   * Adopt a configuration WITHOUT loading the model: a running server is stopped (its config changed,
   * e.g. gaming mode) and the next use loads the right model. Used at startup too.
   */
  configure(cfg: LlamaConfig): Promise<void> {
    return this.serial(async () => {
      if (this.child) await this.stopNow();
      this.cfg = cfg;
      await this.reapOrphan();
      fs.rmSync(path.join(this.slotDir(), "jarvis-prefix.bin"), { force: true }); // pre-1.0.2 snapshot (no key file)
      const p = this.problem(cfg);
      if (p) this.set(p.state, p.detail);
      else this.set("idle", cfg.gaming ? "gaming mode (CPU), loads when you use it" : "loads when you use it");
    });
  }

  /** Mark the model as in use (resets the idle timer). */
  touch(): void {
    this.lastUse = Date.now();
  }

  /**
   * "Keep unloaded": while held, nothing loads the model on demand (wake word, a message, a call). Memory only:
   * never saved, so it ends when core restarts. until = epoch ms, or null = until resumed.
   */
  private hold: { until: number | null } | null = null;
  setHold(until: number | null | false): void {
    this.hold = until === false ? null : { until };
  }
  held(): { until: number | null } | null {
    if (this.hold?.until != null && Date.now() >= this.hold.until) this.hold = null;
    return this.hold;
  }
  /** A server on our port this core didn't start (it is never unloaded). */
  external(): boolean {
    return this.st === "ready" && !this.child;
  }
  /** Is a server this core spawned loaded or loading? */
  loaded(): boolean {
    return !!this.child && (this.st === "ready" || this.st === "starting");
  }
  /** Unload now (only a server this core spawned). Next use loads it again, unless held. */
  async unload(): Promise<boolean> {
    if (!this.child) return false;
    this.log.info("unloading local model on request");
    await this.stop();
    return true;
  }

  /** Load the model if it isn't loaded or loading. Resolves once it is starting (or failed to). */
  async ensureRunning(): Promise<void> {
    this.touch();
    if (this.st === "ready" || this.st === "starting" || !this.cfg || this.held()) return;
    await this.start(this.cfg);
  }

  /**
   * Unload after `minutes()` without use (0 = never). `busy()` vetoes it (a turn or background job is
   * running). Only a server this core spawned is unloaded, never an external one.
   */
  setIdlePolicy(minutes: () => number, busy: () => boolean): void {
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = setInterval(() => {
      const m = minutes();
      if (m <= 0 || this.st !== "ready" || !this.child || busy()) return;
      if (Date.now() - this.lastUse < m * 60_000) return;
      this.log.info("unloading idle local model", { idleMin: m });
      void this.stop();
    }, 30_000);
    this.idleTimer.unref();
  }

  private async startNow(cfg: LlamaConfig): Promise<void> {
    // Already running/loading this config (two callers raced to ensureRunning): nothing to do.
    if (this.child && this.child.exitCode === null && this.cfg && JSON.stringify(this.cfg) === JSON.stringify(cfg) && (this.st === "ready" || this.st === "starting")) return;
    this.cfg = cfg;
    this.stopping = false;
    this.touch();
    const gen = ++this.generation;
    await this.reapOrphan();
    if (gen !== this.generation) return;
    const p = this.problem(cfg);
    if (p) return this.set(p.state, p.detail);
    this.restarts = [];
    const external = await this.externalHealthy();
    if (gen !== this.generation) return; // superseded while probing
    if (external) {
      this.log.warn(`port ${LLAMA_PORT} already serves a model; using the external server`);
      this.set("ready", `external server on :${LLAMA_PORT}`);
      this.onReady();
      return;
    }
    // Another app (ComfyUI, a game) may hold the graphics card. Loading anyway either fails or spills into
    // shared memory and crawls, so use the small CPU model until the card is free again.
    let cpu = cfg.gaming;
    if (!cpu && fs.existsSync(cfg.paths.fallbackModelPath)) {
      const free = await freeVramMiB();
      if (gen !== this.generation) return;
      const need = isDense(cfg.paths) ? GPU_NEED_SMALL_MIB : GPU_NEED_MIB;
      if (free !== null && free < need) {
        this.log.warn("not enough free VRAM for the GPU model; using the CPU model", { freeMiB: free, needMiB: need });
        cpu = true;
        this.busyGpuNote = isDense(cfg.paths)
          ? `graphics card busy (${(free / 1024).toFixed(1)} GB free), running on the CPU`
          : `graphics card busy (${(free / 1024).toFixed(1)} GB free), using the smaller CPU model`;
      }
    }
    // The MoE profile keeps its experts in system RAM: say so when there isn't enough free (it loads anyway).
    this.ramNote = "";
    if (!cpu && !isDense(cfg.paths)) {
      const free = freeRamMiB();
      this.ramNote = lowRamNote(free);
      if (this.ramNote) this.log.warn("low free RAM for the GPU model's CPU experts; loading anyway (it will be slow while Windows pages other apps out)", { freeMiB: Math.round(free), needMiB: RAM_NEED_MIB });
    }
    this.spawnServer(cpu ? cfg.paths.fallbackModelPath : cfg.paths.modelPath, cpu, gen);
  }

  /** Shown while the CPU model stands in for a busy GPU. */
  private busyGpuNote = "";
  /** Shown while the GPU model loaded short of free system RAM (lowRamNote). */
  private ramNote = "";
  /** Why the loaded model may be slow or smaller than usual ("" when nothing to say). */
  loadNote(): string {
    return this.onCpu ? this.busyGpuNote : this.ramNote;
  }

  private spawnServer(model: string, gaming: boolean, gen: number): void {
    this.onCpu = gaming;
    if (gaming && this.cfg && !this.cfg.gaming && !this.busyGpuNote) this.busyGpuNote = isDense(this.cfg.paths) ? "the graphics card couldn't load the model, running on the CPU" : "the GPU model failed to load, using the smaller CPU model";
    if (!gaming) this.busyGpuNote = "";
    else this.ramNote = "";
    const logDir = path.join(this.dataDir, "logs");
    fs.mkdirSync(logDir, { recursive: true });
    const logFile = path.join(logDir, "llama-server.log");
    // Each child owns its own log descriptor, so an old child's exit can't close a newer child's log.
    let fd: number | null = null;
    try {
      if (fs.existsSync(logFile) && fs.statSync(logFile).size > 5 * 1024 * 1024) fs.renameSync(logFile, path.join(logDir, "llama-server.1.log"));
      fd = fs.openSync(logFile, "a");
    } catch {
      fd = null;
    }
    const slotDir = this.slotDir();
    fs.mkdirSync(slotDir, { recursive: true });
    const dense = isDense(this.cfg!.paths);
    const vision = !gaming && !dense && fs.existsSync(visionPathFor(model)) ? visionPathFor(model) : undefined;
    this.withVision = !!vision;
    const args = llamaArgs(model, gaming, slotDir, dense, vision);
    this.set("starting", this.loadNote() || (gaming ? "gaming mode (CPU)" : path.basename(model)));
    this.log.info("starting llama-server", { model: path.basename(model), gaming });
    const child = spawn(this.cfg!.paths.serverPath, args, {
      cwd: path.dirname(this.cfg!.paths.serverPath),
      windowsHide: true,
      stdio: ["ignore", fd ?? "ignore", fd ?? "ignore"],
    });
    this.child = child;
    let healthy = false;
    void this.waitHealthy(child, gen).then((ok) => (healthy = ok));
    if (child.pid) fs.writeFileSync(this.pidFile(), String(child.pid));
    child.on("error", (e) => {
      this.log.error("llama-server spawn failed", { err: errMsg(e) });
      this.set("error", errMsg(e));
    });
    child.on("exit", (code, sig) => {
      const current = this.child === child;
      if (current) this.child = null;
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
        fd = null;
      }
      if (current) fs.rmSync(this.pidFile(), { force: true });
      if (this.stopping || gen !== this.generation) return;
      this.log.error("llama-server exited", { code, sig });
      // The GPU model died while loading (usually out of VRAM): don't crash-loop, use the CPU model.
      if (!healthy && !gaming && this.cfg && fs.existsSync(this.cfg.paths.fallbackModelPath)) {
        this.log.warn("GPU model failed to load; falling back to the CPU model");
        this.spawnServer(this.cfg.paths.fallbackModelPath, true, gen);
        return;
      }
      const now = Date.now();
      this.restarts = this.restarts.filter((t) => now - t < 10 * 60_000);
      if (this.restarts.length >= 4) {
        this.set("error", `llama-server keeps crashing (exit ${code}); see logs/llama-server.log`);
        return;
      }
      this.restarts.push(now);
      const delay = 1500 * 2 ** (this.restarts.length - 1);
      this.set("starting", `restarting after crash (exit ${code})`);
      setTimeout(() => {
        if (!this.stopping && gen === this.generation) this.spawnServer(model, gaming, gen);
      }, delay).unref();
    });
  }

  private async waitHealthy(child: ChildProcess, gen: number): Promise<boolean> {
    const deadline = Date.now() + 6 * 60_000; // first load of 18 GB from disk can be slow
    while (Date.now() < deadline) {
      if (this.child !== child || gen !== this.generation) return false;
      try {
        const r = await fetch(`${LLAMA_URL}/health`, { signal: AbortSignal.timeout(2000) });
        if (r.ok) {
          if (this.child !== child) return false;
          this.set("ready", this.loadNote() || (this.onCpu ? "gaming mode (CPU)" : path.basename(this.cfg!.paths.modelPath)));
          this.onReady();
          this.startHealthLoop(gen);
          return true;
        }
      } catch {}
      await sleep(700);
    }
    this.set("error", "llama-server did not become healthy in time");
    return false;
  }

  private startHealthLoop(gen: number): void {
    if (this.healthTimer) clearInterval(this.healthTimer);
    let fails = 0;
    this.healthTimer = setInterval(async () => {
      if (gen !== this.generation || this.stopping) return;
      try {
        const r = await fetch(`${LLAMA_URL}/health`, { signal: AbortSignal.timeout(3000) });
        if (r.ok) {
          fails = 0;
          if (this.st !== "ready") this.set("ready", this.detail);
          return;
        }
      } catch {}
      // A busy server can be slow to answer /health during long prefill; only act on repeated failures.
      if (++fails >= 4 && this.child) {
        this.log.warn("llama-server unresponsive; restarting");
        fails = 0;
        this.child.kill();
      }
    }, 15_000);
    this.healthTimer.unref();
  }

  stop(): Promise<void> {
    return this.serial(() => this.stopNow());
  }

  private async stopNow(): Promise<void> {
    this.stopping = true;
    this.generation++;
    if (this.healthTimer) clearInterval(this.healthTimer);
    this.healthTimer = null;
    const c = this.child;
    this.child = null;
    if (c && c.exitCode === null) {
      const exited = new Promise<void>((r) => c.once("exit", () => r()));
      c.kill();
      await Promise.race([exited, sleep(4000)]);
      if (c.exitCode === null && c.pid) await run("taskkill", ["/PID", String(c.pid), "/T", "/F"], { timeoutMs: 5000 });
    }
    fs.rmSync(this.pidFile(), { force: true });
    if (this.st === "ready" || this.st === "starting" || this.st === "error") {
      this.set("idle", this.cfg?.gaming ? "gaming mode (CPU), loads when you use it" : "loads when you use it");
    }
  }

  /** Synchronous last-resort kill for process 'exit' handlers. */
  killSync(): void {
    const c = this.child;
    if (c?.pid && c.exitCode === null) {
      try {
        process.kill(c.pid);
      } catch {}
    }
  }

  restart(cfg: LlamaConfig): Promise<void> {
    return this.serial(async () => {
      await this.stopNow();
      await this.startNow(cfg);
    });
  }
}
