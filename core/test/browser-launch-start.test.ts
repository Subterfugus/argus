/**
 * Starting Argus's Chrome on a slow PC (CI, 2026-12-15: a first headless Chrome took ~40 s to open its port, past the
 * old 25 s wait). The old code then said "didn't start… close a window opened without Argus", and the next ask said
 * Argus's own browser had been "started without Argus's shortcut" (the profile was held) or launched a second
 * browser on the same profile. A stand-in browser (a node script that holds `lockfile` and writes DevToolsActivePort
 * after a delay, as Chrome does) plays the slow, the quick and the broken browser; ports are the system's own picks.
 */
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { ensureAgentBrowser, OPEN_WITHOUT_PORT } from "../src/browser/launch.ts";
import { tempDir } from "./tmp-dirs.ts";

// Any file that exists is "the browser": the launches below run the stand-in instead.
process.env.JARVIS_BROWSER = process.execPath;

const FAKE = `
import fs from "node:fs"; import http from "node:http"; import path from "node:path";
const dir = process.argv.find((a) => a.startsWith("--user-data-dir=")).slice("--user-data-dir=".length);
fs.mkdirSync(dir, { recursive: true });
const lock = path.join(dir, "lockfile");
fs.writeFileSync(lock, "");
process.on("exit", () => { try { fs.unlinkSync(lock); } catch {} });
if (process.env.FAKE_EXIT) process.exit(Number(process.env.FAKE_EXIT));
setTimeout(() => {
  const server = http.createServer((req, res) => { res.setHeader("content-type", "application/json"); res.end(req.url === "/json/version" ? '{"Browser":"Fake/1"}' : "[]"); });
  server.listen(0, "127.0.0.1", () => fs.writeFileSync(path.join(dir, "DevToolsActivePort"), server.address().port + "\\n/devtools/browser/fake"));
}, Number(process.env.FAKE_DELAY_MS || 0));
`;
const fakeDir = tempDir("jarvis-fake-chrome-");
const fake = path.join(fakeDir, "fake-chrome.mjs");
fs.writeFileSync(fake, FAKE);

const kids: ChildProcess[] = [];
after(() => {
  for (const k of kids) if (k.exitCode === null) k.kill();
});

/** A launcher that runs the stand-in; `env(n)` gives the n-th launch's behaviour. */
function launcher(env: (n: number) => Record<string, string>) {
  const calls: string[][] = [];
  const launch = (_exe: string, args: string[]) => {
    const c = spawn(process.execPath, [fake, ...args], { env: { ...process.env, ...env(calls.length) }, stdio: "ignore", windowsHide: true });
    calls.push(args);
    kids.push(c);
    return c;
  };
  return { launch, calls };
}

test("a start slower than the wait: the ask says it is still starting, and the next ask waits for that same browser", async () => {
  const profileDir = tempDir("jarvis-slow-start-");
  const { launch, calls } = launcher(() => ({ FAKE_DELAY_MS: "2500" }));
  await assert.rejects(ensureAgentBrowser({ profileDir, headless: true, waitMs: 600, launch }), (e: Error) => {
    assert.match(e.message, /still starting/);
    // Not the advice for a window the owner opened by hand: this browser is Argus's own, and it is fine.
    assert.doesNotMatch(e.message, /without Argus|shortcut|close/i);
    return true;
  });
  const r = await ensureAgentBrowser({ profileDir, headless: true, waitMs: 15_000, launch });
  assert.ok(r.port > 0);
  assert.equal(r.started, false, "the second ask joined the first start");
  assert.equal(calls.length, 1, "one browser started, not a second on the same profile");
  // Up now: a later ask attaches.
  assert.equal((await ensureAgentBrowser({ profileDir, headless: true, launch })).port, r.port);
  assert.equal(calls.length, 1);
});

test("two asks at once share one start", async () => {
  const profileDir = tempDir("jarvis-two-asks-");
  const { launch, calls } = launcher(() => ({ FAKE_DELAY_MS: "800" }));
  const [a, b] = await Promise.all([0, 1].map(() => ensureAgentBrowser({ profileDir, headless: true, waitMs: 15_000, launch })));
  assert.equal(a!.port, b!.port);
  assert.equal(calls.length, 1);
  assert.deepEqual([a!.started, b!.started].sort(), [false, true], "only the ask that started it passed its start page");
});

test("a browser that closes at once is said at once (not after the whole wait), and the next ask starts it again", async () => {
  const profileDir = tempDir("jarvis-exits-");
  const { launch, calls } = launcher((n): Record<string, string> => (n === 0 ? { FAKE_EXIT: "3" } : {}));
  const t0 = Date.now();
  await assert.rejects(ensureAgentBrowser({ profileDir, headless: true, waitMs: 30_000, launch }), /closed as soon as it started \(exit code 3\)/);
  assert.ok(Date.now() - t0 < 15_000, `reported after ${Date.now() - t0} ms`);
  const r = await ensureAgentBrowser({ profileDir, headless: true, waitMs: 15_000, launch });
  assert.equal(r.started, true);
  assert.equal(calls.length, 2);
});

test("a browser Argus didn't start that holds the profile without a port still gets the reopen-from-the-shortcut advice", async () => {
  const profileDir = tempDir("jarvis-by-hand-");
  fs.writeFileSync(path.join(profileDir, "lockfile"), "");
  const { launch, calls } = launcher(() => ({}));
  await assert.rejects(ensureAgentBrowser({ profileDir, headless: true, launch }), (e: Error) => e.message === OPEN_WITHOUT_PORT);
  assert.equal(calls.length, 0);
});
