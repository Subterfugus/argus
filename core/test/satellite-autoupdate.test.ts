/**
 * A paired laptop updates itself from the main PC: on its own when idle (or soon after a start when an offer was
 * already waiting), with backoff after failures; the update script's result read at the next start; the main PC
 * logging each download; the Devices page's "update waiting". Fake clock, fake launcher, a local pinned listener:
 * no installer or PowerShell ever runs.
 */
import { test, after } from "node:test";
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { AudioBridge, Hub, boundPort, startRemoteServer } from "../src/server.ts";
import { AuthStore } from "../src/auth.ts";
import { Db } from "../src/db.ts";
import { loadOrCreateTls } from "../src/tls.ts";
import { pinnedSocket } from "../src/satellite/link.ts";
import { AUTO_IDLE_MS, AUTO_RETRY_MS, RESULT_FILE, SatelliteUpdater, updateScript, type UpdaterDeps } from "../src/satellite/update.ts";
import { UpdateOffers } from "../src/updates.ts";
import type { Logger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

interface Line {
  level: string;
  msg: string;
  data?: Record<string, unknown>;
}
function fakeLog(lines: Line[]): Logger {
  const at = (level: string) => (msg: string, data?: Record<string, unknown>) => void lines.push({ level, msg, ...(data ? { data } : {}) });
  const l: Logger = { debug: at("debug"), info: at("info"), warn: at("warn"), error: at("error"), child: () => l };
  return l;
}

/** The main PC: an installed app folder with an installer and APK, its offers, and its pinned remote listener. */
async function mainPc(installerBytes = 300_000) {
  const root = tempDir("jarvis-app-");
  fs.mkdirSync(path.join(root, "updates"));
  fs.writeFileSync(path.join(root, "updates", "Argus-Setup.exe"), randomBytes(installerBytes));
  fs.mkdirSync(path.join(root, "resources", "android"), { recursive: true });
  fs.writeFileSync(path.join(root, "resources", "android", "Argus.apk"), randomBytes(200_000));
  fs.writeFileSync(path.join(root, "resources", "android", "apk.json"), JSON.stringify({ versionName: "1.3.3", versionCode: 5 }));
  const lines: Line[] = [];
  const log = fakeLog(lines);
  const tls = await loadOrCreateTls(tempDir("jarvis-main-"), log);
  const db = new Db(":memory:");
  const hub = new Hub(log, new AuthStore(db, "m".repeat(64)), () => ({ coreVersion: "1.3.3", desktopName: "Main", settings: {} as never, voiceState: "idle", pendingConfirms: [] }));
  const offers = new UpdateOffers(log, root, "1.3.3", () => "Main");
  const srv = await startRemoteServer(
    { log, hub, audio: new AudioBridge(log), localToken: "m".repeat(64), version: "1.3.3", mcp: async () => {}, onUpdateRequest: (p, req, res) => offers.serve(p, req, res) },
    tls,
    0,
  );
  const port = boundPort(srv);
  after(() => {
    srv.close();
    db.close();
  });
  return { root, tls, offers, port, lines };
}

/** The laptop's app folder (an exe to restart) and a meta store. */
function laptop() {
  const root = tempDir("jarvis-laptop-");
  fs.writeFileSync(path.join(root, "Argus.exe"), "fake");
  const meta = new Map<string, string>();
  return { root, meta, work: tempDir("jarvis-work-") };
}

type Main = Awaited<ReturnType<typeof mainPc>>;
type Lap = ReturnType<typeof laptop>;

function updater(main: Main, lap: Lap, over: Partial<UpdaterDeps> & { clock: { t: number }; lines?: Line[] }) {
  const { clock, lines = [], ...rest } = over;
  const toasts: { title: string; body: string }[] = [];
  const handed: string[] = [];
  const up = new SatelliteUpdater({
    log: fakeLog(lines),
    appVersion: "1.3.2",
    appRoot: lap.root,
    appPid: 4242,
    mainName: () => "Main",
    call: async <T>() => ({ update: await main.offers.check("windows", "1.3.2") }) as T,
    target: () => ({ host: "127.0.0.1", port: main.port, fp: main.tls.fingerprint }),
    onChange: () => {},
    announce: () => {},
    notify: (title, body) => toasts.push({ title, body }),
    meta: { get: (k) => lap.meta.get(k), set: (k, v) => void lap.meta.set(k, v) },
    workDir: lap.work,
    now: () => clock.t,
    handOver: (f) => {
      handed.push(f);
      fs.rmSync(f, { force: true });
    },
    ...rest,
  });
  return { up, toasts, handed, lines };
}

const attempts = (lap: Lap) => JSON.parse(lap.meta.get("updateAttempts") ?? "null") as { version: string; count: number; lastAt: number; error?: string } | null;

test("installs by itself only when this PC is idle and nothing is running", async () => {
  const main = await mainPc();
  const lap = laptop();
  const clock = { t: 1_000_000 };
  let idle: number | null = null;
  let busy = false;
  const { up, toasts, handed } = updater(main, lap, { clock, idleMs: () => idle, busy: () => busy });
  assert.equal(await up.tick(), false, "no offer yet");
  await up.check();
  assert.equal(up.status()?.version, "1.3.3");

  assert.equal(await up.tick(), false, "presence unknown");
  idle = 60_000;
  assert.equal(await up.tick(), false, "the user was here a minute ago");
  idle = AUTO_IDLE_MS + 60_000;
  busy = true;
  assert.equal(await up.tick(), false, "a turn or call is running");
  assert.equal(handed.length, 0);

  busy = false;
  assert.equal(await up.tick(), true);
  assert.equal(handed.length, 1, "downloaded, verified and handed to the installer");
  assert.equal(up.status()?.state, "installing");
  assert.deepEqual(toasts[0], { title: "Updating Argus to 1.3.3 from Main…", body: "Argus closes and opens again in a minute or so." });
  assert.equal(attempts(lap)?.count, 1);

  // The main PC logged the download from start to end.
  const started = main.lines.find((l) => l.msg === "update download started");
  const done = main.lines.find((l) => l.msg === "update download done");
  assert.ok(started && done, main.lines.map((l) => l.msg).join(", "));
  assert.equal(done!.data?.bytes, 300_000);
  assert.equal(done!.data?.file, "Argus-Setup.exe");
});

test("a call or turn that starts during the download postpones the automatic install (not counted as a try)", async () => {
  const main = await mainPc();
  const lap = laptop();
  const clock = { t: 2_000_000 };
  let busy = false;
  let idle = AUTO_IDLE_MS + 60_000;
  const { up, handed } = updater(main, lap, {
    clock,
    idleMs: () => idle,
    // Busy from the moment the download has started (the second look, after it).
    busy: () => busy,
    onChange: () => {
      if (up.status()?.state === "downloading") busy = true;
    },
  });
  await up.check();
  assert.equal(await up.tick(), false);
  assert.equal(handed.length, 0, "Argus wasn't closed mid-call");
  assert.equal(up.status()?.state, "available");
  assert.equal(attempts(lap), null, "a postponed install isn't a failed try");
  assert.deepEqual(fs.readdirSync(lap.work).filter((f) => f.endsWith(".exe")), [], "the download is removed");
  // The user came back during the download of an idle install: postponed too.
  busy = false;
  const second = updater(main, lap, { clock, idleMs: () => idle, busy: () => false, onChange: () => {
    if (second.up.status()?.state === "downloading") idle = 5_000;
  } });
  await second.up.check();
  assert.equal(await second.up.tick(), false);
  assert.equal(second.handed.length, 0);
  // Later, a good moment: it goes ahead.
  idle = AUTO_IDLE_MS + 60_000;
  const third = updater(main, lap, { clock, idleMs: () => idle, busy: () => false });
  await third.up.check();
  assert.equal(await third.up.tick(), true);
  assert.equal(third.handed.length, 1);
});

test("a failed automatic install backs off 6 hours, gives up after 3 tries, and the button still works", async () => {
  const main = await mainPc();
  const lap = laptop();
  const clock = { t: 5_000_000 };
  const lines: Line[] = [];
  let fail = true;
  const handed: string[] = [];
  const { up } = updater(main, lap, {
    clock,
    lines,
    idleMs: () => AUTO_IDLE_MS * 2,
    handOver: (f) => {
      fs.rmSync(f, { force: true });
      if (fail) throw new Error("Couldn't start the installer.");
      handed.push(f);
    },
  });
  await up.check();
  assert.equal(await up.tick(), false, "tried and failed");
  assert.deepEqual({ ...attempts(lap), lastAt: 0 }, { version: "1.3.3", count: 1, lastAt: 0, error: "Couldn't start the installer." });
  assert.ok(lines.some((l) => l.level === "warn" && l.msg === "update failed" && l.data?.auto === true));
  assert.ok(lines.some((l) => l.msg === "update downloaded" && l.data?.bytes === 300_000), "the download result is logged");

  const tries = () => lines.filter((l) => l.msg === "updating automatically").length;
  clock.t += 3_600_000;
  await up.tick();
  assert.equal(tries(), 1, "an hour later: still waiting");
  clock.t += AUTO_RETRY_MS;
  await up.tick();
  assert.equal(tries(), 2);
  assert.equal(attempts(lap)?.count, 2);
  clock.t += AUTO_RETRY_MS + 1;
  await up.tick();
  assert.equal(attempts(lap)?.count, 3);
  clock.t += AUTO_RETRY_MS + 1;
  await up.tick();
  await up.tick();
  assert.equal(tries(), 3, "no fourth automatic try");
  assert.equal(lines.filter((l) => l.msg === "automatic update gave up").length, 1, "said once");

  fail = false;
  await up.install();
  assert.equal(handed.length, 1, "the button still installs");
});

test("an offer already waiting at the last start installs soon after this start, idle or not", async () => {
  const main = await mainPc();
  const lap = laptop();
  lap.meta.set("updateAnnounced", "1.3.3");
  const clock = { t: 9_000_000 };
  const a = updater(main, lap, { clock, idleMs: () => 5_000 });
  await a.up.check();
  assert.equal(await a.up.tick(), true);
  assert.equal(a.handed.length, 1);

  // Not within the first half hour: back to the idle rule.
  const lap2 = laptop();
  lap2.meta.set("updateAnnounced", "1.3.3");
  const b = updater(main, lap2, { clock: (clock.t = 9_000_000, clock), idleMs: () => 5_000 });
  await b.up.check();
  clock.t += 31 * 60_000;
  assert.equal(await b.up.tick(), false);

  // Announced version is the one running: nothing was pending.
  const lap3 = laptop();
  lap3.meta.set("updateAnnounced", "1.3.2");
  const c = updater(main, lap3, { clock: (clock.t = 9_000_000, clock), idleMs: () => 5_000 });
  await c.up.check();
  assert.equal(await c.up.tick(), false);
});

test("the next start reads the installer's exit code: a failure is logged, told once, and counts as a try", async () => {
  const main = await mainPc();
  const lap = laptop();
  const clock = { t: 20_000_000 };
  // What the script writes (PowerShell may add a BOM).
  fs.writeFileSync(path.join(lap.work, RESULT_FILE), "﻿" + JSON.stringify({ version: "1.3.3", exitCode: 2, error: "" }));
  const lines: Line[] = [];
  const { up, toasts } = updater(main, lap, { clock, lines, idleMs: () => AUTO_IDLE_MS * 2 });
  up.checkLastInstall();
  assert.ok(!fs.existsSync(path.join(lap.work, RESULT_FILE)), "read once");
  const warn = lines.find((l) => l.msg === "update didn't install");
  assert.equal(warn?.level, "warn");
  assert.equal(warn?.data?.exitCode, 2);
  assert.equal(attempts(lap)?.error, "the installer stopped with code 2");
  assert.equal(toasts.length, 0, "told once the main PC answers");

  await up.check();
  assert.equal(toasts.length, 1);
  assert.equal(toasts[0]!.title, "Argus 1.3.3 didn't install");
  assert.match(toasts[0]!.body, /The installer stopped with code 2\. Argus tries again in a few hours/);
  assert.equal(up.status()?.state, "error");
  await up.check();
  assert.equal(toasts.length, 1, "only once");
  // It counts as the latest try: no automatic retry straight away.
  assert.equal(await up.tick(), false);

  // A good result on the new version: just logged.
  const lap2 = laptop();
  fs.writeFileSync(path.join(lap2.work, RESULT_FILE), JSON.stringify({ version: "1.3.3", exitCode: 0, error: "" }));
  const lines2: Line[] = [];
  const ok = updater(main, lap2, { clock, lines: lines2, appVersion: "1.3.3" });
  ok.up.checkLastInstall();
  assert.deepEqual(lines2.map((l) => [l.level, l.msg]), [["info", "update installed"]]);
});

test("the update script waits for this core's own shutdown, then records the installer's exit code (fake launcher)", async () => {
  const main = await mainPc();
  const lap = laptop();
  const clock = { t: 30_000_000 };
  let shutdowns = 0;
  let launched = "";
  const { up } = updater(main, lap, {
    clock,
    handOver: undefined,
    shutdown: async () => void shutdowns++,
    launch: async (args) => {
      launched = args;
      // Stand in for the detached script: it writes its marker first thing.
      const marker = /-Marker "([^"]+)"/.exec(args)![1]!;
      fs.writeFileSync(marker, "1");
    },
  });
  await up.check();
  await up.install();
  assert.equal(up.status()?.state, "installing");
  assert.match(launched, /-Version 1\.3\.3 /);
  assert.match(launched, new RegExp(`-CorePid ${process.pid} `));
  const done = /-CoreDone "([^"]+)"/.exec(launched)![1]!;
  const result = /-Result "([^"]+)"/.exec(launched)![1]!;
  assert.equal(result, path.join(lap.work, RESULT_FILE));
  const t0 = Date.now();
  while (!fs.existsSync(done) && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
  assert.ok(fs.existsSync(done), "the core says it has stopped");
  assert.equal(shutdowns, 1, "through its own shutdown path");
  const script = fs.readFileSync(path.join(lap.work, "jarvis-update.ps1"), "utf8");
  assert.equal(script, updateScript());
  // Order in the script: wait for the core → close the app → force-stop the core only after 5 s → install → result → restart.
  const at = (s: string) => script.indexOf(s);
  assert.ok(at("Test-Path -LiteralPath $CoreDone") < at("Stop-Process -Id $AppPid"));
  assert.ok(at("Stop-Process -Id $AppPid") < at("$i -lt 20") && at("$i -lt 20") < at("Stop-Process -Id $CorePid"));
  assert.ok(at("$p.ExitCode") < at("WriteAllText($Result") && at("WriteAllText($Result") < at("Start-Process -FilePath $AppExe"));
});

