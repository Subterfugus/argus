/**
 * Audio front-end: Silero VAD + keyword spotter, running in a worker_thread so per-frame native
 * calls (KWS decode is ~5–20 ms per 0.3 s hop) never block the core's event loop.
 *
 * The worker source is an inline string (Worker eval mode), so it survives esbuild bundling into a
 * single core.mjs with no extra emitted file. It require()s sherpa-onnx-node by the absolute path the
 * main thread resolved (node_modules next to core.mjs).
 *
 * Wake spotting is gated by VAD: while VAD reports silence nothing but the 32 ms Silero window runs.
 * On speech onset the spotter gets a fresh stream primed with ~1 s of pre-roll, and is kept fed
 * until 0.8 s after speech ends.
 */
import fs from "node:fs";
import path from "node:path";
import { Worker } from "node:worker_threads";
import type { Logger } from "../util/log.ts";
import { sherpaEntryPath } from "./sherpa.ts";

export interface FrontEndModels {
  vad: string | null;
  kws: { encoder: string; decoder: string; joiner: string; tokens: string } | null;
}

export interface KeywordParams {
  /** settings.voice.wakeSensitivity 0..1 */
  sensitivity: number;
  /** Also accept the bare name (stricter threshold). */
  bareName: boolean;
  /** Spotter tokens for "HEY <NAME>" (see wake.ts wakeKeywords). Default: Hey Argus. */
  phrase?: string;
  /** Spotter tokens for "<NAME>". Default: Argus. */
  bare?: string;
  /** Second-stage check on: the spotter can be more sensitive (false hits are filtered later). */
  verify?: boolean;
}

export type FrontEndEvent =
  | { t: "ready"; vad: boolean; kws: boolean; error?: string }
  | { t: "vad"; speech: boolean; at: number }
  | { t: "wake"; keyword: string; at: number; strict: boolean }
  | { t: "error"; msg: string }
  | { t: "stats"; samples: number; vadMs: number; kwsMs: number; kwsMaxMs: number; kwsActiveSamples: number };

/** Fallback keyword tokens (verified against the gigaspeech bpe.model). */
const KW_HEY_ARGUS = "▁HE Y ▁A R G US";
const KW_ARGUS = "▁A R G US";

/**
 * Map wake sensitivity (0..1, default 0.5) to the sherpa keyword boost (":") and trigger threshold ("#").
 * With the second-stage check on, the threshold drops by VERIFY_THR_DROP and the boost rises by
 * VERIFY_BOOST: more candidate wakes, and the recogniser throws out the ones without the name.
 */
export const VERIFY_THR_DROP = 0.1;
export const VERIFY_BOOST = 0.25;

export function keywordLines(p: KeywordParams, strict: boolean): string {
  const s = Math.max(0, Math.min(1, Number.isFinite(p.sensitivity) ? p.sensitivity : 0.5));
  // s=0 → #0.40 :0.5 (hard to trigger) · s=0.5 → #0.25 :1.0 (research default) · s=1 → #0.10 :1.5
  let thr = 0.4 - 0.3 * s;
  let boost = 0.5 + s;
  if (p.verify) {
    thr = Math.max(0.05, thr - VERIFY_THR_DROP);
    boost += VERIFY_BOOST;
  }
  if (strict) {
    thr = Math.min(0.6, thr + 0.2);
    boost = Math.max(0.3, boost - 0.4);
  }
  const f = (n: number) => n.toFixed(2);
  const phrase = p.phrase || KW_HEY_ARGUS;
  const bare = p.bare || KW_ARGUS;
  const lines = [`${phrase} :${f(boost)} #${f(thr)} @WAKE`];
  if (p.bareName && !strict && bare !== phrase) lines.push(`${bare} :${f(Math.max(0.3, boost - 0.3))} #${f(Math.min(0.6, thr + 0.15))} @NAME`);
  return lines.join("\n") + "\n";
}

