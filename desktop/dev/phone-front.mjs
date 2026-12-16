#!/usr/bin/env node
/**
 * The phone app talks to core only over TLS with a pinned certificate (wss://host:port/ws), and the mock core is plain
 * ws on 127.0.0.1. This puts a TLS front on the mock so an emulator (or a test phone) can pair with it and be driven
 * against it: run the mock, then this, then pair the emulator with the printed payload.
 *
 *   node dev/mock-core.mjs --port 7991 [--screen-step-ms 4000]
 *   node dev/phone-front.mjs --port 7992 --core 7991
 *
 * Emulator: the host is 10.0.2.2. Pair by hand in the app (Enter code manually: host 10.0.2.2, port 7992, any code;
 * confirm the fingerprint printed here). The certificate is kept in %TEMP%\jarvis-phone-front so the pairing survives
 * restarts. Never use 7717/7718 (the real Argus), and never point a real phone at this.
 *
 * Needs core's dependencies installed (`npm --prefix core ci`): the certificate is made by core's own tls.ts.
 */
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { WebSocketServer, WebSocket } from "ws";
import { loadOrCreateTls } from "../../core/src/tls.ts";

const args = process.argv.slice(2);
const opt = (n, d) => {
  const i = args.indexOf(`--${n}`);
  return i >= 0 ? args[i + 1] : d;
};
const PORT = Number(opt("port", 7992));
const CORE = Number(opt("core", 7991));
if ([7717, 7718].includes(PORT) || [7717, 7718].includes(CORE)) throw new Error("7717/7718 belong to the real Argus.");

const quiet = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
const tls = await loadOrCreateTls(path.join(os.tmpdir(), "jarvis-phone-front"), quiet);
const server = https.createServer({ key: tls.key, cert: tls.cert }, (_req, res) => res.writeHead(404).end());
const wss = new WebSocketServer({ noServer: true });

server.on("upgrade", (req, socket, head) => {
  if (!req.url?.startsWith("/ws")) return socket.destroy();
  wss.handleUpgrade(req, socket, head, (phone) => {
    const core = new WebSocket(`ws://127.0.0.1:${CORE}/ws`);
    const early = [];
    core.on("open", () => early.splice(0).forEach((m) => core.send(m)));
    phone.on("message", (m) => (core.readyState === WebSocket.OPEN ? core.send(String(m)) : early.push(String(m))));
    core.on("message", (m) => phone.readyState === WebSocket.OPEN && phone.send(String(m)));
    const close = () => {
      phone.close();
      core.close();
    };
    phone.on("close", close);
    core.on("close", (code, reason) => phone.close(code >= 4000 ? code : 1000, String(reason)));
    core.on("error", close);
    phone.on("error", close);
  });
});

server.listen(PORT, "127.0.0.1", () => {
  const payload = { v: 1, name: "Home-PC", hosts: ["10.0.2.2"], port: PORT, fp: tls.fingerprint, code: "123456" };
  console.log(`phone front on wss://127.0.0.1:${PORT}/ws → ws://127.0.0.1:${CORE}/ws`);
  console.log(`fingerprint ${tls.fingerprint}`);
  console.log(`pairing payload ${JSON.stringify(payload)}`);
});
