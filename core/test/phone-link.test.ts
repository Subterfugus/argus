/** What core does for phones' battery and reach: deltas only for the chat a phone shows, the reply so far when it
 *  turns to a chat mid-reply, slower pings in the background, and the Wake-on-LAN details in the welcome. */
import { test } from "node:test";
import assert from "node:assert/strict";
import type { EventMsg } from "@jarvis/protocol";
import { AuthStore } from "../src/auth.ts";
import { Db } from "../src/db.ts";
import { Hub, wantsDelta, type Client } from "../src/server.ts";
import { SettingsStore } from "../src/settings.ts";
import { createLogger } from "../src/util/log.ts";
import { broadcastOf, wakeTargets } from "../src/wake.ts";

function hub(): Hub {
  const db = new Db(":memory:");
  const settings = new SettingsStore(db);
  return new Hub(createLogger("t"), new AuthStore(db, "m".repeat(64)), () => ({ coreVersion: "t", desktopName: "PC", settings: settings.get(), voiceState: "idle" }));
}

function fakeClient(h: Hub, id: string, kind: "android" | "desktop", got: EventMsg[], pings?: string[]): Client {
  const c: Client = {
    id,
    ws: {
      readyState: 1,
      bufferedAmount: 0,
      send: (s: string) => got.push(JSON.parse(s)),
      ping: () => pings?.push(id),
      terminate: () => pings?.push(`${id}:terminated`),
    } as unknown as Client["ws"],
    device: { id: `dev-${id}`, name: id, kind, appVersion: "" },
    auth: kind === "android" ? "device" : "local",
    remote: kind === "android",
    tools: [],
    connectedAt: Date.now(),
    alive: true,
  };
  h.clients.set(c.id, c);
  return c;
}

const asst = (id: string, conversationId: string) => ({ id, conversationId, role: "assistant" as const, text: "", createdAt: 5, toolCalls: [] });
const deltas = (got: EventMsg[]) => got.filter((e) => e.ev === "message.delta").map((e) => (e.data as { delta: string }).delta).join("");

test("wantsDelta: an older app gets every delta; a phone only its chat's, none in the background", () => {
  assert.equal(wantsDelta({}, "a"), true);
  assert.equal(wantsDelta({ view: { conversationId: "a", background: false } }, "a"), true);
  assert.equal(wantsDelta({ view: { conversationId: "a", background: false } }, "b"), false);
  assert.equal(wantsDelta({ view: { conversationId: null, background: false } }, "a"), false);
  assert.equal(wantsDelta({ view: { conversationId: "a", background: true } }, "a"), false);
});

test("deltas skip a phone that shows another chat; done still reaches it; turning to the chat sends the text so far", () => {
  const h = hub();
  const desk: EventMsg[] = [];
  const phone: EventMsg[] = [];
  fakeClient(h, "desk", "desktop", desk);
  const p = fakeClient(h, "phone", "android", phone);
  h.setView(p, { conversationId: "other" });

  h.emit("message.created", asst("m1", "cv1"));
  h.emit("message.delta", { conversationId: "cv1", messageId: "m1", delta: "Hello " });
  h.emit("message.delta", { conversationId: "cv1", messageId: "m1", delta: "there" });
  assert.equal(deltas(desk), "Hello there");
  assert.equal(deltas(phone), "");
  assert.ok(phone.some((e) => e.ev === "message.created"), "message.created still goes");

  // Opens the chat mid-reply: the reply so far, as message.updated, without tool calls (the phone keeps its own).
  h.setView(p, { conversationId: "cv1" });
  const upd = phone.filter((e) => e.ev === "message.updated");
  assert.equal(upd.length, 1);
  const m = upd[0].data as { id: string; text: string; toolCalls?: unknown; createdAt: number };
  assert.equal(m.id, "m1");
  assert.equal(m.text, "Hello there");
  assert.equal(m.toolCalls, undefined);
  assert.equal(m.createdAt, 5);
  // Telling it again changes nothing.
  h.setView(p, { conversationId: "cv1" });
  assert.equal(phone.filter((e) => e.ev === "message.updated").length, 1);

  h.emit("message.delta", { conversationId: "cv1", messageId: "m1", delta: "!" });
  assert.equal(deltas(phone), "!");
  h.emit("message.done", { ...asst("m1", "cv1"), text: "Hello there!" });
  assert.ok(phone.some((e) => e.ev === "message.done"));

  // Finished: nothing left to catch up on.
  h.setView(p, { background: true });
  h.setView(p, { conversationId: "cv1" });
  assert.equal(phone.filter((e) => e.ev === "message.updated").length, 1);
});

