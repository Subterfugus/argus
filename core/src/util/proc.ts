/**
 * Process helpers: run commands hidden with timeouts, and a fast PowerShell runner.
 */
import { spawn, type ChildProcess } from "node:child_process";

export interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface RunOptions {
  timeoutMs?: number;
  input?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  signal?: AbortSignal;
  /** Max chars of stdout kept (default 4M). */
  maxBuffer?: number;
  shell?: boolean;
}

export function run(cmd: string, args: string[], opts: RunOptions = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    // A Stop that came before the process started: never start it (an abort listener added to an already
    // aborted signal never fires).
    if (opts.signal?.aborted) {
      resolve({ code: null, stdout: "", stderr: "Cancelled before it started.", timedOut: false });
      return;
    }
    let child: ChildProcess;
    try {
      child = spawn(cmd, args, {
        cwd: opts.cwd,
        env: opts.env ?? process.env,
        windowsHide: true,
        shell: opts.shell ?? false,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (e) {
      resolve({ code: -1, stdout: "", stderr: String((e as Error).message), timedOut: false });
      return;
    }
    const max = opts.maxBuffer ?? 4 * 1024 * 1024;
    let out = "";
    let err = "";
    let timedOut = false;
    let done = false;
    child.stdout!.setEncoding("utf8");
    child.stderr!.setEncoding("utf8");
    child.stdout!.on("data", (d: string) => {
      if (out.length < max) out += d;
    });
    child.stderr!.on("data", (d: string) => {
      if (err.length < 256 * 1024) err += d;
    });
    const kill = () => {
      killTree(child);
      // Descendants may keep inherited pipes open; settle within a bounded deadline regardless.
      const t = setTimeout(() => finish(null), 3000);
      t.unref?.();
    };
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          kill();
        }, opts.timeoutMs)
      : null;
    const onAbort = () => kill();
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    const finish = (code: number | null) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout: out, stderr: err, timedOut });
    };
    child.on("error", (e) => {
      err += String(e.message);
      finish(-1);
    });
    child.on("close", (code) => finish(code));
    child.stdin!.on("error", () => {});
    if (opts.input !== undefined) child.stdin!.end(opts.input);
    else child.stdin!.end();
  });
}

/** Kill a child and all its descendants (Windows: taskkill /T; elsewhere: the process). */
export function killTree(child: ChildProcess): void {
  if (child.exitCode !== null || child.pid === undefined) return;
  if (process.platform === "win32") {
    try {
      spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" }).on("error", () => {});
      return;
    } catch {}
  }
  try {
    child.kill();
  } catch {}
}

/**
 * Run a PowerShell script hidden and non-interactive. The script is passed via -EncodedCommand
 * so quoting is never an issue. Output is forced to UTF-8.
 */
export async function powershell(script: string, opts: RunOptions = {}): Promise<RunResult> {
  const prelude =
    "$ProgressPreference='SilentlyContinue';$ErrorActionPreference='Stop';" +
    "[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;$OutputEncoding=[System.Text.Encoding]::UTF8;\n";
  const encoded = Buffer.from(prelude + script, "utf16le").toString("base64");
  return run(
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-EncodedCommand", encoded],
    { timeoutMs: 20_000, ...opts },
  );
}

/** Run PowerShell and parse JSON stdout (script should end with `| ConvertTo-Json -Compress`). */
export async function powershellJson<T = unknown>(script: string, opts: RunOptions = {}): Promise<T> {
  const r = await powershell(script, opts);
  if (r.timedOut) throw new Error("PowerShell timed out");
  if (r.code !== 0) throw new Error(cleanPsError(r.stderr) || `PowerShell exited with ${r.code}`);
  const s = r.stdout.trim();
  if (!s) return null as T;
  return JSON.parse(s) as T;
}

/** PowerShell error streams are noisy (CLIXML / position info); keep the first meaningful line. */
export function cleanPsError(s: string): string {
  const lines = s
    .replace(/#< CLIXML[\s\S]*$/m, "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("At line:") && !l.startsWith("+ ") && !l.startsWith("~") && !/^CategoryInfo|^FullyQualifiedErrorId/.test(l));
  return lines.slice(0, 3).join(" ").slice(0, 500);
}

/**
 * Quote a string as a PowerShell single-quoted literal. PowerShell treats the typographic quotes U+2018–U+201B as
 * single quotes too ("it’s" would end the string), so every one of them is doubled, which PowerShell reads back
 * as that one character. Nothing else is special inside single quotes ($, backticks and newlines are literal).
 */
export const psq = (s: string): string => `'${String(s).replace(/['\u2018\u2019\u201A\u201B]/g, "$&$&")}'`;
