/**
 * Core process entry.
 *   node core.mjs [--data-dir <dir>] [--parent-pid <pid>] [--dev] [--port <n>] [--no-voice] [--no-llm] [--log-level debug]
 * Prints exactly one stdout line `JARVIS_CORE_READY <localPort>` once listening, or `JARVIS_CORE_FATAL <kind> <reason>`
 * and exits 3 when it can't start in a way restarting won't fix (fatal.ts: a damaged or newer database, ...). Logs go to
 * <data-dir>/logs and stderr. Graceful stop: POST /shutdown (Bearer local token), closing a piped
 * stdin, SIGINT/SIGBREAK (Ctrl+C/Ctrl+Break), or the --parent-pid process exiting. Windows
 * TerminateProcess can't be intercepted; a llama-server orphaned that way is reaped on next start.
 */

// node:sqlite prints an ExperimentalWarning on load; keep stderr clean but log other warnings.
process.removeAllListeners("warning");
process.on("warning", (w) => {
  if (w.name === "ExperimentalWarning" && /SQLite/i.test(w.message)) return;
  process.stderr.write(`${JSON.stringify({ ts: new Date().toISOString(), level: "warn", scope: "node", msg: w.message })}\n`);
});

import { isMainThread } from "node:worker_threads";
import "./file-work.ts";
import fs from "node:fs";
import path from "node:path";
import { closeLogging, createLogger, initLogging, type LogLevel } from "./util/log.ts";
import { dataDirDefault } from "./util/appdirs.ts";
import { errMsg } from "./util/misc.ts";
import { FATAL_EXIT_CODE, FatalError, fatalLine } from "./fatal.ts";
import { cleanPsModulePath } from "./util/psenv.ts";

interface Args {
  dataDir: string;
  parentPid?: number;
  dev: boolean;
  port?: number;
  remotePort?: number;
  appRoot?: string;
  noVoice: boolean;
  noLlm: boolean;
  logLevel: LogLevel;
}

function parseArgs(argv: string[]): Args {
  const a: Args = {
    dataDir: dataDirDefault(),
    dev: false,
    noVoice: false,
    noLlm: false,
    logLevel: "info",
  };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    const v = argv[i + 1];
    switch (k) {
      case "--data-dir":
        if (v) a.dataDir = path.resolve(v);
        i++;
        break;
      case "--parent-pid":
        if (v && /^\d+$/.test(v)) a.parentPid = Number(v);
        i++;
        break;
      case "--port":
        if (v && /^\d+$/.test(v)) a.port = Number(v);
        i++;
        break;
      case "--app-root":
        if (v) a.appRoot = path.resolve(v);
        i++;
        break;
      case "--remote-port":
        if (v && /^\d+$/.test(v)) a.remotePort = Number(v);
        i++;
        break;
      case "--log-level":
        if (v === "debug" || v === "info" || v === "warn" || v === "error") a.logLevel = v;
        i++;
        break;
      case "--dev":
        a.dev = true;
        break;
      case "--no-voice":
        a.noVoice = true;
        break;
      case "--no-llm":
        a.noLlm = true;
        break;
    }
  }
  if (a.dev && a.logLevel === "info") a.logLevel = "debug";
  return a;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function main(): Promise<void> {
  // Before anything spawns powershell.exe: an Argus started from PowerShell 7 would hand 5.1 pwsh's modules (psenv.ts).
  cleanPsModulePath();
  const args = parseArgs(process.argv.slice(2));
  initLogging({ dir: path.join(args.dataDir, "logs"), level: args.logLevel, stderr: true });
  const log = createLogger("core");
  /** A startup failure restarting can't fix: one stdout line for the desktop's supervisor, then exit 3 (fatal.ts). */
  const fatal: (e: unknown) => never = (e) => {
    const kind = e instanceof FatalError ? e.kind : "startup";
    log.error("can't start", { kind, err: e instanceof Error ? e : String(e) });
    process.stdout.write(`${fatalLine(kind, e instanceof Error ? e.message : String(e))}
`);
    closeLogging();
    process.exit(FATAL_EXIT_CODE);
  };
  log.info("starting", { node: process.version, dataDir: args.dataDir, parentPid: args.parentPid, dev: args.dev, pid: process.pid });

  process.on("unhandledRejection", (r) => log.error("unhandled rejection", { err: r instanceof Error ? r : String(r) }));
  process.on("uncaughtException", (e) => {
    log.error("uncaught exception", { err: e });
    // Network/socket errors from peers are survivable; anything else leaves us in an unknown state.
    if (!/ECONNRESET|EPIPE|ECONNABORTED|ERR_STREAM|socket hang up/i.test(errMsg(e))) void shutdown(1);
  });

  const { Core, CORE_VERSION } = await import("./core.ts");
  log.info("core version", { version: CORE_VERSION });
  let core: InstanceType<typeof Core>;
  try {
    core = new Core({ dataDir: args.dataDir, log, dev: args.dev, localPort: args.port, remotePort: args.remotePort, noVoice: args.noVoice, noLlm: args.noLlm, appRoot: args.appRoot, parentPid: args.parentPid, onShutdownRequest: () => void shutdown(0) });
  } catch (e) {
    fatal(e);
  }

  let stopping = false;
  async function shutdown(code: number): Promise<void> {
    if (stopping) return;
    stopping = true;
    const hard = setTimeout(() => {
      core.llama.killSync();
      process.exit(code);
    }, 8000);
    hard.unref();
    try {
      await core.shutdown();
    } catch (e) {
      log.error("shutdown error", { err: e });
    }
    log.info("bye");
    closeLogging();
    process.exit(code);
  }
  process.on("SIGINT", () => void shutdown(0));
  process.on("SIGTERM", () => void shutdown(0));
  process.on("SIGBREAK", () => void shutdown(0));
  process.on("exit", () => core.llama.killSync());

  let port: number;
  try {
    port = await core.start();
  } catch (e) {
    log.error("failed to start", { err: e });
    // A port already taken (another Argus) may clear up: a plain failure, retried. Anything else is fatal.
    if ((e as NodeJS.ErrnoException)?.code === "EADDRINUSE") {
      closeLogging();
      process.exit(1);
    }
    try {
      core.llama.killSync();
    } catch {}
    fatal(e);
  }
  process.stdout.write(`JARVIS_CORE_READY ${port}\n`);
  log.info("ready", { port });

  // If our stdin is a pipe (e.g. Tauri sidecar), its closing means the parent is gone: stop gracefully
  // (this also stops llama-server, which a hard kill of core would orphan).
  try {
    if (fs.fstatSync(0).isFIFO()) {
      process.stdin.on("end", () => {
        log.info("stdin closed; exiting");
        void shutdown(0);
      });
      process.stdin.on("error", () => {});
      process.stdin.resume();
    }
  } catch {}

  if (args.parentPid) {
    const pid = args.parentPid;
    const t = setInterval(() => {
      if (!alive(pid)) {
        log.info("parent process gone; exiting", { parentPid: pid });
        clearInterval(t);
        void shutdown(0);
      }
    }, 1500);
  }
}

if (isMainThread) void main();
