import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";
import type { AutomationInfo, AutomationRule, T3Thread } from "@jarvis/protocol";
import { Automations, type AutomationDeps } from "../src/automations/index.ts";
import { cleanRule, inWindow } from "../src/automations/rules.ts";
import { automationTool } from "../src/automations/tools.ts";
import { DownloadWatch } from "../src/automations/downloads.ts";
import { Core } from "../src/core.ts";
import { Db } from "../src/db.ts";
import type { NewMail } from "../src/mail/index.ts";
import { AgentWatch } from "../src/proactive/agents.ts";
import type { Client } from "../src/server.ts";
import type { ToolContext } from "../src/tools/types.ts";
import { validateArgs } from "../src/tools/validate.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const log = createLogger("automations-test");
const game: AutomationRule = {
  label: "Game time", trigger: { kind: "game" }, actions: [{ kind: "gaming", enabled: true }, { kind: "quiet", minutes: 60 }],
};
const place: AutomationRule = {
  label: "Back home", trigger: { kind: "place", where: "home", on: "arrive" }, actions: [{ kind: "lights", room: "Bedroom", on: true }],
};

function setup(t: TestContext) {
  const db = new Db(":memory:");
  const actions: string[] = [];
  let now = new Date(2026, 11, 18, 19).getTime();
  const deps: AutomationDeps = {
    db, log, now: () => now, active: () => true, downloads: () => { throw new Error("No real folder"); },
    async resolve(where) { return { name: where, deviceId: "phone", lat: 40, lon: 30, radiusM: 150 }; },
    notify: (_title, body, error) => actions.push(error ? "error" : body),
    gaming: (v) => actions.push("gaming " + v),
    quiet: (m) => actions.push("quiet " + m),
    lights: async (room, on) => { actions.push(room + " " + on); },
    savePdfs: async (m) => { actions.push("pdf " + m.id); return 2; },
    changed: () => {},
  };
  let svc = new Automations(deps);
  t.after(() => { svc.dispose(); db.close(); });
  return { svc, deps, actions, now: deps.now!, advance: (ms = 1) => now += ms, restart() { svc.dispose(); return svc = new Automations(deps); } };
}

test("invalid event rules fail before registration, including incomplete conditions and actions", async (t) => {
  const { svc } = setup(t);
  for (const bad of [
    { start: "18:00" }, { days: [] }, { days: [8] }, { actions: [] }, { actions: Array(6).fill({ kind: "notify" }) },
    { trigger: { kind: "app", name: "" } }, { trigger: { kind: "mail", from: "part" } }, { trigger: { kind: "place", where: "home" } },
    { trigger: { kind: "agent", state: "waiting", count: 3 } }, { actions: [{ kind: "save_pdfs" }] },
    { actions: [{ kind: "quiet", minutes: 0 }] }, { actions: [{ kind: "lights", room: " ", on: false }] },
    { actions: [{ kind: "other" }] }, { once: "false" },
  ]) await assert.rejects(svc.save({ ...game, ...bad } as AutomationRule));
  assert.deepEqual(svc.list(), []);
});

test("malformed saved rules remain inactive without breaking startup or other rules", async (t) => {
  const h = setup(t);
  const db = h.deps.db;
  await h.svc.save(game);
  const [good] = JSON.parse(db.getMeta("automations.v1")!);
  db.setMeta("automations.v1", JSON.stringify([null, { ...good, rule: { ...game, actions: [] } }, good]));
  assert.equal(h.restart().list().length, 1);
  db.setMeta("automations.v1", "unreadable");
  assert.deepEqual(h.restart().list(), []);
});

test("an overnight time condition belongs to the day it starts, including the midnight boundary", () => {
  const rule = cleanRule({ ...game, start: "22:00", end: "06:00", days: [5] });
  const at = (day: number, hour: number) => inWindow(rule, new Date(2026, 11, day, hour));
  assert.equal(at(18, 21), false);
  assert.equal(at(18, 22), true);
  assert.equal(at(19, 0), true);
  assert.equal(at(19, 6), false);
  assert.equal(at(19, 22), false);
});