const WORKER_SRC = String.raw`
"use strict";
const { parentPort, workerData } = require("node:worker_threads");
const sherpa = require(workerData.sherpaPath);
const SR = 16000;
const WIN = 512;
const PREROLL = SR;              // 1 s pre-roll for the spotter
const HANGOVER = Math.round(0.8 * SR);
const COOLDOWN = Math.round(1.5 * SR);

let vad = null, spotNormal = null, spotStrict = null;
let kwsEnabled = false, strict = false;
let total = 0;                   // samples received
const pend = new Float32Array(WIN); let pendN = 0;
const ring = new Float32Array(PREROLL); let ringPos = 0, ringFill = 0;
let lastSpeech = false, epoch = 0;
let stream = null, streamStrict = false, gateUntil = 0, cooldownUntil = 0;
let stats = { samples: 0, vadMs: 0, kwsMs: 0, kwsMaxMs: 0, kwsActiveSamples: 0 };

function post(m) { try { parentPort.postMessage({ ...m, epoch }); } catch (e) {} }

function makeSpotter(kwsCfg, keywordsFile) {
  return new sherpa.KeywordSpotter({
    featConfig: { sampleRate: SR, featureDim: 80 },
    modelConfig: { transducer: { encoder: kwsCfg.encoder, decoder: kwsCfg.decoder, joiner: kwsCfg.joiner }, tokens: kwsCfg.tokens, numThreads: 1, provider: "cpu", debug: 0 },
    maxActivePaths: 4,
    numTrailingBlanks: 1,
    keywordsFile,
  });
}

function init(m) {
  let err = [];
  try {
    if (m.models.vad) {
      vad = new sherpa.Vad({
        sileroVad: { model: m.models.vad, threshold: m.vadThreshold, minSpeechDuration: m.minSpeech, minSilenceDuration: m.minSilence, windowSize: WIN, maxSpeechDuration: 60 },
        sampleRate: SR, numThreads: 1, provider: "cpu", debug: 0,
      }, 30);
    }
  } catch (e) { err.push("vad: " + (e && e.message || e)); vad = null; }
  loadKeywords(m, err);
  post({ t: "ready", vad: !!vad, kws: !!spotNormal, error: err.length ? err.join("; ") : undefined });
}

function loadKeywords(m, err) {
  if (!m.models.kws) return;
  try {
    spotNormal = makeSpotter(m.models.kws, m.keywordsNormal);
    spotStrict = makeSpotter(m.models.kws, m.keywordsStrict);
    dropStream();
  } catch (e) { err.push("kws: " + (e && e.message || e)); spotNormal = spotStrict = null; }
}

function dropStream() { stream = null; }

function newStream(prime) {
  const sp = strict ? spotStrict : spotNormal;
  if (!sp) return;
  stream = sp.createStream();
  streamStrict = strict;
  if (prime && ringFill > 0) {
    const n = ringFill;
    const buf = new Float32Array(n);
    const start = (ringPos - n + PREROLL) % PREROLL;
    for (let i = 0; i < n; i++) buf[i] = ring[(start + i) % PREROLL];
    feed(buf);
  }
}

function feed(samples) {
  const sp = streamStrict ? spotStrict : spotNormal;
  if (!sp || !stream) return;
  const t0 = performance.now();
  stream.acceptWaveform({ sampleRate: SR, samples });
  stats.kwsActiveSamples += samples.length;
  while (sp.isReady(stream)) {
    const t1 = performance.now();
    sp.decode(stream);
    const dt = performance.now() - t1;
    if (dt > stats.kwsMaxMs) stats.kwsMaxMs = dt;
    const r = sp.getResult(stream);
    if (r && r.keyword) {
      sp.reset(stream);
      if (total >= cooldownUntil) {
        cooldownUntil = total + COOLDOWN;
        post({ t: "wake", keyword: r.keyword, at: total, strict: streamStrict });
      }
    }
  }
  stats.kwsMs += performance.now() - t0;
}

function processWindow(win) {
  // pre-roll ring
  for (let i = 0; i < win.length; i++) { ring[ringPos] = win[i]; ringPos = (ringPos + 1) % PREROLL; }
  ringFill = Math.min(PREROLL, ringFill + win.length);
  let speech = false;
  if (vad) {
    const t0 = performance.now();
    vad.acceptWaveform(win);
    speech = vad.isDetected();
    while (!vad.isEmpty()) vad.pop();
    stats.vadMs += performance.now() - t0;
  } else {
    speech = true; // no VAD: spotter runs continuously
  }
  if (speech !== lastSpeech) { lastSpeech = speech; post({ t: "vad", speech, at: total }); }
  if (kwsEnabled && spotNormal) {
    if (speech) gateUntil = total + HANGOVER;
    if (!stream) { if (speech) newStream(true); }
    else if (total > gateUntil) dropStream();
    else feed(win);
  } else if (stream) dropStream();
}

function onAudio(pcm) {
  // pcm: Int16Array
  let i = 0;
  while (i < pcm.length) {
    const n = Math.min(WIN - pendN, pcm.length - i);
    for (let k = 0; k < n; k++) pend[pendN + k] = pcm[i + k] / 32768;
    pendN += n; i += n; total += n;
    if (pendN === WIN) { processWindow(pend.slice()); pendN = 0; }
  }
  stats.samples += pcm.length;
}

parentPort.on("message", (m) => {
  try {
    switch (m.t) {
      case "audio": onAudio(m.pcm); break;
      case "init": init(m); break;
      case "config":
        kwsEnabled = !!m.kwsEnabled;
        if (strict !== !!m.strict) { strict = !!m.strict; if (stream) newStream(false); }
        if (!kwsEnabled) dropStream();
        break;
      case "keywords": { const err = []; loadKeywords(m, err); if (err.length) post({ t: "error", msg: err.join("; ") }); break; }
      case "stats": post(Object.assign({ t: "stats" }, stats)); stats = { samples: 0, vadMs: 0, kwsMs: 0, kwsMaxMs: 0, kwsActiveSamples: 0 }; break;
      case "reset":
        epoch = m.epoch;
        if (vad) vad.reset();
        lastSpeech = false;
        pendN = ringFill = ringPos = total = gateUntil = cooldownUntil = 0;
        dropStream();
        break;
      case "exit": process.exit(0);
    }
  } catch (e) { post({ t: "error", msg: String(e && e.stack || e) }); }
});
`;

