/**
 * AiDot lights: everything here runs against FAKE servers on 127.0.0.1 — a fake AiDot cloud (HTTP),
 * fake bulbs (TCP) and a fake discovery responder (UDP). No packet ever goes to the real AiDot
 * cloud, a real bulb or the LAN broadcast address; `localOnlyFetch` and the discovery overrides
 * enforce that.
 */
import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import dgram from "node:dgram";
import http from "node:http";
import net from "node:net";
import type { LightsStatus } from "@jarvis/protocol";
import { AidotLights, SIGN_IN_AGAIN, maskEmail, type AidotLightsOptions, type AidotPersistence } from "../src/lights/aidot/provider.ts";
import { AidotBulb, FrameDecoder, encodeFrame, hexToRgbw, rgbwToHex, bulbKey, aesEncrypt, aesDecrypt } from "../src/lights/aidot/local.ts";
import { resolveCountry } from "../src/lights/aidot/cloud.ts";

const EMAIL = "casey@example.com";
const PASSWORD = "hunter2-very-secret";
const USER_ID = "user-777";

// ───────────── independent test-side crypto (not the implementation's) ─────────────

function keyFor(aes: string, size = 16): Buffer {
  const k = Buffer.alloc(size);
  Buffer.from(aes, "utf8").copy(k);
  return k;
}
function enc(obj: unknown, key: Buffer): Buffer {
  const alg = key.length === 32 ? "aes-256-ecb" : "aes-128-ecb";
  const c = crypto.createCipheriv(alg, key, null);
  return Buffer.concat([c.update(Buffer.from(JSON.stringify(obj))), c.final()]);
}
function dec(buf: Buffer, key: Buffer): any {
  const alg = key.length === 32 ? "aes-256-ecb" : "aes-128-ecb";
  const d = crypto.createDecipheriv(alg, key, null);
  return JSON.parse(Buffer.concat([d.update(buf), d.final()]).toString("utf8"));
}
function frame(obj: unknown, key: Buffer, type = 1): Buffer {
  const body = enc(obj, key);
  const h = Buffer.alloc(8);
  h.writeUInt16BE(0x1eed, 0);
  h.writeUInt16BE(type, 2);
  h.writeUInt32BE(body.length, 4);
  return Buffer.concat([h, body]);
}

// ───────────── fake bulb ─────────────

interface BulbMsg {
  type: number;
  msg: any;
  raw: Buffer;
}

class FakeBulb {
  server: net.Server;
  port = 0;
  key: Buffer;
  messages: BulbMsg[] = [];
  logins = 0;
  /** When true, heartbeat pings go unanswered (a hung bulb). */
  silentPings = false;
  /** When true, the bulb takes everything and answers nothing (it lost power; the socket is half-open). */
  mute = false;
  /** When true, commands are obeyed but not answered (a model that sends nothing back for setDevAttrReq). */
  quietSets = false;
  /** When true, every connection is accepted and dropped at once (a bulb that keeps not answering). */
  refuse = false;
  /** Connections accepted so far. */
  conns = 0;
  /** When true, the reply to a state query is held back and sent just before the answer to the next command. */
  lateStateReply = false;
  private heldStateReply: Buffer | null = null;
  /** Connections dropped because a frame didn't decrypt with this bulb's key (another bulb's client). */
  strangers = 0;
  sockets = new Set<net.Socket>();
  private waiters: (() => void)[] = [];

  constructor(
    readonly id: string,
    readonly aes: string,
    readonly localPassword: string,
  ) {
    this.key = keyFor(aes);
    this.server = net.createServer((s) => this.onConn(s));
  }

  async start(port = 0): Promise<this> {
    await new Promise<void>((r) => this.server.listen(port, "127.0.0.1", () => r()));
    this.port = (this.server.address() as net.AddressInfo).port;
    return this;
  }

  private onConn(s: net.Socket): void {
    this.conns++;
    if (this.refuse) {
      s.on("error", () => {});
      s.destroy();
      for (const w of this.waiters.splice(0)) w();
      return;
    }
    this.sockets.add(s);
    s.on("close", () => this.sockets.delete(s));
    s.on("error", () => {});
    let buf = Buffer.alloc(0);
    s.on("data", (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      while (buf.length >= 8) {
        const len = buf.readUInt32BE(4);
        if (buf.length < 8 + len) break;
        const raw = buf.subarray(0, 8 + len);
        const type = buf.readUInt16BE(2);
        let msg: any;
        try {
          msg = dec(buf.subarray(8, 8 + len), this.key);
        } catch {
          // Not for this bulb (a client dialling a port this bulb now holds): hang up, as a real bulb would,
          // rather than throw out of the socket handler into whichever test is running.
          this.strangers++;
          s.destroy();
          return;
        }
        buf = buf.subarray(8 + len);
        this.messages.push({ type, msg, raw });
        this.handle(s, type, msg);
        for (const w of this.waiters.splice(0)) w();
      }
    });
  }

