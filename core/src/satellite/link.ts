/**
 * Satellite → main PC link: the same wire protocol a phone speaks, over wss to the main PC's remote
 * listener (:7718), with its self-signed certificate pinned by SHA-256 fingerprint (from the pairing code).
 *
 * The TLS handshake is completed and the fingerprint checked BEFORE the socket is handed to the
 * WebSocket client, so not a single byte (pairing code, token) is sent to an unpinned peer.
 */
import net from "node:net";
import tls from "node:tls";
import { timingSafeEqual } from "node:crypto";
import { WebSocket, type RawData } from "ws";
import { PROTOCOL_VERSION, type CoreMsg, type DeviceInfo, type EventMsg, type RpcMethods, type ToolSpec, type WelcomeMsg } from "@jarvis/protocol";
import type { Logger } from "../util/log.ts";
import { errMsg } from "../util/misc.ts";

export class PinMismatchError extends Error {
  constructor() {
    super("The main PC's security certificate doesn't match the pairing code. Pair again from its Devices page.");
    this.name = "PinMismatchError";
  }
}

const hexEq = (a: string, b: string) => a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/** TLS connect, then verify the peer certificate's SHA-256 against `fp` (hex lowercase, no colons). */
export function pinnedSocket(host: string, port: number, fp: string, timeoutMs = 6000): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const s = tls.connect({ host, port, rejectUnauthorized: false, minVersion: "TLSv1.2", ...(net.isIP(host) ? {} : { servername: host }) });
    const fail = (e: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      s.destroy();
      reject(e);
    };
    const timer = setTimeout(() => fail(new Error(`${host} didn't answer`)), timeoutMs);
    s.once("secureConnect", () => {
      const got = String(s.getPeerCertificate()?.fingerprint256 ?? "").replace(/:/g, "").toLowerCase();
      if (!got || !hexEq(got, fp.toLowerCase())) return fail(new PinMismatchError());
      settled = true;
      clearTimeout(timer);
      s.removeAllListeners("error");
      resolve(s);
    });
    s.once("error", (e) => fail(e));
  });
}

const hostUrl = (h: string, port: number) => `wss://${net.isIPv6(h) ? `[${h}]` : h}:${port}/ws`;

/** WebSocket over an already pinned TLS socket. */
function openWs(sock: tls.TLSSocket, host: string, port: number): WebSocket {
  return new WebSocket(hostUrl(host, port), {
    createConnection: () => sock,
    perMessageDeflate: false,
    maxPayload: 32 * 1024 * 1024,
    handshakeTimeout: 8000,
  } as unknown as ConstructorParameters<typeof WebSocket>[1]);
}

export interface PairTarget {
  hosts: string[];
  port: number;
  fp: string;
}

/**
 * Exchange a one-time pairing code for a long-lived token (the "pair" → "paired" handshake). Tries each
 * host in order. Throws with a user-presentable message.
 */
export async function pairWithMain(t: PairTarget, code: string, device: DeviceInfo, log: Logger): Promise<{ token: string; desktopName: string; host: string }> {
  let lastErr: Error = new Error("Couldn't reach your main PC.");
  for (const host of t.hosts) {
    let sock: tls.TLSSocket;
    try {
      sock = await pinnedSocket(host, t.port, t.fp);
    } catch (e) {
      if (e instanceof PinMismatchError) throw e;
      log.info("pair: host unreachable", { host, err: errMsg(e) });
      lastErr = new Error(`Couldn't reach your main PC (tried ${t.hosts.join(", ")}). Check it's on, Argus is running and remote access is on.`);
      continue;
    }
    try {
      return await new Promise((resolve, reject) => {
        const ws = openWs(sock, host, t.port);
        let done = false;
        const timer = setTimeout(() => finish(new Error("Your main PC didn't answer the pairing request.")), 12_000);
        const finish = (e: Error | null, r?: { token: string; desktopName: string; host: string }) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          try {
            ws.close();
          } catch {}
          if (e) reject(e);
          else resolve(r!);
        };
        ws.on("open", () => ws.send(JSON.stringify({ t: "pair", protocol: PROTOCOL_VERSION, device, code })));
        ws.on("message", (raw: RawData) => {
          try {
            const m = JSON.parse(raw.toString());
            if (m?.t === "paired" && typeof m.token === "string" && m.token.length >= 20 && m.token.length <= 200)
              finish(null, { token: m.token, desktopName: String(m.desktopName ?? "").slice(0, 80), host });
          } catch {}
        });
        ws.on("close", (code: number, reason: Buffer) => {
          const why = reason.toString();
          if (code === 4403) finish(new Error(why || "The main PC rejected the pairing code."));
          else finish(new Error("The main PC closed the connection before pairing finished."));
        });
        ws.on("error", (e: Error) => finish(new Error(`Pairing failed: ${errMsg(e)}`)));
      });
    } catch (e) {
      // A rejected code is final; a dropped connection may work on the next host.
      if (/rejected|Invalid|expired|Too many|remote access/i.test(errMsg(e))) throw e;
      lastErr = e as Error;
    }
  }
  throw lastErr;
}

