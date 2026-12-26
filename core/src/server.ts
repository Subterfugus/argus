/**
 * Network layer:
 *   http://127.0.0.1:7717   GET /health, /mcp (Codex tool bridge), WS /ws (desktop UI), WS /audio/in, WS /audio/out
 *   https://0.0.0.0:7718    GET /health, WS /ws (phones; self-signed cert, fingerprint pinned by pairing)
 * The Hub tracks authenticated clients, dispatches RPCs, broadcasts events and proxies phone tools.
 */
import http from "node:http";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { WebSocketServer, WebSocket, type RawData } from "ws";
import type { ChatMessage, ClientMsg, CoreMsg, DeviceInfo, EventMsg, HelloMsg, PairMsg, RpcMethods, ToolSpec, WelcomeMsg } from "@jarvis/protocol";
import { PROTOCOL_VERSION } from "@jarvis/protocol";
import type { AuthStore } from "./auth.ts";
import type { Logger } from "./util/log.ts";
import { errMsg, shortId } from "./util/misc.ts";
import type { AudioOut } from "./voice/types.ts";

export type EvName = EventMsg["ev"];
export type EvData<E extends EvName> = Extract<EventMsg, { ev: E }>["data"];

export interface Client {
  id: string;
  ws: WebSocket;
  device: DeviceInfo;
  /** "local" = desktop UI via local token on loopback; "device" = paired phone */
  auth: "local" | "device";
  remote: boolean;
  tools: ToolSpec[];
  connectedAt: number;
  alive: boolean;
  /** ADDITIVE (1.12): what a phone said it shows (client.view). Unset = an older app: it gets every delta. */
  view?: ClientView;
}

export interface ClientView {
  conversationId: string | null;
  background: boolean;
}

/**
 * Whether [c] gets a chat's message.delta. A phone that said what it shows gets them only for that chat, and none in
 * the background: deltas are most of the traffic, and the phone reloads a chat when it opens it (message.done still
 * goes to everyone, so every reply arrives whole).
 */
export function wantsDelta(c: Pick<Client, "view">, conversationId: string): boolean {
  const v = c.view;
  if (!v) return true;
  return !v.background && v.conversationId === conversationId;
}

/** A reply still streaming: the message as created and its text so far. */
interface LiveReply {
  msg: ChatMessage;
  text: string;
  at: number;
}
const MAX_LIVE_REPLIES = 32;
const LIVE_REPLY_MAX_AGE_MS = 30 * 60_000;

export type RpcHandler = (params: any, client: Client) => unknown | Promise<unknown>;

const MAX_BUFFERED = 8 * 1024 * 1024;
/** Largest inbound /ws frame: chat.send may carry 5 files of 20 MB each, base64-encoded (~134 MB). */
export const MAX_WS_FRAME = 140 * 1024 * 1024;
/** Largest frame before the socket has authenticated (hello with tool specs, pair). Big frames are for
 *  known devices only: an unauthenticated host on the network must not make core buffer 140 MB. */
export const MAX_PREAUTH_FRAME = 1024 * 1024;

/** Change a socket's inbound frame limit (ws reads it per frame; there is no public setter). */
function setMaxPayload(ws: WebSocket, bytes: number): void {
  const r = (ws as unknown as { _receiver?: { _maxPayload?: number } })._receiver;
  if (r && typeof r._maxPayload === "number") r._maxPayload = bytes;
}
const DROPPABLE = new Set<EvName>(["stats", "voice.state"]);

/** Phone tools that act (send, call, run): their outcome is unknown when the phone goes quiet mid-call. Mirrors tools/runner.ts PHONE_MIN_RISK. */
const ACTING_PHONE_TOOLS = new Set(["phone_send_sms", "phone_reply", "phone_call", "phone_shell"]);
/** How long a tool call waits for its phone to reconnect and deliver the result after the connection dropped. */
export const LOST_PHONE_GRACE_MS = 15_000;
/** A result that arrives after that is still recorded (logged) for this long. */
const LATE_RESULT_MS = 2 * 60_000;

/** Whether a phone tool call does something (anything not advertised as safe, like the ToolRunner treats it). */
export function phoneToolActs(name: string, tools: ToolSpec[]): boolean {
  if (ACTING_PHONE_TOOLS.has(name.startsWith("phone_") ? name : `phone_${name}`)) return true;
  return tools.find((t) => t.name === name)?.risk !== "safe";
}

/** The result for an acting phone tool whose outcome is unknown: the model must not just try again. */
export function outcomeUnknown(why: string): string {
  return `${why}. It may already have done this, so don't repeat it without asking the user first.`;
}