  private handle(s: net.Socket, type: number, msg: any): void {
    if (this.mute) return;
    if (type === 2) {
      if (this.silentPings) return;
      s.write(frame({ service: "test", method: "pingresp", seq: msg.seq, payload: {} }, this.key, 2));
      return;
    }
    if (msg.method === "loginReq") {
      const ok = msg.payload?.password === this.localPassword && msg.payload?.userId === USER_ID && msg.deviceId === this.id;
      if (ok) this.logins++;
      s.write(frame({ service: "device", method: "loginResp", seq: msg.seq, ack: { code: ok ? 200 : 401 }, payload: { ascNumber: 7 } }, this.key));
      return;
    }
    if (msg.method === "setDevAttrReq") {
      if (this.quietSets) return;
      // Real bulbs answer a command with its result.
      const answer = frame({ service: "device", method: "setDevAttrResp", seq: msg.seq, ack: { code: 200 }, payload: { ascNumber: 9, attr: msg.payload?.attr ?? {} } }, this.key);
      if (this.heldStateReply) {
        // The held state reply first, on its own; the command's answer a moment later.
        s.write(this.heldStateReply);
        this.heldStateReply = null;
        setTimeout(() => s.destroyed || s.write(answer), 200);
        return;
      }
      s.write(answer);
      return;
    }
    if (msg.method === "getDevAttrReq") {
      const reply = frame({ service: "device", method: "getDevAttrResp", payload: { ascNumber: 8, attr: { OnOff: 0, Dimming: 42, CCT: 3000 } } }, this.key);
      if (this.lateStateReply) this.heldStateReply = reply;
      else s.write(reply);
    }
  }

  report(attr: Record<string, unknown>): void {
    for (const s of this.sockets) s.write(frame({ service: "device", method: "devAttrNotify", payload: { attr } }, this.key));
  }

  sets(): any[] {
    return this.messages.filter((m) => m.msg.method === "setDevAttrReq").map((m) => m.msg);
  }

  async waitFor(pred: () => boolean, ms = 10_000): Promise<void> {
    const end = Date.now() + ms;
    while (!pred()) {
      if (Date.now() > end) throw new Error(`timed out waiting on fake bulb ${this.id}`);
      await new Promise<void>((r) => {
        const t = setTimeout(r, 25);
        this.waiters.push(() => {
          clearTimeout(t);
          r();
        });
      });
    }
  }

  dropAll(): void {
    for (const s of this.sockets) s.destroy();
  }

  async stop(): Promise<void> {
    this.dropAll();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

// ───────────── fake cloud ─────────────

interface CloudMode {
  tokenExpired: boolean;
  refreshWorks: boolean;
  noLights: boolean;
  accessToken: string;
}

class FakeCloud {
  server: http.Server;
  base = "";
  requests: { method: string; url: string; headers: http.IncomingHttpHeaders; body: any }[] = [];
  mode: CloudMode = { tokenExpired: false, refreshWorks: true, noLights: false, accessToken: "access-1" };
  ips: Record<string, string | undefined> = {};

  constructor() {
    this.server = http.createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        const parsed = body ? JSON.parse(body) : undefined;
        this.requests.push({ method: req.method!, url: req.url!, headers: req.headers, body: parsed });
        const [status, out] = this.route(req, parsed);
        res.writeHead(status, { "content-type": "application/json" });
        res.end(JSON.stringify(out));
      });
    });
  }

  async start(): Promise<this> {
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    this.base = `http://127.0.0.1:${(this.server.address() as net.AddressInfo).port}`;
    return this;
  }

  private route(req: http.IncomingMessage, body: any): [number, unknown] {
    const url = req.url ?? "";
    if (req.headers.appid !== "1383974540041977857" || req.headers.terminal !== "app") return [400, { code: 1, desc: "bad headers" }];
    if (url === "/v35/users/loginWithFreeVerification") {
      if (body.username !== EMAIL) return [400, { code: 560080, desc: "user or password incorrect" }];
      return [200, { id: USER_ID, username: EMAIL, accessToken: this.mode.accessToken, refreshToken: "refresh-1" }];
    }
    if (url === "/v35/users/refreshToken") {
      if (!this.mode.refreshWorks) return [400, { code: 21025, desc: "login invalid" }];
      this.mode.tokenExpired = false;
      this.mode.accessToken = "access-2";
      return [200, { accessToken: "access-2", refreshToken: "refresh-2" }];
    }
    if (this.mode.tokenExpired || req.headers.token !== this.mode.accessToken) return [400, { code: 21026, desc: "token expired" }];
    if (url === "/v35/houses") return [200, [{ id: "h1", name: "Home", isOwner: true }, { id: "h2", name: "Neighbour", isOwner: false }]];
    if (url === "/v35/devices?houseId=h1") {
      if (this.mode.noLights) return [200, [{ id: "plug-1", name: "Kettle", type: "plug", productId: "p3", aesKey: ["x"] }]];
      return [
        200,
        [
          {
            id: "bulb-a", name: "Bedroom lamp", type: "light", productId: "p1", modelId: "aidot.light.rgbw", roomName: "Bedroom",
            aesKey: ["keyAAAAAAAAAAAAA"], password: "pw-a", simpleVersion: "1.0",
            properties: { ipAddress: this.ips["bulb-a"], OnOff: "1", Dimming: "50" },
          },
          {
            id: "bulb-b", name: "Ceiling", type: "light", productId: "p2", modelId: "aidot.light.cct", roomName: "Bedroom",
            aesKey: ["keyBBBBBBBBBBBBB"], password: "pw-b", properties: { ipAddress: this.ips["bulb-b"] },
          },
          {
            id: "bulb-c", name: "Desk", type: "light", productId: "p1", modelId: "aidot.light.rgbw", roomName: "Office",
            aesKey: ["keyCCCCCCCCCCCCC"], password: "pw-c", properties: { ipAddress: this.ips["bulb-c"] },
          },
          { id: "plug-1", name: "Kettle", type: "plug", productId: "p3", aesKey: ["x"] },
          { id: "bulb-nokey", name: "Ghost", type: "light", productId: "p1", aesKey: [null] },
        ],
      ];
    }
    if (url === "/v35/devices?houseId=h2") return [200, [{ id: "bulb-n", name: "Not mine", type: "light", aesKey: ["k"] }]];
    if (url.startsWith("/v35/products/")) {
      return [
        200,
        [
          { id: "p1", serviceModules: [{ identity: "control.light.rgbw" }, { identity: "control.light.cct", properties: [{ minValue: 2700, maxValue: 6500 }] }] },
          { id: "p2", serviceModules: [{ identity: "control.light.cct", properties: [{ minValue: "2200", maxValue: "5000" }] }] },
          { id: "p3", serviceModules: [] },
        ],
      ];
    }
    return [404, { code: 404 }];
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((r) => this.server.close(() => r()));
  }
}

