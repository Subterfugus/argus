/**
 * Structured JSON-lines logger with size-based rotation.
 * Writes to <dataDir>/logs/core.log (rotated core.1.log … core.N.log) and mirrors to stderr.
 * stdout is reserved for the `JARVIS_CORE_READY <port>` line, so nothing here writes to it.
 */
import fs from "node:fs";
import path from "node:path";

export type LogLevel = "debug" | "info" | "warn" | "error";
const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

export interface Logger {
  debug(msg: string, data?: Record<string, unknown>): void;
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
  child(scope: string): Logger;
}

interface Sink {
  dir: string | null;
  fd: number | null;
  size: number;
  maxBytes: number;
  keep: number;
  minLevel: number;
  stderr: boolean;
}

const sink: Sink = { dir: null, fd: null, size: 0, maxBytes: 5 * 1024 * 1024, keep: 5, minLevel: LEVELS.info, stderr: true };

export function initLogging(opts: { dir: string; level?: LogLevel; stderr?: boolean; maxBytes?: number; keep?: number }): void {
  fs.mkdirSync(opts.dir, { recursive: true });
  sink.dir = opts.dir;
  sink.minLevel = LEVELS[opts.level ?? "info"];
  sink.stderr = opts.stderr ?? true;
  if (opts.maxBytes) sink.maxBytes = opts.maxBytes;
  if (opts.keep) sink.keep = opts.keep;
  openFile();
}

export function closeLogging(): void {
  if (sink.fd !== null) {
    try {
      fs.closeSync(sink.fd);
    } catch {}
    sink.fd = null;
  }
}

function file(i = 0): string {
  return path.join(sink.dir!, i === 0 ? "core.log" : `core.${i}.log`);
}

function openFile(): void {
  if (!sink.dir) return;
  try {
    sink.fd = fs.openSync(file(), "a");
    sink.size = fs.fstatSync(sink.fd).size;
  } catch {
    sink.fd = null;
  }
}

function rotate(): void {
  if (!sink.dir) return;
  closeLogging();
  for (let i = sink.keep - 1; i >= 1; i--) {
    try {
      if (fs.existsSync(file(i))) fs.renameSync(file(i), file(i + 1));
    } catch {}
  }
  try {
    fs.renameSync(file(), file(1));
  } catch {}
  try {
    fs.rmSync(file(sink.keep), { force: true });
  } catch {}
  openFile();
}

function serialize(v: unknown): unknown {
  if (v instanceof Error) return { name: v.name, message: v.message, stack: v.stack?.split("\n").slice(0, 6).join("\n") };
  return v;
}

function write(level: LogLevel, scope: string, msg: string, data?: Record<string, unknown>): void {
  if (LEVELS[level] < sink.minLevel) return;
  const rec: Record<string, unknown> = { ts: new Date().toISOString(), level, scope, msg };
  if (data) for (const [k, v] of Object.entries(data)) rec[k] = serialize(v);
  let line: string;
  try {
    line = JSON.stringify(rec) + "\n";
  } catch {
    line = JSON.stringify({ ts: rec.ts, level, scope, msg, note: "unserializable data" }) + "\n";
  }
  if (sink.stderr) {
    try {
      process.stderr.write(line);
    } catch {}
  }
  if (sink.fd !== null) {
    try {
      const buf = Buffer.from(line);
      fs.writeSync(sink.fd, buf);
      sink.size += buf.length;
      if (sink.size > sink.maxBytes) rotate();
    } catch {}
  }
}

export function createLogger(scope = "core"): Logger {
  return {
    debug: (m, d) => write("debug", scope, m, d),
    info: (m, d) => write("info", scope, m, d),
    warn: (m, d) => write("warn", scope, m, d),
    error: (m, d) => write("error", scope, m, d),
    child: (s) => createLogger(`${scope}.${s}`),
  };
}