interface PendingInvoke {
  resolve: (r: { ok: boolean; result: string }) => void;
  clientId: string;
  deviceId: string;
  name: string;
  acts: boolean;
  deadline: number;
  timer: NodeJS.Timeout;
  /** The phone disconnected; the same device may still deliver the result after it reconnects. */
  lost?: boolean;
}

export class Hub {
  readonly clients = new Map<string, Client>();
  private handlers = new Map<string, RpcHandler>();
  private pendingInvokes = new Map<string, PendingInvoke>();
  /** Acting tool calls given up on after their phone dropped (callId → device), so a late result is still recorded. */
  private lostInvokes = new Map<string, { deviceId: string; name: string; at: number }>();
  onClientsChanged: (c: Client, change: "connected" | "disconnected") => void = () => {};
  /** ADDITIVE (satellite): this PC is relaying to a main PC. Returns a promise for RPCs forwarded there,
   *  or undefined to handle the RPC locally. Only consulted for the local desktop UI. */
  relay: ((method: string, params: any, client: Client) => Promise<unknown> | undefined) | null = null;
  /** A phone came to the front, or turned to another chat (client.view): core gets ready for its next request. */
  onViewShown: ((c: Client, view: ClientView) => void) | null = null;

  constructor(
    private log: Logger,
    private auth: AuthStore,
    private welcome: (c: Client) => Omit<WelcomeMsg, "t" | "protocol">,
    private onPaired: () => void = () => {},
  ) {
    this.rpc("client.view", (params, client) => {
      this.setView(client, params);
      return { ok: true as const };
    });
  }

  rpc<M extends keyof RpcMethods>(method: M, h: (params: RpcMethods[M]["params"], client: Client) => RpcMethods[M]["result"] | Promise<RpcMethods[M]["result"]>): void {
    this.handlers.set(method, h as RpcHandler);
  }

  // Send the first token immediately. Subsequent bursts for a visible phone
  // share a frame, reducing socket writes, JSON parses and UI list copies.
  private phoneStreams = new WeakMap<Client, {
    id: string; next: number; pending?: Extract<EventMsg, { ev: "message.delta" }>; timer?: NodeJS.Timeout;
  }>();

  private flushPhone(c: Client) {
    const stream = this.phoneStreams.get(c);
    if (!stream?.pending) return;
    clearTimeout(stream.timer);
    const msg = stream.pending;
    stream.pending = undefined;
    stream.next = performance.now() + 16;
    this.send(c, msg);
  }

  private queuePhone(c: Client, msg: Extract<EventMsg, { ev: "message.delta" }>): boolean {
    const now = performance.now();
    const stream = this.phoneStreams.get(c);
    if (!stream || stream.id !== msg.data.messageId || now >= stream.next) {
      this.flushPhone(c);
      this.phoneStreams.set(c, { id: msg.data.messageId, next: now + 16 });
      return false;
    }
    if (stream.pending) stream.pending.data.delta += msg.data.delta;
    else {
      stream.pending = { ...msg, data: { ...msg.data } };
      stream.timer = setTimeout(() => this.flushPhone(c), Math.ceil(stream.next - now));
    }
    return true;
  }

