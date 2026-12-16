import { test } from "node:test";
import assert from "node:assert/strict";
import WebSocket from "ws";
import { AuthStore } from "../src/auth.ts";
import { Db } from "../src/db.ts";
import { AudioBridge, boundPort, Hub, MAX_PREAUTH_FRAME, startRemoteServer } from "../src/server.ts";
import { SettingsStore } from "../src/settings.ts";
import { loadOrCreateTls } from "../src/tls.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const log = createLogger("t");

function open(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, { rejectUnauthorized: false, maxPayload: 0 });
    ws.once("open", () => resolve(ws));
    ws.once("error", reject);
  });
}
const closed = (ws: WebSocket) => new Promise<number>((r) => ws.once("close", (code) => r(code)));

test("remote listener: big frames only after a device has authenticated", async () => {
  const dir = tempDir("jv-lim-");
  const db = new Db(":memory:");
  const auth = new AuthStore(db, "m".repeat(64));
  const settings = new SettingsStore(db);
  const hub = new Hub(log, auth, () => ({ coreVersion: "t", desktopName: "PC", settings: settings.get(), voiceState: "idle", pendingConfirms: [] }));
  let got = 0;
  hub.rpc("chat.send", (p) => {
    got = JSON.stringify(p).length;
    return { conversationId: "c", userMessageId: "u", assistantMessageId: "a" };
  });
  const tls = await loadOrCreateTls(dir, log);
  const srv = await startRemoteServer({ log, hub, audio: new AudioBridge(log), localToken: "m".repeat(64), version: "t", mcp: async () => {} }, tls, 0);
  const url = `wss://127.0.0.1:${boundPort(srv)}/ws`;
  try {
    // Unauthenticated: a 2 MB frame is refused (1009 = message too big) instead of being buffered.
    const a = await open(url);
    const ca = closed(a);
    a.send(JSON.stringify({ t: "hello", pad: "x".repeat(2 * MAX_PREAUTH_FRAME) }));
    assert.equal(await ca, 1009);

    // A paired device may send a large chat.send (attachments) once it has said hello.
    const { code } = auth.createPairCode();
    const { token } = auth.pair(code, { id: "ph1", name: "Phone", kind: "android", appVersion: "1.3.0" });
    const b = await open(url);
    const welcome = new Promise((r) => b.on("message", (m) => JSON.parse(String(m)).t === "welcome" && r(true)));
    b.send(JSON.stringify({ t: "hello", protocol: 1, token, device: { id: "ph1", name: "Phone", kind: "android", appVersion: "1.3.0" } }));
    await welcome;
    const result = new Promise((r) => b.on("message", (m) => JSON.parse(String(m)).t === "rpc.result" && r(JSON.parse(String(m)))));
    b.send(JSON.stringify({ t: "rpc", id: "1", method: "chat.send", params: { text: "y".repeat(5 * 1024 * 1024) } }));
    const r = (await result) as { ok: boolean };
    assert.equal(r.ok, true);
    assert.ok(got > 5 * 1024 * 1024);
    b.close();
  } finally {
    hub.closeAll();
    await new Promise<void>((r) => srv.close(() => r()));
    srv.closeAllConnections?.();
    db.close();
  }
});
