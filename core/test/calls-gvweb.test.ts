/**
 * Google Voice on the web: the pure parts (which browser, its arguments, which process is Argus's window,
 * the dial link, the Call button check, the call state and the far-end silence padding). No browser is
 * started and nothing is dialled.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import path from "node:path";
import { browserCandidates, findBrowser, isProfileMain, launchArgs } from "../src/calls/gvweb/browser.ts";
import { BINDING, INPAGE_SCRIPT } from "../src/calls/gvweb/inpage.ts";
import { GoogleVoiceWeb, callsUrl, dialUrl, isSignedInUrl, labelMatchesNumber, lineFrom, type PageCallState } from "../src/calls/gvweb/page.ts";
import { cableProblem, type CableState } from "../src/calls/winaudio.ts";
import { createLogger } from "../src/util/log.ts";

const PROFILE = "C:\\Users\\Me\\AppData\\Local\\Argus\\voice-browser";

test("gvweb: Brave first, then Chrome; only installed ones", () => {
  const env = { ProgramFiles: "C:\\Program Files", "ProgramFiles(x86)": "C:\\Program Files (x86)", LOCALAPPDATA: "C:\\Users\\Me\\AppData\\Local" };
  const list = browserCandidates(env);
  assert.equal(list[0]!.name, "Brave");
  assert.equal(list[0]!.exe, path.join("C:\\Program Files", "BraveSoftware", "Brave-Browser", "Application", "brave.exe"));
  assert.ok(list.findIndex((b) => b.name === "Google Chrome") > list.findIndex((b) => b.name === "Brave"));
  assert.equal(findBrowser(() => false), null);
  assert.equal(findBrowser((p) => p.endsWith("chrome.exe"))?.name, "Google Chrome");
});

test("gvweb: launched on Argus's own profile, muted, with a local debugging port", () => {
  const a = launchArgs(PROFILE);
  assert.ok(a.includes(`--user-data-dir=${PROFILE}`));
  assert.ok(a.includes("--mute-audio"), "nothing from the browser may ever be audible");
  assert.ok(a.includes("--remote-debugging-port=0"));
  assert.ok(a.includes("--remote-debugging-address=127.0.0.1"));
  // Chromium reads only the last --disable-features: one switch, both features.
  assert.deepEqual(
    a.filter((x) => x.startsWith("--disable-features=")),
    ["--disable-features=SpareRendererForSitePerProcess,BackForwardCache"],
  );
  for (const weaker of ["--no-sandbox", "--disable-web-security", "--disable-site-isolation-trials", "--disable-gpu", "--headless", "--disable-component-update"])
    assert.ok(!a.some((x) => x.startsWith(weaker)), `never ${weaker}`);
});

test("gvweb: only the main browser process on Argus's profile counts (never other windows or helpers)", () => {
  const exe = '"C:\\Program Files\\BraveSoftware\\Brave-Browser\\Application\\brave.exe"';
  assert.ok(isProfileMain(`${exe} --user-data-dir="${PROFILE}" https://voice.google.com/u/0/`, PROFILE));
  assert.ok(isProfileMain(`${exe} --user-data-dir=${PROFILE}\\ --remote-debugging-port=0`, PROFILE));
  assert.ok(isProfileMain(`${exe} --user-data-dir="${PROFILE.toLowerCase()}"`, PROFILE));
  assert.ok(!isProfileMain(`${exe} --type=renderer --user-data-dir="${PROFILE}"`, PROFILE), "helper process");
  assert.ok(!isProfileMain(`${exe}`, PROFILE), "the user's normal Brave");
  assert.ok(!isProfileMain(`${exe} --profile-directory="Profile 1"`, PROFILE), "the user's other profile");
  assert.ok(!isProfileMain(`${exe} --user-data-dir="C:\\Users\\Me\\AppData\\Local\\Argus\\voice-browser2"`, PROFILE));
});

test("gvweb: the dial link carries the account index and the +E.164 number", () => {
  assert.equal(callsUrl(), "https://voice.google.com/u/0/calls");
  assert.equal(dialUrl("+14155550123"), "https://voice.google.com/u/0/calls?a=nc,%2B14155550123");
  assert.equal(dialUrl("+14155550123", 1), "https://voice.google.com/u/1/calls?a=nc,%2B14155550123");
  assert.throws(() => dialUrl("911"));
  assert.throws(() => dialUrl("+1415555012;3"));
});

test("gvweb: the Call button must show exactly the number Argus was approved to call", () => {
  assert.ok(labelMatchesNumber("Call + 1 4 1 5 5 5 5 0 1 2 3", "+14155550123"));
  assert.ok(labelMatchesNumber("Call (415) 555-0123", "+14155550123"));
  assert.ok(!labelMatchesNumber("Call + 1 4 1 5 5 5 5 0 1 2 4", "+14155550123"));
  assert.ok(!labelMatchesNumber("Call Mom", "+14155550123"));
  assert.ok(!labelMatchesNumber("No contact selected", "+14155550123"));
  // Google Voice's confirm dialog, exactly as the page renders it (with direction marks around the number).
  const dialog = "Call ‪(415) 555-0123‬?\nCalling rates may apply to your call. Learn more\nCancel\nCall";
  assert.ok(labelMatchesNumber(dialog, "+14155550123"));
  assert.ok(!labelMatchesNumber(dialog, "+14155550124"));
  assert.ok(!labelMatchesNumber("Call + 4 4 2 0 7 9 4 6 0 9 5 8", "+14155550123"));
});

test("gvweb: signed in = the app page for that account, not a sign-in or landing page", () => {
  assert.ok(isSignedInUrl("https://voice.google.com/u/0/calls"));
  assert.ok(!isSignedInUrl("https://voice.google.com/u/1/calls"));
  assert.ok(!isSignedInUrl("https://voice.google.com/about"));
  assert.ok(!isSignedInUrl("https://accounts.google.com/v3/signin/identifier?continue=https://voice.google.com/u/0/"));
  assert.ok(!isSignedInUrl("not a url"));
});

test("gvweb: call state from the page", () => {
  const st = (o: Partial<PageCallState>): PageCallState => ({ endButton: false, endLabel: "", livePcs: 0, pcStates: [], listening: false, micMissing: false, ...o });
  assert.equal(lineFrom(null, false), "unknown");
  assert.equal(lineFrom(st({ endButton: true }), false), "active");
  assert.equal(lineFrom(st({ livePcs: 1 }), false), "active", "before the end button was ever seen, a live connection counts");
  assert.equal(lineFrom(st({ livePcs: 1 }), true), "idle", "once the end button was seen, its disappearance ends the call");
  assert.equal(lineFrom(st({}), false), "idle");
  assert.equal(lineFrom(st({ endButton: true, ended: true, status: "Call ended · Elapsed time 13 seconds 00:13" }), true), "idle", "\"Call ended\" wins while the end button lingers");
});

test("gvweb: the in-page script pins the cable, hooks WebRTC and reports through the binding", () => {
  assert.match(INPAGE_SCRIPT, /CABLE Output/);
  assert.match(INPAGE_SCRIPT, /exact: cab\.id/);
  assert.match(INPAGE_SCRIPT, /zero\.gain\.value = 0/, "the listener plays nothing");
  assert.ok(INPAGE_SCRIPT.includes(`window.${BINDING}(`));
  assert.ok(!INPAGE_SCRIPT.includes("${"), "no unfilled template placeholders");
});

test("gvweb: far-end silence keeps the call clock running until the page sends audio", async () => {
  const gv = new GoogleVoiceWeb(createLogger("t"), path.join("unused", "gv.json"));
  let samples = 0;
  const stop = gv.listen(
    (pcm) => (samples += pcm.length),
    () => {},
  );
  await new Promise((r) => setTimeout(r, 650));
  stop();
  // ~0.65 s at 16 kHz, padded in 100 ms steps.
  assert.ok(samples >= 16000 * 0.4 && samples <= 16000 * 0.7, `${samples} samples`);
});

test("gvweb: VB-CABLE problems in plain words", () => {
  const ok: CableState = { installed: true, inputName: "CABLE Input (VB-Audio Virtual Cable)", inputMuted: false, inputVolume: 1, listenOn: false, speakerIsCable: false };
  assert.equal(cableProblem(ok), null);
  assert.equal(cableProblem({ ...ok, inputMuted: true }), null, "muted is fixed at call time");
  assert.match(cableProblem({ ...ok, installed: false })!, /isn't installed/);
  assert.match(cableProblem({ ...ok, listenOn: true })!, /Listen to this device/);
  assert.match(cableProblem({ ...ok, speakerIsCable: true })!, /default speaker is set to CABLE Input/);
});
