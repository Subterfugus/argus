/**
 * Reconnecting WebSocket client for core's local /ws endpoint.
 * Types come from the shared protocol package; nothing here redefines the contract.
 */
import {
  PROTOCOL_VERSION,
  PORTS,
  type ClientMsg,
  type CoreMsg,
  type EventMsg,
  type RpcMethods,
  type WelcomeMsg,
} from "@jarvis/protocol";
import { DEV_PORT, isTauri, native, type WindowKind } from "./native";

export type ConnState = "connecting" | "connected" | "disconnected" | "unauthorized";

type Pending = {
  resolve: (v: unknown) => void;
  reject: (e: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class RpcError extends Error {
  constructor(
    public readonly method: string,
    message: string,
  ) {
    super(message);
    this.name = "RpcError";
  }
}

/** The agent wall and the built-in browser connect with their own small clients (src/agentwall, src/browser). */
export type ClientKind = WindowKind | "agentwall" | "browser";

function deviceId(kind: ClientKind): string {
  let base: string | null = null;
  try {
    base = localStorage.getItem("jarvis.deviceId");
    if (!base) {
      base = `desktop-${crypto.randomUUID()}`;
      localStorage.setItem("jarvis.deviceId", base);
    }
  } catch {
    base = "desktop-ephemeral";
  }
  return `${base}-${kind}`;
}

export interface ClientHandlers {
  onState: (s: ConnState, detail?: string) => void;
  onWelcome: (w: WelcomeMsg) => void;
  onEvent: (e: EventMsg) => void;
}

export class CoreClient {
  private ws: WebSocket | null = null;
  private pending = new Map<string, Pending>();
  private seq = 0;
  private attempt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  /** Bumped for every connection attempt / stop; async work and socket callbacks from an older
   *  generation are ignored, so a slow token read or a dying socket can never clobber a newer one. */
  private gen = 0;
  private opening = false;
  // The browser preview starts on its ?port= (a mock core), never touching the real core's port first.
  private port: number = isTauri ? PORTS.local : DEV_PORT;
  state: ConnState = "disconnected";

  constructor(
    private readonly kind: ClientKind,
    private readonly handlers: ClientHandlers,
  ) {}

  // Coalesce only adjacent pieces of the same reply. Flush before every other
  // message, including RPC snapshots. The timer also runs in hidden webviews.
  private delta?: Extract<EventMsg, { ev: "message.delta" }>;
  private frame?: number;
  private deadline?: ReturnType<typeof setTimeout>;
  private flush = () => {
    if (!this.delta) return;
    const event = this.delta;
    this.delta = undefined;
    if (this.frame !== undefined) cancelAnimationFrame(this.frame);
    clearTimeout(this.deadline);
    this.handlers.onEvent(event);
  };

  private enqueue(event: Extract<EventMsg, { ev: "message.delta" }>) {
    if (this.delta && this.delta.data.messageId === event.data.messageId && this.delta.data.conversationId === event.data.conversationId) {
      this.delta.data.delta += event.data.delta;
      return;
    }
    this.flush();
    this.delta = event;
    if (typeof requestAnimationFrame === "function") this.frame = requestAnimationFrame(this.flush);
    this.deadline = setTimeout(this.flush, 24);
  }

  /** Start (or restart) connecting. Safe to call repeatedly. */
  start(port?: number) {
    this.stopped = false;
    if (port && port !== this.port) {
      this.port = port;
      this.drop();
      this.opening = false;
    }
    if (this.opening) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;
    this.clearRetry();
    void this.open();
  }

  /** Reconnect now (e.g. core became ready), skipping the backoff wait. */
  kick(port?: number) {
    this.attempt = 0;
    this.start(port);
  }

  stop() {
    this.stopped = true;
    this.clearRetry();
    this.opening = false;
    this.drop();
  }

  /** Detach and close the current socket; its callbacks become no-ops. */
  private drop() {
    this.flush();
    this.gen++;
    const ws = this.ws;
    this.ws = null;
    this.rejectPending("Lost the connection to Argus");
    ws?.close();
  }

  private rejectPending(why: string) {
    for (const [, p] of this.pending) {
      clearTimeout(p.timer);
      p.reject(new Error(why));
    }
    this.pending.clear();
  }

  private clearRetry() {
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = null;
  }

  private setState(s: ConnState, detail?: string) {
    this.state = s;
    this.handlers.onState(s, detail);
  }

  private async open() {
    if (this.opening || this.stopped) return;
    this.opening = true;
    const gen = ++this.gen;
    this.setState("connecting");
    let token: string;
    try {
      token = await native.localToken();
    } catch (e) {
      if (gen !== this.gen) return;
      this.opening = false;
      this.setState("disconnected", "Waiting for Argus to start");
      this.scheduleRetry();
      return;
    }
    if (this.stopped || gen !== this.gen) return;

    let ws: WebSocket;
    try {
      ws = new WebSocket(`ws://127.0.0.1:${this.port}/ws`);
    } catch {
      this.opening = false;
      this.scheduleRetry();
      return;
    }
    this.ws = ws;
    this.opening = false;
    const live = () => this.ws === ws && gen === this.gen;
    let welcomed = false;

    ws.onopen = () => {
      if (!live()) return;
      const hello: ClientMsg = {
        t: "hello",
        protocol: PROTOCOL_VERSION,
        token,
        device: {
          id: deviceId(this.kind),
          name: this.kind === "overlay" ? "Desktop overlay" : this.kind === "agentwall" ? "Desktop agent wall" : "Desktop dashboard",
          kind: "desktop",
          appVersion: __APP_VERSION__,
        },
      };
      ws.send(JSON.stringify(hello));
    };

    ws.onmessage = (ev) => {
      if (!live() || typeof ev.data !== "string") return;
      let msg: CoreMsg;
      try {
        msg = JSON.parse(ev.data) as CoreMsg;
      } catch {
        return;
      }
      if (msg.t === "ev" && msg.ev === "message.delta") return this.enqueue(msg);
      this.flush();
      switch (msg.t) {
        case "welcome":
          welcomed = true;
          this.attempt = 0;
          this.setState("connected");
          this.handlers.onWelcome(msg);
          break;
        case "rpc.result": {
          const p = this.pending.get(msg.id);
          if (!p) break;
          this.pending.delete(msg.id);
          clearTimeout(p.timer);
          if (msg.ok) p.resolve(msg.result);
          else p.reject(new RpcError(msg.id, msg.error ?? "Request failed"));
          break;
        }
        case "ev":
          this.handlers.onEvent(msg);
          break;
        default:
          break;
      }
    };

    ws.onclose = (ev) => {
      if (!live()) return; // a replaced/stopped socket: the newer connection owns state and pending
      this.flush();
      this.ws = null;
      this.rejectPending("Lost the connection to Argus");
      if (ev.code === 4401) {
        this.setState("unauthorized", "Core rejected the local access token");
      } else {
        this.setState("disconnected", welcomed ? "Lost the connection to Argus" : undefined);
      }
      if (!this.stopped) this.scheduleRetry(ev.code === 4401);
    };
    ws.onerror = () => {
      /* onclose follows */
    };
  }

  private scheduleRetry(slow = false) {
    if (this.stopped) return;
    this.clearRetry();
    const base = slow ? 4000 : 400;
    const delay = Math.min(base * 2 ** Math.min(this.attempt, 4), slow ? 15000 : 5000);
    this.attempt++;
    this.retryTimer = setTimeout(() => void this.open(), delay + Math.random() * 150);
  }

  rpc<M extends keyof RpcMethods>(
    method: M,
    params: RpcMethods[M]["params"],
    timeoutMs = 20000,
  ): Promise<RpcMethods[M]["result"]> {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN || this.state !== "connected") {
      return Promise.reject(new RpcError(method, "Argus isn't connected yet"));
    }
    const id = `${this.kind[0]}${++this.seq}`;
    const msg: ClientMsg = { t: "rpc", id, method, params } as ClientMsg;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new RpcError(method, "Argus took too long to answer"));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: resolve as (v: unknown) => void,
        reject,
        timer,
      });
      ws.send(JSON.stringify(msg));
    });
  }
}