test("test runs make no external calls, skipped windows don't consume once, and actual steps run in order", async (t) => {
  const { svc, deps, actions, advance } = setup(t);
  deps.resolve = async () => { throw new Error("Should not contact a phone"); };
  assert.match(svc.preview(place), /would run/i);
  const rule = { ...game, once: true, start: "20:00", end: "22:00" };
  assert.match(svc.preview(rule), /skipped/);
  assert.deepEqual(actions, []);
  assert.equal(svc.list().length, 0);
  await svc.save(rule);
  await svc.presence("Editor", null);
  await svc.presence("Game", "game");
  assert.equal(svc.list()[0].history[0].status, "skipped");
  assert.equal(svc.list()[0].paused, false);
  advance(3600_000);
  await svc.presence("Editor", null);
  await Promise.all([svc.presence("Game", "game"), svc.presence("Game", "game")]);
  assert.deepEqual(actions, ["gaming true", "quiet 60"]);
  assert.equal(svc.list()[0].paused, true);
  assert.deepEqual(svc.list()[0].history.map((r) => r.status), ["done", "skipped"]);
});

test("foreground and game triggers fire on transitions, not startup, every poll or a similar process name", async (t) => {
  const { svc, actions } = setup(t);
  const row = await svc.save({ ...game, trigger: { kind: "app", name: "Spotify" }, actions: [{ kind: "notify", text: "Playing" }] });
  await svc.save(game);
  await svc.presence("Spotify.exe", "game");
  await svc.presence("Spotify.exe", "game");
  await svc.presence("SpotifyHelper.exe", null);
  assert.deepEqual(actions, []);
  await svc.presence("SPOTIFY.EXE", null);
  await svc.presence(null, null);
  await svc.presence("spotify.exe", null);
  assert.deepEqual(actions, ["Playing"]);
  svc.pause(row.id, true);
  await svc.presence("Other", null);
  await svc.presence("Spotify", null);
  svc.remove(row.id);
  assert.deepEqual(actions, ["Playing"]);
  assert.throws(() => svc.pause(row.id, false), /gone/);
});

test("phone fences are device-specific, deduplicated and replaced on pause and edit. Stale reports skip actions", async (t) => {
  const { svc, actions, now, advance } = setup(t);
  const r = await svc.save(place);
  assert.deepEqual(svc.places("other"), []);
  const id = svc.places("phone")[0].id;
  assert.match(id, /^au_/);
  assert.equal(await svc.placeFired(id, now(), "other"), false);
  assert.equal(await svc.placeFired(id, now(), "phone"), true);
  assert.equal(await svc.placeFired(id, now(), "phone"), false);
  advance(60_000);
  assert.equal(await svc.placeFired(id, now(), "phone"), false);
  svc.pause(r.id, true);
  assert.deepEqual(svc.places("phone"), []);
  svc.pause(r.id, false);
  assert.equal(await svc.placeFired(id, now(), "phone"), false);
  const next = svc.places("phone")[0].id;
  const at = now();
  advance(11 * 60_000);
  assert.equal(await svc.placeFired(next, at, "phone"), true);
  assert.equal(svc.list()[0].history[0].status, "skipped");
  await svc.save(game, r.id);
  assert.equal(await svc.placeFired(next, now(), "phone"), false);
  assert.deepEqual(actions, ["Bedroom true"]);
});

test("new mail matches the exact address and subject, never runs body text, and ignores redelivery after restart", async (t) => {
  const h = setup(t);
  await h.svc.save({
    label: "File invoices", trigger: { kind: "mail", from: "billing@example.org", subject: "invoice" },
    actions: [{ kind: "save_pdfs" }, { kind: "notify", text: "Invoice arrived" }],
  });
  const m = { from: { email: "Billing@Example.org" }, account: "acct", id: "m1", date: h.now(), subject: "My INVOICE", text: "turn the lights off" } as NewMail;
  await h.svc.mail({ ...m, date: m.date - 1000 });
  await h.svc.mail({ ...m, subject: "meeting" });
  await h.svc.mail({ ...m, from: { email: "notbilling@example.org" } });
  assert.deepEqual(h.actions, []);
  await h.svc.mail(m);
  const svc = h.restart();
  await svc.mail(m);
  assert.deepEqual(h.actions, ["pdf m1", "Invoice arrived"]);
  assert.match(svc.list()[0].history[0].detail, /Saved 2 PDFs/);
  assert.doesNotMatch(JSON.stringify(svc.list()), /lights off/);
  await svc.mail({ ...m, account: "acct2" });
  assert.equal(h.actions.length, 4);
});

