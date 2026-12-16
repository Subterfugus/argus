/** Shared helpers for the dev scripts: spawn a core, connect a client, RPC. */
import fs from "node:fs";
import path from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import WebSocket from "ws";
import type { CoreMsg, EventMsg } from "@jarvis/protocol";
import { dataDirDefault } from "../src/util/appdirs.ts";

export const defaultDataDir = () => dataDirDefault();

export function arg(name: string, dflt?: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  if (i >= 0 && process.argv[i + 1] && !process.argv[i + 1].startsWith("--")) return process.argv[i + 1];
  return dflt;
}
export const flag = (name: string) => process.argv.includes(`--${name}`);

/** Start a core child process (dev, transform-types) and resolve with its port. */
export async function spawnCore(dataDir: string, extra: string[] = []): Promise<{ child: ChildProcess; port: number; stop: () => Promise<void> }> {
  const main = path.resolve(import.meta.dirname, "..", "src", "main.ts");
  const child = spawn(process.execPath, ["--experimental-transform-types", "--no-warnings", main, "--data-dir", dataDir, "--port", "0", "--remote-port", "0", ...extra], {
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  const logLines: string[] = [];
  child.stderr!.setEncoding("utf8").on("data", (d: string) => {
    logLines.push(d);
    if (process.env.CORE_LOGS) process.stderr.write(d);
  });
  const port = await new Promise<number>((resolve, reject) => {
    let buf = "";
    const t = setTimeout(() => reject(new Error("core did not become ready in 60 s:\n" + logLines.join("").slice(-2000))), 60_000);
    child.stdout!.setEncoding("utf8").on("data", (d: string) => {
      buf += d;
      const m = buf.match(/JARVIS_CORE_READY (\d+)/);
      if (m) {
        clearTimeout(t);
        resolve(Number(m[1]));
      }
    });
    child.on("exit", (c) => reject(new Error(`core exited ${c}:\n${logLines.join("").slice(-2000)}`)));
  });
  const stop = async () => {
    if (child.exitCode !== null) return;
    const done = new Promise<void>((r) => child.once("exit", () => r()));
    // Windows kill() is a hard terminate; ask for a graceful shutdown so llama-server is stopped too.
    try {
      await fetch(`http://127.0.0.1:${port}/shutdown`, { method: "POST", headers: { Authorization: `Bearer ${readToken(dataDir)}` } });
    } catch {}
    await Promise.race([done, new Promise((r) => setTimeout(r, 10_000))]);
    if (child.exitCode === null) child.kill("SIGKILL");
  };
  return { child, port, stop };
}

export class CoreClient {
  ws!: WebSocket;
  private seq = 0;
  private pending = new Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private evHandlers: ((e: EventMsg) => void)[] = [];
  welcome: any;

  static async connect(port: number, token: string, name = "dev-script"): Promise<CoreClient> {
    const c = new CoreClient();
    c.ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((resolve, reject) => {
      c.ws.once("open", () => resolve());
      c.ws.once("error", reject);
    });
    const welcome = new Promise<void>((resolve, reject) => {
      c.ws.once("close", (code, reason) => reject(new Error(`closed ${code} ${reason}`)));
      c.ws.on("message", (raw) => {
        const m = JSON.parse(raw.toString()) as CoreMsg;
        if (m.t === "welcome") {
          c.welcome = m;
          resolve();
        } else if (m.t === "rpc.result") {
          const p = c.pending.get(m.id);
          if (p) {
            c.pending.delete(m.id);
            m.ok ? p.resolve(m.result) : p.reject(new Error(m.error));
          }
        } else if (m.t === "ev") for (const h of c.evHandlers) h(m);
      });
    });
    c.ws.send(JSON.stringify({ t: "hello", protocol: 1, device: { id: `script-${process.pid}`, name, kind: "desktop", appVersion: "dev" }, token }));
    await welcome;
    return c;
  }

  rpc<T = any>(method: string, params: unknown = {}): Promise<T> {
    const id = `r${++this.seq}`;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      this.ws.send(JSON.stringify({ t: "rpc", id, method, params }));
    });
  }

  on(h: (e: EventMsg) => void): () => void {
    this.evHandlers.push(h);
    return () => {
      this.evHandlers = this.evHandlers.filter((x) => x !== h);
    };
  }

  close() {
    this.ws.close();
  }
}

export function readToken(dataDir: string): string {
  return fs.readFileSync(path.join(dataDir, "local-token"), "utf8").trim();
}

export interface TurnResult {
  text: string;
  ttftMs?: number;
  totalMs: number;
  tools: { name: string; status: string; result?: string }[];
  error?: string;
  conversationId: string;
}

/** Send a chat message and wait for message.done; streams deltas to `onDelta`. */
export async function chatTurn(
  c: CoreClient,
  text: string,
  opts: { conversationId?: string; provider?: string; model?: string; source?: string; onDelta?: (d: string) => void; onEvent?: (e: EventMsg) => void; autoConfirm?: boolean | null; timeoutMs?: number } = {},
): Promise<TurnResult> {
  const t0 = performance.now();
  let ttft: number | undefined;
  let assistantId = "";
  const tools = new Map<string, { name: string; status: string; result?: string }>();
  const early: EventMsg[] = [];
  let resolveDone!: (m: any) => void;
  const done = new Promise<any>((r) => (resolveDone = r));
  const off = c.on((e) => {
    opts.onEvent?.(e);
    if (!assistantId) {
      early.push(e);
      return;
    }
    handle(e);
  });
  const handle = (e: EventMsg) => {
    if (e.ev === "message.delta" && e.data.messageId === assistantId) {
      if (ttft === undefined) ttft = performance.now() - t0;
      opts.onDelta?.(e.data.delta);
    } else if (e.ev === "tool.update" && e.data.messageId === assistantId) {
      tools.set(e.data.call.id, { name: e.data.call.name, status: e.data.call.status, result: e.data.call.result });
    } else if (e.ev === "confirm.request" && opts.autoConfirm !== null && opts.autoConfirm !== undefined) {
      void c.rpc("confirm.respond", { confirmId: e.data.confirmId, approved: opts.autoConfirm });
    } else if (e.ev === "message.done" && e.data.id === assistantId) resolveDone(e.data);
  };
  const r = await c.rpc<{ conversationId: string; assistantMessageId: string }>("chat.send", { text, conversationId: opts.conversationId, provider: opts.provider, model: opts.model, source: opts.source });
  assistantId = r.assistantMessageId;
  for (const e of early) handle(e);
  const msg = await Promise.race([done, new Promise((_, rej) => setTimeout(() => rej(new Error("turn timed out")), opts.timeoutMs ?? 240_000))]);
  off();
  return { text: (msg as any).text, error: (msg as any).error, ttftMs: ttft, totalMs: performance.now() - t0, tools: [...tools.values()], conversationId: r.conversationId };
}