// ───────────────────────────── persistent link ─────────────────────────────

export type LinkState = "connecting" | "connected" | "unreachable" | "revoked";

export interface LinkOptions {
  log: Logger;
  target: () => PairTarget & { lastHost?: string };
  token: () => string;
  device: () => DeviceInfo;
  tools: () => ToolSpec[];
  onState(state: LinkState, info: { host?: string; detail?: string; welcome?: Omit<WelcomeMsg, "t"> }): void;
  onEvent(e: EventMsg): void;
  /** The main PC asks us to run one of our advertised tools. */
  onInvoke(name: string, args: Record<string, unknown>, signal: AbortSignal): Promise<{ ok: boolean; result: string }>;
  /** Backoff bounds (tests shorten them). */
  minDelayMs?: number;
  maxDelayMs?: number;
  /** How long the main PC may take to send "welcome" once the WebSocket is open (default 15 s). */
  welcomeTimeoutMs?: number;
}

interface Pending {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export class SatelliteLink {
  private ws: WebSocket | null = null;
  private host: string | undefined;
  private stopped = true;
  private attempt = 0;
  private retryTimer: NodeJS.Timeout | null = null;
  private keepAlive: NodeJS.Timeout | null = null;
  private lastSeen = 0;
  private seq = 0;
  private pending = new Map<string, Pending>();
  private invokes = new Map<string, AbortController>();
  private gen = 0;
  state: LinkState = "connecting";

  constructor(private o: LinkOptions) {}

  connected(): boolean {
    return this.state === "connected" && this.ws?.readyState === WebSocket.OPEN;
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.attempt = 0;
    void this.connect();
  }

  /** Reconnect now, skipping any backoff wait (no-op while connected). */
  retry(): void {
    if (this.stopped || this.connected()) return;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.attempt = 0;
    // A connection still waiting for its welcome would otherwise stay open next to the new one.
    this.teardown("Reconnecting.");
    void this.connect();
  }

  stop(): void {
    this.stopped = true;
    this.gen++;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
    this.teardown("Disconnected.");
  }

