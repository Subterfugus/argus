/**
 * The phone line's webview (desktop/src-tauri/src/phone.rs) checked on the real WebView2, without the app, a Google
 * account or a call: the example `phone_probe` hosts it on a throwaway profile, and a stand-in page is served as
 * https://voice.google.com inside it (Playwright's route), so origin-bound permissions behave as they will for real.
 *
 *   cd desktop/src-tauri; cargo build --example phone_probe
 *   cd core; node --experimental-transform-types --no-warnings scripts/phone-webview-probe.ts [--signin]
 *
 * --signin also loads Google's real sign-in page (nothing is typed) and says whether it refuses this browser.
 * Windows only. The stand-in's tone is 60 dB down, in case muting fails.
 */
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { BINDING, INPAGE_SCRIPT } from "../src/calls/gvweb/inpage.ts";
import { activeApps, getEndpoints } from "../src/calls/winaudio.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const URL0 = "https://voice.google.com/u/0/calls";
const PAGE = `<!doctype html><title>stand-in</title><button id=b>x</button><script>
window.call = async () => {
  const ac = new AudioContext(), osc = ac.createOscillator(), g = ac.createGain(), dst = ac.createMediaStreamDestination();
  g.gain.value = 0.001; osc.connect(g); g.connect(dst); g.connect(ac.destination); osc.start();
  const a = new RTCPeerConnection(), b = new RTCPeerConnection();
  a.onicecandidate = (e) => e.candidate && b.addIceCandidate(e.candidate);
  b.onicecandidate = (e) => e.candidate && a.addIceCandidate(e.candidate);
  a.addTrack(dst.stream.getAudioTracks()[0], dst.stream);
  await a.setLocalDescription(await a.createOffer()); await b.setRemoteDescription(a.localDescription);
  await b.setLocalDescription(await b.createAnswer()); await a.setRemoteDescription(b.localDescription);
  for (let i = 0; i < 100 && a.connectionState !== "connected"; i++) await new Promise((r) => setTimeout(r, 50));
  return a.connectionState + " ac=" + ac.state;
};</script>`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-phone-probe-"));
const exe = path.resolve("../desktop/src-tauri/target/debug/examples/phone_probe.exe");
// Tauri needs version 6 of the common controls, which an example's exe has no manifest for (the app's has one).
fs.writeFileSync(
  `${exe}.manifest`,
  '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><assembly xmlns="urn:schemas-microsoft-com:asm.v1" manifestVersion="1.0"><dependency><dependentAssembly><assemblyIdentity type="win32" name="Microsoft.Windows.Common-Controls" version="6.0.0.0" processorArchitecture="*" publicKeyToken="6595b64144ccf1df" language="*"/></dependentAssembly></dependency></assembly>',
);
const probe = spawn(exe, [dir, "about:blank"], { stdio: ["pipe", "pipe", "inherit"] });
let out = "";
probe.stdout.on("data", (d) => (out += d));
const op = async (o: object): Promise<string> => {
  const at = out.length;
  probe.stdin.write(`${JSON.stringify(o)}\n`);
  for (let i = 0; i < 100 && !out.slice(at).includes("\n"); i++) await sleep(100);
  return out.slice(at).trim();
};
const say = (k: string, v: unknown) => console.log(k.padEnd(34), typeof v === "string" ? v : JSON.stringify(v));