test("main PC: an aborted download is logged with how far it got", async () => {
  const main = await mainPc(6_000_000);
  const offer = await main.offers.check("windows", "1.3.2");
  const sock = await pinnedSocket("127.0.0.1", main.port, main.tls.fingerprint);
  await new Promise<void>((resolve) => {
    http.get({ host: "127.0.0.1", port: main.port, path: offer!.path, createConnection: () => sock }, (res) => {
      res.once("data", () => {
        res.destroy();
        sock.destroy();
        resolve();
      });
    });
  });
  const t0 = Date.now();
  while (!main.lines.some((l) => l.msg === "update download aborted") && Date.now() - t0 < 3000) await new Promise((r) => setTimeout(r, 20));
  const aborted = main.lines.find((l) => l.msg === "update download aborted");
  assert.ok(aborted, main.lines.map((l) => l.msg).join(", "));
  assert.ok(Number(aborted!.data?.bytesRead) < 6_000_000);
  assert.ok(!main.lines.some((l) => l.msg === "update download done"));
});

test("Devices page: the version waiting for each kind of device", async () => {
  const main = await mainPc();
  assert.equal(main.offers.waitingFor("pc", "1.3.2"), undefined, "nothing cached yet");
  await Promise.all([main.offers.latestVersion("windows"), main.offers.latestVersion("android")]);
  assert.equal(main.offers.waitingFor("pc", "1.3.2"), "1.3.3");
  assert.equal(main.offers.waitingFor("pc", "1.3.3"), undefined);
  assert.equal(main.offers.waitingFor("android", "1.2.9"), "1.3.3");
  assert.equal(main.offers.waitingFor("desktop", "1.0.0"), undefined);
  const src = new UpdateOffers(fakeLog([]), null, "1.3.3", () => "Main");
  assert.equal(await src.latestVersion("windows"), null, "running from source: nothing to offer");
});
