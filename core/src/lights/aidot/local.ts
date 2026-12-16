/**
 * AiDot local LAN protocol: UDP discovery + one persistent TCP connection per bulb.
 *
 * Ported from python-aidot (https://github.com/AiDot-Development-Team/python-aidot),
 * MIT License, Copyright (c) 2024 Aidot Development Team — aidot/device_client.py, aidot/discover.py,
 * aidot/aes_utils.py and aidot/models/*.py.
 *
 * Wire format (TCP port 10000, big-endian header, 8 bytes):
 *   u16 magic 0x1EED | i16 msgType (1 = JSON message, 2 = heartbeat ping) | i32 bodyLength | body
 * body = AES-ECB/PKCS#7(JSON utf-8) with the bulb's key (aesKey[0] utf-8, zero-padded to 16 bytes).
 *
 * Session: client → loginReq {userId, password (the bulb's own password from the cloud), timestamp,
 * ascNumber 1}; bulb → ack.code 200 + payload.ascNumber. Then getDevAttrReq / setDevAttrReq with
 * payload.attr = {OnOff 0|1, Dimming 0..100, CCT kelvin, RGBW int32 (r<<24|g<<16|b<<8|w)}; bulbs push
 * state reports with payload.attr. Heartbeat every 30 s; 3 unanswered → reconnect.
 *
 * Discovery: AES-256-ECB (key "T54uednca587" zero-padded to 32) devDiscoveryReq broadcast to UDP
 * 255.255.255.255:6666; each bulb answers with payload.devId from its own IP.
 */
import crypto from "node:crypto";
import dgram from "node:dgram";
import net from "node:net";

// ───────────────────────────── crypto + framing ─────────────────────────────

export const FRAME_MAGIC = 0x1eed;
export const MSG_JSON = 1;
export const MSG_PING = 2;
export const BULB_PORT = 10000;
export const DISCOVERY_PORT = 6666;
export const DISCOVERY_KEY = padKey(Buffer.from("T54uednca587", "utf8"), 32);

function padKey(b: Buffer, size: number): Buffer {
  const out = Buffer.alloc(size);
  b.copy(out, 0, 0, Math.min(b.length, size));
  return out;
}

/** The bulb key as python-aidot builds it: utf-8 bytes, zero-padded to at least 16 (then 24/32). */
export function bulbKey(aesKey: string): Buffer {
  const raw = Buffer.from(aesKey, "utf8");
  const size = raw.length <= 16 ? 16 : raw.length <= 24 ? 24 : 32;
  return padKey(raw, size);
}

function ecb(key: Buffer): string {
  return key.length === 32 ? "aes-256-ecb" : key.length === 24 ? "aes-192-ecb" : "aes-128-ecb";
}

export function aesEncrypt(plain: Buffer, key: Buffer): Buffer {
  const c = crypto.createCipheriv(ecb(key), key, null);
  c.setAutoPadding(true); // PKCS#7
  return Buffer.concat([c.update(plain), c.final()]);
}

export function aesDecrypt(data: Buffer, key: Buffer): Buffer {
  const d = crypto.createDecipheriv(ecb(key), key, null);
  d.setAutoPadding(true);
  return Buffer.concat([d.update(data), d.final()]);
}

export function encodeFrame(message: unknown, key: Buffer | null, msgType = MSG_JSON): Buffer {
  const json = Buffer.from(JSON.stringify(message), "utf8");
  const body = key ? aesEncrypt(json, key) : json;
  const head = Buffer.alloc(8);
  head.writeUInt16BE(FRAME_MAGIC, 0);
  head.writeInt16BE(msgType, 2);
  head.writeInt32BE(body.length, 4);
  return Buffer.concat([head, body]);
}

export interface Frame {
  msgType: number;
  body: Buffer;
}

