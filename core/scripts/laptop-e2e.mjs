// End to end: a throwaway "laptop" core (this source, an empty data dir, no Google key) paired to a main PC and
// driven over its local WebSocket the way the Settings page drives it. Run from core/:
//   node --experimental-transform-types --no-warnings scripts/laptop-e2e.mjs dev
//     main = a second throwaway core with no voice: pairing, the Models rows, choosing a voice.
//   node --experimental-transform-types --no-warnings scripts/laptop-e2e.mjs live
//     main = the Argus running on this PC, so the audio is the real Google voice: first-audio time for every voice,
//     and what happens when play is pressed on several voices quickly. It pairs a test PC to the running
//     Argus and removes it at the end, and never changes a setting. It spends about 5,000 of the month's
//     free Google characters. Audio is collected, not played. Output: <temp>/jarvis-laptop-e2e.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { dataDirDefault } from "../src/util/appdirs.ts";

const require = createRequire(import.meta.url);
const { WebSocket } = require("ws");
const { Core } = await import("../src/core.ts");
const { createLogger, initLogging } = await import("../src/util/log.ts");

const mode = process.argv[2] ?? "dev";
const OUT = path.join(os.tmpdir(), "jarvis-laptop-e2e");
fs.mkdirSync(OUT, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const say = (...a) => console.log(`[${((performance.now() - T0) / 1000).toFixed(2).padStart(6)}s]`, ...a);
const T0 = performance.now();

function client(port, token, name) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?token=${token}`);
  const pending = new Map();
  const events = [];
  let seq = 0;
  let welcome;
  const ready = new Promise((resolve, reject) => {
    ws.on("open", () => ws.send(JSON.stringify({ t: "hello", protocol: 1, token, device: { id: `e2e-${name}`, name, kind: "desktop", appVersion: "" } })));
    ws.on("error", reject);
    ws.on("close", (c, r) => reject(new Error(`closed ${c} ${r}`)));
    ws.on("message", (raw) => {
      const m = JSON.parse(raw.toString());
      if (m.t === "welcome") {
        welcome = m;
        resolve();
      } else if (m.t === "rpc.result") {
        const p = pending.get(m.id);
        pending.delete(m.id);
        if (p) m.ok ? p.resolve(m.result) : p.reject(new Error(m.error));
      } else if (m.t === "ev") events.push(m);
    });
  });
  const rpc = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = `r${++seq}`;
      pending.set(id, { resolve, reject });
      ws.send(JSON.stringify({ t: "rpc", id, method, params }));
      setTimeout(() => pending.delete(id) && reject(new Error(`${method} timed out`)), 60_000);
    });
  return { ready, rpc, events, welcome: () => welcome, close: () => ws.close() };
}

/** Stand in for the desktop app's speakers: collect what core sends to /audio/out. */
function speakers(port, token) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/audio/out?token=${token}`);
  const streams = [];
  let cur = null;
  ws.on("message", (raw, isBinary) => {
    if (isBinary) {
      if (!cur) return;
      if (!cur.firstAt) cur.firstAt = performance.now();
      cur.pcm.push(Buffer.from(raw));
      return;
    }
    const m = JSON.parse(raw.toString());
    if (m.t === "begin") streams.push((cur = { id: m.id, sampleRate: m.sampleRate, beganAt: performance.now(), pcm: [] }));
    else if (m.t === "end" && cur) {
      cur.endedAt = performance.now();
      ws.send(JSON.stringify({ t: "played", id: m.id }));
    } else if (m.t === "stop" && cur) cur.stopped = true;
  });
  return { ready: new Promise((r) => ws.on("open", r)), streams, close: () => ws.close() };
}

