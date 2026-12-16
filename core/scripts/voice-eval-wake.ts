/**
 * Offline wake word evaluation (nothing is played; clips are written to --out as WAVs).
 *
 * For each assistant name, Argus's own voices (Google) say "hey <name> …" (positives), near-miss phrases and
 * ordinary sentences (negatives), mixed with noise at two levels. Each clip goes through the
 * keyword spotter exactly as configured in the app (keywords built from the name), then
 *   A. spotter only, normal threshold (1.2 behaviour, wakeVerify off)
 *   B. spotter with the lower verify threshold, then Parakeet on the last 2 s must hear the name
 * and we report recall and false wakes for both, plus the added latency of the check.
 *
 *   node --experimental-transform-types --no-warnings scripts/voice-eval-wake.ts \
 *     --data <Argus data dir, with models/kws, tts, stt> --out <dir> [--names Argus,Jarvis,Nova,Friday,Atlas]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SttEngine } from "../src/voice/engines.ts";
import { GoogleTts, resolveVoice } from "../src/voice/google.ts";
import { keywordLines } from "../src/voice/frontend.ts";
import { SpmEncoder } from "../src/voice/spm.ts";
import { nameInTranscript, wakeKeywords } from "../src/voice/wake.ts";
import { prepareChunk } from "../src/voice/text.ts";
import { resampleLinear } from "../src/voice/audio.ts";
import { loadSherpa } from "../src/voice/sherpa.ts";
import type { Logger } from "../src/util/log.ts";
import { dataDirDefault } from "../src/util/appdirs.ts";

const args = process.argv.slice(2);
const arg = (k: string) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const dataDir = arg("--data") ?? dataDirDefault();
const modelsDir = path.join(dataDir, "models");
const outDir = arg("--out") ?? fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-wake-eval-"));
const names = (arg("--names") ?? "Argus,Jarvis,Nova,Friday,Atlas").split(",");
const snrs = (arg("--snrs") ?? "10,5,0").split(",").map(Number);
/** Extra threshold drop to try on top of the verify setting (variant C). */
const extraDrop = Number(arg("--extra-drop") ?? "0.05");
const SR = 16000;

const quiet: Logger = { debug() {}, info() {}, warn: (m, d) => console.error("warn", m, d ?? ""), error: (m, d) => console.error("error", m, d ?? ""), child: () => quiet };

const POS_VOICES = ["am_michael", "af_heart", "bf_emma", "am_puck", "af_sarah", "bm_george", "af_nicole", "am_fenrir"];
const NEG_VOICES = ["am_michael", "af_heart", "bf_emma", "am_fenrir"];
const positives = (n: string) => [`Hey ${n}.`, `Hey ${n}, what's the weather like today?`, `Hey ${n} turn off the lights.`];
const NEAR: Record<string, string[]> = {
  Argus: ["Hey, August is coming up.", "Let's not argue about it.", "His argument was good.", "Hey, are you guys ready?"],
  Jarvis: ["Hey Travis, how are you?", "Hey, Mavis.", "The service was great.", "Hey, is that harvest done?"],
  Nova: ["Hey, no way.", "Hey Noah.", "I love bossa nova.", "Hey, over there."],
  Friday: ["Hey, fry it.", "It's Friday night.", "Hey Freddie.", "Hey, fried eggs."],
  Atlas: ["Hey, at last.", "Hey Alice.", "Look it up in the atlas.", "That's a lot less."],
};
const ORDINARY = [
  "Can you pass me the salt, please?",
  "I think we should leave at about half past six.",
  "Have you seen my keys anywhere?",
  "The meeting has been moved to Thursday afternoon.",
  "Hey, how was your day?",
  "Let's watch something funny tonight.",
  "It's getting really cold outside.",
  "Hey there, long time no see.",
  "I'll call you back in a few minutes.",
  "What do you want for dinner?",
];

let seed = 12345;
function rand(): number {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
}
function gauss(): number {
  return Math.sqrt(-2 * Math.log(rand() + 1e-12)) * Math.cos(2 * Math.PI * rand());
}

/** 0.8 s noise, the speech, 1.0 s noise; noise at `snrDb` below the speech RMS (brown-ish + white). */
function mix(speech: Float32Array, snrDb: number): Float32Array {
  const pre = Math.round(0.8 * SR);
  const post = Math.round(1.0 * SR);
  const out = new Float32Array(pre + speech.length + post);
  out.set(speech, pre);
  let s = 0;
  let n = 0;
  for (const v of speech) if (Math.abs(v) > 0.01) (s += v * v), n++;
  const speechRms = Math.sqrt(s / Math.max(1, n));
  const noiseRms = speechRms / 10 ** (snrDb / 20);
  let b = 0;
  const noise = new Float32Array(out.length);
  let ns = 0;
  for (let i = 0; i < out.length; i++) {
    const w = gauss();
    b = 0.98 * b + 0.2 * w;
    noise[i] = 0.5 * w + b;
    ns += noise[i] * noise[i];
  }
  const k = noiseRms / Math.sqrt(ns / out.length);
  for (let i = 0; i < out.length; i++) out[i] += k * noise[i];
  return out;
}

