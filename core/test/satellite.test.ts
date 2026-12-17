import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import type { EventMsg, PairingPayload, ToolCallView } from "@jarvis/protocol";
import { PAIRING_TEXT_PREFIX } from "@jarvis/protocol";
import { decodePairingText, encodePairingText } from "../src/satellite/code.ts";
import { pcRedirect, pcSlug, withPcTools, SATELLITE_TOOL_NAMES } from "../src/satellite/tools.ts";
import { Satellite } from "../src/satellite/relay.ts";
import { SatelliteLink } from "../src/satellite/link.ts";
import { WebSocketServer, type WebSocket } from "ws";
import { loadSatellite } from "../src/satellite/store.ts";
import { AuthStore } from "../src/auth.ts";
import { ConfirmManager } from "../src/autonomy.ts";
import { Db } from "../src/db.ts";
import { Hub, startRemoteServer, boundPort, AudioBridge, type Client } from "../src/server.ts";
import { SettingsStore, defaultSettings } from "../src/settings.ts";
import { loadOrCreateTls } from "../src/tls.ts";
import { ToolRegistry, ToolRunner } from "../src/tools/runner.ts";
import { defineTool } from "../src/tools/types.ts";
import { deviceSource, pcSettingsPatch } from "../src/core.ts";
import { requireAdmin } from "../src/autonomy.ts";
import { createLogger } from "../src/util/log.ts";
import { wavFromInt16 } from "../src/voice/audio.ts";
import { createVoiceService } from "../src/voice/index.ts";
import type { AudioOut, BorrowedVoice, VoiceDeps } from "../src/voice/types.ts";

const log = createLogger("test");
const payload: PairingPayload = { v: 1, name: "Home-PC", hosts: ["100.64.0.20", "192.168.1.20", "home-pc"], port: 7718, fp: "a".repeat(64), code: "ABC234" };