  send(c: Client, msg: CoreMsg, encode?: () => string): boolean {
    if (c.device.kind === "android") this.flushPhone(c);
    if (c.ws.readyState !== WebSocket.OPEN) return false;
    if (msg.t === "ev" && DROPPABLE.has(msg.ev) && c.ws.bufferedAmount > MAX_BUFFERED / 8) return false;
    if (c.ws.bufferedAmount > MAX_BUFFERED) {
      this.log.warn("client too slow; dropping connection", { client: c.device.name });
      c.ws.terminate();
      return false;
    }
    try {
      c.ws.send(encode ? encode() : JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  emit<E extends EvName>(ev: E, data: EvData<E>, filter?: (c: Client) => boolean): void {
    const msg = { t: "ev", ev, data } as EventMsg;
    this.trackLive(msg);
    // Encode once, and only if a subscribed client can accept the event.
    let wire: string | undefined;
    const encode = () => wire ??= JSON.stringify(msg);
    const chat = msg.ev === "message.delta" ? msg.data.conversationId : null;
    for (const c of this.clients.values()) {
      if (filter && !filter(c)) continue;
      if (chat !== null && !wantsDelta(c, chat)) continue;
      if (msg.ev === "message.delta" && c.view && c.device.kind === "android" && this.queuePhone(c, msg)) continue;
      this.send(c, msg, encode);
    }
  }

  /** Replies streaming now, so a phone that turns to their chat mid-reply gets the text so far (client.view). */
  private live = new Map<string, LiveReply>();

  private trackLive(msg: EventMsg): void {
    if (msg.ev === "message.created" && msg.data.role === "assistant") {
      const now = Date.now();
      for (const [id, r] of this.live) if (now - r.at > LIVE_REPLY_MAX_AGE_MS) this.live.delete(id);
      while (this.live.size >= MAX_LIVE_REPLIES) this.live.delete(this.live.keys().next().value!);
      this.live.set(msg.data.id, { msg: msg.data, text: msg.data.text ?? "", at: now });
    } else if (msg.ev === "message.delta") {
      const r = this.live.get(msg.data.messageId);
      if (r) r.text += msg.data.delta;
    } else if (msg.ev === "message.done") {
      this.live.delete(msg.data.id);
    } else if (msg.ev === "conversation.deleted") {
      for (const [id, r] of this.live) if (r.msg.conversationId === msg.data.id) this.live.delete(id);
    }
  }

  /** client.view: what a phone shows now. Turning to a chat with a reply streaming sends that reply so far. */
  setView(c: Client, params: unknown): void {
    const p = (params ?? {}) as { conversationId?: unknown; background?: unknown };
    const next: ClientView = {
      conversationId: typeof p.conversationId === "string" && p.conversationId ? p.conversationId.slice(0, 200) : null,
      background: p.background === true,
    };
    const prev = c.view;
    if (prev?.background !== next.background || prev?.conversationId !== next.conversationId) {
      this.flushPhone(c);
      this.phoneStreams.delete(c);
    }
    c.view = next;
    // Shown now and not before (or another chat): the keep-alive probe repeats the same view, which isn't news.
    if (!next.background && (!prev || prev.background || prev.conversationId !== next.conversationId)) {
      try {
        this.onViewShown?.(c, next);
      } catch {}
    }
    // Unset before: it had every delta already. Same chat, still in front: nothing was skipped.
    if (!prev || next.background || !next.conversationId) return;
    if (!prev.background && prev.conversationId === next.conversationId) return;
    for (const r of this.live.values()) {
      if (r.msg.conversationId !== next.conversationId) continue;
      // Without toolCalls/attachments: the phone keeps the ones it has (they came by tool.update).
      const { toolCalls: _t, attachments: _a, ...rest } = r.msg;
      this.emitTo(c, "message.updated", { ...rest, text: r.text });
    }
  }

  emitTo<E extends EvName>(c: Client, ev: E, data: EvData<E>): void {
    this.send(c, { t: "ev", ev, data } as EventMsg);
  }

  hasDesktopClient(): boolean {
    for (const c of this.clients.values()) if (c.auth === "local") return true;
    return false;
  }

  deviceOnline(id: string): boolean {
    for (const c of this.clients.values()) if (c.auth === "device" && c.device.id === id) return true;
    return false;
  }

  phoneToolSources() {
    return [...this.clients.values()].filter((c) => c.auth === "device" && c.tools.length).map((c) => ({ deviceId: c.device.id, deviceName: c.device.name, kind: c.device.kind, tools: c.tools, connectedAt: c.connectedAt }));
  }

  /** Ask a connected phone to execute one of its advertised tools. */
  invokeTool(deviceId: string, name: string, args: Record<string, unknown>, signal: AbortSignal, timeoutMs: number): Promise<{ ok: boolean; result: string }> {
    const client = [...this.clients.values()].reverse().find((c) => c.auth === "device" && c.device.id === deviceId);
    if (!client) return Promise.resolve({ ok: false, result: "The phone is not connected right now." });
    const callId = shortId("inv_");
    const acts = phoneToolActs(name, client.tools);
    return new Promise((resolve) => {
      const done = (r: { ok: boolean; result: string }) => {
        const p = this.pendingInvokes.get(callId);
        if (!p) return;
        clearTimeout(p.timer);
        this.pendingInvokes.delete(callId);
        if (p.acts && !r.ok && r.result.includes("may already have done this")) this.rememberLost(callId, p);
        resolve(r);
      };
      const timer = setTimeout(() => done({ ok: false, result: acts ? outcomeUnknown("The phone didn't answer in time") : "The phone didn't respond in time." }), timeoutMs);
      this.pendingInvokes.set(callId, { resolve: done, clientId: client.id, deviceId, name, acts, deadline: Date.now() + timeoutMs, timer });
      signal.addEventListener("abort", () => done({ ok: false, result: "Cancelled." }), { once: true });
      if (!this.send(client, { t: "tool.invoke", callId, name, args })) done({ ok: false, result: "Couldn't reach the phone." });
    });
  }

  /** Every upgraded /ws socket, authenticated or still in its handshake, so they can all be closed. */
  private sockets = new Map<WebSocket, { remote: boolean }>();
  /** Remote (phone) admission switch; checked again at authentication time. */
  remoteEnabled: () => boolean = () => true;

  /** Attach to a WebSocketServer (noServer). `remote` = TLS phone listener. */
  accept(ws: WebSocket, remote: boolean, ip: string): void {
    if (remote) {
      let pending = 0;
      for (const [s, m] of this.sockets) if (m.remote && ![...this.clients.values()].some((c) => c.ws === s)) pending++;
      if (pending >= 16 || !this.remoteEnabled()) {
        ws.terminate();
        return;
      }
    }
    this.sockets.set(ws, { remote });
    setMaxPayload(ws, MAX_PREAUTH_FRAME);
    let client: Client | null = null;
    const helloTimer = setTimeout(() => ws.close(4408, "hello timeout"), 10_000);
    ws.on("message", (raw: RawData, isBinary: boolean) => {
      if (isBinary || ws.readyState !== WebSocket.OPEN) return;
      let msg: ClientMsg;
      try {
        msg = JSON.parse(raw.toString());
      } catch {
        if (!client) ws.close(4400, "bad frame");
        return;
      }
      // Every frame must be an object with a known discriminator; anything else before auth closes the socket.
      if (!msg || typeof msg !== "object" || typeof (msg as { t?: unknown }).t !== "string") {
        if (!client) ws.close(4400, "bad frame");
        return;
      }
      if (client) client.alive = true;
      try {
        if (!client) {
          clearTimeout(helloTimer);
          if (remote && !this.remoteEnabled()) return ws.close(4403, "remote access is off");
          if (msg.t === "pair") return this.handlePair(ws, msg, ip);
          if (msg.t !== "hello") return ws.close(4401, "hello required");
          client = this.handleHello(ws, msg, remote);
          if (client) setMaxPayload(ws, MAX_WS_FRAME);
          return;
        }
        if (msg.t === "rpc") void this.dispatch(client, String(msg.id ?? ""), String(msg.method ?? ""), msg.params);
        else if (msg.t === "tool.result") this.onToolResult(client, String(msg.callId), !!msg.ok, String(msg.result ?? ""));
      } catch (e) {
        this.log.warn("bad client frame", { err: errMsg(e) });
        if (!client) ws.close(4400, "bad frame");
      }
    });
    ws.on("pong", () => {
      if (client) client.alive = true;
    });
    ws.on("error", () => {});
    ws.on("close", () => {
      this.sockets.delete(ws);
      clearTimeout(helloTimer);
      if (client && this.clients.get(client.id) === client) {
        this.clients.delete(client.id);
        for (const p of [...this.pendingInvokes.values()]) if (p.clientId === client.id) this.phoneLost(p);
        this.log.info("client disconnected", { device: client.device.name, auth: client.auth });
        this.onClientsChanged(client, "disconnected");
      }
    });
  }

  /**
   * A tool result from a client. Normally only the connection that was asked may answer. After an acting tool's
   * phone dropped, the same device may answer from its new connection while the call still waits; a result
   * arriving after the call gave up is logged (the user asked for it, so what happened shouldn't vanish).
   */
  private onToolResult(client: Client, callId: string, ok: boolean, result: string): void {
    const p = this.pendingInvokes.get(callId);
    if (p && (p.clientId === client.id || (p.lost && client.auth === "device" && p.deviceId === client.device.id))) {
      if (p.lost) this.log.info("phone tool result after reconnecting", { tool: p.name, ok });
      p.resolve({ ok, result });
      return;
    }
    const late = this.lostInvokes.get(callId);
    if (late && client.auth === "device" && late.deviceId === client.device.id) {
      this.lostInvokes.delete(callId);
      this.log.warn("phone finished a tool after Argus stopped waiting for it", { tool: late.name, ok, result: result.slice(0, 200) });
    }
  }

  /** The phone running `p` disconnected. A read-only tool fails now; an acting one waits briefly for the phone to come back. */
  private phoneLost(p: PendingInvoke): void {
    if (!p.acts) return p.resolve({ ok: false, result: "The phone disconnected." });
    if (p.lost) return;
    p.lost = true;
    clearTimeout(p.timer);
    const wait = Math.max(0, Math.min(LOST_PHONE_GRACE_MS, p.deadline - Date.now()));
    p.timer = setTimeout(() => p.resolve({ ok: false, result: outcomeUnknown("The phone lost its connection") }), wait);
  }

  private rememberLost(callId: string, p: PendingInvoke): void {
    const now = Date.now();
    for (const [k, v] of this.lostInvokes) if (now - v.at > LATE_RESULT_MS) this.lostInvokes.delete(k);
    this.lostInvokes.set(callId, { deviceId: p.deviceId, name: p.name, at: now });
  }

  private handlePair(ws: WebSocket, msg: PairMsg, ip: string): void {
    try {
      const { token } = this.auth.pair(String(msg.code ?? ""), msg.device, ip);
      // Re-pairing replaces the device's token: sessions authenticated with the old one must end now.
      if (msg.device?.id) this.disconnectDevice(String(msg.device.id));
      const w = this.welcome({} as Client);
      ws.send(JSON.stringify({ t: "paired", token, desktopName: w.desktopName } satisfies CoreMsg));
      this.log.info("device paired", { device: msg.device?.name, ip });
      this.onPaired();
      setTimeout(() => ws.close(1000, "paired"), 200);
    } catch (e) {
      this.log.warn("pairing rejected", { ip, err: errMsg(e) });
      ws.close(4403, errMsg(e).slice(0, 100));
    }
  }

  private handleHello(ws: WebSocket, msg: HelloMsg, remote: boolean): Client | null {
    if (typeof msg.protocol !== "number" || msg.protocol < 1) {
      ws.close(4400, "unsupported protocol");
      return null;
    }
    const a = this.auth.verify(msg.token, { allowLocal: !remote });
    if (!a) {
      ws.close(4401, "unauthorized");
      return null;
    }
    const device: DeviceInfo = {
      id: a.kind === "device" ? a.deviceId : String(msg.device?.id ?? "desktop"),
      name: String(msg.device?.name ?? (a.kind === "local" ? "Desktop" : "Phone")).slice(0, 80),
      // What it was paired as, never what it claims now: a paired PC can't become a phone (Settings.trustPhone), and
      // a phone's token can't become a PC (Settings.trustPcs lets a paired PC change this PC's settings).
      kind: a.kind === "device" ? (this.auth.pairedKind(a.deviceId) === "pc" ? "pc" : "android") : msg.device?.kind === "android" ? "android" : "desktop",
      appVersion: String(msg.device?.appVersion ?? ""),
    };
    const tools = Array.isArray(msg.tools) && a.kind === "device" ? msg.tools.filter((t) => t && typeof t.name === "string").slice(0, 64) : [];
    const client: Client = { id: shortId("c_"), ws, device, auth: a.kind, remote, tools, connectedAt: Date.now(), alive: true };
    this.clients.set(client.id, client);
    if (a.kind === "device") this.auth.touchDevice(device.id, device);
    const w = this.welcome(client);
    this.send(client, { t: "welcome", protocol: PROTOCOL_VERSION, ...w });
    this.log.info("client connected", { device: device.name, auth: a.kind, remote, tools: tools.length });
    this.onClientsChanged(client, "connected");
    return client;
  }

  private async dispatch(c: Client, id: string, method: string, params: unknown): Promise<void> {
    const relayed = c.auth === "local" && this.relay ? this.relay(method, params ?? {}, c) : undefined;
    if (relayed) {
      try {
        this.send(c, { t: "rpc.result", id, ok: true, result: await relayed });
      } catch (e) {
        this.send(c, { t: "rpc.result", id, ok: false, error: errMsg(e) });
      }
      return;
    }
    const h = this.handlers.get(method);
    if (!h) {
      this.send(c, { t: "rpc.result", id, ok: false, error: `Unknown method: ${method}` });
      return;
    }
    try {
      const result = await h(params ?? {}, c);
      this.send(c, { t: "rpc.result", id, ok: true, result });
    } catch (e) {
      this.log.warn("rpc failed", { method, err: errMsg(e) });
      this.send(c, { t: "rpc.result", id, ok: false, error: errMsg(e) });
    }
  }

  /** Ping clients; drop the ones that didn't answer the previous ping. */
  private beats = 0;

  heartbeat(): void {
    this.beats++;
    for (const c of this.clients.values()) {
      // A phone in the background is pinged every other beat (60 s with the 30 s beat), so its radio wakes half as
      // often; it is still dropped after a missed ping. Any frame from it counts as an answer too.
      if (c.view?.background && this.beats % 2 === 1) continue;
      if (!c.alive) {
        c.ws.terminate();
        continue;
      }
      c.alive = false;
      try {
        c.ws.ping();
      } catch {}
    }
  }

  disconnectDevice(deviceId: string): void {
    for (const c of this.clients.values()) if (c.auth === "device" && c.device.id === deviceId) c.ws.close(4401, "revoked");
  }

  /** Close every remote socket, including ones still in their handshake (remote access switched off). */
  closeRemote(): void {
    for (const [ws, m] of this.sockets) {
      if (!m.remote) continue;
      // 4403 tells a phone why (it says "Remote access is off on <PC>" instead of "not reachable"). Frames that
      // arrive while closing are dropped (accept), and whatever hasn't closed in a second is cut off.
      try {
        ws.close(4403, "remote access is off");
      } catch {}
      setTimeout(() => ws.terminate(), 1_000).unref();
    }
  }

  closeAll(): void {
    for (const ws of this.sockets.keys()) {
      try {
        ws.close(1001, "shutting down");
      } catch {}
    }
    // Peers that don't complete the close handshake promptly are cut off.
    const t = setTimeout(() => {
      for (const ws of this.sockets.keys()) ws.terminate();
    }, 1000);
    t.unref?.();
  }
}

// ───────────────────────────── Audio sockets ─────────────────────────────

// Local PCM can arrive in bursts, but a backlog this large is over ten seconds of 24 kHz speech.
// Discard a stalled connection instead of letting an interrupt sit behind its entire queue.
const AUDIO_BACKLOG_BYTES = 512 * 1024;
const AUDIO_PING_MS = 5000;

export class AudioBridge {
  private outs = new Set<WebSocket>();
  private input: WebSocket | null = null;
  // Binary frames carry no id or sample rate. Only the peers that received this begin may
  // receive its PCM, end or acknowledge it. A replacement joins at the next begin.
  private playback: { id: string; listeners: Set<WebSocket>; ended: boolean } | null = null;
  private playedCbs = new Set<(id: string) => void>();
  onMic: (pcm: Int16Array) => void = () => {};
  onControl: (msg: { t: string; [k: string]: unknown }) => void = () => {};
  onDisconnect: (direction: "in" | "out") => void = () => {};
  private firePlayed(id: string) {
    for (const cb of this.playedCbs) cb(id);
  }

  constructor(private log: Logger) {}

  /** Heartbeats also detect half-open sockets (sleep, a stalled desktop). Tauri reconnects on close. */
  private watch(ws: WebSocket) {
    setMaxPayload(ws, 64 * 1024); // inbound: mic frames (~640 B), controls and played reports
    ws.on("error", () => {});
    let alive = true;
    ws.on("pong", () => { alive = true; });
    const timer = setInterval(() => {
      if (ws.readyState !== WebSocket.OPEN) return;
      if (!alive) return ws.terminate();
      alive = false;
      try {
        ws.ping();
      } catch {
        ws.terminate();
      }
    }, AUDIO_PING_MS);
    timer.unref?.();
    ws.on("close", () => clearInterval(timer));
  }

  connected(): boolean {
    for (const o of this.outs) if (o.readyState === WebSocket.OPEN) return true;
    return false;
  }
  private send(ws: WebSocket, frame: string | Buffer) {
    if (ws.readyState !== WebSocket.OPEN) return;
    if (ws.bufferedAmount > AUDIO_BACKLOG_BYTES) {
      this.log.warn("audio out stalled; dropping connection");
      return ws.terminate();
    }
    try {
      ws.send(frame);
    } catch {
      ws.terminate();
    }
  }
  private sendText(o: object) {
    const s = JSON.stringify(o);
    for (const ws of this.outs) this.send(ws, s);
  }
  begin(id: string, sampleRate: number) {
    const listeners = new Set([...this.outs].filter((ws) => ws.readyState === WebSocket.OPEN));
    this.playback = { id, listeners, ended: false };
    this.sendText({ t: "begin", id, sampleRate });
  }
  write(id: string, pcm: Buffer) {
    const p = this.playback;
    if (!p || p.ended || p.id !== id) return;
    for (const ws of p.listeners) this.send(ws, pcm);
  }
  /** End means all PCM was sent. The speakers can still have seconds queued until played. */
  duck(id: string, on: boolean) {
    const p = this.playback;
    if (!p || p.id !== id) return;
    const frame = JSON.stringify({ t: "duck", id, on });
    for (const ws of p.listeners) this.send(ws, frame);
  }
  end(id: string) {
    const p = this.playback;
    if (!p || p.ended || p.id !== id) return;
    if (!p.listeners.size) {
      this.playback = null; // no played report to wait for
      return;
    }
    p.ended = true;
    const s = JSON.stringify({ t: "end", id });
    for (const ws of p.listeners) this.send(ws, s);
  }
  stop() {
    this.playback = null;
    this.sendText({ t: "stop" });
  }
  onPlayedCb(cb: (id: string) => void): () => void {
    this.playedCbs.add(cb);
    return () => {
      this.playedCbs.delete(cb);
    };
  }
  overlay(reason: "wake" | "ptt" | "notify" | "reply") {
    this.sendText({ t: "overlay", reason });
  }
  /** Toasts given while the desktop app's audio wasn't connected (as core starts), sent when it connects. */
  private toastsWaiting: { title: string; body: string; at: number }[] = [];
  toast(title: string, body: string) {
    if (!this.connected()) {
      const now = Date.now();
      this.toastsWaiting = this.toastsWaiting.filter((x) => now - x.at < 10 * 60_000).slice(-4);
      this.toastsWaiting.push({ title, body, at: now });
      return;
    }
    this.sendText({ t: "toast", title, body });
  }

  acceptIn(ws: WebSocket): void {
    this.watch(ws);
    // There is one microphone timeline. A quick reconnect may beat the old close event.
    const previous = this.input;
    this.input = ws;
    if (previous) {
      previous.terminate();
      this.onDisconnect("in");
    }
    this.log.info("audio in connected");
    ws.on("message", (raw: RawData, isBinary: boolean) => {
      if (this.input !== ws || ws.readyState !== WebSocket.OPEN) return;
      if (isBinary) {
        const b = raw as Buffer;
        const n = b.byteLength >> 1;
        if (!n || b.byteLength % 2) return;
        // Copy into an aligned Int16Array (Buffer slices may be unaligned).
        const pcm = new Int16Array(n);
        Buffer.from(pcm.buffer).set(b.subarray(0, n * 2));
        this.onMic(pcm);
        return;
      }
      try {
        this.onControl(JSON.parse(raw.toString()));
      } catch {}
    });
    ws.on("close", () => {
      if (this.input !== ws) return;
      this.input = null;
      this.onDisconnect("in");
      this.log.info("audio in disconnected");
    });
  }

  acceptOut(ws: WebSocket): void {
    this.watch(ws);
    // Synthesis started with no speakers. Never wait for played from a peer that missed begin.
    if (this.playback?.listeners.size === 0) {
      this.playback = null;
      this.onDisconnect("out");
    }
    this.outs.add(ws);
    this.log.info("audio out connected");
    const now = Date.now();
    for (const x of this.toastsWaiting.splice(0)) if (now - x.at < 10 * 60_000) this.send(ws, JSON.stringify({ t: "toast", title: x.title, body: x.body }));
    ws.on("message", (raw: RawData, isBinary: boolean) => {
      const p = this.playback;
      if (isBinary || !p?.ended || !p.listeners.has(ws) || ws.readyState !== WebSocket.OPEN) return;
      try {
        const m = JSON.parse(raw.toString());
        if (m.t === "played" && m.id === p.id) {
          this.playback = null;
          this.firePlayed(m.id);
        }
      } catch {}
    });
    ws.on("close", () => {
      this.outs.delete(ws);
      const p = this.playback;
      if (p ? p.listeners.delete(ws) && !p.listeners.size : !this.outs.size) {
        this.playback = null;
        this.onDisconnect("out");
      }
      this.log.info("audio out disconnected");
    });
  }

  closeAll(): void {
    const sockets = [...this.outs];
    if (this.input) sockets.push(this.input);
    for (const ws of sockets) {
      try {
        ws.close(1001);
      } catch {}
    }
    const t = setTimeout(() => {
      for (const ws of sockets) if (ws.readyState !== WebSocket.CLOSED) ws.terminate();
    }, 1000);
    t.unref?.();
  }
}

// AudioOut interface wants onPlayed(cb) → unsubscribe; expose it under that name.
export function audioOutOf(b: AudioBridge): AudioOut {
  return {
    connected: () => b.connected(),
    begin: (id, sr) => b.begin(id, sr),
    write: (id, pcm) => b.write(id, pcm),
    duck: (id, on) => b.duck(id, on),
    end: (id) => b.end(id),
    stop: () => b.stop(),
    onPlayed: (cb) => b.onPlayedCb(cb),
  };
}

// ───────────────────────────── Listeners ─────────────────────────────

export interface ServerDeps {
  log: Logger;
  hub: Hub;
  audio: AudioBridge;
  /** ADDITIVE (1.4): the desktop app's call audio bridge (/audio/call). */
  callAudio?: (ws: WebSocket) => void;
  localToken: string;
  version: string;
  mcp: (req: http.IncomingMessage, res: http.ServerResponse) => Promise<void>;
  /** POST /shutdown (local token) → graceful stop. */
  onShutdown?: () => void;
  /** Remote listener: GET /update/<ticket> (an app update for a paired device). True = handled. */
  onUpdateRequest?: (pathname: string, req: http.IncomingMessage, res: http.ServerResponse) => boolean;
}

/** Parse a request target without ever throwing (a malformed target from the network must not crash core). */
function parseTarget(req: http.IncomingMessage, base: string): URL | null {
  try {
    return new URL(req.url ?? "/", base);
  } catch {
    return null;
  }
}

function tokenFromUrl(url: URL, req: http.IncomingMessage): string {
  return url.searchParams.get("token") ?? (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
}

function safeEq(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

export async function startLocalServer(d: ServerDeps, port: number, opts: { tryNext?: number } = {}): Promise<http.Server> {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_FRAME, perMessageDeflate: false });
  const server = http.createServer((req, res) => {
    const url = parseTarget(req, "http://127.0.0.1");
    if (!url) {
      res.writeHead(400).end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, version: d.version }));
      return;
    }
    if (url.pathname === "/mcp") {
      void d.mcp(req, res);
      return;
    }
    if (req.method === "POST" && url.pathname === "/shutdown" && d.onShutdown) {
      if (!safeEq(tokenFromUrl(url, req), d.localToken)) {
        res.writeHead(401).end();
        return;
      }
      res.writeHead(202, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true }));
      d.onShutdown();
      return;
    }
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket, head) => {
    const url = parseTarget(req, "http://127.0.0.1");
    if (!url) {
      socket.destroy();
      return;
    }
    // Reject browser pages from other origins (DNS rebinding / drive-by). Tauri webviews use tauri:// or http://tauri.localhost.
    const origin = req.headers.origin;
    if (origin && !/^(tauri:|https?:\/\/(tauri\.localhost|localhost|127\.0\.0\.1)(:\d+)?$)/i.test(origin)) {
      socket.destroy();
      return;
    }
    const route = url.pathname;
    if (route === "/audio/in" || route === "/audio/out" || route === "/audio/call") {
      if (!safeEq(tokenFromUrl(url, req), d.localToken)) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }
    } else if (route !== "/ws") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => {
      if (route === "/ws") d.hub.accept(ws, false, req.socket.remoteAddress ?? "");
      else if (route === "/audio/in") d.audio.acceptIn(ws);
      else if (route === "/audio/call") {
        if (d.callAudio) d.callAudio(ws);
        else ws.close(1011);
      } else d.audio.acceptOut(ws);
    });
  });
  const tryN = opts.tryNext ?? 0;
  for (let i = 0; ; i++) {
    const p = port + (i === 0 ? 0 : i + 1); // skip 7718 (remote)
    try {
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(p, "127.0.0.1", () => {
          server.off("error", reject);
          resolve();
        });
      });
      return server;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EADDRINUSE" || i >= tryN) throw e;
      d.log.warn("local port busy, trying next", { port: p });
    }
  }
}

export async function startRemoteServer(d: ServerDeps, tls: { key: string; cert: string }, port: number): Promise<https.Server> {
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_FRAME, perMessageDeflate: false });
  const server = https.createServer({ key: tls.key, cert: tls.cert, minVersion: "TLSv1.2" }, (req, res) => {
    const url = parseTarget(req, "https://x");
    if (!url) {
      res.writeHead(400).end();
      return;
    }
    if (req.method === "GET" && url.pathname === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ ok: true, version: d.version }));
      return;
    }
    if (url.pathname.startsWith("/update/") && d.onUpdateRequest?.(url.pathname, req, res)) return;
    res.writeHead(404).end();
  });
  server.on("tlsClientError", () => {});
  server.on("upgrade", (req, socket, head) => {
    const url = parseTarget(req, "https://x");
    if (!url) {
      socket.destroy();
      return;
    }
    if (url.pathname !== "/ws") {
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, (ws) => d.hub.accept(ws, true, req.socket.remoteAddress ?? ""));
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "0.0.0.0", () => {
      server.off("error", reject);
      resolve();
    });
  });
  return server;
}

export const boundPort = (s: http.Server | https.Server) => (s.address() as AddressInfo).port;