// ───────────── helpers ─────────────

/** fetch that refuses anything but the fake cloud on 127.0.0.1. */
const localOnlyFetch: typeof fetch = (input, init) => {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith("http://127.0.0.1:")) throw new Error(`test tried to reach ${url}`);
  return fetch(input, init);
};

class MemStore implements AidotPersistence {
  value: string | null = null;
  saves = 0;
  async load() {
    return this.value;
  }
  async save(json: string | null) {
    this.saves++;
    this.value = json;
  }
}

async function refusedPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", () => r()));
  const p = (s.address() as net.AddressInfo).port;
  await new Promise<void>((r) => s.close(() => r()));
  return p;
}

async function until(pred: () => boolean | Promise<boolean>, ms = 10_000, what = "condition"): Promise<void> {
  const end = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 20));
  }
}

/**
 * Run after EACH test, not once at the end: a rig left running keeps redialling its bulbs, bulb-c's "dead" port
 * included, every 50-200 ms. Under load the OS hands such a freed port to a later test's fake bulb, which then got
 * frames for another bulb (seen as "bad decrypt" failing whichever test was running).
 */
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

interface Rig {
  cloud: FakeCloud;
  a: FakeBulb;
  b: FakeBulb;
  store: MemStore;
  lights: AidotLights;
  opts: AidotLightsOptions;
}

async function rig(extra: Partial<AidotLightsOptions> = {}): Promise<Rig> {
  const cloud = await new FakeCloud().start();
  const a = await new FakeBulb("bulb-a", "keyAAAAAAAAAAAAA", "pw-a").start();
  const b = await new FakeBulb("bulb-b", "keyBBBBBBBBBBBBB", "pw-b").start();
  const deadPort = await refusedPort();
  cloud.ips = { "bulb-a": "127.0.0.1", "bulb-b": "127.0.0.1", "bulb-c": "127.0.0.1" };
  const ports: Record<string, number> = { "bulb-a": a.port, "bulb-b": b.port, "bulb-c": deadPort };
  const store = new MemStore();
  const opts: AidotLightsOptions = {
    cloudBaseUrl: (region) => `${cloud.base}/v35`,
    fetch: localOnlyFetch,
    bulbPort: (id) => ports[id],
    discovery: false,
    bulb: { reconnectBaseMs: 50, reconnectMaxMs: 200, connectTimeoutMs: 500, loginTimeoutMs: 500 },
    offlineGraceMs: 150,
    ...extra,
  };
  const lights = new AidotLights(store, opts);
  const r: Rig = { cloud, a, b, store, lights, opts };
  cleanups.push(async () => {
    await lights.close();
    await a.stop();
    await b.stop();
    await cloud.stop();
  });
  return r;
}

const dev = (s: LightsStatus, id: string) => s.devices.find((d) => d.id === id)!;

// ───────────── tests ─────────────

test("framing + crypto helpers agree with an independent implementation", () => {
  const key = bulbKey("keyAAAAAAAAAAAAA");
  assert.deepEqual(key, keyFor("keyAAAAAAAAAAAAA"));
  assert.deepEqual(bulbKey("short"), keyFor("short"), "short keys are zero-padded to 16 bytes");
  const f = encodeFrame({ hello: "bulb" }, key);
  assert.equal(f.readUInt16BE(0), 0x1eed);
  assert.equal(f.readUInt16BE(2), 1);
  assert.equal(f.readUInt32BE(4), f.length - 8);
  assert.deepEqual(dec(f.subarray(8), key), { hello: "bulb" });
  // Decoder copes with a frame split across chunks and two frames in one chunk.
  const two = Buffer.concat([frame({ n: 1 }, key), frame({ n: 2 }, key, 2)]);
  const d = new FrameDecoder();
  const got = [...d.push(two.subarray(0, 5)), ...d.push(two.subarray(5, 30)), ...d.push(two.subarray(30))];
  assert.deepEqual(got.map((x) => [x.msgType, JSON.parse(aesDecrypt(x.body, key).toString())]), [[1, { n: 1 }], [2, { n: 2 }]]);
  assert.deepEqual(aesDecrypt(aesEncrypt(Buffer.from("x"), key), key).toString(), "x");
  assert.equal(hexToRgbw("#ff8000"), 0xff800000 | 0);
  assert.equal(hexToRgbw("#00ff00"), 0x00ff0000);
  assert.equal(rgbwToHex(0xff800000 | 0), "#ff8000");
  assert.equal(rgbwToHex(4286578688), "#ff8000");
  assert.equal(maskEmail("casey@gmail.com"), "ca***@gmail.com");
  assert.equal(maskEmail("b@x.io"), "b***@x.io");
  assert.equal(resolveCountry("United Kingdom")?.region, "eu");
  assert.equal(resolveCountry("us")?.name, "United States");
  assert.equal(resolveCountry("Narnia"), undefined);
});