function writeWav(file: string, x: Float32Array): void {
  const pcm = new Int16Array(x.length);
  for (let i = 0; i < x.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(x[i] * 32767)));
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length * 2, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(SR, 24);
  h.writeUInt32LE(SR * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length * 2, 40);
  fs.writeFileSync(file, Buffer.concat([h, Buffer.from(pcm.buffer)]));
}

interface Spotter {
  createStream(): { acceptWaveform(o: { sampleRate: number; samples: Float32Array }): void };
  isReady(s: unknown): boolean;
  decode(s: unknown): void;
  getResult(s: unknown): { keyword?: string };
  reset(s: unknown): void;
}

function kwsFile(name: string): { encoder: string; decoder: string; joiner: string; tokens: string } {
  const dir = path.join(modelsDir, "kws");
  const files = fs.readdirSync(dir);
  const pick = (p: string) => path.join(dir, files.find((f) => f.startsWith(p) && f.includes("chunk-16-left-64") && f.endsWith(".int8.onnx"))!);
  void name;
  return { encoder: pick("encoder"), decoder: pick("decoder"), joiner: pick("joiner"), tokens: path.join(dir, "tokens.txt") };
}

function makeSpotter(keywordsFile: string): Spotter {
  const sherpa = loadSherpa() as unknown as { KeywordSpotter: new (c: unknown) => Spotter };
  const m = kwsFile("");
  return new sherpa.KeywordSpotter({
    featConfig: { sampleRate: SR, featureDim: 80 },
    modelConfig: { transducer: { encoder: m.encoder, decoder: m.decoder, joiner: m.joiner }, tokens: m.tokens, numThreads: 1, provider: "cpu", debug: 0 },
    maxActivePaths: 4,
    numTrailingBlanks: 1,
    keywordsFile,
  });
}