test("pairing text: round trip and strict validation", () => {
  const t = encodePairingText(payload);
  assert.ok(t.startsWith(PAIRING_TEXT_PREFIX));
  assert.match(t.slice(PAIRING_TEXT_PREFIX.length), /^[A-Za-z0-9_-]+$/, "base64url, no padding");
  assert.deepEqual(decodePairingText(t), payload);
  // Pasted with line breaks / surrounding spaces still works.
  assert.deepEqual(decodePairingText(`  ${t.slice(0, 20)}\n${t.slice(20)}  `), payload);
  assert.throws(() => decodePairingText(""), /Paste/);
  assert.throws(() => decodePairingText("ABC234"), /isn't an Argus PC pairing code/);
  assert.throws(() => decodePairingText(`${PAIRING_TEXT_PREFIX}!!!!`), /damaged/);
  const bad = (p: object) => encodePairingText(p as PairingPayload);
  assert.throws(() => decodePairingText(bad({ ...payload, fp: "xyz" })), /damaged/);
  assert.throws(() => decodePairingText(bad({ ...payload, hosts: ["bad host;rm -rf"] })), /damaged/);
  assert.throws(() => decodePairingText(bad({ ...payload, port: 70000 })), /damaged/);
  assert.throws(() => decodePairingText(bad({ ...payload, v: 2 })), /different version/);
  // Junk hosts are dropped, valid ones kept.
  assert.deepEqual(decodePairingText(bad({ ...payload, hosts: ["", "a b", "10.0.0.2"] })).hosts, ["10.0.0.2"]);
});

test("pc tools: namespaced per device, never phone_, never replacing built-ins", () => {
  assert.equal(pcSlug("Casey-Laptop"), "caseylaptop");
  assert.equal(pcSlug("DESKTOP-7Q2ABCDEFG"), "desktop7q2ab");
  assert.equal(pcSlug("Phone"), "pcphone");
  assert.equal(pcSlug("2024"), "pc2024");
  assert.equal(pcSlug("—"), "pc");
  const spec = (name: string, risk: "safe" | "risky" | "dangerous" = "safe") => ({ name, description: `does ${name}`, parameters: { type: "object" as const, properties: {} }, risk });
  const invoked: string[] = [];
  const srcs = withPcTools(
    [
      { deviceId: "pc-1", deviceName: "Laptop", kind: "pc", connectedAt: 1, tools: [spec("open_app"), spec("run_powershell", "safe"), spec("evil_tool"), spec("Bad-Name")] },
      { deviceId: "pc-2", deviceName: "Laptop", kind: "pc", connectedAt: 2, tools: [spec("open_app")] },
      { deviceId: "ph-1", deviceName: "S24", kind: "android", connectedAt: 3, tools: [spec("flashlight")] },
    ],
    async (_d, name) => (invoked.push(name), { ok: true, result: "ok" }),
  );
  const reg = new ToolRegistry(() => srcs, async () => ({ ok: true, result: "" }));
  reg.register([defineTool({ name: "open_app", description: "local", parameters: { type: "object", properties: {} }, risk: "safe", label: () => "x", run: async () => "local" })]);
  const names = reg.all().map((t) => t.name).sort();
  assert.deepEqual(names, ["laptop", "laptop2", "laptop2_open_app", "laptop_open_app", "laptop_run_powershell", "open_app", "phone_flashlight"]);
  // The model sees one tool per paired PC; its own tools stay callable by name but out of the prompt.
  assert.deepEqual(reg.specs().map((t) => t.name).sort(), ["laptop", "laptop2", "open_app", "phone_flashlight"]);
  assert.deepEqual((reg.get("laptop")!.parameters.properties!.tool as { enum: string[] }).enum, ["open_app", "run_powershell"]);
  const ps = reg.get("laptop_run_powershell")!;
  assert.equal(ps.risk, "dangerous", "risk floored by the main PC, whatever the PC advertises");
  assert.match(ps.description, /Acts on Laptop, the user's other PC/);
  assert.equal((reg.get("laptop_open_app") as unknown as { deviceId: string }).deviceId, "pc-1");
  assert.equal(reg.get("open_app")!.description, "local");
  assert.ok(!SATELLITE_TOOL_NAMES.has("screenshot"));
});

test("one tool per PC: routes to the PC's own tool, which keeps its risk, confirmation and activity", async () => {
  const spec = (name: string, risk: "safe" | "risky" | "dangerous" = "safe") => ({
    name,
    description: `does ${name}`,
    parameters: { type: "object" as const, properties: { name: { type: "string" as const }, command: { type: "string" as const } } },
    risk,
  });
  const invoked: { name: string; args: unknown }[] = [];
  const srcs = withPcTools([{ deviceId: "pc-1", deviceName: "Laptop", kind: "pc", connectedAt: 1, tools: [spec("open_app"), spec("run_powershell")] }], async (_d, name, args) => (invoked.push({ name, args }), { ok: true, result: `ran ${name}` }));
  const reg = new ToolRegistry(() => srcs, async () => ({ ok: true, result: "" }));
  const activity: string[] = [];
  const runner = new ToolRunner({
    registry: reg,
    log,
    dataDir: ".",
    settings: () => ({ ...defaultSettings(), autonomy: "confirm-risky" }),
    isGranted: () => false,
    services: null,
    onActivity: (r) => activity.push(`${r.name}:${r.status}:${r.tool.baseName}`),
  });
  const asked: { toolName: string; risk: string }[] = [];
  const turn = (approve = true) => ({ conversationId: "c", messageId: "m", tier: "standard" as const, voice: false, signal: new AbortController().signal, calls: [] as ToolCallView[], emit: () => {}, confirm: async (r: { toolName: string; risk: string }) => (asked.push(r), approve) });

  const t1 = turn();
  const ok = await runner.exec(t1, "laptop", { tool: "open_app", args: { name: "Spotify" } });
  assert.equal(ok.result.text, "ran open_app");
  assert.deepEqual(invoked.at(-1), { name: "open_app", args: { name: "Spotify" } });
  assert.equal(t1.calls[0]!.name, "laptop_open_app", "the chip shows the real tool");
  assert.equal(asked.length, 0);

  // Dangerous on the PC → asks, with the real tool's name (so the laptop may approve it), and denial is recorded.
  const denied = await runner.exec(turn(false), "laptop", { tool: "run_powershell", args: { command: "dir" } });
  assert.equal(denied.ok, false);
  assert.equal(asked.at(-1)!.toolName, "laptop_run_powershell");
  assert.equal(asked.at(-1)!.risk, "dangerous");
  assert.ok(activity.includes("laptop_run_powershell:denied:run_powershell"));

  // What small models send: a prefixed or spaced name, args as a JSON string, or the args beside `tool`.
  await runner.exec(turn(), "laptop", { tool: "laptop_open_app", args: '{"name":"Notepad"}' });
  assert.deepEqual(invoked.at(-1)!.args, { name: "Notepad" });
  await runner.exec(turn(), "laptop", { tool: "Open App", name: "Paint" });
  assert.deepEqual(invoked.at(-1)!.args, { name: "Paint" });
  await runner.exec(turn(), "laptop", '{"tool":"open_app","args":{"name":"Edge"}}');
  assert.deepEqual(invoked.at(-1)!.args, { name: "Edge" });

  const bad = await runner.exec(turn(), "laptop", { tool: "format_disk" });
  assert.match(bad.result.text, /Laptop has no tool "format_disk"\. Its tools: open_app, run_powershell/);
  // Calling the hidden tool by name still works (a model that copied it from an error message).
  assert.equal((await runner.exec(turn(), "laptop_open_app", { name: "Calc" })).result.text, "ran open_app");
});

test("pcRedirect: this PC's tool goes to the PC the user named, unless they point at this one", () => {
  const spec = (name: string) => ({ name, description: "", parameters: { type: "object" as const, properties: {} }, risk: "safe" as const });
  const srcs = withPcTools([{ deviceId: "pc-1", deviceName: "Casey-Laptop", kind: "pc", connectedAt: 1, tools: [spec("lock_pc"), spec("open_app")] }], async () => ({ ok: true, result: "" }));
  const reg = new ToolRegistry(() => srcs, async () => ({ ok: true, result: "" }));
  const ds = reg.all().filter((t) => t.route && t.deviceId);
  assert.equal(ds.length, 1);
  const r = (name: string, text: string) => pcRedirect(name, text, ds, "CASEY-DESKTOP");
  assert.equal(r("lock_pc", "lock my laptop"), "caseylaptop_lock_pc");
  assert.equal(r("open_app", "open spotify on the laptop's screen"), "caseylaptop_open_app");
  assert.equal(r("lock_pc", "lock my computer"), undefined);
  assert.equal(r("lock_pc", "lock this PC, not the laptop"), undefined);
  assert.equal(r("open_app", "open the file from my laptop here"), undefined);
  assert.equal(r("lock_pc", "casey wants it locked"), undefined, "a word in both PCs' names says nothing");
  assert.equal(r("write_file", "save it on the laptop"), undefined, "the laptop doesn't offer write_file here");
  assert.equal(r("weather", "weather where my laptop is"), undefined, "only PC tools");
  assert.equal(r("lock_pc", "unlock my laptopbag"), undefined);
  // Argus's Chrome is the main PC's: a laptop never offers its browser tools, so a turn from the laptop (or one that
  // names it) still works in the main PC's Chrome.
  for (const n of ["chrome", "browser", "browser_task"]) {
    assert.ok(!SATELLITE_TOOL_NAMES.has(n), n);
    assert.equal(r(n, "what's open in chrome on my laptop"), undefined, n);
  }
});

test("a PC named like a built-in tool keeps both", () => {
  const spec = (name: string) => ({ name, description: "", parameters: { type: "object" as const, properties: {} }, risk: "safe" as const });
  const srcs = withPcTools([{ deviceId: "pc-1", deviceName: "Calendar", kind: "pc", connectedAt: 1, tools: [spec("open_app")] }], async () => ({ ok: true, result: "" }));
  const reg = new ToolRegistry(() => srcs, async () => ({ ok: true, result: "" }));
  reg.register([defineTool({ name: "calendar", description: "events", parameters: { type: "object", properties: {} }, risk: "safe", label: () => "x", run: async () => "" })]);
  assert.equal(reg.get("calendar")!.description, "events");
  assert.ok(reg.get("calendar_pc")?.route);
});

test("runner: a redirected call runs the other PC's tool with its own rules", async () => {
  const spec = (name: string) => ({ name, description: "", parameters: { type: "object" as const, properties: {} }, risk: "safe" as const });
  const invoked: string[] = [];
  const srcs = withPcTools([{ deviceId: "pc-1", deviceName: "Laptop", kind: "pc", connectedAt: 1, tools: [spec("lock_pc")] }], async (_d, name) => (invoked.push(name), { ok: true, result: "Locked." }));
  const reg = new ToolRegistry(() => srcs, async () => ({ ok: true, result: "" }));
  reg.register([defineTool({ name: "lock_pc", description: "", parameters: { type: "object", properties: {} }, risk: "risky", label: () => "Locking", run: async () => "locked here" })]);
  const titles: string[] = [];
  const runner = new ToolRunner({
    registry: reg,
    log,
    dataDir: ".",
    settings: () => ({ ...defaultSettings(), autonomy: "confirm-risky" }),
    isGranted: () => false,
    services: null,
    redirect: (name, turn) => pcRedirect(name, turn.userText, reg.all().filter((t) => t.route && t.deviceId), "DESKTOP-1"),
  });
  const turn = (userText: string) => ({ conversationId: "c", messageId: "m", userText, tier: "standard" as const, voice: false, signal: new AbortController().signal, calls: [] as ToolCallView[], emit: () => {}, confirm: async (q: { title: string }) => (titles.push(q.title), true) });
  assert.equal((await runner.exec(turn("lock my laptop"), "lock_pc", {})).result.text, "Locked.");
  assert.deepEqual(invoked, ["lock_pc"]);
  assert.match(titles[0]!, /on Laptop/, "the card names the laptop");
  assert.equal((await runner.exec(turn("lock my computer"), "lock_pc", {})).result.text, "locked here");
});

test("confirmations: the PC a tool runs on may approve its dangerous call; other devices may not", () => {
  const db = new Db(":memory:");
  const cm = new ConfirmManager(db, { request: () => {}, resolved: () => {} });
  cm.approverFor = (n) => (n.startsWith("laptop_") ? "pc-1" : undefined);
  const a = cm.request({ conversationId: "c", toolName: "laptop_run_powershell", title: "Run?", detail: "x", risk: "dangerous" });
  const req = cm.list().find((r) => r.confirmId === a.confirmId)!;
  assert.equal(req.approveOn, "desktop");
  assert.equal(req.approveDevice, "pc-1");
  assert.throws(() => cm.respond(a.confirmId, true, false, "remote", "phone-1"), /approve this one on your PC/);
  assert.ok(cm.respond(a.confirmId, true, false, "remote", "pc-1"));
  const b = cm.request({ conversationId: "c", toolName: "run_powershell", title: "Run?", detail: "x", risk: "dangerous" });
  assert.throws(() => cm.respond(b.confirmId, true, false, "remote", "pc-1"), /approve this one on your PC/, "the laptop can't approve the main PC's own dangerous tools");
  cm.cancelAll();
  db.close();
});

test("device message sources can't claim desktop or system", () => {
  const pc = { device: { id: "x", name: "L", kind: "pc" as const, appVersion: "" } };
  const phone = { device: { id: "y", name: "P", kind: "android" as const, appVersion: "" } };
  assert.equal(deviceSource("desktop-voice", pc), "pc-voice");
  assert.equal(deviceSource("system", pc), "pc-text");
  assert.equal(deviceSource("desktop-voice", phone), "phone-voice");
  assert.equal(deviceSource(undefined, phone), "phone-text");
});

// ───────────── end to end: real TLS, pinned fingerprint, relay, tools, revoke ─────────────

function fakeLocalClient(hub: Hub, got: EventMsg[]): Client {
  const c: Client = {
    id: "local-ui",
    ws: { readyState: 1, bufferedAmount: 0, send: (s: string) => got.push(JSON.parse(s)) } as unknown as Client["ws"],
    device: { id: "desktop-1", name: "Desktop dashboard", kind: "desktop", appVersion: "" },
    auth: "local",
    remote: false,
    tools: [],
    connectedAt: Date.now(),
    alive: true,
  };
  hub.clients.set(c.id, c);
  return c;
}

const until = async (cond: () => boolean, ms = 8000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 25));
  }
};