test("close() leaves no sockets or timers behind", async () => {
  const handles = () => process.getActiveResourcesInfo().filter((x) => /TCP|UDP|Timeout/.test(x)).sort().join(",");
  const baseline = handles();
  const r = await rig({ discovery: { broadcastAddress: "127.0.0.1", port: await refusedPort(), fastIntervalMs: 30 } });
  await r.lights.signIn(EMAIL, PASSWORD, "US");
  await until(async () => dev(await r.lights.status(), "bulb-a").online, 10_000, "online");
  await r.lights.close();
  await r.a.stop();
  await r.b.stop();
  await r.cloud.stop();
  await assert.rejects(r.lights.set({ id: "bulb-a", on: true }), /shutting down/);
  // Only the other tests' fixtures may remain; everything this rig created is gone.
  await until(() => r.a.sockets.size === 0 && r.b.sockets.size === 0, 2000, "bulb sockets closed");
  await until(() => handles() === baseline, 2000, `handles back to baseline (${baseline} vs ${handles()})`);
});

test("sign-in → device list, rooms, capabilities; password never persisted", async () => {
  const r = await rig();
  const before = await r.lights.status();
  assert.deepEqual(before, { provider: "aidot", signedIn: false, devices: [] });

  await assert.rejects(r.lights.signIn("nobody@example.com", "x", "US"), /email or password didn't work/);
  await assert.rejects(r.lights.signIn(EMAIL, PASSWORD, "Narnia"), /don't recognise the country/);

  const s = await r.lights.signIn(EMAIL, PASSWORD, "US");
  assert.equal(s.signedIn, true);
  assert.equal(s.account, "ca***@example.com");
  assert.deepEqual(s.devices.map((d) => d.id).sort(), ["bulb-a", "bulb-b", "bulb-c"], "plugs, keyless lights and other people's houses are skipped");
  const a = dev(s, "bulb-a");
  assert.equal(a.name, "Bedroom lamp");
  assert.equal(a.room, "Bedroom");
  assert.equal(a.supportsColor, true);
  assert.deepEqual(a.colorTempRange, [2700, 6500]);
  assert.equal(a.on, true, "initial state comes from the cloud's properties");
  assert.equal(a.brightness, 50);
  const b = dev(s, "bulb-b");
  assert.equal(b.supportsColor, false);
  assert.deepEqual(b.colorTempRange, [2200, 5000]);

  const login = r.cloud.requests.find((q) => q.url.endsWith("/users/loginWithFreeVerification") && q.body.username === EMAIL)!;
  assert.equal(login.body.countryKey, "region:United States");
  assert.notEqual(login.body.password, PASSWORD);
  assert.equal(Buffer.from(login.body.password, "base64").length, 128, "RSA-1024 ciphertext");
  assert.match(login.body.terminalId, /^[0-9a-f]{32}$/);

  const saved = r.store.value!;
  assert.ok(saved);
  assert.ok(!saved.includes(PASSWORD), "account password must never be persisted");
  assert.ok(!saved.includes(EMAIL), "the raw email isn't persisted either");
  const p = JSON.parse(saved);
  assert.equal(p.userId, USER_ID);
  assert.equal(p.session.accessToken, "access-1");
  assert.equal(p.devices.find((d: any) => d.id === "bulb-a").aesKey, "keyAAAAAAAAAAAAA");

  // Bulbs connect and log in with their own local passwords.
  await r.a.waitFor(() => r.a.logins === 1);
  await r.b.waitFor(() => r.b.logins === 1);
  await until(async () => dev(await r.lights.status(), "bulb-a").online, 10_000, "bulb-a online");
  await r.a.waitFor(() => r.a.messages.some((m) => m.msg.method === "getDevAttrReq"));
  const get = r.a.messages.find((m) => m.msg.method === "getDevAttrReq")!;
  assert.ok(get, "asks for the bulb's state after login");
  assert.equal(get.msg.payload.ascNumber, 8, "ascNumber = login ascNumber + 1");
  await until(async () => dev(await r.lights.status(), "bulb-a").brightness === 42, 10_000, "state report applied");
});

test("set on / brightness / CCT / RGB produce the right encrypted frames", async () => {
  const r = await rig();
  await r.lights.signIn(EMAIL, PASSWORD, "United States");
  await until(async () => dev(await r.lights.status(), "bulb-a").brightness === 42, 10_000, "bulb-a ready");

  await r.lights.set({ id: "bulb-a", on: true });
  await r.a.waitFor(() => r.a.sets().length === 1);
  let m = r.a.messages.findLast((x) => x.msg.method === "setDevAttrReq")!;
  assert.equal(m.type, 1);
  assert.equal(m.raw.readUInt16BE(0), 0x1eed);
  assert.deepEqual(m.msg.payload.attr, { OnOff: 1 });
  // simpleVersion bulbs get the full envelope.
  assert.equal(m.msg.service, "device");
  assert.equal(m.msg.deviceId, "bulb-a");
  assert.equal(m.msg.srcAddr, `0.${USER_ID}`);
  assert.equal(m.msg.clientId, `ha-${USER_ID}`);
  assert.equal(m.msg.payload.devId, "bulb-a");
  assert.equal(m.msg.payload.userId, USER_ID);
  assert.equal(m.msg.payload.password, "pw-a");
  assert.equal(m.msg.payload.channel, "tcp");
  assert.equal(m.msg.payload.ascNumber, 8);
  assert.match(m.msg.seq, /^ha93\d{5}$/);

  let s = await r.lights.set({ id: "bulb-a", brightness: 30 });
  await r.a.waitFor(() => r.a.sets().length === 2);
  assert.deepEqual(r.a.sets()[1].payload.attr, { Dimming: 30 }, "already on → no extra OnOff");
  assert.equal(dev(s, "bulb-a").brightness, 30);

  await r.lights.set({ id: "bulb-a", colorTemp: 9000 });
  await r.a.waitFor(() => r.a.sets().length === 3);
  assert.deepEqual(r.a.sets()[2].payload.attr, { CCT: 6500 }, "clamped to the bulb's range");

  s = await r.lights.set({ id: "bulb-a", color: "#ff8000" });
  await r.a.waitFor(() => r.a.sets().length === 4);
  assert.deepEqual(r.a.sets()[3].payload.attr, { RGBW: 0xff800000 | 0 });
  assert.equal(dev(s, "bulb-a").color, "#ff8000");

  await r.lights.set({ id: "bulb-a", on: false });
  await r.a.waitFor(() => r.a.sets().length === 5);
  assert.deepEqual(r.a.sets()[4].payload.attr, { OnOff: 0 });
  // A change to a light that's off turns it on too (like the app does).
  await r.lights.set({ id: "bulb-a", brightness: 70 });
  await r.a.waitFor(() => r.a.sets().length === 6);
  assert.deepEqual(r.a.sets()[5].payload.attr, { Dimming: 70, OnOff: 1 });
  // brightness 0 means off.
  await r.lights.set({ id: "bulb-a", brightness: 0 });
  await r.a.waitFor(() => r.a.sets().length === 7);
  assert.deepEqual(r.a.sets()[6].payload.attr, { OnOff: 0 });

  // Non-simpleVersion bulbs get the short envelope.
  await until(async () => dev(await r.lights.status(), "bulb-b").online, 10_000, "bulb-b online");
  await r.lights.set({ id: "bulb-b", colorTemp: 2700, on: true });
  await r.b.waitFor(() => r.b.sets().length === 1);
  const bm = r.b.sets()[0];
  assert.deepEqual(bm.payload, { devId: "", parentId: "", userId: "", password: "", attr: { OnOff: 1, CCT: 2700 }, channel: "tcp", ascNumber: 8 });
  assert.equal(bm.clientId, "");

  await assert.rejects(r.lights.set({ id: "Ceiling", color: "#ff0000" }), /Ceiling can't change colour/);
  await assert.rejects(r.lights.set({ id: "bulb-a", color: "orange" }), /isn't a colour/);
  await assert.rejects(r.lights.set({ id: "bulb-a" }), /Say what to change/);
  await assert.rejects(r.lights.set({ on: true }), /Which light/);
});

test("room set, name match, offline errors, state reports → onChange", async () => {
  const r = await rig();
  const changes: LightsStatus[] = [];
  r.lights.onChange = (s) => changes.push(s);
  await r.lights.signIn(EMAIL, PASSWORD, "US");
  await until(async () => {
    const s = await r.lights.status();
    return dev(s, "bulb-a").online && dev(s, "bulb-b").online;
  }, 10_000, "both bedroom bulbs online");

  const s = await r.lights.set({ room: "  bedroom ", on: false });
  await r.a.waitFor(() => r.a.sets().length === 1);
  await r.b.waitFor(() => r.b.sets().length === 1);
  assert.deepEqual(r.a.sets()[0].payload.attr, { OnOff: 0 });
  assert.deepEqual(r.b.sets()[0].payload.attr, { OnOff: 0 });
  assert.equal(dev(s, "bulb-a").on, false);

  // Room colour: the CCT-only bulb is skipped, the RGB one gets it.
  await r.lights.set({ room: "Bedroom", color: "#0000ff" });
  await r.a.waitFor(() => r.a.sets().length === 2);
  assert.deepEqual(r.a.sets()[1].payload.attr, { RGBW: 0x0000ff00, OnOff: 1 });
  assert.equal(r.b.sets().length, 1);

  await r.lights.set({ id: "CEILING", brightness: 80 });
  await r.b.waitFor(() => r.b.sets().length === 2);
  assert.deepEqual(r.b.sets()[1].payload.attr.Dimming, 80);

  await assert.rejects(r.lights.set({ id: "Porch", on: true }), /No light called "Porch"/);
  await assert.rejects(r.lights.set({ room: "Garage", on: true }), /No room called "Garage"/);
  await assert.rejects(r.lights.set({ id: "Desk", on: true }), /^Error: That light is offline\.$/);
  await assert.rejects(r.lights.set({ room: "office", on: true }), /The lights in Office are offline/);
  assert.equal(dev(await r.lights.status(), "bulb-c").online, false);

  changes.length = 0;
  r.a.report({ OnOff: 1, Dimming: 10, RGBW: 0x00ff0000 });
  await until(() => changes.some((c) => dev(c, "bulb-a").brightness === 10), 10_000, "onChange from report");
  const last = changes.at(-1)!;
  assert.equal(dev(last, "bulb-a").on, true);
  assert.equal(dev(last, "bulb-a").color, "#00ff00");
});

test("reconnects after the bulb drops the connection", async () => {
  const r = await rig({ bulb: { reconnectBaseMs: 50, reconnectMaxMs: 100, heartbeatMs: 60_000, connectTimeoutMs: 500, loginTimeoutMs: 500 } });
  const changes: LightsStatus[] = [];
  r.lights.onChange = (s) => changes.push(s);
  await r.lights.signIn(EMAIL, PASSWORD, "US");
  await r.a.waitFor(() => r.a.logins === 1);
  await until(async () => dev(await r.lights.status(), "bulb-a").online, 10_000, "online");

  r.a.dropAll();
  await until(() => changes.some((c) => !dev(c, "bulb-a").online), 10_000, "seen offline");
  await r.a.waitFor(() => r.a.logins === 2, 10_000);
  await until(async () => dev(await r.lights.status(), "bulb-a").online, 10_000, "back online");
  await r.lights.set({ id: "bulb-a", brightness: 55 });
  await r.a.waitFor(() => r.a.sets().length === 1);

  // Bulb server down for a while, then back on the same port: backoff keeps retrying.
  const port = r.a.port;
  await r.a.stop();
  await until(async () => !dev(await r.lights.status(), "bulb-a").online, 10_000, "offline");
  await assert.rejects(r.lights.set({ id: "bulb-a", on: true }), /That light is offline/);
  const again = await new FakeBulb("bulb-a", "keyAAAAAAAAAAAAA", "pw-a").start(port);
  cleanups.push(() => again.stop());
  await again.waitFor(() => again.logins === 1, 10_000);
  await until(async () => dev(await r.lights.status(), "bulb-a").online, 10_000, "online after restart");
});

test("heartbeat: answered pings keep it online, three unanswered drop the connection", async () => {
  // 150 ms pings: three missed is 450 ms, far longer than a ping round trip even on a loaded machine
  // (40 ms made "answered pings keep it online" flaky under load).
  const r = await rig({ bulb: { reconnectBaseMs: 5_000, reconnectMaxMs: 5_000, heartbeatMs: 150, connectTimeoutMs: 3000, loginTimeoutMs: 3000 } });
  await r.lights.signIn(EMAIL, PASSWORD, "US");
  await until(async () => dev(await r.lights.status(), "bulb-a").online, 10_000, "online");
  const pings = () => r.a.messages.filter((m) => m.type === 2 && m.msg.method === "pingreq" && m.msg.service === "test").length;
  await r.a.waitFor(() => pings() >= 4);
  assert.equal(dev(await r.lights.status(), "bulb-a").online, true, "answered pings keep it online");
  r.a.silentPings = true;
  await until(async () => !dev(await r.lights.status(), "bulb-a").online, 10_000, "dropped after missed pings");
  // The fake bulb hears the close a moment after the client gives up on it (seen failing under load when asserted at once).
  await until(async () => r.a.sockets.size === 0, 10_000, "the hung connection was closed");
});

test("session expiry: keeps controlling bulbs from cached keys; refresh asks to sign in again", async () => {
  const r = await rig();
  await r.lights.signIn(EMAIL, PASSWORD, "US");
  await r.lights.close();

  // "Restart" the core from the persisted JSON, with the cloud session now dead.
  r.cloud.mode.tokenExpired = true;
  r.cloud.mode.refreshWorks = false;
  const lights2 = new AidotLights(r.store, r.opts);
  cleanups.push(() => lights2.close());
  let s = await lights2.status();
  assert.equal(s.signedIn, true);
  assert.equal(s.account, "ca***@example.com");
  assert.equal(s.error, undefined, "no error until something needs the cloud");
  await until(async () => dev(await lights2.status(), "bulb-a").online, 10_000, "local reconnect without the cloud");
  const n = r.a.sets().length;
  await lights2.set({ id: "Bedroom lamp", on: true, brightness: 20 });
  await r.a.waitFor(() => r.a.sets().length === n + 1);

  s = await lights2.refresh();
  assert.equal(s.error, SIGN_IN_AGAIN);
  assert.equal(s.devices.length, 3, "cached lights stay");
  assert.equal(JSON.parse(r.store.value!).session, null);
  // Still works locally after the failed refresh.
  await lights2.set({ id: "bulb-a", on: false });
  await r.a.waitFor(() => r.a.sets().length === n + 2);

  // Signing in again clears the error.
  r.cloud.mode = { tokenExpired: false, refreshWorks: true, noLights: false, accessToken: "access-1" };
  s = await lights2.signIn(EMAIL, PASSWORD, "US");
  assert.equal(s.error, undefined);
});

test("expired access token is refreshed transparently and persisted", async () => {
  const r = await rig();
  await r.lights.signIn(EMAIL, PASSWORD, "US");
  r.cloud.mode.tokenExpired = true; // refresh still works
  const s = await r.lights.refresh();
  assert.equal(s.error, undefined);
  assert.ok(r.cloud.requests.some((q) => q.url === "/v35/users/refreshToken" && q.body.refreshToken === "refresh-1"));
  await until(() => JSON.parse(r.store.value!).session?.accessToken === "access-2", 2000, "new token persisted");
  assert.equal(JSON.parse(r.store.value!).session.refreshToken, "refresh-2");
});

test("discovery: off until signed in, off with no lights, finds bulbs by UDP (127.0.0.1 only)", async () => {
  // Fake discovery responder on 127.0.0.1 — answers devDiscoveryReq for bulb-a.
  const udp = dgram.createSocket("udp4");
  await new Promise<void>((res) => udp.bind(0, "127.0.0.1", () => res()));
  const udpPort = udp.address().port;
  const dkey = keyFor("T54uednca587", 32);
  const seen: any[] = [];
  udp.on("message", (msg, rinfo) => {
    const req = dec(msg, dkey);
    seen.push(req);
    udp.send(enc({ service: "device", method: "devDiscoveryResp", payload: { devId: "bulb-a", mac: "aa" } }, dkey), rinfo.port, rinfo.address);
  });
  cleanups.push(() => new Promise<void>((res) => udp.close(() => res())));

  const discovery = { broadcastAddress: "127.0.0.1", port: udpPort, fastIntervalMs: 40, fastCount: 3, slowIntervalMs: 60_000 };
  const r = await rig({ discovery });
  r.cloud.ips = {}; // no IPs from the cloud: only discovery can find bulb-a
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(seen.length, 0, "no discovery before sign-in");

  // An account with no lights: still no discovery.
  r.cloud.mode.noLights = true;
  const s0 = await r.lights.signIn(EMAIL, PASSWORD, "US");
  assert.equal(s0.devices.length, 0);
  await new Promise((res) => setTimeout(res, 150));
  assert.equal(seen.length, 0, "discovery stays off with no cached lights");

  r.cloud.mode.noLights = false;
  await r.lights.refresh();
  await until(() => seen.length > 0, 10_000, "discovery request");
  assert.equal(seen[0].method, "devDiscoveryReq");
  assert.equal(seen[0].srcAddr, `0.${USER_ID}`);
  assert.equal(seen[0].payload.localCtrFlag, 1);
  await r.a.waitFor(() => r.a.logins === 1, 10_000);
  await until(async () => dev(await r.lights.status(), "bulb-a").online, 10_000, "found via discovery");
  assert.equal(JSON.parse(r.store.value!).devices.find((d: any) => d.id === "bulb-a").ip, "127.0.0.1", "discovered IP cached");
  assert.equal(dev(await r.lights.status(), "bulb-b").online, false, "bulb-b never answered discovery");

  const out = await r.lights.signOut();
  assert.deepEqual(out, { provider: "aidot", signedIn: false, devices: [] });
  assert.equal(r.store.value, null);
  // A request sent just before sign-out can still be on its way to the responder (seen under load): let what's in
  // flight land (nothing new for 150 ms; discovery sends every 40 ms while it runs), then nothing more may come.
  for (let n = -1; n !== seen.length; ) {
    n = seen.length;
    await new Promise((res) => setTimeout(res, 150));
  }
  const count = seen.length;
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(seen.length, count, "discovery stops after sign-out");
  await assert.rejects(r.lights.set({ id: "bulb-a", on: true }), /Sign in to AiDot first/);
});

test("a bulb that lost power (half-open socket, no answer) → the command is undone, reported, and the bulb redialled", async () => {
  const r = await rig({ bulb: { reconnectBaseMs: 50, reconnectMaxMs: 100, heartbeatMs: 60_000, connectTimeoutMs: 500, loginTimeoutMs: 500, answerTimeoutMs: 300 } });
  // Finish the login exchange and answer each set only once. A delayed pong from
  // the first set would otherwise count as a response after we mute the bulb.
  r.a.silentPings = true;
  await r.lights.signIn(EMAIL, PASSWORD, "US");
  await until(async () => dev(await r.lights.status(), "bulb-a").brightness === 42, 10_000, "initial state");

  // A bulb that answers isn't slowed down: the set returns as soon as its answer arrives.
  const t0 = Date.now();
  const ok = await r.lights.set({ id: "bulb-a", brightness: 30 });
  assert.ok(Date.now() - t0 < 250, `answered set took ${Date.now() - t0} ms`);
  assert.equal(dev(ok, "bulb-a").brightness, 30);
  assert.equal(dev(ok, "bulb-a").online, true);

  r.a.mute = true;
  const sets = r.a.sets().length;
  await assert.rejects(r.lights.set({ id: "bulb-a", brightness: 90 }), /That light didn't answer/);
  assert.equal(r.a.sets().length, sets + 1, "the command was sent");
  const after = await r.lights.status();
  assert.equal(dev(after, "bulb-a").brightness, 30, "the optimistic change was rolled back");
  assert.equal(dev(after, "bulb-a").online, false);

  // Power comes back: the redial logs in again and the light works.
  r.a.mute = false;
  await r.a.waitFor(() => r.a.logins >= 2, 10_000);
  await until(async () => dev(await r.lights.status(), "bulb-a").brightness === 42, 10_000, "state after redial");
  await r.lights.set({ id: "bulb-a", on: false });

  // A room where every bulb is dead: the room says so.
  r.a.mute = true;
  r.b.mute = true;
  await assert.rejects(r.lights.set({ room: "Bedroom", on: true }), /The lights in Bedroom didn't answer/);
});

test("a command sent while the login's state reply is on its way isn't undone by that older reply", async () => {
  // Seen under load: the set went out before the reply to the login's state query (Dimming 42) arrived, took that
  // reply as its answer, and returned brightness 42 for a set to 30. Here the bulb holds the reply back on purpose.
  const r = await rig({ bulb: { heartbeatMs: 60_000, answerTimeoutMs: 2_000 } });
  r.a.lateStateReply = true;
  await r.lights.signIn(EMAIL, PASSWORD, "US");
  await until(async () => dev(await r.lights.status(), "bulb-a").online, 10_000, "online");
  await r.a.waitFor(() => r.a.messages.some((m) => m.msg.method === "getDevAttrReq"));
  const ok = await r.lights.set({ id: "bulb-a", brightness: 30 });
  assert.equal(dev(ok, "bulb-a").brightness, 30, "the older reply didn't undo the command");
  // The older reply's other fields still count (the colour temperature came only from it).
  assert.equal(dev(ok, "bulb-a").colorTemp, 3000);
  // A state reply with no command waiting is taken as it is.
  r.a.lateStateReply = false;
  r.a.report({ Dimming: 55 });
  await until(async () => dev(await r.lights.status(), "bulb-a").brightness === 55, 10_000, "a later report applied");
});

test("a live bulb that sends nothing back for a command still counts as answered (the keep-alive sent with it does)", async () => {
  const r = await rig({ bulb: { heartbeatMs: 60_000, answerTimeoutMs: 300 } });
  await r.lights.signIn(EMAIL, PASSWORD, "US");
  await until(async () => dev(await r.lights.status(), "bulb-a").online, 10_000, "online");
  r.a.quietSets = true;
  const t0 = Date.now();
  const ok = await r.lights.set({ id: "bulb-a", brightness: 55 });
  assert.ok(Date.now() - t0 < 250, `set took ${Date.now() - t0} ms`);
  assert.equal(dev(ok, "bulb-a").brightness, 55);
  assert.equal(dev(ok, "bulb-a").online, true);
});

test("a bulb that keeps not answering: one log line per change plus an hourly count, slower retries, back at once on a command", async () => {
  const bulb = await new FakeBulb("bulb-x", "keyXXXXXXXXXXXXX", "pw-x").start();
  cleanups.push(() => bulb.stop());
  bulb.refuse = true;
  let t = 1_000_000;
  const logs: { msg: string; data?: Record<string, unknown> }[] = [];
  let changes = 0;
  const b = new AidotBulb(
    { id: "bulb-x", aesKey: "keyXXXXXXXXXXXXX", password: "pw-x", userId: USER_ID },
    {
      port: bulb.port, reconnectBaseMs: 20, reconnectMaxMs: 40, slowAfterMs: 5_000, unreachableMaxMs: 300, summaryMs: 3_600_000,
      connectTimeoutMs: 300, loginTimeoutMs: 300, heartbeatMs: 60_000, now: () => t,
      log: (msg, data) => logs.push({ msg, data }), onChange: () => changes++,
    },
  );
  cleanups.push(() => b.close());
  b.setHost("127.0.0.1");
  await bulb.waitFor(() => bulb.conns >= 6, 10_000);
  assert.deepEqual(logs.map((l) => l.msg), ["aidot bulb not answering"], "only the change is logged, not each attempt");
  assert.equal(b.unreachableSince, 1_000_000);
  assert.equal(changes, 1);
  assert.equal(b.online, false);

  // Silent for longer than slowAfterMs: the gap between attempts grows past reconnectMaxMs, up to unreachableMaxMs.
  t += 10_000;
  const stamps: number[] = [];
  const from = bulb.conns;
  await until(() => {
    if (bulb.conns > from + stamps.length) stamps.push(Date.now());
    return stamps.length >= 6;
  }, 5000, "slow attempts");
  const gaps = stamps.slice(1).map((x, i) => x - stamps[i]!);
  assert.ok(gaps.at(-1)! >= 200, `retries slowed down (gaps ${gaps.join(", ")} ms)`);
  assert.equal(logs.length, 1);

  // An hour on: one summary with the count, and not another straight after.
  t += 3_600_000;
  let n = bulb.conns;
  await bulb.waitFor(() => bulb.conns > n, 10_000);
  await until(() => logs.length === 2, 1000, "summary");
  assert.equal(logs[1]!.msg, "aidot bulb still not answering");
  assert.ok(Number(logs[1]!.data?.attempts) >= 6, `attempts counted (${logs[1]!.data?.attempts})`);
  assert.equal(logs[1]!.data?.since, new Date(1_000_000).toISOString());
  n = bulb.conns;
  await bulb.waitFor(() => bulb.conns > n, 10_000);
  assert.equal(logs.length, 2);

  // It answers again and a command pokes it: connected at once (no 300 ms wait), the change logged, the date cleared.
  bulb.refuse = false;
  await new Promise((r) => setTimeout(r, 30));
  const t0 = Date.now();
  b.poke(true);
  await until(() => b.online, 10_000, "back online");
  assert.ok(Date.now() - t0 < 200, `reconnected straight away (${Date.now() - t0} ms)`);
  assert.equal(logs.at(-1)!.msg, "aidot bulb answering again");
  assert.equal(b.unreachableSince, undefined);
});

test("lights status says since when a light hasn't answered, and keeps it across restarts", async () => {
  const r = await rig();
  await r.lights.signIn(EMAIL, PASSWORD, "US");
  await until(async () => dev(await r.lights.status(), "bulb-a").online, 10_000, "online");
  await until(async () => dev(await r.lights.status(), "bulb-c").unreachableSince !== undefined, 10_000, "bulb-c marked");
  const st = await r.lights.status();
  const since = dev(st, "bulb-c").unreachableSince!;
  assert.ok(Math.abs(since - Date.now()) < 10_000);
  assert.equal(dev(st, "bulb-c").online, false);
  assert.equal(dev(st, "bulb-a").unreachableSince, undefined);
  await until(() => !!r.store.value && JSON.parse(r.store.value).devices.find((d: any) => d.id === "bulb-c")?.unreachableSince === since, 2000, "persisted");
  assert.equal(JSON.parse(r.store.value!).devices.find((d: any) => d.id === "bulb-a").unreachableSince, undefined);

  // A restart: the old date stays (the bulb is still dead), rather than "since a moment ago".
  await r.lights.close();
  const again = new AidotLights(r.store, r.opts);
  cleanups.push(() => again.close());
  await until(async () => dev(await again.status(), "bulb-a").online, 10_000, "online after restart");
  await new Promise((res) => setTimeout(res, 300));
  assert.equal(dev(await again.status(), "bulb-c").unreachableSince, since);
});
