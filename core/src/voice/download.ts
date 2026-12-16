/** Download, process and file helpers for the voice model installer (models.ts). */
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { Readable } from "node:stream";

/** Windows' bsdtar: extracts .tar.bz2 and .zip. */
export const TAR = process.platform === "win32" ? path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe") : "tar";

/** List files (relative, forward slashes) under dir. */
export function listFiles(dir: string, base = ""): string[] {
  let out: string[] = [];
  let ents: fs.Dirent[];
  try {
    ents = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of ents) {
    const rel = base ? `${base}/${e.name}` : e.name;
    if (e.isDirectory()) out = out.concat(listFiles(path.join(dir, e.name), rel));
    else out.push(rel);
  }
  return out;
}

export interface RunOptions {
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Each line of output (stdout and stderr), for logging. */
  onLine?: (line: string) => void;
}

/** Run a program to completion; rejects with the end of its output when it exits non-zero. */
export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<void> {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { windowsHide: true, stdio: ["ignore", "pipe", "pipe"], signal: opts.signal, env: opts.env, cwd: opts.cwd });
    let tail = "";
    const take = (d: Buffer) => {
      const s = d.toString();
      tail = (tail + s).slice(-4000);
      if (opts.onLine) for (const l of s.split(/\r?\n/)) if (l.trim()) opts.onLine(l);
    };
    p.stdout?.on("data", take);
    p.stderr?.on("data", take);
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`${path.basename(cmd)} exited ${code}: ${tail.trim().slice(-500)}`))));
  });
}

export async function rmrf(p: string): Promise<void> {
  await fsp.rm(p, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {});
}

export async function fileSize(p: string): Promise<number> {
  try {
    return (await fsp.stat(p)).size;
  } catch {
    return 0;
  }
}

/**
 * Stream `url` into `dest`, resuming from the existing size when the server honors Range.
 * onBytes(done, total) is called as data arrives.
 */
export async function download(url: string, dest: string, expected: number | undefined, onBytes: (done: number, total: number) => void, signal?: AbortSignal): Promise<void> {
  let have = await fileSize(dest);
  if (expected && have > expected) {
    await rmrf(dest);
    have = 0;
  }
  if (expected && have === expected) {
    onBytes(have, expected);
    return;
  }
  const headers: Record<string, string> = { "User-Agent": "jarvis-voice-installer" };
  if (have > 0) headers.Range = `bytes=${have}-`;
  const res = await fetch(url, { headers, redirect: "follow", signal });
  if (res.status === 416 && expected && have === expected) return;
  if (!res.ok || !res.body) throw new Error(`HTTP ${res.status} for ${url}`);
  let append = false;
  if (res.status === 206 && have > 0) append = true;
  else have = 0; // server ignored Range → start over
  const len = Number(res.headers.get("content-length") ?? 0);
  const total = expected ?? (len ? have + len : 0);
  await fsp.mkdir(path.dirname(dest), { recursive: true });
  const out = fs.createWriteStream(dest, { flags: append ? "a" : "w" });
  let done = have;
  onBytes(done, total);
  try {
    const body = Readable.fromWeb(res.body as import("node:stream/web").ReadableStream<Uint8Array>);
    for await (const chunk of body) {
      const buf = chunk as Buffer;
      done += buf.length;
      if (!out.write(buf)) await new Promise<void>((r) => out.once("drain", r));
      onBytes(done, total);
    }
  } finally {
    await new Promise<void>((r) => out.end(r));
  }
  const size = await fileSize(dest);
  if (expected && size !== expected) throw new Error(`size mismatch for ${path.basename(dest)}: got ${size}, expected ${expected}`);
}
