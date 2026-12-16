/**
 * Offline speech-output check (nobody has to listen): every voice reads a fixed set of replies
 * through the real streaming path (SpeechImpl → WAV chunks, as the phone gets them); Parakeet
 * transcribes the result and we report word error rate, time to first audio, the pauses between
 * sentences and the real-time factor. Nothing is played. WAVs go to --out (default: a temp folder).
 *
 *   node --experimental-transform-types --no-warnings scripts/voice-eval-tts.ts \
 *     --data <Argus data dir> --out <dir> [--voices am_michael,bf_emma] [--label before] [--json out.json]
 *
 * Uses Parakeet under <data>/models (read only) and the Google voice key in <data>/voice. Every run
 * spends characters from this month's free allowance (about 1,500 per voice).
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { SttEngine } from "../src/voice/engines.ts";
import { ALL_VOICES, GoogleTts } from "../src/voice/google.ts";
import { SpeechImpl, type SpeechHost } from "../src/voice/speech.ts";
import { normalizeForSpeech } from "../src/voice/text.ts";
import { resampleLinear } from "../src/voice/audio.ts";
import type { AudioOut, WavChunk } from "../src/voice/types.ts";
import type { Logger } from "../src/util/log.ts";
import { dataDirDefault } from "../src/util/appdirs.ts";

const args = process.argv.slice(2);
const arg = (k: string) => {
  const i = args.indexOf(k);
  return i >= 0 ? args[i + 1] : undefined;
};
const dataDir = arg("--data") ?? dataDirDefault();
const modelsDir = path.join(dataDir, "models");
const outDir = arg("--out") ?? fs.mkdtempSync(path.join(os.tmpdir(), "jarvis-tts-eval-"));
const label = arg("--label") ?? "run";
const voiceArg = arg("--voices");
const jsonOut = arg("--json");

/** Typical spoken replies: numbers, names, times, a question, a long sentence. */
const TEST_TEXTS = [
  "It's 14 degrees and cloudy in London right now. Expect light rain after 4 pm.",
  "Your timer for the pasta is set. I'll let you know in 9 minutes.",
  "You have two meetings tomorrow. The first one is with Sarah at 10:30, and the second is the design review at 3.",
  "Done. I've opened Spotify and resumed the album you were listening to.",
  "Would you like me to read the rest of the article, or just the summary?",
  "The flight from Manchester to Lisbon leaves at 7:15 in the morning and lands just after 10, local time.",
  "That's about 2,450 kilometres, which is roughly a three-hour flight.",
  "Elon Musk, Satya Nadella and Jensen Huang all spoke at the conference on Thursday.",
  "Bitcoin is trading at $63,200, down 2.4% since yesterday.",
  "I couldn't find a file called budget notes in your documents folder. Do you want me to search the whole drive?",
  "Sure. The quickest route avoids the motorway, takes about 25 minutes, and there's a petrol station halfway along it if you need to fill up.",
  "Good morning. It's Wednesday the 18th of November, and you've got a fairly quiet day ahead.",
  "The capital of Australia is Canberra, not Sydney, which surprises a lot of people.",
  "Your phone's battery is at 23 percent. Shall I turn on battery saver?",
  "Okay, I've added milk, eggs and coffee to your shopping list.",
];

const quiet: Logger = { debug() {}, info: (m, d) => void (m.startsWith("google") && console.log(m, d ? JSON.stringify(d) : "")), warn: (m, d) => console.error("warn", m, d ?? ""), error: (m, d) => console.error("error", m, d ?? ""), child: () => quiet };

