import { test } from "node:test";
import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { AudioBridge, Hub, boundPort, startRemoteServer } from "../src/server.ts";
import { AuthStore } from "../src/auth.ts";
import { Db } from "../src/db.ts";
import { loadOrCreateTls } from "../src/tls.ts";
import { pinnedSocket } from "../src/satellite/link.ts";
import { SatelliteUpdater, validOffer } from "../src/satellite/update.ts";
import { UpdateOffers, appRootFromEntry, compareVersions } from "../src/updates.ts";
import { createLogger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

const log = createLogger("test");

function fakeApp(): { root: string; exe: Buffer; apk: Buffer } {
  const root = tempDir("jarvis-app-");
  const exe = randomBytes(300_000);
  const apk = randomBytes(200_000);
  fs.mkdirSync(path.join(root, "updates"));
  fs.writeFileSync(path.join(root, "updates", "Argus-Setup.exe"), exe);
  fs.mkdirSync(path.join(root, "resources", "android"), { recursive: true });
  fs.writeFileSync(path.join(root, "resources", "android", "Argus.apk"), apk);
  fs.writeFileSync(path.join(root, "resources", "android", "apk.json"), JSON.stringify({ versionName: "1.3.3", versionCode: 5 }));
  return { root, exe, apk };
}
const sha = (b: Buffer) => createHash("sha256").update(b).digest("hex");

test("versions compare numerically; suffixes are ignored", () => {
  assert.equal(compareVersions("1.3.10", "1.3.9"), 1);
  assert.equal(compareVersions("1.3.0", "1.3.0-debug"), 0);
  assert.equal(compareVersions("1.4", "1.3.9"), 1);
  assert.equal(compareVersions("1.3.2", "1.3.3"), -1);
  assert.equal(compareVersions("v2.0.0", "1.99.99"), 1);
  assert.equal(compareVersions("", "0.0.1"), -1);
});

test("the installed app folder is found from the bundled core's path only", () => {
  const root = path.join(os.tmpdir(), "Argus");
  assert.equal(appRootFromEntry(path.join(root, "resources", "core", "core.mjs")), root);
  assert.equal(appRootFromEntry(path.join(os.tmpdir(), "repo", "core", "src", "main.ts")), null);
  assert.equal(appRootFromEntry(undefined), null);
});

test("offers: only newer files, the right platform, a one-time path; nothing when running from source", async () => {
  const { root, exe, apk } = fakeApp();
  const offers = new UpdateOffers(log, root, "1.3.3", () => "Home-PC");
  const win = await offers.check("windows", "1.3.2");
  assert.ok(win);
  assert.equal(win.version, "1.3.3");
  assert.equal(win.size, exe.length);
  assert.equal(win.sha256, sha(exe));
  assert.equal(win.from, "Home-PC");
  assert.match(win.path, /^\/update\/[0-9a-f]{48}$/);
  assert.equal(await offers.check("windows", "1.3.3"), null, "same version: nothing to offer");
  assert.equal(await offers.check("windows", "1.4.0"), null, "the device is newer");
  const and = await offers.check("android", "1.3.0-debug");
  assert.equal(and?.version, "1.3.3");
  assert.equal(and?.versionCode, 5);
  assert.equal(and?.sha256, sha(apk));
  // No apk.json (or a bad one): no Android offer.
  fs.writeFileSync(path.join(root, "resources", "android", "apk.json"), "{}");
  assert.equal(await offers.check("android", "1.0.0"), null);
  assert.equal(await new UpdateOffers(log, null, "9.9.9", () => "x").check("windows", "1.0.0"), null);
});

test("offers from a main PC are validated before use", () => {
  const ok = { platform: "windows", version: "1.3.3", size: 5000, sha256: "a".repeat(64), path: `/update/${"b".repeat(48)}`, from: "PC" };
  assert.ok(validOffer(ok, "1.3.2"));
  assert.equal(validOffer(ok, "1.3.3"), null, "not newer");
  assert.equal(validOffer({ ...ok, path: "/../../x" }, "1.0.0"), null);
  assert.equal(validOffer({ ...ok, sha256: "zz" }, "1.0.0"), null);
  assert.equal(validOffer({ ...ok, platform: "android" }, "1.0.0"), null);
  assert.equal(validOffer({ ...ok, size: 10 }, "1.0.0"), null);
  assert.equal(validOffer(null, "1.0.0"), null);
});

test("a laptop downloads the main PC's installer over the pinned link and verifies it", async () => {
  const { root, exe } = fakeApp();
  const dir = tempDir("jarvis-main-");
  const tls = await loadOrCreateTls(dir, log);
  const db = new Db(":memory:");
  const hub = new Hub(log, new AuthStore(db, "m".repeat(64)), () => ({ coreVersion: "1.3.3", desktopName: "Main", settings: {} as never, voiceState: "idle", pendingConfirms: [] }));
  const offers = new UpdateOffers(log, root, "1.3.3", () => "Main");
  const srv = await startRemoteServer(
    { log, hub, audio: new AudioBridge(log), localToken: "m".repeat(64), version: "1.3.3", mcp: async () => {}, onUpdateRequest: (p, req, res) => offers.serve(p, req, res) },
    tls,
    0,
  );
  const port = boundPort(srv);
  const get = async (p: string) => {
    const sock = await pinnedSocket("127.0.0.1", port, tls.fingerprint);
    return new Promise<number>((resolve) => {
      http.get({ host: "127.0.0.1", port, path: p, createConnection: () => sock }, (res) => (res.resume(), resolve(res.statusCode ?? 0)));
    });
  };
  try {
    assert.equal(await get(`/update/${"0".repeat(48)}`), 404, "unknown ticket");
    assert.equal(await get("/update/../../etc"), 404);

    const handed: string[] = [];
    const states: string[] = [];
    let offerCalls = 0;
    const appPid = 4242;
    const make = (fp: string, openFile?: (file: string) => Writable) =>
      new SatelliteUpdater({
        ...(openFile ? { openFile } : {}),
        log,
        appVersion: "1.3.2",
        appRoot: root,
        appPid,
        mainName: () => "Main",
        call: async <T>() => ((offerCalls++, { update: await offers.check("windows", "1.3.2") }) as T),
        target: () => ({ host: "127.0.0.1", port, fp }),
        onChange: () => {},
        announce: () => {},
        handOver: (f) => handed.push(f),
      });
    const up = make(tls.fingerprint);
    await up.check();
    assert.equal(up.status()?.version, "1.3.3");
    assert.equal(up.status()?.state, "available");
    await up.install();
    assert.equal(handed.length, 1);
    assert.deepEqual(fs.readFileSync(handed[0]!), exe, "the installer arrived intact");
    assert.equal(up.status()?.state, "installing");
    assert.ok(offerCalls >= 2, "install asks for a fresh ticket");
    fs.rmSync(handed[0]!, { force: true });

    // A different certificate (not the paired main PC): refused before any download.
    const bad = make("c".repeat(64));
    await bad.check();
    await assert.rejects(bad.install(), /Couldn't download the update/);
    assert.equal(bad.status()?.state, "error");

    // The disk fills up mid-download: a clear failure, the partial file removed, nothing thrown at the process.
    let partial = "";
    let writes = 0;
    const uncaught: unknown[] = [];
    const onUncaught = (e: unknown) => uncaught.push(e);
    process.on("uncaughtException", onUncaught);
    try {
      const full = make(tls.fingerprint, (file) => {
        partial = file;
        const real = fs.createWriteStream(file);
        return new Writable({
          highWaterMark: 1024,
          write(chunk, _enc, cb) {
            if (++writes >= 3) {
              const e = Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
              real.destroy();
              return setTimeout(() => cb(e), 5);
            }
            real.write(chunk, cb);
          },
          final(cb) {
            real.end(cb);
          },
        });
      });
      await full.check();
      await assert.rejects(full.install(), /isn't enough free disk space for the update/);
      assert.equal(full.status()?.state, "error");
      assert.match(full.status()?.detail ?? "", /Free some space/);
      assert.ok(partial && !fs.existsSync(partial), "the partial download is removed");
      await new Promise((r) => setTimeout(r, 50));
      assert.deepEqual(uncaught, [], "no uncaught error (main.ts would shut Argus down)");
    } finally {
      process.off("uncaughtException", onUncaught);
    }

    // Running from source can't update itself.
    const src = new SatelliteUpdater({ log, appVersion: "1.3.2", appRoot: null, mainName: () => "Main", call: async () => ({}) as never, target: () => null, onChange() {}, announce() {} });
    await assert.rejects(src.install(), /can't update itself/);
    void states;
  } finally {
    srv.close();
    db.close();
  }
});