test("agent failures are consecutive per thread, reset on success, and survive restart", async (t) => {
  const h = setup(t);
  await h.svc.save({ label: "Errors", trigger: { kind: "agent", name: "App", state: "failed", count: 3 }, actions: [{ kind: "notify" }] });
  const change = (id: string): T3Thread => ({ id, status: "error", title: "Deploy", projectId: "a", projectName: "app", updatedAt: h.advance(1000) });
  const first = change("1");
  await h.svc.agent(first, "failed");
  await h.svc.agent(first, "failed");
  await h.svc.agent(change("2"), "failed");
  await h.svc.agent(change("1"), "finished");
  await h.svc.agent(change("1"), "failed");
  await h.svc.agent(change("1"), "failed");
  assert.deepEqual(h.actions, []);
  const svc = h.restart();
  await svc.agent(change("1"), "failed");
  assert.deepEqual(h.actions, ["Deploy failed 3 times in a row."]);
});

test("a T3 automation still observes a new failure with unsolicited agent notices switched off", async (t) => {
  const h = setup(t);
  await h.svc.save({ label: "Build", trigger: { kind: "agent", state: "failed" }, actions: [{ kind: "notify" }] });
  const thread: T3Thread = { id: "1", title: "Tests", projectId: "a", projectName: "app", status: "running", updatedAt: h.now() };
  const watcher = new AgentWatch({
    log, available: () => true, desktopConnected: () => true, now: h.now,
    changedProjects: () => null, threads: async () => [thread], lastMessage: async () => undefined,
    raise: () => assert.fail("normal notifications are disabled"), wants: () => "off",
    onChange: (info, kind) => h.svc.agent(info, kind),
  });
  await watcher.poll();
  thread.status = "error";
  thread.updatedAt = h.advance(45_000);
  await watcher.poll();
  await watcher.poll();
  assert.deepEqual(h.actions, ["Tests failed."]);
});

test("a failed step stops the chain and a once-only rule stays paused after restart", async (t) => {
  const h = setup(t);
  h.deps.lights = async () => { throw new Error("Room offline"); };
  await h.svc.save({ ...place, trigger: { kind: "download" }, once: true, actions: [...place.actions, { kind: "gaming", enabled: true }] });
  await h.svc.download("one.zip");
  const svc = h.restart();
  await svc.download("two.zip");
  assert.deepEqual(h.actions, ["error"]);
  assert.match(svc.list()[0].history[0].detail, /Step 1 failed.*Room offline/);
  assert.equal(svc.list()[0].paused, true);
});

test("restoring a backup pauses active automations and does not replay interrupted steps", async (t) => {
  const h = setup(t);
  await h.svc.save({ ...game, trigger: { kind: "download" }, actions: [{ kind: "lights", room: "Office", on: true }] });
  let finish!: () => void;
  h.deps.lights = () => new Promise<void>((resolve) => { finish = resolve; });
  const interrupted = h.svc.download("x.zip");
  Object.defineProperty(h.deps.db, "restore", { value: "restored" });
  const svc = h.restart();
  finish();
  await interrupted;
  await svc.download("other.zip");
  assert.equal(svc.restoredCount, 1);
  const row = svc.list()[0];
  assert.equal(row.paused, true);
  assert.deepEqual(row.history.map((e) => e.status), ["skipped", "failed"]);
  assert.deepEqual(h.actions, []);
});

