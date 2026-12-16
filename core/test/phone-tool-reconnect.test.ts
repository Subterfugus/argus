/** A phone that drops mid-tool: acting tools report an unknown outcome (never "just retry"), and a result the same
 *  phone delivers after reconnecting is accepted while the call still waits. */
import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { AuthStore } from "../src/auth.ts";
import { Db } from "../src/db.ts";
import { AudioBridge, boundPort, Hub, startRemoteServer } from "../src/server.ts";
import { SettingsStore } from "../src/settings.ts";
import { loadOrCreateTls } from "../src/tls.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const log = createLogger("t");
const TOOLS = [
  { name: "send_sms", description: "Send a text", parameters: { type: "object", properties: {} }, risk: "dangerous" },
  { name: "battery", description: "Battery level", parameters: { type: "object", properties: {} }, risk: "safe" },
];
const DEVICE = { id: "ph1", name: "Phone", kind: "android" as const, appVersion: "1.8.0" };

test("phone tools across a dropped connection", async () => {
  const dir = tempDir("jv-reconnect-");
  const db = new Db(":memory:");
  const auth = new AuthStore(db, "m".repeat(64));
  const settings = new SettingsStore(db);
  const hub = new Hub(log, auth, () => ({ coreVersion: "t", desktopName: "PC", settings: settings.get(), voiceState: "idle", pendingConfirms: [] }));
  const tls = await loadOrCreateTls(dir, log);
  const srv = await startRemoteServer({ log, hub, audio: new AudioBridge(log), localToken: "m".repeat(64), version: "t", mcp: async () => {} }, tls, 0);
  const url = `wss://127.0.0.1:${boundPort(srv)}/ws`;
  const { token } = auth.pair(auth.createPairCode().code, DEVICE);
  const connect = async () => {
    const ws = new WebSocket(url, { rejectUnauthorized: false });
    const invokes: { callId: string; name: string }[] = [];
    let onInvoke: (() => void) | null = null;
    ws.on("message", (m) => {
      const msg = JSON.parse(String(m));
      if (msg.t === "tool.invoke") {
        invokes.push(msg);
        onInvoke?.();
      }
    });
    await new Promise<void>((resolve, reject) => {
      ws.once("error", reject);
      ws.on("message", (m) => JSON.parse(String(m)).t === "welcome" && resolve());
      ws.once("open", () => ws.send(JSON.stringify({ t: "hello", protocol: 1, token, device: DEVICE, tools: TOOLS })));
    });
    const nextInvoke = () => new Promise<{ callId: string; name: string }>((r) => (invokes.length ? r(invokes.shift()!) : (onInvoke = () => r(invokes.shift()!))));
    const close = () => new Promise<void>((r) => (ws.once("close", () => r()), ws.close()));
    return { ws, nextInvoke, close };
  };
  const waitGone = async () => {
    for (let i = 0; i < 100 && hub.deviceOnline(DEVICE.id); i++) await new Promise((r) => setTimeout(r, 10));
  };
  try {
    // Read-only tool: fails at once when the phone drops.
    let phone = await connect();
    let call = hub.invokeTool(DEVICE.id, "battery", {}, new AbortController().signal, 20_000);
    await phone.nextInvoke();
    await phone.close();
    assert.deepEqual(await call, { ok: false, result: "The phone disconnected." });

    // Acting tool: the phone drops, reconnects and delivers the result; it is accepted.
    phone = await connect();
    call = hub.invokeTool(DEVICE.id, "send_sms", { to: "Mum" }, new AbortController().signal, 20_000);
    const inv = await phone.nextInvoke();
    await phone.close();
    await waitGone();
    phone = await connect();
    phone.ws.send(JSON.stringify({ t: "tool.result", callId: inv.callId, ok: true, result: "Sent." }));
    assert.deepEqual(await call, { ok: true, result: "Sent." });

    // Acting tool, and the phone doesn't come back in time: the outcome is unknown, so the model mustn't resend.
    call = hub.invokeTool(DEVICE.id, "send_sms", { to: "Mum" }, new AbortController().signal, 400);
    await phone.nextInvoke();
    await phone.close();
    const r = await call;
    assert.equal(r.ok, false);
    assert.match(r.result, /^The phone lost its connection\. It may already have done this, so don't repeat it without asking the user first\.$/);
  } finally {
    hub.closeAll();
    await new Promise((r) => srv.close(() => r(null)));
    db.close();
  }
});

test("a toast given before the desktop app's audio connected is shown when it connects", () => {
  const audio = new AudioBridge(createLogger("t"));
  audio.toast("Missed while Argus was off", "Call the dentist (9:00 AM)");
  const got: string[] = [];
  const ws = { readyState: 1, send: (s: string) => got.push(s), on: () => {} };
  audio.acceptOut(ws as never);
  assert.deepEqual(got.map((s) => JSON.parse(s)), [{ t: "toast", title: "Missed while Argus was off", body: "Call the dentist (9:00 AM)" }]);
  audio.toast("Reminder", "Now");
  assert.equal(JSON.parse(got[1]).title, "Reminder");
  const other = { readyState: 1, send: (s: string) => got.push(`2:${s}`), on: () => {} };
  audio.acceptOut(other as never);
  assert.equal(got.length, 2, "a second connection doesn't get the old ones again");
});
