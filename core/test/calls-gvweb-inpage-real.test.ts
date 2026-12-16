/**
 * Argus's in-page script for Google Voice (calls/gvweb/inpage.ts) in a real headless browser, on a stand-in page
 * that makes calls the way the page does: RTCPeerConnections, here two in one page talking to each other, with a tone
 * as the far end's voice. No Google Voice, no microphone (getUserMedia is never asked for), nothing audible (muted).
 *
 * What it checks: the far end's audio reaches Argus's binding and phone-menu keys go out on a call; when the call's
 * connections close, the listener lets go (no more audio to the binding, closed connections forgotten); and the next
 * call on the same page is heard and takes keys again.
 */
import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import type { Browser, Page } from "playwright-core";
import { agentLaunchArgs, findAgentBrowser } from "../src/browser/launch.ts";
import { BINDING, INPAGE_SCRIPT } from "../src/calls/gvweb/inpage.ts";
import { tempDir } from "./tmp-dirs.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** A call: a sender with a 440 Hz tone and a receiver, connected in the page. call() starts one, hangUp() ends it. */
const PAGE = `<!doctype html><title>stand-in</title><script>
window.calls = [];
window.call = async () => {
  const ac = new AudioContext();
  const osc = ac.createOscillator();
  const dst = ac.createMediaStreamDestination();
  osc.connect(dst);
  osc.start();
  const a = new RTCPeerConnection(), b = new RTCPeerConnection();
  a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate);
  b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate);
  a.addTrack(dst.stream.getAudioTracks()[0], dst.stream);
  await a.setLocalDescription(await a.createOffer());
  await b.setRemoteDescription(a.localDescription);
  await b.setLocalDescription(await b.createAnswer());
  await a.setRemoteDescription(b.localDescription);
  window.calls.push({ a, b, ac });
  for (let i = 0; i < 100 && (a.connectionState !== "connected" || b.connectionState !== "connected"); i++) await new Promise((r) => setTimeout(r, 50));
  return a.connectionState + "/" + b.connectionState;
};
window.hangUp = () => { for (const c of window.calls.splice(0)) { c.a.close(); c.b.close(); c.ac.close(); } };
</script>`;

describe("the in-page script on a stand-in call page (real browser)", { skip: findAgentBrowser() ? false : "no Chromium-based browser installed" }, () => {
  let server: http.Server;
  let chrome: ChildProcess | null = null;
  let browser: Browser;
  let page: Page;
  let profile = "";
  let frames = 0;

  before(async () => {
    server = http.createServer((_req, res) => {
      res.setHeader("content-type", "text/html; charset=utf-8");
      res.end(PAGE);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    assert.ok(port !== 7717 && port !== 7718);
    profile = tempDir("jarvis-gv-inpage-");
    const args = [...agentLaunchArgs(profile, true), "--mute-audio", "--autoplay-policy=no-user-gesture-required", "about:blank"];
    chrome = spawn(findAgentBrowser()!.exe, args, { stdio: "ignore", windowsHide: true });
    let debugPort = 0;
    for (let i = 0; i < 100 && !debugPort; i++) {
      await sleep(200);
      try {
        debugPort = Number(fs.readFileSync(path.join(profile, "DevToolsActivePort"), "utf8").split(/\r?\n/)[0]);
      } catch {}
    }
    assert.ok(debugPort > 0, "the test browser started");
    const { chromium } = await import("playwright-core");
    browser = await chromium.connectOverCDP(`http://127.0.0.1:${debugPort}`, { timeout: 20_000 });
    const ctx = browser.contexts()[0]!;
    // As page.ts does it: the binding, then the script before the page's own.
    await ctx.exposeBinding(BINDING, (_src, b64: unknown) => {
      if (typeof b64 === "string" && b64.length) frames++;
    });
    await ctx.addInitScript(INPAGE_SCRIPT);
    page = await ctx.newPage();
    await page.goto(`http://127.0.0.1:${port}/`);
  });

  after(async () => {
    await browser?.close().catch(() => {});
    chrome?.kill();
    server?.close();
    await sleep(600);
    try {
      fs.rmSync(profile, { recursive: true, force: true });
    } catch {}
  });

  const audio = () => page.evaluate(() => (globalThis as unknown as { __jarvisAudio(): { listening: boolean; tracks: number } }).__jarvisAudio());
  const callState = () => page.evaluate(() => (globalThis as unknown as { __jarvisCall(): { livePcs: number; pcStates: string[] } }).__jarvisCall());
  const dtmf = (k: string) => page.evaluate((keys) => (globalThis as unknown as { __jarvisDtmf(k: string): boolean }).__jarvisDtmf(keys), k);
  async function heard(): Promise<number> {
    const from = frames;
    for (let i = 0; i < 40 && frames - from < 5; i++) await sleep(100);
    return frames - from;
  }

  it("hears a call and sends keys, lets go when it ends, and hears the next call on the same page", { timeout: 60_000 }, async () => {
    assert.equal(await page.evaluate("!!window.__jarvisHooked"), true);
    assert.equal(await page.evaluate("window.call()"), "connected/connected");
    assert.ok((await heard()) >= 5, "the far end's audio reaches the binding");
    assert.equal((await audio()).listening, true);
    assert.equal(await dtmf("123"), true, "keys go out on the call");

    await page.evaluate("window.hangUp()");
    await sleep(1500); // the page's check runs every 500 ms
    assert.equal((await audio()).listening, false);
    assert.deepEqual((await callState()).pcStates, [], "closed connections are forgotten");
    const quiet = frames;
    await sleep(1500);
    assert.equal(frames, quiet, "nothing reaches the binding between calls");
    assert.equal(await dtmf("1"), false, "no call, no keys");

    assert.equal(await page.evaluate("window.call()"), "connected/connected");
    assert.ok((await heard()) >= 5, "the next call is heard");
    assert.equal((await audio()).listening, true);
    assert.equal((await callState()).livePcs, 2);
    assert.equal(await dtmf("#"), true, "and takes keys");
    await page.evaluate("window.hangUp()");
  });
});