/** Re-assembles frames from a TCP stream (handles split and coalesced packets). */
export class FrameDecoder {
  private buf: Buffer = Buffer.alloc(0);
  static readonly MAX_BODY = 1 << 20;

  push(chunk: Buffer): Frame[] {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    const out: Frame[] = [];
    while (this.buf.length >= 8) {
      const magic = this.buf.readUInt16BE(0);
      const len = this.buf.readUInt32BE(4);
      if (magic !== FRAME_MAGIC || len > FrameDecoder.MAX_BODY) throw new Error("bad frame");
      if (this.buf.length < 8 + len) break;
      out.push({ msgType: this.buf.readUInt16BE(2), body: this.buf.subarray(8, 8 + len) });
      this.buf = this.buf.subarray(8 + len);
    }
    return out;
  }
}

// ───────────────────────────── state ─────────────────────────────

export interface BulbState {
  on?: boolean;
  /** 0..100 */
  brightness?: number;
  /** Kelvin */
  colorTemp?: number;
  /** "#rrggbb" */
  color?: string;
}

export type DeviceAttr = { OnOff?: number; Dimming?: number; CCT?: number; RGBW?: number };

function num(v: unknown): number | undefined {
  if (v === null || v === undefined || v === "") return undefined;
  const n = typeof v === "boolean" ? (v ? 1 : 0) : Number(v);
  return Number.isFinite(n) ? n : undefined;
}

/** RGBW int (signed or unsigned, number or numeric string) → "#rrggbb" (the W channel is dropped). */
export function rgbwToHex(v: number): string {
  const u = v >>> 0;
  const hex = (x: number) => x.toString(16).padStart(2, "0");
  return `#${hex((u >>> 24) & 0xff)}${hex((u >>> 16) & 0xff)}${hex((u >>> 8) & 0xff)}`;
}

/** "#rrggbb" → signed int32 RGBW with W = 0 (what python-aidot sends via ctypes.c_int32). */
export function hexToRgbw(hex: string): number {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) throw new Error(`Not a colour: ${hex}`);
  return (parseInt(m[1], 16) << 8) | 0;
}

/** Merge an attr report (from the bulb or the cloud's `properties`) into a state. */
export function applyAttr(state: BulbState, attr: Record<string, unknown> | null | undefined): BulbState {
  if (!attr || typeof attr !== "object") return state;
  const next = { ...state };
  const onOff = num(attr.OnOff);
  if (onOff !== undefined) next.on = onOff !== 0;
  const dim = num(attr.Dimming);
  if (dim !== undefined) next.brightness = Math.max(0, Math.min(100, Math.round(dim)));
  const cct = num(attr.CCT);
  if (cct !== undefined && cct > 0) next.colorTemp = Math.round(cct);
  const rgbw = num(attr.RGBW);
  if (rgbw !== undefined && rgbw !== 0) next.color = rgbwToHex(rgbw);
  return next;
}

// ───────────────────────────── bulb connection ─────────────────────────────

export interface BulbConfig {
  id: string;
  /** aesKey[0] from the cloud device list. */
  aesKey: string;
  /** The bulb's own local password from the cloud device list (not the account password). */
  password: string;
  userId: string;
  modelId?: string;
  simpleVersion?: string;
}

