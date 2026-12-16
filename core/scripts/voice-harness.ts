/**
 * End-to-end voice pipeline harness (real models, fake audio sockets).
 *   node --experimental-strip-types --no-warnings scripts/voice-harness.ts [--data-dir <dir>] [--cpu-seconds 60] [--skip-cpu]
 *
 * 1. "Hey Argus, what time is it?" synthesized by the Google voice (24 kHz → 16 kHz) is pushed in 20 ms
 *    frames at real-time pace; asserts wake activation + transcript; reports wake/STT latency.
 * 2. A streamed reply via createSpeech({target:"desktop"}): first-audio latency, RTF, state transitions.
 * 3. Barge-in while speaking, follow-up reply, push-to-talk.
 * 4. Idle CPU with wake word on: silence and low-level noise at real-time pace.
 */
import os from "node:os";
import { monitorEventLoopDelay } from "node:perf_hooks";
import type { Settings, VoiceState } from "@jarvis/protocol";
import { createVoiceService } from "../src/voice/index.ts";
import type { AudioOut, VoiceService, WavChunk } from "../src/voice/types.ts";
import { createLogger } from "../src/util/log.ts";
import { resampleLinear } from "../src/voice/audio.ts";
import { dataDirDefault } from "../src/util/appdirs.ts";

const args = process.argv.slice(2);
const arg = (k: string) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const dataDir = arg("--data-dir") ?? dataDirDefault();
const cpuSeconds = Number(arg("--cpu-seconds") ?? 60);
const skipCpu = args.includes("--skip-cpu");

