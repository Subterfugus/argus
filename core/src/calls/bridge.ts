/**
 * Core side of ws://127.0.0.1:7717/audio/call (see the protocol's AUDIO SOCKETS notes): the desktop app
 * captures what Phone Link plays (the other person) and plays Argus's speech into VB-CABLE. One call at a
 * time; the socket stays connected and idle between calls.
 */
import { WebSocket, type RawData } from "ws";
import type { Logger } from "../util/log.ts";
import type { CallAudio } from "./session.ts";
import type { CallRouting } from "./winaudio.ts";

export class CallBridgeSocket {
  private ws: WebSocket | null = null;
  private active: BridgeCall | null = null;

  constructor(private log: Logger) {}

  connected(): boolean {
    return !!this.ws && this.ws.readyState === WebSocket.OPEN;
  }

  accept(ws: WebSocket): void {
    if (this.ws && this.ws !== ws) {
      try {
        this.ws.close(1000);
      } catch {}
    }
    this.ws = ws;
    this.log.info("call audio bridge connected");
    ws.on("message", (raw: RawData, isBinary: boolean) => {
      const call = this.active;
      if (!call) return;
      if (isBinary) {
        const b = raw as Buffer;
        const n = b.byteLength >> 1;
        if (!n) return;
        const pcm = new Int16Array(n);
        Buffer.from(pcm.buffer).set(b.subarray(0, n * 2));
        call.onFar(pcm);
        return;
      }
      let m: { t?: string; message?: string };
      try {
        m = JSON.parse(raw.toString());
      } catch {
        return;
      }
      call.onControl(m);
    });
    ws.on("error", () => {});
    ws.on("close", () => {
      if (this.ws !== ws) return;
      this.ws = null;
      this.log.info("call audio bridge disconnected");
      this.active?.lost("The desktop app's call audio connection closed.");
    });
  }

  /** A CallAudio for one call. Only one can be open. */
  open(callId: string, routing: () => Promise<CallRouting>, onClosed: () => Promise<void>): CallAudio {
    const call = new BridgeCall(this, callId, routing, onClosed, this.log);
    return call;
  }

  /** @internal */
  claim(call: BridgeCall): void {
    if (this.active && this.active !== call) throw new Error("Another call is already using the call audio.");
    this.active = call;
  }

  /** @internal */
  release(call: BridgeCall): void {
    if (this.active === call) this.active = null;
  }

  /** @internal */
  send(data: string | Buffer): boolean {
    const ws = this.ws;
    if (!ws || ws.readyState !== WebSocket.OPEN) return false;
    ws.send(data, { binary: typeof data !== "string" });
    return true;
  }

  close(): void {
    try {
      this.ws?.close(1001);
    } catch {}
  }
}

class BridgeCall implements CallAudio {
  onFar: (pcm: Int16Array) => void = () => {};
  onLost: (why: string) => void = () => {};
  private rate = 0;
  private started: { resolve: () => void; reject: (e: Error) => void } | null = null;
  private stopped: (() => void) | null = null;
  private opened = false;
  private closed = false;

  constructor(
    private sock: CallBridgeSocket,
    private callId: string,
    private routing: () => Promise<CallRouting>,
    private onClosed: () => Promise<void>,
    private log: Logger,
  ) {}

  async open(): Promise<void> {
    if (!this.sock.connected()) throw new Error("The Argus desktop app isn't running its audio, so it can't carry a call. Open Argus on the PC and try again.");
    this.sock.claim(this);
    let r: CallRouting;
    try {
      r = await this.routing();
    } catch (e) {
      this.sock.release(this);
      await this.onClosed().catch(() => {});
      throw e;
    }
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.started = null;
        reject(new Error("The desktop app didn't start the call audio in time."));
      }, 10_000);
      this.started = {
        resolve: () => {
          clearTimeout(timer);
          resolve();
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      };
      if (!this.sock.send(JSON.stringify({ t: "start", callId: this.callId, ...(r.loopback ? { loopback: r.loopback } : {}), uplink: r.uplink }))) {
        clearTimeout(timer);
        reject(new Error("The desktop app's call audio connection isn't open."));
      }
    }).catch(async (e) => {
      this.sock.release(this);
      await this.onClosed().catch(() => {});
      throw e;
    });
    this.opened = true;
  }

  onControl(m: { t?: string; message?: string }): void {
    if (m.t === "started") this.started?.resolve();
    else if (m.t === "error") {
      const msg = m.message || "The desktop app couldn't open the call audio devices.";
      if (this.started) this.started.reject(new Error(msg));
      else this.lost(msg);
    } else if (m.t === "stopped") this.stopped?.();
    this.started = m.t === "started" || m.t === "error" ? null : this.started;
  }

  lost(why: string): void {
    if (this.closed) return;
    if (this.started) {
      this.started.reject(new Error(why));
      this.started = null;
      return;
    }
    if (this.opened) this.onLost(why);
  }

  play(pcm: Int16Array, sampleRate: number): void {
    if (!this.opened || this.closed) return;
    if (sampleRate !== this.rate) {
      this.rate = sampleRate;
      this.sock.send(JSON.stringify({ t: "begin", sampleRate }));
    }
    // ≤ ~100 ms per frame, like /audio/out.
    const step = Math.max(320, Math.round(sampleRate / 10));
    for (let i = 0; i < pcm.length; i += step) {
      const part = pcm.subarray(i, Math.min(pcm.length, i + step));
      this.sock.send(Buffer.from(part.buffer, part.byteOffset, part.byteLength));
    }
  }

  flush(): void {
    if (this.opened && !this.closed) this.sock.send(JSON.stringify({ t: "flush" }));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    if (this.opened) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, 3000);
        this.stopped = () => {
          clearTimeout(timer);
          resolve();
        };
        if (!this.sock.send(JSON.stringify({ t: "stop", callId: this.callId }))) {
          clearTimeout(timer);
          resolve();
        }
      });
    }
    this.sock.release(this);
    try {
      await this.onClosed();
    } catch (e) {
      this.log.warn("restoring audio devices failed", { err: String(e) });
    }
  }
}