export interface FrontEndOptions {
  log: Logger;
  cacheDir: string;
  models: FrontEndModels;
  keywords: KeywordParams;
  onEvent: (e: FrontEndEvent) => void;
  /**
   * The worker stopped on its own (crashed, ran out of memory, exited) after start(), not through stop().
   * vadReady and kwsReady are already false; the owner decides whether to start a new one.
   */
  onExit?: (why: string) => void;
  /** Replaced by tests: makes the worker. */
  spawn?: () => FrontEndWorker;
  /** VAD tuning. */
  vadThreshold?: number;
  minSpeech?: number;
  minSilence?: number;
}

/** What FrontEnd needs of its worker (a worker_threads Worker). */
export interface FrontEndWorker {
  on(ev: "message", cb: (m: FrontEndEvent) => void): unknown;
  on(ev: "error", cb: (e: Error) => void): unknown;
  on(ev: "exit", cb: (code: number) => void): unknown;
  postMessage(m: unknown, transfer?: ArrayBuffer[]): void;
  terminate(): Promise<number>;
  unref(): void;
}

/** Main-thread handle for the front-end worker. */
export class FrontEnd {
  private worker: FrontEndWorker | null = null;
  /** Workers being stopped on purpose: their exit isn't a crash. */
  private readonly stopping = new WeakSet<FrontEndWorker>();
  private readonly o: FrontEndOptions;
  private epoch = 0;
  private kwSig = "";
  private cfgSig = "";
  private statsWaiters: ((s: Extract<FrontEndEvent, { t: "stats" }>) => void)[] = [];
  vadReady = false;
  kwsReady = false;

  constructor(o: FrontEndOptions) {
    this.o = o;
  }

  private writeKeywords(k: KeywordParams): { keywordsNormal: string; keywordsStrict: string } {
    fs.mkdirSync(this.o.cacheDir, { recursive: true });
    const keywordsNormal = path.join(this.o.cacheDir, "keywords.txt");
    const keywordsStrict = path.join(this.o.cacheDir, "keywords-strict.txt");
    fs.writeFileSync(keywordsNormal, keywordLines(k, false), "utf8");
    fs.writeFileSync(keywordsStrict, keywordLines(k, true), "utf8");
    return { keywordsNormal, keywordsStrict };
  }