  private teardown(why: string): void {
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.keepAlive = null;
    const ws = this.ws;
    this.ws = null;
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(why));
    }
    this.pending.clear();
    for (const ac of this.invokes.values()) ac.abort();
    this.invokes.clear();
    try {
      ws?.terminate();
    } catch {}
  }

  private setState(state: LinkState, info: { host?: string; detail?: string; welcome?: Omit<WelcomeMsg, "t"> } = {}): void {
    this.state = state;
    this.o.onState(state, info);
  }

  private async connect(): Promise<void> {
    const gen = ++this.gen;
    const t = this.o.target();
    const hosts = t.lastHost && t.hosts.includes(t.lastHost) ? [t.lastHost, ...t.hosts.filter((h) => h !== t.lastHost)] : t.hosts;
    if (this.state !== "connected") this.setState("connecting", { detail: `Trying ${hosts[0]}` });
    let sock: tls.TLSSocket | null = null;
    let host = "";
    let lastErr = "";
    for (const h of hosts) {
      try {
        sock = await pinnedSocket(h, t.port, t.fp);
        host = h;
        break;
      } catch (e) {
        lastErr = errMsg(e);
        if (e instanceof PinMismatchError) {
          if (gen !== this.gen) return;
          this.stopped = true;
          this.setState("revoked", { detail: e.message });
          return;
        }
      }
    }
    if (gen !== this.gen || this.stopped) {
      sock?.destroy();
      return;
    }
    if (!sock) return this.scheduleRetry(lastErr ? `Not reachable (${lastErr}).` : "Not reachable.");
    const ws = openWs(sock, host, t.port);
    this.ws = ws;
    this.host = host;
    let welcomed = false;
    let welcomeTimer: NodeJS.Timeout | null = null;
    let noWelcome = false;
    const clearWelcomeTimer = () => {
      if (welcomeTimer) clearTimeout(welcomeTimer);
      welcomeTimer = null;
    };
    const live = () => this.ws === ws && gen === this.gen;
    ws.on("open", () => {
      if (!live()) return;
      // A main PC that takes the connection but never says welcome (stuck, or not really Argus) would
      // leave this PC on "connecting" forever: drop it and try again.
      welcomeTimer = setTimeout(() => {
        welcomeTimer = null;
        if (!live() || welcomed) return;
        this.o.log.info("main PC didn't send welcome; reconnecting", { host });
        noWelcome = true;
        ws.terminate();
      }, this.o.welcomeTimeoutMs ?? 15_000);
      welcomeTimer.unref?.();
      ws.send(JSON.stringify({ t: "hello", protocol: PROTOCOL_VERSION, device: this.o.device(), token: this.o.token(), tools: this.o.tools() }));
    });
    ws.on("ping", () => (this.lastSeen = Date.now()));
    ws.on("pong", () => (this.lastSeen = Date.now()));
    ws.on("message", (raw: RawData, isBinary: boolean) => {
      if (!live() || isBinary) return;
      this.lastSeen = Date.now();
      let m: CoreMsg;
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (!m || typeof m !== "object" || typeof (m as { t?: unknown }).t !== "string") return;
      if (m.t === "welcome") {
        welcomed = true;
        clearWelcomeTimer();
        this.attempt = 0;
        this.lastSeen = Date.now();
        this.startKeepAlive(ws);
        const { t: _t, ...w } = m;
        this.setState("connected", { host, welcome: w });
      } else if (!welcomed) {
        return;
      } else if (m.t === "rpc.result") {
        const p = this.pending.get(String(m.id));
        if (!p) return;
        this.pending.delete(String(m.id));
        clearTimeout(p.timer);
        if (m.ok) p.resolve(m.result);
        else p.reject(new Error(typeof m.error === "string" ? m.error.slice(0, 500) : "Request failed"));
      } else if (m.t === "ev") {
        if (typeof m.ev === "string" && m.data && typeof m.data === "object") this.o.onEvent(m);
      } else if (m.t === "tool.invoke") {
        void this.invoke(ws, m.callId, m.name, m.args);
      }
    });
    ws.on("error", () => {});
    ws.on("close", (code: number, reason: Buffer) => {
      clearWelcomeTimer();
      if (!live()) return;
      const why = reason.toString().slice(0, 120);
      this.teardown("Lost the connection to your main PC.");
      if (this.stopped) return;
      if (code === 4401) {
        // Bad/removed token ("unauthorized", "revoked"): retrying can't help. Pair again.
        this.stopped = true;
        this.setState("revoked", { host, detail: why === "revoked" ? "This PC was removed from the main PC's Devices list." : "The main PC no longer accepts this PC's key." });
        return;
      }
      this.scheduleRetry(code === 4403 ? "Remote access is off on the main PC." : noWelcome ? "Your main PC took the connection but didn't answer." : welcomed ? "Lost the connection." : why ? `Connection refused (${why}).` : "Connection failed.");
    });
  }

  private startKeepAlive(ws: WebSocket): void {
    if (this.keepAlive) clearInterval(this.keepAlive);
    this.keepAlive = setInterval(() => {
      if (this.ws !== ws) return;
      // The main PC pings every 30 s and answers our pings; 50 s of silence = the link is dead (sleep, network change).
      if (Date.now() - this.lastSeen > 50_000) {
        this.o.log.info("main PC link silent; reconnecting");
        ws.terminate();
        return;
      }
      try {
        ws.ping();
      } catch {}
    }, 15_000);
    this.keepAlive.unref?.();
  }

  private scheduleRetry(detail: string): void {
    if (this.stopped) return;
    const min = this.o.minDelayMs ?? 1000;
    const max = this.o.maxDelayMs ?? 30_000;
    const delay = Math.min(max, min * 2 ** Math.min(this.attempt, 6)) * (0.85 + Math.random() * 0.3);
    this.attempt++;
    this.setState(this.attempt >= 2 ? "unreachable" : "connecting", { host: this.host, detail });
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connect();
    }, delay);
    this.retryTimer.unref?.();
  }

  private async invoke(ws: WebSocket, callId: unknown, name: unknown, args: unknown): Promise<void> {
    if (typeof callId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(callId)) return;
    const reply = (ok: boolean, result: string) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "tool.result", callId, ok, result: result.slice(0, 200_000) }));
    };
    if (typeof name !== "string" || !args || typeof args !== "object" || Array.isArray(args)) return reply(false, "Invalid tool call.");
    const ac = new AbortController();
    this.invokes.set(callId, ac);
    try {
      const r = await this.o.onInvoke(name, args as Record<string, unknown>, ac.signal);
      reply(r.ok, r.result);
    } catch (e) {
      reply(false, errMsg(e));
    } finally {
      this.invokes.delete(callId);
    }
  }

  rpc<M extends keyof RpcMethods>(method: M, params: RpcMethods[M]["params"], timeoutMs = 60_000): Promise<RpcMethods[M]["result"]> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.state !== "connected") return Promise.reject(new Error("not connected"));
    const id = `s${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error("Your main PC took too long to respond."));
      }, timeoutMs);
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject, timer });
      try {
        ws.send(JSON.stringify({ t: "rpc", id, method, params }));
      } catch (e) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(e as Error);
      }
    });
  }
}