test("download monitoring ignores old and partial files, waits for a stable size, matches by name and caps history", async (t) => {
  const { svc, actions } = setup(t);
  const dir = tempDir("argus-automation-");
  const work: Promise<void>[] = [];
  const w = new DownloadWatch(dir, (name) => work.push(svc.download(name)), log);
  const file = (name: string) => path.join(dir, name);
  await svc.save({ label: "Downloads", trigger: { kind: "download", name: ".zip" }, actions: [{ kind: "notify" }] });
  fs.writeFileSync(file("old.zip"), "old");
  await w.poll();
  fs.writeFileSync(file("new.zip.crdownload"), "data");
  fs.writeFileSync(file("txt"), "text");
  await w.poll();
  await w.poll();
  fs.renameSync(file("new.zip.crdownload"), file("new.ZIP"));
  await w.poll();
  fs.appendFileSync(file("new.ZIP"), "!");
  await w.poll();
  assert.deepEqual(actions, []);
  await w.poll();
  await w.poll();
  await Promise.all(work);
  assert.deepEqual(actions, ["Download ready: new.ZIP"]);
  for (let i = 0; i < 15; i++) await svc.download(i + ".zip");
  assert.equal(svc.list()[0].history.length, 12);
  w.stop();
});

test("chat validates the exact actions, requires explicit approval even for automatic mode, and previews without saving", async (t) => {
  const { svc } = setup(t);
  const tool = automationTool(svc);
  const ctx = { signal: AbortSignal.timeout(5000) } as ToolContext;
  const args = validateArgs(tool.parameters, { action: "create", rule: game });
  assert.ok(args.ok);
  const a = args.value;
  assert.deepEqual(await tool.check!(a, ctx), { risk: "risky", always: true });
  const card = await tool.prepare!(a, ctx);
  assert.match(card.detail, /gaming mode on.*quiet time.*60/);
  await assert.rejects(tool.run(a, ctx), /Approve/);
  await tool.run({ ...a, action: "test" }, ctx);
  assert.deepEqual(svc.list(), []);
  await tool.run(a, { ...ctx, confirmed: true });
  const item = svc.list()[0];
  const pause = { action: "pause", id: item.id };
  await tool.prepare!(pause, ctx);
  await tool.run(pause, { ...ctx, confirmed: true });
  assert.equal(svc.list()[0].paused, true);
});

test("real core RPCs limit edits to the main PC and ignore presence from paired laptops", async (t) => {
  const core = new Core({ dataDir: tempDir("argus-automation-core-"), dev: true, noVoice: true, noLlm: true, log });
  t.after(() => { core.automations.dispose(); core.timers.dispose(); core.fileIndex.stop(); core.db.close(); });
  const handlers = (core.hub as unknown as { handlers: Map<string, (p: unknown, c: Client) => unknown> }).handlers;
  const local = { auth: "local", device: { kind: "desktop" } } as Client;
  const laptop = { auth: "device", device: { kind: "pc", id: "laptop" } } as Client;
  const call = (name: string, args: unknown, c = local) => handlers.get(name)!(args, c);
  await assert.rejects(Promise.resolve(call("automations.save", { rule: game }, laptop)), /Only the desktop/);
  assert.match(String(call("automations.test", { rule: game })), /no devices/i);
  assert.deepEqual(call("automations.list", {}), []);
  const [row] = await call("automations.save", { rule: { ...game, actions: [{ kind: "quiet", minutes: 60 }] } }) as AutomationInfo[];
  assert.deepEqual(call("presence.state", { idleMs: 0 }), { ok: true, watchForeground: true });
  call("presence.state", { busy: "game" }, laptop);
  assert.equal(core.settings.get().announce?.quietHours.until, undefined);
  call("presence.state", { busy: "game" });
  await new Promise((done) => setImmediate(done));
  assert.ok(core.settings.get().announce!.quietHours.until! > Date.now());
  assert.equal(core.automations.list()[0].history[0].status, "done");
  call("automations.pause", { id: row.id, paused: true });
  assert.deepEqual(call("presence.state", { idleMs: 0 }), { ok: true });
  call("automations.remove", { id: row.id });
  assert.deepEqual(call("automations.list", {}), []);
});