function wav(pcm, sr) {
  const b = Buffer.alloc(44);
  b.write("RIFF", 0);
  b.writeUInt32LE(36 + pcm.length, 4);
  b.write("WAVEfmt ", 8);
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24);
  b.writeUInt32LE(sr * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36);
  b.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([b, pcm]);
}
function loudness(pcm) {
  let s = 0;
  const n = pcm.length >> 1;
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i * 2) / 32768;
    s += v * v;
  }
  return n ? Math.sqrt(s / n) : 0;
}

async function startCore(tag, localPort, remotePort) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `jv-e2e-${tag}-`));
  const log = createLogger(tag);
  const core = new Core({ dataDir, log, dev: true, noLlm: true, localPort, remotePort, noVoice: tag === "main" });
  const port = await core.start();
  const token = fs.readFileSync(path.join(dataDir, "local-token"), "utf8").trim();
  return { core, port, token, dataDir };
}

initLogging({ dir: path.join(OUT, "e2e-logs"), level: "info", stderr: false });
const cleanup = [];
let failed = false;
try {
  // ── the main PC ──
  let main;
  if (mode === "live") {
    const token = fs.readFileSync(path.join(dataDirDefault(), "local-token"), "utf8").trim();
    main = { port: 7717, token };
  } else {
    main = await startCore("main", 7827, 7828);
    cleanup.push(() => main.core.shutdown());
  }
  const mainUi = client(main.port, main.token, "Voice test (main)");
  await mainUi.ready;
  cleanup.push(async () => mainUi.close());
  if (mode !== "live") await mainUi.rpc("settings.set", { patch: { remoteAccess: true, persona: { voice: "bm_charon", speechRate: 1.2 } } });
  const before = mainUi.welcome().settings.persona;
  say("main PC persona:", JSON.stringify({ voice: before.voice, speechRate: before.speechRate }));

  // ── the laptop ──
  const lap = await startCore("laptop", 7837, 7838);
  cleanup.push(() => lap.core.shutdown());
  const spk = speakers(lap.port, lap.token);
  await spk.ready;
  const ui = client(lap.port, lap.token, "Desktop dashboard");
  await ui.ready;
  cleanup.push(async () => (ui.close(), spk.close()));

  say("laptop, unpaired: voice.preview →", await ui.rpc("voice.preview", { voice: "bf_erinome" }).then(() => "ok", (e) => `error: ${e.message}`));

  await sleep(1500); // a dev main opens its remote listener just after the setting changes
  const pairing = await mainUi.rpc("pairing.create");
  const st = await ui.rpc("satellite.pair", { code: pairing.text });
  say("paired:", st.state, "to", st.mainName, "as", st.deviceName);
  const devices = await mainUi.rpc("devices.list");
  const mine = devices.filter((d) => d.kind === "pc" && d.online && Math.abs(Date.now() - d.pairedAt) < 60_000);
  if (mine.length !== 1) throw new Error(`expected one freshly paired test PC, found ${mine.length}`);
  const testDevice = mine[0];
  cleanup.unshift(async () => {
    await ui.rpc("satellite.leave").catch(() => {});
    await mainUi.rpc("devices.revoke", { id: testDevice.id });
    const left = (await mainUi.rpc("devices.list")).some((d) => d.id === testDevice.id);
    say(left ? "!! test device still paired" : "test device removed from the main PC");
  });

  // ── what the Settings page shows ──
  const voices = await ui.rpc("voice.voices");
  say("voice.voices:", voices.length, "voices");
  const setup = await ui.rpc("setup.status");
  say("voice models:", setup.voiceModels.map((m) => `${m.id}=${m.state}${m.borrowed ? "(borrowed)" : ""}`).join(" "));
  const s0 = (await ui.rpc("settings.get").catch(() => null)) ?? ui.welcome().settings;
  say("laptop persona:", JSON.stringify({ voice: s0.persona.voice, speechRate: s0.persona.speechRate }));

  // ── choosing a voice (a throwaway main only: the live main PC's settings are not touched) ──
  if (mode !== "live") {
    const n0 = ui.events.length;
    const t = performance.now();
    const next = await ui.rpc("settings.set", { patch: { persona: { voice: "bf_erinome" } } });
    say(`choose bf_erinome: settings.set answered in ${Math.round(performance.now() - t)} ms with voice=${next.persona.voice}`);
    await sleep(300);
    const mainNow = await mainUi.rpc("settings.get").catch(() => null);
    say("  main PC now:", mainNow ? mainNow.persona.voice : "(no settings.get)", "| laptop UI events:", ui.events.slice(n0).filter((e) => e.ev === "settings.updated").map((e) => e.data.persona.voice).join(","));
    const again = await ui.rpc("settings.set", { patch: { persona: { voice: "am_puck", speechRate: 1 } } });
    say("choose am_puck at 1.0:", again.persona.voice, again.persona.speechRate);
  }

  // ── hearing a voice (the live main PC: the real Google voice) ──
  if (mode === "live") {
    const dur = (st) => Buffer.concat(st.pcm).length / 2 / st.sampleRate;
    // One whole preview of the selected voice, saved so it can be listened to.
    {
      const n = spk.streams.length;
      const t = performance.now();
      await ui.rpc("voice.preview", { voice: before.voice, text: "Good evening, Casey. I'm Argus. Everything is running smoothly." });
      for (let i = 0; i < 600 && !(spk.streams.length > n && spk.streams[n].endedAt); i++) await sleep(100);
      const st = spk.streams[n];
      if (!st) say("selected voice: NO AUDIO within 60 s");
      else {
        const file = path.join(OUT, `e2e-${before.voice}.wav`);
        fs.writeFileSync(file, wav(Buffer.concat(st.pcm), st.sampleRate));
        say(`selected voice ${before.voice}: first audio after ${((st.firstAt - t) / 1000).toFixed(2)} s, ${dur(st).toFixed(2)} s of audio, loudness ${loudness(Buffer.concat(st.pcm)).toFixed(3)} → ${file}`);
      }
    }
    // Browsing the list: play each voice, moving to the next 1.2 s after it starts (as someone auditioning does).
    const lat = [];
    for (const v of voices) {
      const n = spk.streams.length;
      const t = performance.now();
      await ui.rpc("voice.preview", { voice: v.id });
      for (let i = 0; i < 300 && !(spk.streams.length > n && spk.streams[n].firstAt); i++) await sleep(50);
      const st = spk.streams[n];
      lat.push(`${v.id.slice(3)} ${st?.firstAt ? ((st.firstAt - t) / 1000).toFixed(2) : "NONE"}`);
      await sleep(1200);
    }
    say("first audio per voice (s):", lat.join(", "));
    await sleep(4000);
    // Three play buttons 0.3 s apart: only the last should be heard in full.
    const n = spk.streams.length;
    const t = performance.now();
    for (const v of ["bm_puck", "af_sulafat", "am_puck"]) {
      void ui.rpc("voice.preview", { voice: v });
      await sleep(300);
    }
    await sleep(9000);
    say(
      "three play buttons 0.3 s apart:",
      spk.streams.slice(n).map((st, i) => `stream ${i + 1} starts ${st.firstAt ? ((st.firstAt - t) / 1000).toFixed(2) : "?"} s, ${dur(st).toFixed(1)} s long${st.endedAt ? "" : " (cut off)"}`).join(" | ") || "NO AUDIO",
    );
    const after = (await mainUi.rpc("settings.get").catch(() => null))?.persona ?? null;
    if (after) say("main PC persona afterwards:", JSON.stringify({ voice: after.voice, speechRate: after.speechRate }));
  }
} catch (e) {
  failed = true;
  say("FAILED:", e?.stack ?? e);
} finally {
  for (const c of cleanup) await Promise.resolve().then(c).catch((e) => say("cleanup error:", e.message));
  say("done");
  setTimeout(() => process.exit(failed ? 1 : 0), 500);
}