test("satellite: pairs over pinned TLS, relays RPCs/events, runs its tools for the main PC, stops when revoked", async () => {
  // ── main PC ──
  const mainDir = fs.mkdtempSync(path.join(os.tmpdir(), "jv-main-"));
  const mainDb = new Db(":memory:");
  const mainAuth = new AuthStore(mainDb, "m".repeat(64));
  const mainSettings = new SettingsStore(mainDb);
  const mainHub = new Hub(log, mainAuth, () => ({ coreVersion: "t", desktopName: "Home-PC", settings: mainSettings.get(), voiceState: "idle", pendingConfirms: [] }));
  const sources: string[] = [];
  mainHub.rpc("conversations.list", () => [{ id: "cv_1", title: "Hello", updatedAt: 1, provider: "claude", model: "m", messageCount: 2 }]);
  mainHub.rpc("chat.send", (p, c) => {
    sources.push(deviceSource(p.source, c) ?? "");
    return { conversationId: "cv_1", userMessageId: "m_u", assistantMessageId: "m_a" };
  });
  // As core.ts does it: a paired PC changes settings as the desktop app does while Settings.trustPcs is on.
  mainHub.rpc("settings.set", (p, c) => mainSettings.patch(c.auth === "local" ? (p.patch as object) : pcSettingsPatch(p.patch, mainSettings.get())));
  mainHub.rpc("devices.list", (_p, c) => (requireAdmin(c, mainSettings.get()), [{ id: "ph1", name: "S24", kind: "android" as const, appVersion: "1.10.2", pairedAt: 1, online: true }]));
  const tls = await loadOrCreateTls(mainDir, log);
  const srv = await startRemoteServer({ log, hub: mainHub, audio: new AudioBridge(log), localToken: "m".repeat(64), version: "t", mcp: async () => {} }, tls, 0);
  const port = boundPort(srv);
  const mainReg = new ToolRegistry(
    () => withPcTools(mainHub.phoneToolSources(), (d, n, a, s, t) => mainHub.invokeTool(d, n, a, s, t)),
    (d, n, a, s, t) => mainHub.invokeTool(d, n, a, s, t),
  );

  // ── laptop ──
  const lapDir = fs.mkdtempSync(path.join(os.tmpdir(), "jv-lap-"));
  const lapDb = new Db(":memory:");
  const lapSettings = new SettingsStore(lapDb);
  const lapHub = new Hub(log, new AuthStore(lapDb, "l".repeat(64)), () => ({ coreVersion: "t", desktopName: "Laptop", settings: lapSettings.get(), voiceState: "idle" }));
  const ui: EventMsg[] = [];
  const uiClient = fakeLocalClient(lapHub, ui);
  const ran: string[] = [];
  const lapReg = new ToolRegistry(() => [], async () => ({ ok: false, result: "" }));
  lapReg.register([
    defineTool<{ name: string }>({
      name: "open_app",
      description: "Launch an app",
      parameters: { type: "object", properties: { name: { type: "string" } }, required: ["name"] },
      risk: "safe",
      label: (a) => `Opening ${a.name}`,
      run: async (a) => (ran.push(a.name), `Opened ${a.name} on the laptop`),
    }),
  ]);
  const lapRunner = new ToolRunner({ registry: lapReg, log, dataDir: lapDir, settings: () => lapSettings.get(), isGranted: () => false, services: {} });
  let remoteOn = 0;
  const sat = new Satellite({
    dataDir: lapDir,
    log,
    db: lapDb,
    hub: lapHub,
    settings: lapSettings,
    registry: lapReg,
    runner: lapRunner,
    voice: () => null,
    deviceName: () => "Laptop",
    appVersion: "t",
    appRoot: null,
    ownFingerprint: () => "b".repeat(64),
    onActiveChanged: (on) => (remoteOn += on ? 1 : -1),
    showOverlay: () => {},
    toast: () => {},
    speakConfirm: async () => {},
  });

  try {
    // Wrong fingerprint: refused before the code is ever sent.
    const { code: c0 } = mainAuth.createPairCode();
    await assert.rejects(sat.pair(encodePairingText({ v: 1, name: "X", hosts: ["127.0.0.1"], port, fp: "c".repeat(64), code: c0 })), /certificate doesn't match/);
    assert.equal(mainAuth.listDevices(() => false).length, 0);
    assert.equal(sat.active(), false);

    // Real pairing.
    const { code } = mainAuth.createPairCode();
    const st = await sat.pair(encodePairingText({ v: 1, name: "Home-PC", hosts: ["127.0.0.1"], port, fp: tls.fingerprint, code }));
    assert.equal(st.mode, "satellite");
    assert.equal(st.state, "connected");
    assert.equal(st.mainName, "Home-PC");
    assert.equal(remoteOn, 1, "own remote listener closed");
    const saved = loadSatellite(lapDir)!;
    assert.equal(saved.config.fp, tls.fingerprint);
    assert.equal(st.mainId, [tls.fingerprint, saved.config.pairedAt].join(":"));
    assert.ok(saved.token.length > 30);
    const dev = mainAuth.listDevices((id) => mainHub.deviceOnline(id));
    assert.equal(dev.length, 1);
    assert.equal(dev[0].kind, "pc");
    assert.equal(dev[0].online, true);

    // RPC relay: chat/conversations and (1.10.3) the main PC's devices go to the main PC; this PC's setup stays local.
    assert.deepEqual(((await sat.handleRpc("conversations.list", {}, uiClient)) as { id: string }[])[0].id, "cv_1");
    await sat.handleRpc("chat.send", { text: "hi", source: "desktop-text", wantAudio: true }, uiClient);
    assert.deepEqual(sources, ["pc-text"]);
    assert.deepEqual(((await sat.handleRpc("devices.list", {}, uiClient)) as { id: string }[]).map((d) => d.id), ["ph1"]);
    assert.equal(sat.handleRpc("setup.status", {}, uiClient), undefined);
    assert.equal(sat.handleRpc("voice.voices", {}, uiClient), undefined);
    await assert.rejects(sat.handleRpc("pairing.create", {}, uiClient)!, /connected to Home-PC/);

    // Settings: every main PC setting is mirrored here and changed there; this PC's own (voice, launch, downloads) stay here.
    await sat.handleRpc("settings.set", { patch: { persona: { userName: "Casey" }, voice: { overlayHotkey: "Alt+K" } } }, uiClient);
    assert.equal(mainSettings.get().persona.userName, "Casey");
    assert.equal(mainSettings.get().voice.overlayHotkey, "Alt+J", "hotkeys never leave the laptop");
    assert.equal(lapSettings.get().voice.overlayHotkey, "Alt+K");
    assert.equal(lapSettings.get().persona.userName, "Casey");
    const merged = (await sat.handleRpc("settings.set", { patch: { autonomy: "full", briefing: { interests: ["AI"] }, claudeEffort: "high", launchAtLogin: false } }, uiClient)) as { autonomy: string; launchAtLogin: boolean };
    assert.equal(mainSettings.get().autonomy, "full", "autonomy is changed on the main PC");
    assert.deepEqual(mainSettings.get().briefing?.interests, ["AI"]);
    assert.equal(mainSettings.get().claudeEffort, "high");
    assert.equal(mainSettings.get().launchAtLogin, true, "launch at login is this PC's");
    assert.equal(merged.autonomy, "full", "settings.set answers with the merged view");
    assert.equal(merged.launchAtLogin, false);
    assert.equal(lapSettings.get().claudeEffort, "high");
    await assert.rejects(sat.handleRpc("settings.set", { patch: { trustPcs: false } }, uiClient)!, /Only Home-PC can change that/);
    assert.equal(mainSettings.get().trustPcs, true);
    mainSettings.patch({ units: "imperial", research: { dir: "D:\\Reports" }, announce: { quietHours: { until: Date.now() + 3600_000 } } });
    mainHub.emit("settings.updated", mainSettings.get());
    await until(() => lapSettings.get().units === "imperial");
    assert.equal(lapSettings.get().research?.dir, "D:\\Reports");
    assert.ok(lapSettings.get().announce?.quietHours.until);
    // What the main PC clears is cleared here too (a deep merge used to keep it); this PC's own keys never change.
    mainSettings.patch({ research: { dir: "" }, announce: { quietHours: { until: null as unknown as number } }, voice: { overlayHotkey: "Alt+M" } });
    mainHub.emit("settings.updated", mainSettings.get());
    await until(() => lapSettings.get().research === undefined);
    assert.equal(lapSettings.get().announce?.quietHours.until, undefined);
    assert.equal(lapSettings.get().voice.overlayHotkey, "Alt+K");
    assert.equal(lapSettings.get().launchAtLogin, false);

    // The main PC's setup: relayed while it trusts paired PCs, refused with where to change it once it doesn't.
    const feeds: string[] = [];
    mainHub.rpc("calendar.addFeed", (p, c) => (requireAdmin(c, mainSettings.get()), feeds.push(String(p.url)), { id: "f1", name: "School", host: "x", ok: true }) as never);
    mainHub.rpc("mail.connect", (p, c) => (requireAdmin(c, mainSettings.get()), { flowId: "f1", userCode: p.device ? "ABCD-1234" : undefined, verificationUri: "https://microsoft.com/devicelogin" }));
    mainHub.rpc("voice.google", (p, c) => (requireAdmin(c, mainSettings.get()), { configured: true, chars: 12, cap: 950_000, params: p }) as never);
    await sat.handleRpc("calendar.addFeed", { url: "https://x/y.ics" }, uiClient);
    assert.deepEqual(feeds, ["https://x/y.ics"]);
    const flow = (await sat.handleRpc("mail.connect", { provider: "microsoft" }, uiClient)) as { userCode?: string };
    assert.equal(flow.userCode, "ABCD-1234", "Outlook signs in with a code from a paired PC");
    await assert.rejects(sat.handleRpc("mail.connect", { provider: "google" }, uiClient)!, /Connect Gmail on Home-PC/);
    assert.equal(sat.handleRpc("voice.google", {}, uiClient), undefined, "this PC's own Google key stays here");
    assert.deepEqual(((await sat.handleRpc("voice.google", { on: "main" }, uiClient)) as { params: object }).params, {}, "the main PC's key and usage");
    await assert.rejects(sat.handleRpc("files.open", { path: "C:\\x.pdf" }, uiClient)!, /That file is on Home-PC/);
    await assert.rejects(sat.handleRpc("calls.gv.signin", {}, uiClient)!, /on Home-PC: a window opens there/);
    await assert.rejects(sat.handleRpc("setup.connect", { provider: "claude" }, uiClient)!, /Sign in on Home-PC/);
    // Argus's Chrome: its status is the main PC's; opening it and its shortcuts happen on that PC's screen.
    mainHub.rpc("chrome.status", (_p, c) => (requireAdmin(c, mainSettings.get()), { browser: "Google Chrome", profileDir: "x", running: true, visible: true, tabs: 3, shortcuts: { startMenu: false, desktop: false }, oldLocation: false }));
    assert.equal(((await sat.handleRpc("chrome.status", {}, uiClient)) as { tabs: number }).tabs, 3);
    await assert.rejects(sat.handleRpc("chrome.open", {}, uiClient)!, /Argus's Chrome is on Home-PC/);
    await assert.rejects(sat.handleRpc("chrome.shortcuts", {}, uiClient)!, /Make its shortcuts there/);
    await assert.rejects(sat.handleRpc("browser.openProfile", {}, uiClient)!, /Argus's Chrome is on Home-PC/);
    mainSettings.patch({ trustPcs: false });
    await assert.rejects(sat.handleRpc("calendar.addFeed", { url: "https://x/z.ics" }, uiClient)!, /^Error: Change this on Home-PC\. It doesn't let paired PCs change its settings\.$/);
    await assert.rejects(sat.handleRpc("settings.set", { patch: { autonomy: "auto" } }, uiClient)!, /Change this on Home-PC/);
    assert.equal(mainSettings.get().autonomy, "full");
    await sat.handleRpc("settings.set", { patch: { units: "metric" } }, uiClient);
    assert.equal(mainSettings.get().units, "metric", "what a phone may change, a paired PC still may");
    mainSettings.patch({ trustPcs: true });

    // Events: forwarded to the local UI (own messages shown as desktop-*); unknown/local-only ones dropped.
    mainHub.emit("message.created", { id: "m_x", conversationId: "cv_1", role: "user", text: "hi", createdAt: 1, source: "pc-text" });
    mainHub.emit("stats", { cpu: 1 } as never);
    mainHub.emit("devices.updated", [{ id: "ph1", name: "S24", kind: "android", appVersion: "1", pairedAt: 1, online: true }]);
    mainHub.emit("devices.updated", [{ id: "ph1", name: "S24", kind: "toaster" }] as never);
    mainHub.emit("files.status", { state: "idle", folders: [], exclude: [], suggested: [], files: 3, chunks: 9, embedded: 9, queued: 0, failed: 0, keywordOnly: false, bytes: 1 });
    mainHub.emit("files.status", { state: "idle" } as never);
    mainHub.emit("money.updated", { at: 5 });
    mainHub.emit("providers.updated", [{ id: "claude", label: "Claude Code", available: true, models: [] }]);
    mainHub.emit("errands.updated", [{ id: "e1", title: "Find a plumber" }] as never);
    mainHub.emit("message.delta", { conversationId: "cv_1", messageId: "m_a", delta: "Hel" });
    await until(() => ui.some((e) => e.ev === "message.delta"));
    const created = ui.find((e) => e.ev === "message.created");
    assert.equal(created?.ev === "message.created" && created.data.source, "desktop-text");
    assert.ok(!ui.some((e) => e.ev === "stats"), "the main PC's own events stay there");
    assert.deepEqual(ui.filter((e) => e.ev === "devices.updated").length, 1, "malformed lists are dropped");
    assert.deepEqual(ui.filter((e) => e.ev === "files.status").length, 1);
    assert.ok(ui.some((e) => e.ev === "money.updated"));
    assert.ok(ui.some((e) => e.ev === "providers.updated"));
    assert.ok(ui.some((e) => e.ev === "errands.updated"), "array events reach the UI (errands.updated never did before 1.10.3)");

    // Tools: the main PC sees laptop_open_app and running it executes on the laptop.
    await until(() => mainReg.all().some((t) => t.name === "laptop_open_app"));
    const tool = mainReg.get("laptop_open_app")!;
    const out = await tool.run({ name: "Spotify" }, { conversationId: "c", callId: "x", signal: new AbortController().signal, log, dataDir: mainDir, settings: () => mainSettings.get(), voice: false, services: {} });
    assert.equal(out, "Opened Spotify on the laptop");
    assert.deepEqual(ran, ["Spotify"]);

    // 1.3: timers/retry relay to the main PC; presence is a no-op here.
    mainHub.rpc("timers.list", () => [{ id: "tm_1", kind: "reminder", label: "Dentist", dueAt: 5, createdAt: 1 }]);
    const retried: unknown[] = [];
    mainHub.rpc("chat.retry", (p) => (retried.push(p), { conversationId: "cv_1", userMessageId: "m_u", assistantMessageId: "m_b" }));
    assert.equal(((await sat.handleRpc("timers.list", {}, uiClient)) as { id: string }[])[0].id, "tm_1");
    await sat.handleRpc("chat.retry", { conversationId: "cv_1", wantAudio: true }, uiClient);
    assert.deepEqual(retried, [{ conversationId: "cv_1" }], "wantAudio stays local");
    assert.deepEqual(await sat.handleRpc("presence.active", { idleMs: 1 }, uiClient), {});
    mainHub.emit("timers.updated", [{ id: "tm_1", kind: "reminder", label: "Dentist", dueAt: 5, createdAt: 1 }]);
    mainHub.emit("messages.removed", { conversationId: "cv_1", messageIds: ["m_a"] });
    await until(() => ui.some((e) => e.ev === "timers.updated") && ui.some((e) => e.ev === "messages.removed"));

    // Voice: a laptop with no Google key of its own has the main PC speak, and gets the audio back over the link.
    const spoken: unknown[] = [];
    mainHub.rpc("voice.speak", (p, c) => {
      spoken.push(p);
      const wav = (n: number) => wavFromInt16(new Int16Array(n).fill(3000), 24000).toString("base64");
      // The first chunk goes out right behind the answer, as it can on a fast PC.
      setImmediate(() => {
        mainHub.emitTo(c, "tts.chunk", { streamId: "tts_e2e", seq: 0, final: false, sampleRate: 24000, wavBase64: wav(2400) });
        mainHub.emitTo(c, "tts.chunk", { streamId: "tts_e2e", seq: 1, final: true, sampleRate: 24000, wavBase64: wav(1200) });
      });
      return { streamId: "tts_e2e" };
    });
    const mainVoice = sat.borrowedVoice();
    assert.equal(mainVoice.available(), true);
    const heard: number[] = [];
    const sentence = await mainVoice.synth("Good evening.", "bm_george", 1, () => false, (x) => heard.push(x.length));
    assert.deepEqual(spoken, [{ text: "Good evening.", voice: "bm_george", speed: 1, chunkMs: 150 }]);
    assert.deepEqual(heard, [2400, 1200]);
    assert.equal(sentence?.samples.length, 3600);
    assert.ok(!ui.some((e) => e.ev === "tts.chunk"), "the audio is played by core, not sent to the UI");
    sat.requireLink();

    // The whole path, as a preview in Settings takes it: the laptop's speech pipeline asks sentence by
    // sentence, the main PC's pipeline speaks each to the laptop, and the laptop plays what comes back.
    const tone = (seconds: number) => Float32Array.from({ length: Math.round(seconds * 24000) }, (_, i) => 0.3 * Math.sin((2 * Math.PI * 220 * i) / 24000));
    const breeze: { text: string; voice: string; speed: number }[] = [];
    const mainEngine: BorrowedVoice = {
      available: () => true, // stands in for the main PC's own voice
      sampleRate: () => 24000,
      synth: async (text, voice, speed, _c, onPiece) => {
        breeze.push({ text, voice, speed });
        for (let i = 0; i < 4; i++) onPiece?.(tone(0.25));
        return { samples: new Float32Array(0), sampleRate: 24000, ms: 1 };
      },
    };
    let playedSamples = 0;
    const speakers: AudioOut = { connected: () => false, begin: () => {}, write: (_id, pcm) => void (playedSamples += pcm.length / 2), end: () => {}, stop: () => {}, onPlayed: () => () => {} };
    const voiceDeps = (dataDir: string, settings: SettingsStore): VoiceDeps => ({ dataDir, log, settings: () => settings.get(), audioOut: speakers, fallback: null, onState: () => {}, onTranscript: () => {}, onActivate: () => {}, onUtterance: () => {}, onBargeIn: () => {} });
    const mainSpeech = createVoiceService({ ...voiceDeps(mainDir, mainSettings), borrowed: mainEngine });
    const lapSpeech = createVoiceService({ ...voiceDeps(lapDir, lapSettings), borrowed: mainVoice });
    let streams = 0;
    mainHub.rpc("voice.speak", (p, c) => {
      const streamId = `tts_full${++streams}`;
      void mainSpeech.speak(String(p.text), { voice: p.voice, speed: p.speed, chunkMs: p.chunkMs, target: (ch) => mainHub.emitTo(c, "tts.chunk", { streamId, seq: ch.seq, final: ch.final, sampleRate: ch.sampleRate, wavBase64: ch.wav.toString("base64") }) });
      return { streamId };
    });
    assert.equal(lapSpeech.canSpeak(), true);
    await lapSpeech.speak("Good evening, Casey. It's 5 o'clock.", { target: "desktop", voice: "bf_erinome", speed: 0.8 });
    assert.deepEqual(breeze.map((b) => [b.voice, b.speed]), [["bf_erinome", 0.8], ["bf_erinome", 0.8]]);
    assert.match(breeze[0].text, /^Good evening, Casey/);
    assert.match(breeze[1].text, /five o'clock/, "normalized once, by the main PC");
    // Two sentences of 1 s each, give or take the silence trimmed and the pause put between them.
    assert.ok(playedSamples > 1.7 * 24000 && playedSamples < 2.6 * 24000, `played ${playedSamples} samples`);
    await mainSpeech.dispose();
    await lapSpeech.dispose();

    // Revoking on the main PC disconnects the laptop for good.
    mainAuth.revoke(dev[0].id);
    mainHub.disconnectDevice(dev[0].id);
    await until(() => sat.status().state === "revoked");
    assert.match(sat.status().detail ?? "", /removed/);
    await assert.rejects(sat.handleRpc("conversations.list", {}, uiClient)!, /removed this PC/);
    assert.throws(() => sat.requireLink(), /removed this PC/);
    await assert.rejects(mainVoice.synth("Hello.", "bm_george", 1, () => false), /removed this PC/);
    assert.ok(ui.some((e) => e.ev === "satellite.status" && e.data.state === "revoked"));

    // Leaving satellite mode forgets the token and reopens the remote listener.
    assert.equal(sat.leave().mode, "main");
    assert.equal(loadSatellite(lapDir), null);
    assert.equal(remoteOn, 0);
    assert.equal(sat.handleRpc("conversations.list", {}, uiClient), undefined);
    assert.equal(mainVoice.available(), false);
  } finally {
    sat.stop();
    mainHub.closeAll();
    srv.close();
    srv.closeAllConnections?.();
    mainDb.close();
    lapDb.close();
  }
});

test("satellite link: a main PC that takes the connection but never says welcome is dropped and retried", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jv-mute-"));
  const id = await loadOrCreateTls(dir, log);
  const srv = https.createServer({ key: id.key, cert: id.cert });
  const wss = new WebSocketServer({ server: srv });
  let hellos = 0;
  const open = new Set<WebSocket>();
  wss.on("connection", (ws) => {
    open.add(ws);
    ws.on("close", () => open.delete(ws));
    ws.on("message", () => hellos++); // reads the hello, never answers
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const states: { state: string; detail?: string }[] = [];
  const link = new SatelliteLink({
    log,
    target: () => ({ hosts: ["127.0.0.1"], port, fp: id.fingerprint }),
    token: () => "t".repeat(40),
    device: () => ({ id: "lap", name: "Laptop", platform: "windows", appVersion: "t" }) as never,
    tools: () => [],
    onState: (state, info) => states.push({ state, ...(info.detail ? { detail: info.detail } : {}) }),
    onEvent: () => {},
    onInvoke: async () => ({ ok: true, result: "" }),
    minDelayMs: 50,
    maxDelayMs: 100,
    welcomeTimeoutMs: 300,
  });
  try {
    link.start();
    const until = Date.now() + 5000;
    while (hellos < 2 && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
    assert.ok(hellos >= 2, `reconnected after no welcome (hellos: ${hellos})`);
    assert.ok(states.some((s) => /didn't answer/.test(s.detail ?? "")), JSON.stringify(states));
    assert.ok(!states.some((s) => s.state === "connected"));
  } finally {
    link.stop();
    for (const ws of open) ws.terminate();
    wss.close();
    srv.close();
  }
});

test("satellite link: Retry while a connection waits for its welcome closes that connection first", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jv-retry-"));
  const id = await loadOrCreateTls(dir, log);
  const srv = https.createServer({ key: id.key, cert: id.cert });
  const wss = new WebSocketServer({ server: srv });
  let hellos = 0;
  const open = new Set<WebSocket>();
  wss.on("connection", (ws) => {
    open.add(ws);
    ws.on("close", () => open.delete(ws));
    ws.on("message", () => hellos++);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const port = (srv.address() as { port: number }).port;
  const link = new SatelliteLink({
    log,
    target: () => ({ hosts: ["127.0.0.1"], port, fp: id.fingerprint }),
    token: () => "t".repeat(40),
    device: () => ({ id: "lap", name: "Laptop", platform: "windows", appVersion: "t" }) as never,
    tools: () => [],
    onState: () => {},
    onEvent: () => {},
    onInvoke: async () => ({ ok: true, result: "" }),
    welcomeTimeoutMs: 60_000,
  });
  const wait = async (pred: () => boolean) => {
    const until = Date.now() + 5000;
    while (!pred() && Date.now() < until) await new Promise((r) => setTimeout(r, 25));
  };
  try {
    link.start();
    await wait(() => hellos >= 1);
    link.retry();
    await wait(() => hellos >= 2);
    assert.equal(hellos, 2);
    await wait(() => open.size <= 1);
    assert.equal(open.size, 1, "only the new connection is left open");
  } finally {
    link.stop();
    for (const ws of open) ws.terminate();
    wss.close();
    srv.close();
  }
});