/** Sample index (end of the hop) where the spotter first fires, or -1. */
function spot(sp: Spotter, x: Float32Array): number {
  const st = sp.createStream();
  const hop = 1600;
  for (let i = 0; i < x.length; i += hop) {
    st.acceptWaveform({ sampleRate: SR, samples: x.subarray(i, Math.min(x.length, i + hop)) });
    while (sp.isReady(st)) {
      sp.decode(st);
      const r = sp.getResult(st);
      if (r && r.keyword) return Math.min(x.length, i + hop);
    }
  }
  // Flush with a little silence (the app keeps feeding during the VAD hangover).
  st.acceptWaveform({ sampleRate: SR, samples: new Float32Array(SR / 2) });
  while (sp.isReady(st)) {
    sp.decode(st);
    if (sp.getResult(st)?.keyword) return x.length;
  }
  return -1;
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const tts = new GoogleTts(quiet, dataDir);
  if (!tts.usable()) throw new Error("No usable Google voice key in <data>/voice.");
  const stt = new SttEngine(quiet);
  await stt.load(path.join(modelsDir, "stt"));
  const enc = SpmEncoder.fromFile(path.join(modelsDir, "kws", "bpe.model"));
  const clipCache = new Map<string, Float32Array>();
  async function say(voice: string, text: string, speed = 1): Promise<Float32Array> {
    const key = `${voice}|${text}|${speed}`;
    const hit = clipCache.get(key);
    if (hit) return hit;
    const v = resolveVoice(voice);
    const r = await tts.synth(prepareChunk(text, { british: v.accent === "gb", keepWords: true }), v.id, speed, () => false);
    const x = resampleLinear(r!.samples, r!.sampleRate, SR);
    clipCache.set(key, x);
    return x;
  }

  const verifyMs: number[] = [];
  const summary: string[] = [];
  for (const name of names) {
    const kw = wakeKeywords(enc, name);
    const fA = path.join(outDir, `kw-${name}-A.txt`);
    const fB = path.join(outDir, `kw-${name}-B.txt`);
    fs.writeFileSync(fA, keywordLines({ sensitivity: 0.5, bareName: false, phrase: kw.phrase, bare: kw.bare }, false));
    fs.writeFileSync(fB, keywordLines({ sensitivity: 0.5, bareName: false, phrase: kw.phrase, bare: kw.bare, verify: true }, false));
    const fC = path.join(outDir, `kw-${name}-C.txt`);
    fs.writeFileSync(fC, keywordLines({ sensitivity: Math.min(1, 0.5 + extraDrop / 0.3), bareName: false, phrase: kw.phrase, bare: kw.bare, verify: true }, false));
    const spA = makeSpotter(fA);
    const spB = makeSpotter(fB);
    const spC = makeSpotter(fC);
    const clips: { kind: "pos" | "near" | "ord"; text: string; voice: string; snr: number; x: Float32Array }[] = [];
    for (const snr of snrs) {
      for (const [vi, v] of POS_VOICES.entries())
        for (const [ti, t] of positives(name).entries()) {
          const speed = [0.9, 1, 1.15][(vi + ti) % 3];
          clips.push({ kind: "pos", text: t, voice: v, snr, x: mix(await say(v, t, speed), snr) });
        }
      for (const v of NEG_VOICES) for (const t of NEAR[name] ?? []) clips.push({ kind: "near", text: t, voice: v, snr, x: mix(await say(v, t), snr) });
      for (const v of NEG_VOICES) for (const t of ORDINARY) clips.push({ kind: "ord", text: t, voice: v, snr, x: mix(await say(v, t), snr) });
    }
    const z = () => ({ pos: 0, near: 0, ord: 0 });
    const c = { pos: 0, near: 0, ord: 0, A: z(), Braw: z(), B: z(), Craw: z(), C: z() };
    const misses: string[] = [];
    /** Per noise level: [positives, A hits, B hits, negatives, A false, B false]. */
    const bySnr = new Map<number, number[]>();
    for (const [i, clip] of clips.entries()) {
      c[clip.kind]++;
      const row = bySnr.get(clip.snr) ?? [0, 0, 0, 0, 0, 0];
      bySnr.set(clip.snr, row);
      const pos = clip.kind === "pos";
      row[pos ? 0 : 3]++;
      if (i % 7 === 0) writeWav(path.join(outDir, `${name}-${clip.kind}-${clip.snr}dB-${clip.voice}-${i}.wav`), clip.x);
      if (spot(spA, clip.x) >= 0) {
        c.A[clip.kind]++;
        row[pos ? 1 : 4]++;
      }
      const at = spot(spB, clip.x);
      if (at >= 0) {
        c.Braw[clip.kind]++;
        const t0 = performance.now();
        const r = await stt.transcribe(clip.x.subarray(Math.max(0, at - 2 * SR), at));
        verifyMs.push(performance.now() - t0);
        if (nameInTranscript(r.text, name)) {
          c.B[clip.kind]++;
          row[pos ? 2 : 5]++;
        }
        else if (clip.kind === "pos") misses.push(`verify rejected "${clip.text}" (${clip.voice}, ${clip.snr} dB) heard "${r.text}"`);
      } else if (clip.kind === "pos") misses.push(`spotter missed "${clip.text}" (${clip.voice}, ${clip.snr} dB)`);
      const atC = spot(spC, clip.x);
      if (atC >= 0) {
        c.Craw[clip.kind]++;
        const r = await stt.transcribe(clip.x.subarray(Math.max(0, atC - 2 * SR), atC));
        if (nameInTranscript(r.text, name)) c.C[clip.kind]++;
      }
    }
    const pct = (a: number, b: number) => `${((100 * a) / b).toFixed(0)}%`;
    const line =
      `${name.padEnd(7)} keyword "${kw.phrase}"\n` +
      `  A spotter only (1.2):       recall ${pct(c.A.pos, c.pos)} (${c.A.pos}/${c.pos})  false wakes: near-miss ${c.A.near}/${c.near}, ordinary ${c.A.ord}/${c.ord}\n` +
      `  B lower threshold, raw:     recall ${pct(c.Braw.pos, c.pos)} (${c.Braw.pos}/${c.pos})  false wakes: near-miss ${c.Braw.near}/${c.near}, ordinary ${c.Braw.ord}/${c.ord}\n` +
      `  B + Parakeet check (1.3):   recall ${pct(c.B.pos, c.pos)} (${c.B.pos}/${c.pos})  false wakes: near-miss ${c.B.near}/${c.near}, ordinary ${c.B.ord}/${c.ord}\n` +
      `  C threshold -${extraDrop} more, raw: recall ${pct(c.Craw.pos, c.pos)} (${c.Craw.pos}/${c.pos})  false wakes: near-miss ${c.Craw.near}/${c.near}, ordinary ${c.Craw.ord}/${c.ord}\n` +
      `  C + Parakeet check:         recall ${pct(c.C.pos, c.pos)} (${c.C.pos}/${c.pos})  false wakes: near-miss ${c.C.near}/${c.near}, ordinary ${c.C.ord}/${c.ord}`;
    const snrLine = [...bySnr.entries()]
      .map(([snr, r]) => `${snr} dB: recall A ${pct(r[1], r[0])} → B ${pct(r[2], r[0])}, false A ${r[4]} → B ${r[5]} of ${r[3]}`)
      .join(" · ");
    console.log(line + "\n  by noise: " + snrLine);
    for (const m of misses.slice(0, 12)) console.log("    " + m);
    summary.push(line);
  }
  verifyMs.sort((a, b) => a - b);
  const q = (p: number) => verifyMs[Math.min(verifyMs.length - 1, Math.floor(p * verifyMs.length))] ?? 0;
  console.log(`verify latency (Parakeet on 2 s): median ${q(0.5).toFixed(0)} ms, p90 ${q(0.9).toFixed(0)} ms, max ${q(1).toFixed(0)} ms over ${verifyMs.length} checks`);
  console.log("clips in", outDir);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