try {
  let port = 0;
  for (let i = 0; i < 100 && !port; i++) {
    await sleep(200);
    try {
      port = Number(fs.readFileSync(path.join(dir, "EBWebView", "DevToolsActivePort"), "utf8").split(/\r?\n/)[0]);
    } catch {}
  }
  say("port file", port > 0);
  if (!port) throw new Error("the probe didn't start (is it built?)");
  const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
  const ctx = browser.contexts()[0]!;
  let frames = 0;
  await ctx.exposeBinding(BINDING, () => void frames++);
  await ctx.addInitScript(INPAGE_SCRIPT);
  await ctx.route("https://voice.google.com/**", (r) => r.fulfill({ contentType: "text/html", body: PAGE }));
  const page = ctx.pages()[0]!;
  await page.goto(URL0);
  say("hooks on the page", await page.evaluate("!!window.__jarvisHooked"));
  say("tab id", await page.evaluate("window.__jarvisTab"));
  say("app commands refused", await page.evaluate("window.__TAURI_INTERNALS__ ? window.__TAURI_INTERNALS__.invoke('browser_state').then(() => 'ALLOWED', (e) => 'refused: ' + String(e).slice(0, 60)) : 'no ipc'"));
  say("out of sight: visibility, size", await page.evaluate("[document.visibilityState, innerWidth, innerHeight, screenX]"));
  say("out of sight: frames in 2 s", await page.evaluate("new Promise((r) => { let n = 0; const t = performance.now(); const f = () => { n++; performance.now() - t < 2000 ? requestAnimationFrame(f) : r(n); }; f(); })"));
  say("microphone (no grant from core)", await page.evaluate("navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => s.getAudioTracks()[0].label, (e) => 'failed: ' + e)"));
  await ctx.grantPermissions(["microphone"], { origin: "https://voice.google.com" });
  say("microphone (granted, as core does)", await page.evaluate("navigator.mediaDevices.getUserMedia({ audio: true }).then((s) => s.getAudioTracks()[0].label, (e) => 'failed: ' + e)"));
  say("camera refused", await page.evaluate("navigator.mediaDevices.getUserMedia({ video: true }).then(() => 'ALLOWED', (e) => e.name)"));
  say("location refused", await page.evaluate("new Promise((r) => navigator.geolocation.getCurrentPosition(() => r('ALLOWED'), (e) => r(e.message)))"));
  say("call", await page.evaluate("window.call()"));
  frames = 0;
  await sleep(4000);
  say("far-end audio, pieces a second", frames / 4);
  const speaker = (await getEndpoints()).endpoints.filter((e) => e.flow === "render");
  const loud = (await Promise.all(speaker.map((e) => activeApps(e.id).catch(() => ["?"])))).flat();
  say("apps playing on any speaker", loud);
  say("a click from core lands", await page.evaluate("document.getElementById('b').onclick = () => (window.hit = 1)").then(() => page.click("#b", { timeout: 4000 })).then(() => page.evaluate("window.hit === 1"), (e: Error) => e.message.split("\n")[0]!));
  say("second page (texts)", await op({ op: "phoneTab", url: URL0 }));
  await sleep(1500);
  say("  pages core sees", await Promise.all(ctx.pages().map((p) => p.evaluate("window.__jarvisTab + ' ' + document.visibilityState"))));
  say("  closed", await op({ op: "phoneClose", tab: "p2" }));
  await sleep(800);
  say("  pages left", ctx.pages().length);
  if (process.argv.includes("--show")) {
    say("shown", await op({ op: "phoneShow" }));
    await sleep(1500);
    say("  Windows has it at", await op({ op: "probeWhere" }));
    say("  visibility, size, place", await page.evaluate("[document.visibilityState, innerWidth, innerHeight, screenX, screenY]"));
    say("hidden again", await op({ op: "phoneHide" }));
    await sleep(800);
    say("  visibility, size, place", await page.evaluate("[document.visibilityState, innerWidth, innerHeight, screenX]"));
    const n = frames;
    await sleep(2000);
    say("  still hearing, pieces a second", (frames - n) / 2);
  }
  if (process.argv.includes("--signin")) {
    await ctx.unrouteAll();
    await page.goto(URL0, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch((e: Error) => say("goto", e.message.split("\n")[0]!));
    await sleep(4000);
    say("signed out, Google Voice goes to", page.url().replace(/\?.*/, ""));
    await page.goto(`https://accounts.google.com/ServiceLogin?continue=${encodeURIComponent(URL0)}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await sleep(3000);
    const text = String(await page.evaluate("document.body.innerText")).replace(/\s+/g, " ");
    say("sign-in page", `${page.url().replace(/\?.*/, "")}: ${text.slice(0, 160)}`);
    say("refuses this browser", /not be secure|not supported|unsupported browser/i.test(text));
    say("user agent, webdriver", await page.evaluate("[navigator.userAgent, navigator.webdriver]"));
  }
  if (process.argv.includes("--by-hand")) {
    // The owner's sign-in window (it shows on screen for a few seconds): no port, and closed again.
    await browser.close().catch(() => {});
    const sign = `https://accounts.google.com/ServiceLogin?continue=${encodeURIComponent(URL0)}`;
    say("sign-in window", await op({ op: "phoneSignIn", url: sign }));
    await sleep(5000);
    say("  Windows has it at", await op({ op: "probeWhere" }));
    say("  state", await op({ op: "phoneState" }));
    say("  port file", fs.existsSync(path.join(dir, "EBWebView", "DevToolsActivePort")));
    say("  the line can't open meanwhile", await op({ op: "phoneOpen", url: URL0 }));
    say("quit", await op({ op: "phoneQuit" }));
    say("  state", await op({ op: "phoneState" }));
    const t0 = Date.now();
    say("the line again", await op({ op: "phoneOpen", url: URL0 }));
    let again = false;
    for (let i = 0; i < 60 && !again; i++) {
      await sleep(250);
      again = fs.existsSync(path.join(dir, "EBWebView", "DevToolsActivePort"));
    }
    say("  port again, ms", again ? Date.now() - t0 : "never");
  } else await browser.close();
} finally {
  probe.stdin.end();
  await sleep(2500);
  if (probe.exitCode === null) probe.kill();
  await sleep(1500);
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  } catch {}
}