export interface BulbOptions {
  port?: number;
  connectTimeoutMs?: number;
  loginTimeoutMs?: number;
  heartbeatMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  /** How long a command waits for the bulb to send anything back before it counts as unanswered (default 2 s). */
  answerTimeoutMs?: number;
  /** After a bulb has failed to answer for this long, reconnect attempts slow down to unreachableMaxMs (default 5 min). */
  slowAfterMs?: number;
  /** Longest wait between attempts for a bulb that keeps not answering (default 15 min). */
  unreachableMaxMs?: number;
  /** A bulb that keeps not answering logs one summary line at most this often (default 1 h). */
  summaryMs?: number;
  /** Clock (tests). */
  now?: () => number;
  onChange?: (bulb: AidotBulb) => void;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

/** First-generation bulbs: no ping message, poll attributes every 10 s instead. */
const GEN1_MODEL = "lk.WIFI-RGBWLight-D0006";

function loginTimestamp(d = new Date()): string {
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}.${p(d.getMilliseconds() * 1000, 6)}`;
}

let loginCounter = 0;

export class AidotBulb {
  readonly key: Buffer;
  host: string | undefined;
  online = false;
  state: BulbState = {};
  /**
   * When the bulb stopped answering (epoch ms), while it doesn't; undefined while it answers. The provider
   * keeps it across restarts, so a bulb dead for days still says since when.
   */
  unreachableSince: number | undefined;
  /** undefined until the first attempt in this process; false while connection attempts fail. */
  private answering: boolean | undefined;
  /** When the live connection went (the start of an outage, if the reconnect fails). */
  private lostAt: number | undefined;
  private failuresSinceSummary = 0;
  private lastSummaryAt = 0;
  private lastSockErr: string | undefined;
  private sock: net.Socket | null = null;
  private phase: "idle" | "connecting" | "login" | "ready" = "idle";
  private closed = false;
  private ascNumber = 1;
  private seq = 1;
  private missedPings = 0;
  private heartbeat: NodeJS.Timeout | null = null;
  private reconnectTimer: NodeJS.Timeout | null = null;
  private loginTimer: NodeJS.Timeout | null = null;
  /** Commands waiting for the bulb to send anything back: true = it did, false = the connection went. */
  private answerWaiters = new Set<(answered: boolean) => void>();
  /** Commands sent and not yet answered (see onFrame: an older state reply can't undo them). */
  private pendingSets = new Set<DeviceAttr>();
  private backoff: number;
  private readonly gen1: boolean;
  private readonly opts: Required<Omit<BulbOptions, "onChange" | "log" | "now">> & Pick<BulbOptions, "onChange" | "log">;
  private readonly now: () => number;

  constructor(
    readonly cfg: BulbConfig,
    opts: BulbOptions = {},
  ) {
    this.key = bulbKey(cfg.aesKey);
    this.gen1 = cfg.modelId === GEN1_MODEL;
    this.opts = {
      port: opts.port ?? BULB_PORT,
      connectTimeoutMs: opts.connectTimeoutMs ?? 5_000,
      loginTimeoutMs: opts.loginTimeoutMs ?? 5_000,
      heartbeatMs: opts.heartbeatMs ?? (this.gen1 ? 10_000 : 30_000),
      reconnectBaseMs: opts.reconnectBaseMs ?? 2_000,
      reconnectMaxMs: opts.reconnectMaxMs ?? 60_000,
      answerTimeoutMs: opts.answerTimeoutMs ?? 2_000,
      slowAfterMs: opts.slowAfterMs ?? 5 * 60_000,
      unreachableMaxMs: opts.unreachableMaxMs ?? 15 * 60_000,
      summaryMs: opts.summaryMs ?? 3_600_000,
      onChange: opts.onChange,
      log: opts.log,
    };
    this.now = opts.now ?? Date.now;
    this.backoff = this.opts.reconnectBaseMs;
  }

  get id(): string {
    return this.cfg.id;
  }

  /** Tell the bulb where it lives (from the cloud's last-known IP or discovery). Connects if idle. */
  setHost(host: string): void {
    if (this.closed || !host) return;
    if (host === this.host && this.phase !== "idle") return;
    const moved = this.host !== undefined && host !== this.host;
    this.host = host;
    if (moved && this.phase !== "idle") {
      this.drop("address changed");
      this.poke();
    } else if (this.phase === "idle") {
      this.clearReconnect();
      this.backoff = this.opts.reconnectBaseMs;
      this.connect();
    }
  }

  private connect(): void {
    if (this.closed || !this.host || this.phase !== "idle") return;
    this.phase = "connecting";
    this.lastSockErr = undefined;
    const decoder = new FrameDecoder();
    const sock = net.connect({ host: this.host, port: this.opts.port });
    this.sock = sock;
    sock.setNoDelay(true);
    sock.setTimeout(this.opts.connectTimeoutMs, () => {
      if (this.phase === "connecting") this.drop("connect timeout");
    });
    sock.on("connect", () => {
      if (this.sock !== sock) return;
      sock.setTimeout(0);
      this.phase = "login";
      this.seq = 1;
      this.sendLogin();
      this.loginTimer = setTimeout(() => this.drop("login timeout"), this.opts.loginTimeoutMs);
      this.loginTimer.unref();
    });
    sock.on("data", (chunk: Buffer) => {
      if (this.sock !== sock) return;
      let frames: Frame[];
      try {
        frames = decoder.push(chunk);
      } catch {
        this.drop("bad frame");
        return;
      }
      for (const f of frames) this.onFrame(f);
    });
    sock.on("error", (e) => {
      // A failed attempt is logged by noteFailure (once per outage), not on every try.
      if (this.sock === sock && this.phase !== "ready") this.lastSockErr = e.message;
      else this.opts.log?.("aidot bulb socket error", { id: this.id, error: e.message });
    });
    sock.on("close", () => {
      if (this.sock === sock) this.drop("closed");
    });
  }

  private sendLogin(): void {
    const seq = String(Date.now() + loginCounter++).slice(-9);
    this.write(
      {
        service: "device",
        method: "loginReq",
        seq,
        srcAddr: this.cfg.userId,
        deviceId: this.cfg.id,
        payload: { userId: this.cfg.userId, password: this.cfg.password, timestamp: loginTimestamp(), ascNumber: 1 },
      },
      MSG_JSON,
    );
  }

  private onFrame(f: Frame): void {
    let msg: any;
    try {
      msg = JSON.parse(aesDecrypt(f.body, this.key).toString("utf8"));
    } catch {
      this.opts.log?.("aidot bulb: undecodable message", { id: this.id });
      return;
    }
    this.missedPings = 0;
    this.settleAnswers(true);
    if (this.phase === "login") {
      if (this.loginTimer) clearTimeout(this.loginTimer);
      this.loginTimer = null;
      const code = Number(msg?.ack?.code);
      if (code !== 200) {
        this.opts.log?.("aidot bulb login refused", { id: this.id, code });
        this.drop("login refused");
        return;
      }
      this.ascNumber = (num(msg?.payload?.ascNumber) ?? 0) + 1;
      this.phase = "ready";
      this.online = true;
      this.backoff = this.opts.reconnectBaseMs;
      if (this.answering === false || this.unreachableSince !== undefined)
        this.opts.log?.("aidot bulb answering again", { id: this.id, ...(this.unreachableSince !== undefined ? { since: new Date(this.unreachableSince).toISOString() } : {}) });
      this.answering = true;
      this.unreachableSince = undefined;
      this.lostAt = undefined;
      this.failuresSinceSummary = 0;
      this.startHeartbeat();
      this.opts.onChange?.(this);
      this.action(this.gen1 ? ["OnOff", "Dimming", "RGBW", "CCT"] : [], "getDevAttrReq");
      return;
    }
    if (msg?.service === "test") return; // heartbeat reply
    const payload = msg?.payload;
    if (payload && typeof payload === "object") {
      const asc = num(payload.ascNumber);
      if (asc) this.ascNumber = asc;
      if (payload.attr && typeof payload.attr === "object" && !Array.isArray(payload.attr)) {
        this.state = applyAttr(this.state, payload.attr);
        // A state reply is the answer to a query sent before the command that waits (the login's, or a gen1
        // keep-alive): its values for the command's fields are older than the command, so they stay as sent.
        // Seen when a set went out while the login's reply was on its way: the set returned the old brightness.
        if (msg?.method === "getDevAttrResp") for (const p of this.pendingSets) this.state = applyAttr(this.state, p);
        this.opts.onChange?.(this);
      }
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeat = setInterval(() => {
      if (this.phase !== "ready") return;
      if (this.missedPings >= 3) {
        this.drop("heartbeat timeout");
        return;
      }
      this.missedPings++;
      this.ping();
    }, this.opts.heartbeatMs);
    this.heartbeat.unref();
  }

  /** The keep-alive: something every live bulb answers, whatever it does with a command. */
  private ping(): boolean {
    if (this.gen1) return this.action(["OnOff", "Dimming", "RGBW", "CCT"], "getDevAttrReq");
    return this.write({ service: "test", method: "pingreq", seq: "123456", srcAddr: "123456", payload: {} }, MSG_PING);
  }

  private stopHeartbeat(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  private write(message: unknown, msgType: number): boolean {
    const s = this.sock;
    if (!s || s.destroyed) return false;
    try {
      s.write(encodeFrame(message, this.key, msgType));
      return true;
    } catch {
      this.drop("write failed");
      return false;
    }
  }

  /** The setDevAttrReq / getDevAttrReq envelope exactly as python-aidot builds it. */
  buildAction(attr: DeviceAttr | string[], method: "setDevAttrReq" | "getDevAttrReq"): Record<string, unknown> {
    this.seq++;
    const uid = this.cfg.userId;
    const full = this.cfg.simpleVersion != null;
    return {
      method,
      service: "device",
      clientId: full ? `ha-${uid}` : "",
      srcAddr: `0.${uid}`,
      seq: `ha93${String(this.seq).padStart(5, "0")}`,
      payload: {
        devId: full ? this.cfg.id : "",
        parentId: full ? this.cfg.id : "",
        userId: full ? uid : "",
        password: full ? this.cfg.password : "",
        attr,
        channel: "tcp",
        ascNumber: this.ascNumber,
      },
      tst: Date.now(),
      deviceId: this.cfg.id,
    };
  }

  private action(attr: DeviceAttr | string[], method: "setDevAttrReq" | "getDevAttrReq"): boolean {
    return this.write(this.buildAction(attr, method), MSG_JSON);
  }

  /**
   * Send a setDevAttrReq and wait for the bulb to answer. Like the app, a change to a light that's off
   * also turns it on. A bulb that lost power leaves a half-open socket that still takes writes, and missed
   * pings only show it a minute or two later: so a command nothing comes back for within answerTimeoutMs
   * is undone, the connection is dropped and redialled, and the light is reported as not answering.
   */
  async set(attr: DeviceAttr): Promise<void> {
    if (!this.online || this.phase !== "ready") throw new Error("That light is offline.");
    const a: DeviceAttr = { ...attr };
    if (a.OnOff === undefined && this.state.on !== true) a.OnOff = 1;
    const before = this.state;
    const answered = this.waitForAnswer();
    if (!this.action(a, "setDevAttrReq")) throw new Error("That light is offline.");
    // A keep-alive straight after it: a live bulb answers that even if it sends nothing back for the
    // command itself, so silence means the bulb is gone, not that it is a quiet model.
    this.ping();
    // Optimistic: the bulb's own report will confirm (or correct) this.
    this.state = applyAttr(this.state, a);
    this.pendingSets.add(a);
    let ok: boolean;
    try {
      ok = await answered;
    } finally {
      this.pendingSets.delete(a);
    }
    if (ok) return;
    if (this.closed) throw new Error("That light is offline.");
    // Nothing came back: put the state back as it was (unless the bulb reported since) and redial.
    this.state = before;
    if (this.phase === "ready") {
      this.drop("no answer to a command");
      this.backoff = this.opts.reconnectBaseMs;
      this.poke();
    }
    throw new Error("That light didn't answer.");
  }

  /** Resolves true when the bulb sends anything, false after answerTimeoutMs or when the connection goes. */
  private waitForAnswer(): Promise<boolean> {
    return new Promise((resolve) => {
      const done = (ok: boolean) => {
        clearTimeout(t);
        this.answerWaiters.delete(done);
        resolve(ok);
      };
      const t = setTimeout(() => done(false), this.opts.answerTimeoutMs);
      t.unref();
      this.answerWaiters.add(done);
    });
  }

  private settleAnswers(ok: boolean): void {
    for (const w of [...this.answerWaiters]) w(ok);
  }

  private drop(reason: string): void {
    const wasOnline = this.online;
    const sockErr = this.lastSockErr;
    // Only changes are logged: a live connection going, and (noteFailure) a bulb that stops answering.
    if (wasOnline) {
      this.opts.log?.("aidot bulb disconnected", { id: this.id, reason });
      this.lostAt = this.now();
    }
    this.stopHeartbeat();
    if (this.loginTimer) clearTimeout(this.loginTimer);
    this.loginTimer = null;
    const s = this.sock;
    this.sock = null;
    if (s) {
      s.removeAllListeners("data");
      s.on("error", () => {});
      s.destroy();
    }
    this.phase = "idle";
    this.online = false;
    this.missedPings = 0;
    this.settleAnswers(false);
    const started = !wasOnline && reason !== "address changed" && this.noteFailure(reason === "closed" && sockErr ? sockErr : reason);
    if (wasOnline || started) this.opts.onChange?.(this);
    this.scheduleReconnect();
  }

  /** A connection attempt failed. True when this starts an outage (it was answering, or it's the first try here). */
  private noteFailure(reason: string): boolean {
    const now = this.now();
    if (this.answering !== false) {
      this.answering = false;
      this.unreachableSince ??= this.lostAt ?? now;
      this.failuresSinceSummary = 0;
      this.lastSummaryAt = now;
      this.opts.log?.("aidot bulb not answering", { id: this.id, reason, since: new Date(this.unreachableSince).toISOString() });
      return true;
    }
    this.failuresSinceSummary++;
    if (now - this.lastSummaryAt >= this.opts.summaryMs) {
      this.opts.log?.("aidot bulb still not answering", {
        id: this.id,
        since: new Date(this.unreachableSince ?? now).toISOString(),
        attempts: this.failuresSinceSummary,
        reason,
      });
      this.failuresSinceSummary = 0;
      this.lastSummaryAt = now;
    }
    return false;
  }

  private scheduleReconnect(): void {
    if (this.closed || !this.host || this.reconnectTimer) return;
    const wait = this.backoff;
    // A bulb that has been silent a while (unplugged, thrown away) is tried less often, up to unreachableMaxMs.
    const slow = this.answering === false && this.unreachableSince !== undefined && this.now() - this.unreachableSince >= this.opts.slowAfterMs;
    const cap = slow ? Math.max(this.opts.unreachableMaxMs, this.opts.reconnectMaxMs) : this.opts.reconnectMaxMs;
    this.backoff = Math.min(this.backoff * 2, cap);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect();
    }, wait);
    this.reconnectTimer.unref();
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  /**
   * Reconnect now if idle (e.g. discovery just saw it), skipping the backoff wait. `fresh` (a command for this
   * bulb, or discovery heard it) also starts the backoff over.
   */
  poke(fresh = false): void {
    if (fresh) this.backoff = this.opts.reconnectBaseMs;
    if (this.closed || this.phase !== "idle" || !this.host) return;
    this.clearReconnect();
    this.connect();
  }

  close(): void {
    this.closed = true;
    this.clearReconnect();
    this.stopHeartbeat();
    if (this.loginTimer) clearTimeout(this.loginTimer);
    this.loginTimer = null;
    const s = this.sock;
    this.sock = null;
    if (s) {
      s.removeAllListeners();
      s.on("error", () => {});
      s.destroy();
    }
    this.phase = "idle";
    this.online = false;
    this.settleAnswers(false);
  }
}

// ───────────────────────────── discovery ─────────────────────────────

export interface DiscoveryOptions {
  userId: string;
  onFound: (deviceId: string, ip: string) => void;
  broadcastAddress?: string;
  port?: number;
  bindAddress?: string;
  fastIntervalMs?: number;
  fastCount?: number;
  slowIntervalMs?: number;
  log?: (msg: string, data?: Record<string, unknown>) => void;
}

export function discoveryRequest(userId: string, now = Date.now()): Record<string, unknown> {
  return {
    protocolVer: "2.0.0",
    service: "device",
    method: "devDiscoveryReq",
    seq: String(now + 1).slice(-9),
    srcAddr: `0.${userId}`,
    tst: now,
    payload: { extends: {}, localCtrFlag: 1, timestamp: String(now) },
  };
}

/** Periodic devDiscoveryReq broadcast: a few quick rounds, then a slow keep-alive cadence. */
export class AidotDiscovery {
  private sock: dgram.Socket | null = null;
  private timer: NodeJS.Timeout | null = null;
  private fastLeft: number;
  private closed = false;
  private readonly o: Required<Omit<DiscoveryOptions, "log" | "bindAddress">> & Pick<DiscoveryOptions, "log" | "bindAddress">;

  constructor(opts: DiscoveryOptions) {
    this.o = {
      userId: opts.userId,
      onFound: opts.onFound,
      broadcastAddress: opts.broadcastAddress ?? "255.255.255.255",
      port: opts.port ?? DISCOVERY_PORT,
      bindAddress: opts.bindAddress,
      fastIntervalMs: opts.fastIntervalMs ?? 6_000,
      fastCount: opts.fastCount ?? 5,
      slowIntervalMs: opts.slowIntervalMs ?? 120_000,
      log: opts.log,
    };
    this.fastLeft = this.o.fastCount;
  }

  start(): void {
    if (this.closed || this.sock) return;
    const sock = dgram.createSocket({ type: "udp4", reuseAddr: false });
    this.sock = sock;
    sock.on("error", (e) => this.o.log?.("aidot discovery socket error", { error: e.message }));
    sock.on("message", (msg, rinfo) => {
      try {
        const data = JSON.parse(aesDecrypt(msg, DISCOVERY_KEY).toString("utf8"));
        const devId = data?.payload?.devId;
        if (typeof devId === "string" && devId) this.o.onFound(devId, rinfo.address);
      } catch {
        /* not ours */
      }
    });
    sock.bind(0, this.o.bindAddress, () => {
      if (this.closed) return;
      try {
        sock.setBroadcast(true);
      } catch {}
      this.tick();
    });
  }

  /** Start a fresh burst of quick rounds (after sign-in or a manual refresh). */
  burst(): void {
    if (this.closed) return;
    this.fastLeft = this.o.fastCount;
    if (!this.sock) return this.start();
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.tick();
  }

  private tick(): void {
    if (this.closed || !this.sock) return;
    this.send();
    const wait = this.fastLeft > 0 ? this.o.fastIntervalMs : this.o.slowIntervalMs;
    if (this.fastLeft > 0) this.fastLeft--;
    this.timer = setTimeout(() => this.tick(), wait);
    this.timer.unref();
  }

  private send(): void {
    const s = this.sock;
    if (!s) return;
    const body = aesEncrypt(Buffer.from(JSON.stringify(discoveryRequest(this.o.userId)), "utf8"), DISCOVERY_KEY);
    s.send(body, this.o.port, this.o.broadcastAddress, (e) => {
      if (e) this.o.log?.("aidot discovery send failed", { error: e.message });
    });
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    const s = this.sock;
    this.sock = null;
    if (s) {
      try {
        s.close();
      } catch {}
    }
  }
}