const log = createLogger("harness");
const t0 = performance.now();
const now = () => performance.now() - t0;
const fmt = (ms: number) => `${ms.toFixed(0)} ms`;
let failures = 0;
function check(ok: boolean, what: string) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${what}`);
  if (!ok) failures++;
}

// ───────────── fake AudioOut ─────────────
class FakeAudioOut implements AudioOut {
  frames: { id: string; bytes: number; at: number }[] = [];
  begins: { id: string; sr: number; at: number }[] = [];
  ends: { id: string; at: number }[] = [];
  stops = 0;
  private cbs = new Set<(id: string) => void>();
  private dur = new Map<string, { sr: number; samples: number; begin: number }>();
  private timers: NodeJS.Timeout[] = [];
  connected() {
    return true;
  }
  begin(id: string, sr: number) {
    this.begins.push({ id, sr, at: now() });
    this.dur.set(id, { sr, samples: 0, begin: now() });
  }
  write(id: string, pcm: Buffer) {
    this.frames.push({ id, bytes: pcm.length, at: now() });
    const d = this.dur.get(id);
    if (d) d.samples += pcm.length / 2;
  }
  end(id: string) {
    this.ends.push({ id, at: now() });
    const d = this.dur.get(id);
    const ms = d ? (d.samples / d.sr) * 1000 - (now() - d.begin) : 0;
    this.timers.push(setTimeout(() => this.cbs.forEach((cb) => cb(id)), Math.max(0, ms)));
  }
  stop() {
    this.stops++;
    this.timers.forEach(clearTimeout);
    this.timers = [];
  }
  onPlayed(cb: (id: string) => void) {
    this.cbs.add(cb);
    return () => this.cbs.delete(cb);
  }
}

// ───────────── service ─────────────
const settings = {
  persona: { name: "Argus", preset: "butler", userName: "Casey", honorific: "sir", voice: "bm_george", speechRate: 1 },
  voice: { enabled: true, wakeWord: true, wakeSensitivity: 0.5, pushToTalkHotkey: "", overlayHotkey: "", speakReplies: true },
} as unknown as Settings;

const audioOut = new FakeAudioOut();
const states: { s: VoiceState; at: number }[] = [];
let levelEvents = 0;
const levelByState: Record<string, number> = {};
const activations: { reason: string; at: number }[] = [];
const utterances: { text: string; meta: { reason: string; sttMs: number; audioMs: number }; at: number }[] = [];
const transcripts: { text: string; final: boolean; at: number }[] = [];
let bargeIns = 0;
let utterWaiter: ((u: (typeof utterances)[number]) => void) | null = null;

const svc: VoiceService = createVoiceService({
  dataDir,
  log,
  settings: () => settings,
  audioOut,
  onState(s, level) {
    const last = states[states.length - 1];
    if (!last || last.s !== s) states.push({ s, at: now() });
    if (level !== undefined) {
      levelEvents++;
      levelByState[s] = (levelByState[s] ?? 0) + 1;
    }
  },
  onTranscript(text, final) {
    transcripts.push({ text, final, at: now() });
  },
  onActivate(reason) {
    activations.push({ reason, at: now() });
  },
  onUtterance(text, meta) {
    const u = { text, meta, at: now() };
    utterances.push(u);
    utterWaiter?.(u);
  },
  onBargeIn() {
    bargeIns++;
  },
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
function waitUtterance(timeoutMs: number): Promise<(typeof utterances)[number] | null> {
  return new Promise((resolve) => {
    const to = setTimeout(() => {
      utterWaiter = null;
      resolve(null);
    }, timeoutMs);
    utterWaiter = (u) => {
      clearTimeout(to);
      utterWaiter = null;
      resolve(u);
    };
  });
}
async function waitState(s: VoiceState, timeoutMs: number): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (svc.state() === s) return true;
    await sleep(20);
  }
  return svc.state() === s;
}

/** Synthesize text with the service's own TTS (remote/WAV path) → 16 kHz float. */
async function synth16k(text: string, voice: string): Promise<Float32Array> {
  const chunks: WavChunk[] = [];
  await svc.speak(text, { voice, target: (c) => chunks.push(c) });
  const parts: Float32Array[] = [];
  let sr = 24000;
  for (const c of chunks) {
    sr = c.sampleRate;
    const pcm = new Int16Array(c.wav.buffer.slice(c.wav.byteOffset + 44, c.wav.byteOffset + c.wav.byteLength));
    const f = new Float32Array(pcm.length);
    for (let i = 0; i < pcm.length; i++) f[i] = pcm[i] / 32768;
    parts.push(f);
  }
  const all = concat(parts);
  return resampleLinear(all, sr, 16000);
}
function concat(parts: Float32Array[]): Float32Array {
  const n = parts.reduce((a, p) => a + p.length, 0);
  const out = new Float32Array(n);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
/** Trim leading/trailing silence (abs < thr). */
function trim(x: Float32Array, thr = 0.01): Float32Array {
  let a = 0;
  let b = x.length;
  while (a < b && Math.abs(x[a]) < thr) a++;
  while (b > a && Math.abs(x[b - 1]) < thr) b--;
  return x.slice(Math.max(0, a - 160), Math.min(x.length, b + 160));
}
const silence = (s: number) => new Float32Array(Math.round(s * 16000));
function noise(s: number, amp: number): Float32Array {
  const x = new Float32Array(Math.round(s * 16000));
  let b = 0;
  for (let i = 0; i < x.length; i++) {
    b = 0.97 * b + 0.03 * (Math.random() * 2 - 1); // brownish (fan / room tone)
    x[i] = amp * (b * 4 + (Math.random() * 2 - 1) * 0.3);
  }
  return x;
}
function toInt16(x: Float32Array): Int16Array {
  const o = new Int16Array(x.length);
  for (let i = 0; i < x.length; i++) o[i] = Math.max(-32768, Math.min(32767, Math.round(x[i] * 32767)));
  return o;
}

/** Push audio in 20 ms frames at real-time pace. Calls onSample(idx, wallMs) markers. */
async function pushRealtime(x: Float32Array, markers: { at: number; cb: (wall: number) => void }[] = []): Promise<void> {
  const pcm = toInt16(x);
  const frame = 320;
  const start = performance.now();
  let m = 0;
  for (let i = 0, k = 0; i < pcm.length; i += frame, k++) {
    const target = start + k * 20;
    const wait = target - performance.now();
    if (wait > 1) await sleep(wait);
    svc.pushAudio(pcm.subarray(i, Math.min(pcm.length, i + frame)));
    while (m < markers.length && markers[m].at <= i + frame) {
      markers[m].cb(performance.now() - t0);
      m++;
    }
  }
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9 ]/g, "").replace(/\s+/g, " ").trim();

// ───────────── run ─────────────
const eld = monitorEventLoopDelay({ resolution: 5 });
// Optional stall tracer: STALL=1 prints every event-loop gap > 25 ms with the time it happened.
if (process.env.STALL) {
  let last = performance.now();
  setInterval(() => {
    const n = performance.now();
    if (n - last > 25) console.log(`  [stall] ${(n - last).toFixed(0)} ms at t=${(now() / 1000).toFixed(2)}s state=${svc.state()}`);
    last = n;
  }, 2).unref();
}
async function main() {
  const tInit = performance.now();
  await svc.init();
  console.log(`init: ${fmt(performance.now() - tInit)}  ready=${svc.ready()}  state=${svc.state()}`);
  console.log("models:", JSON.stringify(svc.modelsStatus()));
  check(svc.ready(), "all models loaded");
  if (!svc.ready()) return;
  console.log(`RSS after loading all models: ${(process.memoryUsage().rss / 1048576).toFixed(0)} MB`);
  console.log("voices:", svc.voices().length, svc.voices().slice(0, 3).map((v) => v.label).join(" | "));
  eld.enable();

  // Fixtures (American male voice for the "user").
  const userVoice = arg("--user-voice") ?? "bm_lewis";
  const tFix = performance.now();
  const heyJarvis = trim(await synth16k("Hey Argus,", userVoice));
  const command = trim(await synth16k("what time is it?", userVoice));
  const stop = trim(await synth16k("Stop.", userVoice));
  const heyJarvisStop = trim(await synth16k("Hey Argus, stop.", userVoice));
  const yes = trim(await synth16k("Yes, please.", userVoice));
  const weather = trim(await synth16k("What's the weather like tomorrow?", userVoice));
  console.log(`fixtures synthesized in ${fmt(performance.now() - tFix)} (user voice ${userVoice})`);
  void stop;

  // ── 1. wake + command ──
  const gap = silence(0.12);
  const utter = concat([silence(1.0), heyJarvis, gap, command, silence(1.5)]);
  const endOfJarvis = 16000 + heyJarvis.length;
  const endOfSpeech = endOfJarvis + gap.length + command.length;
  let wallEndJarvis = 0;
  let wallEndSpeech = 0;
  const pU = waitUtterance(15000);
  await pushRealtime(utter, [
    { at: endOfJarvis, cb: (w) => (wallEndJarvis = w) },
    { at: endOfSpeech, cb: (w) => (wallEndSpeech = w) },
  ]);
  const u1 = await pU;
  const act = activations.find((a) => a.reason === "wake");
  check(!!act, `onActivate("wake") fired`);
  if (act) console.log(`  wake latency (end of "Argus" → activation): ${fmt(act.at - wallEndJarvis)}`);
  check(!!u1 && norm(u1.text) === "what time is it", `utterance ≈ "what time is it" (got ${JSON.stringify(u1?.text)})`);
  if (u1) {
    console.log(`  reason=${u1.meta.reason} sttMs=${u1.meta.sttMs} audioMs=${u1.meta.audioMs}`);
    console.log(`  end of speech → onUtterance: ${fmt(u1.at - wallEndSpeech)} (includes 0.4 s VAD endpoint hangover)`);
  }
  console.log("  states:", states.map((s) => s.s).join(" → "));
  console.log("  transcripts:", JSON.stringify(transcripts));
  check(svc.state() === "thinking", `state is thinking after utterance (got ${svc.state()})`);

  // ── 2. streamed reply to desktop ──
  svc.setThinking();
  const replyText =
    "It's 10:30 pm, sir. You have 2 meetings tomorrow; the first is at 9 am with Dr. Patel, and the forecast is 18°C with a 40% chance of rain. Shall I set an alarm?";
  const sp = svc.createSpeech({ target: "desktop" });
  const tPush = now();
  const words = replyText.split(/(?<=\s)/);
  const framesBefore = audioOut.frames.length;
  for (const w of words) {
    sp.push(w);
    await sleep(25); // ~40 tokens/s LLM stream
  }
  const endP = sp.end();
  await waitState("speaking", 10000);
  const firstFrame = audioOut.frames[framesBefore];
  const tEndCalled = now();
  await endP;
  const tDone = now();
  const m = (sp as unknown as { metrics: { firstAudioMs?: number; synthMs: number; audioMs: number; chunks: number } }).metrics;
  check(audioOut.begins.length >= 1 && audioOut.frames.length > framesBefore, `desktop audio frames written (${audioOut.frames.length - framesBefore})`);
  const maxBytes = Math.max(...audioOut.frames.slice(framesBefore).map((f) => f.bytes));
  check(maxBytes <= 4800, `frames ≤ 100 ms (max ${maxBytes} bytes)`);
  if (firstFrame) console.log(`  TTS time-to-first-audio (first delta → first frame): ${fmt(firstFrame.at - tPush)}`);
  console.log(`  TTS chunks=${m.chunks} synth=${fmt(m.synthMs)} audio=${fmt(m.audioMs)} RTF=${(m.synthMs / m.audioMs).toFixed(3)}`);
  console.log(`  end() resolved ${fmt(tDone - tEndCalled)} after end() (playback ack)`);
  const ok = await waitState("idle", 3000);
  check(ok, `state back to idle after playback (got ${svc.state()})`);
  console.log("  states:", states.map((s) => s.s).join(" → "));
  console.log(`  level events: ${JSON.stringify(levelByState)}`);

  // ── 3. barge-in while speaking ──
  const sp2 = svc.createSpeech({ target: "desktop" });
  sp2.push("Here is a rather long answer that keeps going so that you have time to interrupt me while I am still talking about the weather. ");
  sp2.push("And it goes on, and on, with more detail than anyone could possibly want to hear. ");
  void sp2.end();
  await waitState("speaking", 10000);
  await sleep(800);
  const stopsBefore = audioOut.stops;
  const bargeBefore = bargeIns;
  const pU2 = waitUtterance(15000);
  await pushRealtime(concat([silence(0.3), heyJarvisStop, silence(1.5)]));
  const u2 = await pU2;
  check(bargeIns === bargeBefore + 1, "onBargeIn fired");
  check(audioOut.stops > stopsBefore, "audioOut.stop() called on barge-in");
  check(!!u2 && norm(u2.text) === "stop", `barge-in utterance ≈ "stop" (got ${JSON.stringify(u2?.text)})`);
  svc.endTurn();
  await waitState("idle", 2000);

  // ── 4. listenForReply (follow-up) ──
  svc.listenForReply(6000);
  check(svc.state() === "listening", "listenForReply → listening");
  const pU3 = waitUtterance(10000);
  await pushRealtime(concat([silence(0.5), yes, silence(1.2)]));
  const u3 = await pU3;
  check(!!u3 && u3.meta.reason === "followup" && norm(u3.text).startsWith("yes"), `follow-up utterance (got ${JSON.stringify(u3?.text)} ${u3?.meta.reason})`);
  svc.endTurn();
  // timeout path
  svc.listenForReply(1500);
  await pushRealtime(silence(2.2));
  check(svc.state() === "idle", `listenForReply timeout → idle (got ${svc.state()})`);

  // ── 5. push-to-talk ──
  const pU4 = waitUtterance(10000);
  svc.ptt(true);
  await pushRealtime(concat([silence(0.3), weather, silence(0.3)]));
  svc.ptt(false);
  await pushRealtime(silence(0.4));
  const u4 = await pU4;
  check(!!u4 && u4.meta.reason === "ptt" && norm(u4.text).includes("weather"), `PTT utterance (got ${JSON.stringify(u4?.text)})`);
  svc.endTurn();

  // ── 6. cancel ──
  svc.ptt(true);
  await pushRealtime(silence(0.3));
  svc.cancel();
  check(svc.state() === "idle", "cancel() → idle");
  svc.ptt(false);

  // ── 7. wake-only then command after a pause ──
  const pU5 = waitUtterance(15000);
  await pushRealtime(concat([silence(0.5), heyJarvis, silence(1.2), command, silence(1.5)]));
  const u5 = await pU5;
  check(!!u5 && norm(u5.text) === "what time is it", `"Hey Argus … (pause) … what time is it" (got ${JSON.stringify(u5?.text)})`);
  svc.endTurn();
  await waitState("idle", 2000);

  // ── 8. sensitivity / wake toggle ──
  settings.voice.wakeWord = false;
  svc.applySettings();
  const actBefore = activations.length;
  await pushRealtime(concat([silence(0.3), heyJarvis, silence(1.0)]));
  check(activations.length === actBefore, "no wake when wakeWord disabled");
  settings.voice.wakeWord = true;
  settings.voice.wakeSensitivity = 0.6;
  svc.applySettings();
  settings.voice.enabled = false;
  svc.applySettings();
  check(svc.state() === "off", "voice.enabled=false → off");
  settings.voice.enabled = true;
  svc.applySettings();
  check(svc.state() === "idle", "re-enabled → idle");

  eld.disable();

  // ── 9. wake recall across voices + false accepts on confusable speech ──
  if (!args.includes("--skip-matrix")) {
    const voices = ["bm_lewis", "bf_emma", "bm_daniel", "bf_isabella", "bm_fable", "bf_alice", "am_michael", "af_heart", "am_adam", "af_bella"];
    let hits = 0;
    let correct = 0;
    const missed: string[] = [];
    for (const v of voices) {
      const a0 = activations.length;
      const p = waitUtterance(8000);
      await pushRealtime(concat([silence(0.6), trim(await synth16k("Hey Argus, turn on the lights.", v)), silence(1.4)]));
      const u = await p;
      if (activations.length > a0) hits++;
      else missed.push(v);
      if (u && norm(u.text).includes("lights")) correct++;
      svc.cancel();
      await pushRealtime(silence(1.6)); // cooldown
    }
    console.log(`wake recall (Google voices): ${hits}/${voices.length} woke, ${correct}/${voices.length} correct commands; missed: ${missed.join(", ") || "none"}`);
    const confusables = [
      "Hey Travis, how are you doing today?",
      "Harvey said the service was jarring.",
      "I saw Javier and Marvin at the jazz bar.",
      "Hey, what is this?",
      "The car is parked in the garage, hey.",
      "Charles Darwin wrote about the origin of species.",
      "Have you seen the jar of jam?",
      "Jarred and Avis are coming over.",
      "Hey Siri, hey Alexa, okay Google.",
      "The marvelous harvest was gathered in March.",
    ];
    const a0 = activations.length;
    let speechSec = 0;
    for (const [i, t] of confusables.entries()) {
      const x = trim(await synth16k(t, voices[i % voices.length]));
      speechSec += x.length / 16000;
      await pushRealtime(concat([x, silence(0.8)]));
      if (svc.state() !== "idle") svc.cancel();
    }
    console.log(`false accepts on ${confusables.length} confusable sentences (${speechSec.toFixed(0)} s speech): ${activations.length - a0}`);
  }
  console.log(`event loop delay during pipeline: p99=${(eld.percentile(99) / 1e6).toFixed(1)} ms max=${(eld.max / 1e6).toFixed(1)} ms`);

  // ── idle CPU ──
  if (!skipCpu) {
    const fe = (svc as unknown as { frontEnd: { stats(): Promise<unknown> } }).frontEnd;
    for (const [name, x] of [
      ["silence", silence(cpuSeconds)],
      ["low-level noise", noise(cpuSeconds, 0.01)],
    ] as const) {
      await fe.stats(); // reset counters
      const levelsBefore = levelEvents;
      const c0 = process.cpuUsage();
      const w0 = performance.now();
      await pushRealtime(x);
      const cpu = process.cpuUsage(c0);
      const wall = performance.now() - w0;
      const used = (cpu.user + cpu.system) / 1000;
      const st = (await fe.stats()) as { vadMs: number; kwsMs: number; kwsActiveSamples: number; samples: number };
      console.log(
        `idle CPU (${name}, ${cpuSeconds}s, wake on): ${((used / wall) * 100).toFixed(2)}% of one core, ${((used / wall / os.cpus().length) * 100).toFixed(3)}% of machine (${os.cpus().length} logical CPUs); ` +
          `worker VAD ${st.vadMs.toFixed(0)} ms, KWS ${st.kwsMs.toFixed(0)} ms (KWS active ${(st.kwsActiveSamples / 16000).toFixed(1)} s); level events while idle: ${levelEvents - levelsBefore}; state=${svc.state()}`,
      );
    }
  }
  console.log(`RSS at end: ${(process.memoryUsage().rss / 1048576).toFixed(0)} MB`);
}

main()
  .catch((e) => {
    console.error(e);
    failures++;
  })
  .finally(async () => {
    await svc.dispose();
    console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL CHECKS PASSED");
    process.exit(failures ? 1 : 0);
  });