  /** Start the worker and load the models. Resolves when the worker reports ready. */
  start(): Promise<{ vad: boolean; kws: boolean }> {
    return new Promise((resolve) => {
      let settled = false;
      const done = (r: { vad: boolean; kws: boolean }) => {
        if (!settled) {
          settled = true;
          resolve(r);
        }
      };
      let kwFiles: { keywordsNormal: string; keywordsStrict: string } | null = null;
      try {
        if (this.o.models.kws) kwFiles = this.writeKeywords(this.o.keywords);
      } catch (e) {
        this.o.log.error("voice: cannot write keywords file", { err: e });
      }
      this.kwSig = JSON.stringify(this.o.keywords);
      const w: FrontEndWorker = this.o.spawn
        ? this.o.spawn()
        : new Worker(WORKER_SRC, {
            eval: true,
            workerData: { sherpaPath: sherpaEntryPath() },
            name: "jarvis-voice-frontend",
            resourceLimits: { maxOldGenerationSizeMb: 64 },
          });
      // Lost on its own: nothing is listening for the wake word until a new worker is started.
      let lost = false;
      const gone = (why: string) => {
        if (lost) return;
        lost = true;
        if (this.worker === w) this.worker = null;
        if (this.stopping.has(w)) return;
        this.vadReady = this.kwsReady = false;
        done({ vad: false, kws: false });
        try {
          this.o.onExit?.(why);
        } catch (e) {
          this.o.log.error("voice front-end exit handler failed", { err: e });
        }
      };
      this.worker = w;
      this.epoch = 0;
      w.unref();
      w.on("message", (m: FrontEndEvent & { epoch?: number }) => {
        // A reconnect can leave old microphone events already in the worker's outgoing queue.
        if (this.worker !== w || ((m.t === "vad" || m.t === "wake") && (m.epoch ?? 0) !== this.epoch)) return;
        if (m.t === "ready") {
          this.vadReady = m.vad;
          this.kwsReady = m.kws;
          if (m.error) this.o.log.error("voice front-end init error", { err: m.error });
          done({ vad: m.vad, kws: m.kws });
        } else if (m.t === "stats") {
          const ws = this.statsWaiters;
          this.statsWaiters = [];
          for (const f of ws) f(m);
          return;
        } else if (m.t === "error") {
          this.o.log.error("voice front-end error", { err: m.msg });
        }
        try {
          this.o.onEvent(m);
        } catch (e) {
          this.o.log.error("voice front-end handler error", { err: e });
        }
      });
      w.on("error", (e) => {
        this.o.log.error("voice front-end worker crashed", { err: e });
        gone(`crashed: ${e instanceof Error ? e.message : String(e)}`);
      });
      w.on("exit", (code) => {
        done({ vad: false, kws: false });
        gone(`exited (code ${code})`);
      });
      w.postMessage({
        t: "init",
        models: kwFiles ? this.o.models : { ...this.o.models, kws: null },
        ...kwFiles,
        vadThreshold: this.o.vadThreshold ?? 0.5,
        minSpeech: this.o.minSpeech ?? 0.25,
        minSilence: this.o.minSilence ?? 0.4,
      });
    });
  }

  running(): boolean {
    return this.worker !== null;
  }

  /** Forward mic PCM (copied; the copy's buffer is transferred). */
  push(pcm: Int16Array): void {
    const w = this.worker;
    if (!w) return;
    const copy = new Int16Array(pcm);
    w.postMessage({ t: "audio", pcm: copy }, [copy.buffer]);
  }

  configure(kwsEnabled: boolean, strict: boolean): void {
    const sig = `${kwsEnabled}|${strict}`;
    if (sig === this.cfgSig || !this.worker) return;
    this.cfgSig = sig;
    this.worker.postMessage({ t: "config", kwsEnabled, strict });
  }

  setKeywords(k: KeywordParams): void {
    const sig = JSON.stringify(k);
    if (sig === this.kwSig || !this.worker || !this.o.models.kws) return;
    this.kwSig = sig;
    try {
      const files = this.writeKeywords(k);
      this.worker.postMessage({ t: "keywords", models: this.o.models, ...files });
    } catch (e) {
      this.o.log.error("voice: cannot update keywords", { err: e });
    }
  }

  reset(): void {
    this.worker?.postMessage({ t: "reset", epoch: ++this.epoch });
  }

  /** Per-period cost counters (reset on read). */
  stats(): Promise<Extract<FrontEndEvent, { t: "stats" }> | null> {
    const w = this.worker;
    if (!w) return Promise.resolve(null);
    return new Promise((r) => {
      this.statsWaiters.push(r);
      w.postMessage({ t: "stats" });
    });
  }

  async stop(): Promise<void> {
    const w = this.worker;
    this.worker = null;
    this.vadReady = this.kwsReady = false;
    if (w) {
      this.stopping.add(w);
      await w.terminate().catch(() => {});
    }
  }
}