test("a phone in the background gets no deltas, then the text so far when it comes back to the chat", () => {
  const h = hub();
  const phone: EventMsg[] = [];
  const p = fakeClient(h, "phone", "android", phone);
  h.setView(p, { conversationId: "cv1" });
  h.emit("message.created", asst("m2", "cv1"));
  h.emit("message.delta", { conversationId: "cv1", messageId: "m2", delta: "a" });
  h.setView(p, { conversationId: "cv1", background: true });
  h.emit("message.delta", { conversationId: "cv1", messageId: "m2", delta: "b" });
  assert.equal(deltas(phone), "a");
  h.setView(p, { conversationId: "cv1" });
  const upd = phone.filter((e) => e.ev === "message.updated");
  assert.equal((upd.at(-1)!.data as { text: string }).text, "ab");
});

test("client.view is answered (older cores say unknown method; the phone treats any answer as alive)", async () => {
  const h = hub();
  const handlers = (h as unknown as { handlers: Map<string, (p: unknown, c: Client) => unknown> }).handlers;
  const p = fakeClient(h, "phone", "android", []);
  assert.deepEqual(await handlers.get("client.view")!({ conversationId: "x".repeat(500) }, p), { ok: true });
  assert.equal(p.view?.conversationId?.length, 200);
  assert.equal(p.view?.background, false);
});

test("heartbeat: a background phone is pinged every other beat and still dropped when silent", () => {
  const h = hub();
  const pings: string[] = [];
  const fg = fakeClient(h, "fg", "android", [], pings);
  const bg = fakeClient(h, "bg", "android", [], pings);
  fg.view = { conversationId: null, background: false };
  bg.view = { conversationId: null, background: true };
  h.heartbeat(); // beat 1: bg skipped
  assert.deepEqual(pings, ["fg"]);
  fg.alive = true;
  h.heartbeat(); // beat 2: both pinged
  assert.deepEqual(pings, ["fg", "fg", "bg"]);
  fg.alive = true;
  h.heartbeat(); // beat 3: bg skipped, not yet judged
  assert.ok(!pings.includes("bg:terminated"));
  h.heartbeat(); // beat 4: bg never answered
  assert.ok(pings.includes("bg:terminated"));
});

test("broadcastOf and wakeTargets", () => {
  assert.equal(broadcastOf("192.168.1.20", "255.255.255.0"), "192.168.1.255");
  assert.equal(broadcastOf("10.0.5.9", "255.255.0.0"), "10.0.255.255");
  assert.equal(broadcastOf("bad", "255.255.255.0"), null);
  const t = wakeTargets({
    Ethernet: [
      { address: "192.168.1.20", netmask: "255.255.255.0", family: "IPv4", mac: "AA:BB:CC:DD:EE:FF", internal: false, cidr: null },
      { address: "fe80::1", netmask: "ffff:ffff:ffff:ffff::", family: "IPv6", mac: "AA:BB:CC:DD:EE:FF", internal: false, cidr: null, scopeid: 1 },
    ],
    "vEthernet (WSL)": [{ address: "172.20.0.1", netmask: "255.255.240.0", family: "IPv4", mac: "00:15:5d:00:00:01", internal: false, cidr: null }],
    Tailscale: [{ address: "100.101.1.2", netmask: "255.192.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: false, cidr: null }],
    "Loopback Pseudo-Interface 1": [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: null }],
  } as never);
  assert.deepEqual(t, [{ mac: "aa:bb:cc:dd:ee:ff", address: "192.168.1.20", broadcast: "192.168.1.255" }]);
});

test("a text's phone budget covers the phone's 5 s Undo and the network wait", async () => {
  const { phoneInvokeTimeoutMs } = await import("../src/tools/runner.ts");
  assert.equal(phoneInvokeTimeoutMs("phone_send_sms", {}), 40_000);
  assert.equal(phoneInvokeTimeoutMs("phone_call", {}), 25_000);
  assert.equal(phoneInvokeTimeoutMs("phone_shell", { timeout_seconds: 60 }), 70_000);
});

test("phone bursts combine after the first token and flush before snapshots and completion", () => {
  const h = hub();
  const phone: EventMsg[] = [], desktop: EventMsg[] = [];
  const p = fakeClient(h, "phone", "android", phone);
  fakeClient(h, "pc", "desktop", desktop);
  h.setView(p, { conversationId: "cv1" });
  const message = asst("reply", "cv1");
  h.emit("message.created", message);
  for (const delta of "abcdef") h.emit("message.delta", { conversationId: "cv1", messageId: "reply", delta });
  assert.ok(deltas(phone).startsWith("a"));
  h.emit("message.done", { ...message, text: "abcdef" });
  assert.equal(deltas(phone), "abcdef");
  assert.equal(deltas(desktop), "abcdef");
  assert.equal(phone.at(-1)?.ev, "message.done");
  assert.ok(phone.length < desktop.length);
});