/** Words for WER: normalized like the TTS input, lowercase, no punctuation, hyphens split. */
function werWords(s: string): string[] {
  // Parakeet writes times as "7.15".
  return normalizeForSpeech(s.replace(/(?<![0-9.,$£€])([0-9]{1,2})[.]([0-9]{2})(?![0-9])/g, "$1:$2"), { british: true })
    .toLowerCase()
    .replace(/\b(a m|p m)\b/g, (m) => m.replace(" ", ""))
    .replace(/[^a-z0-9' ]+/g, " ")
    .replace(/'/g, "")
    .split(/\s+/)
    .filter((w) => w && w !== "and");
}

function wer(ref: string[], hyp: string[]): number {
  const d = Array.from({ length: ref.length + 1 }, (_, i) => [i, ...new Array(hyp.length).fill(0)]);
  for (let j = 1; j <= hyp.length; j++) d[0][j] = j;
  for (let i = 1; i <= ref.length; i++)
    for (let j = 1; j <= hyp.length; j++) d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (ref[i - 1] === hyp[j - 1] ? 0 : 1));
  return ref.length ? d[ref.length][hyp.length] / ref.length : 0;
}

function wavToFloat(wav: Buffer): Float32Array {
  const pcm = new Int16Array(wav.buffer.slice(wav.byteOffset + 44, wav.byteOffset + wav.length));
  const f = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) f[i] = pcm[i] / 32768;
  return f;
}

/** Silent stretches (ms) of at least minMs inside the audio (10 ms RMS window below −50 dBFS), and the leading silence. */
function silences(x: Float32Array, sr: number, minMs = 120): { lead: number; gaps: number[] } {
  const win = Math.round(sr / 100);
  const thr = 0.00316;
  const loud = (i: number) => {
    let s = 0;
    for (let k = i; k < Math.min(x.length, i + win); k++) s += x[k] * x[k];
    return Math.sqrt(s / win) > thr;
  };
  let a = 0;
  while (a < x.length && !loud(a)) a += win;
  let b = x.length;
  while (b > a && !loud(Math.max(0, b - win))) b -= win;
  const gaps: number[] = [];
  let run = 0;
  for (let i = a; i < b; i += win) {
    if (loud(i)) {
      if ((run * 1000) / sr >= minMs) gaps.push((run * 1000) / sr);
      run = 0;
    } else run += win;
  }
  return { lead: (Math.min(a, x.length) / sr) * 1000, gaps };
}

function writeWav(file: string, x: Float32Array, sr: number): void {
  const pcm = new Int16Array(x.length);
  for (let i = 0; i < x.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, Math.round(x[i] * 32767)));
  const h = Buffer.alloc(44);
  h.write("RIFF", 0);
  h.writeUInt32LE(36 + pcm.length * 2, 4);
  h.write("WAVEfmt ", 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(1, 22);
  h.writeUInt32LE(sr, 24);
  h.writeUInt32LE(sr * 2, 28);
  h.writeUInt16LE(2, 32);
  h.writeUInt16LE(16, 34);
  h.write("data", 36);
  h.writeUInt32LE(pcm.length * 2, 40);
  fs.writeFileSync(file, Buffer.concat([h, Buffer.from(pcm.buffer)]));
}

async function main() {
  fs.mkdirSync(outDir, { recursive: true });
  const tts = new GoogleTts(quiet, dataDir);
  const stt = new SttEngine(quiet);
  await stt.load(path.join(modelsDir, "stt"));
  const t0 = Date.now();
  if (!tts.usable()) throw new Error("No usable Google voice key in <data>/voice.");
  console.log(`ready in ${((Date.now() - t0) / 1000).toFixed(1)} s`);
  const noAudio: AudioOut = { connected: () => false, begin() {}, write() {}, end() {}, stop() {}, onPlayed: () => () => {} };
  const voices = voiceArg ? voiceArg.split(",") : ALL_VOICES;
  const results: Record<string, { wer: number; chunks: number; gapMean: number; gapMin: number; gapMax: number; leadMean: number; firstMs: number; rtf: number }> = {};
  for (const voice of voices) {
    const tp = Date.now();
    console.log(`  ${voice}: voice ready in ${((Date.now() - tp) / 1000).toFixed(1)} s`);
    const host: SpeechHost = {
      log: quiet,
      pickTts: () => tts,
      synthFailed: () => null,
      synthOk() {},
      audioOut: noAudio,
      defaultVoice: () => voice,
      defaultSpeed: () => 1,
      acquirePlayback: async () => {},
      onSpeakingStart() {},
      onSpeakingEnd() {},
      waitPlayed: async () => {},
    };
    let errW = 0;
    let refW = 0;
    let chunks = 0;
    const gaps: number[] = [];
    const leads: number[] = [];
    const firsts: number[] = [];
    let synthMs = 0;
    let audioMs = 0;
    for (let ti = 0; ti < TEST_TEXTS.length; ti++) {
      const text = TEST_TEXTS[ti];
      const got: WavChunk[] = [];
      const s = new SpeechImpl(host, { voice, target: (c) => got.push(c) });
      // Stream it like an LLM: a few characters at a time.
      for (let i = 0; i < text.length; i += 6) s.push(text.slice(i, i + 6));
      await s.end();
      synthMs += s.metrics.synthMs;
      if (s.metrics.firstAudioMs !== undefined) firsts.push(s.metrics.firstAudioMs);
      const parts = got.filter((c) => c.wav.length > 44).map((c) => ({ x: wavToFloat(c.wav), sr: c.sampleRate }));
      chunks += parts.length;
      const sr = parts[0]?.sr ?? 24000;
      const total = parts.reduce((n, p) => n + p.x.length, 0);
      const all = new Float32Array(total);
      let o = 0;
      for (const p of parts) {
        all.set(p.x, o);
        o += p.x.length;
      }
      audioMs += (total / sr) * 1000;
      const sil = silences(all, sr);
      leads.push(sil.lead);
      gaps.push(...sil.gaps);
      writeWav(path.join(outDir, `${label}-${voice}-${String(ti).padStart(2, "0")}.wav`), all, sr);
      const r = await stt.transcribe(resampleLinear(all, sr, 16000));
      const ref = werWords(text);
      const hyp = werWords(r.text);
      const e = wer(ref, hyp) * ref.length;
      errW += e;
      refW += ref.length;
      if (e / ref.length > 0.15) console.error(`  ${voice} #${ti} wer=${(e / ref.length).toFixed(2)} heard: ${r.text}`);
    }
    const mean = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
    results[voice] = {
      wer: errW / refW,
      chunks,
      gapMean: mean(gaps),
      gapMin: gaps.length ? Math.min(...gaps) : 0,
      gapMax: gaps.length ? Math.max(...gaps) : 0,
      leadMean: mean(leads),
      firstMs: mean(firsts),
      rtf: synthMs / audioMs,
    };
    const r = results[voice];
    console.log(`${voice.padEnd(12)} WER ${(r.wer * 100).toFixed(1).padStart(5)}%  first audio ${r.firstMs.toFixed(0)} ms  chunks ${String(r.chunks).padStart(3)}  pauses ${r.gapMean.toFixed(0)} ms (${r.gapMin.toFixed(0)}–${r.gapMax.toFixed(0)}, ${gaps.length})  lead ${r.leadMean.toFixed(0)}  RTF ${r.rtf.toFixed(2)}`);
  }
  if (jsonOut) fs.writeFileSync(jsonOut, JSON.stringify({ label, results }, null, 1));
  console.log("wavs in", outDir);
}

main().then(
  () => process.exit(0),
  (e) => {
    console.error(e);
    process.exit(1);
  },
);
