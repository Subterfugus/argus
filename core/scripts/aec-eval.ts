/**
 * Echo canceller, measured on real speech: Argus's reply (the Windows voice, free) goes through a simulated
 * speaker and room into a simulated mic, mixed with the user talking over it (another Windows voice), and the
 * real speech recogniser (Parakeet) listens with the canceller on and off. Nothing is played or recorded and the
 * real mic isn't used; the Google voice isn't used either (no characters spent).
 *
 *   node --experimental-transform-types --no-warnings scripts/aec-eval.ts --data "%APPDATA%\Argus" [--out dir]
 *
 * --data is only read (models\stt). Prints ERLE (Argus alone) and what the recogniser heard in each case.
 */
import fs from "node:fs";
import path from "node:path";
import { SttEngine } from "../src/voice/engines.ts";
import { WindowsTts } from "../src/voice/windows.ts";
import { StreamResampler, isEchoOf } from "../src/voice/aec.ts";
import type { Logger } from "../src/util/log.ts";
import { SR, ratioDb, roomImpulse, simulate } from "../test/aec-sim.ts";
import { dataDirDefault } from "../src/util/appdirs.ts";

const arg = (name: string) => {
  const i = process.argv.indexOf(`--${name}`);
  return i > 0 ? process.argv[i + 1] : undefined;
};
const dataDir = arg("data") ?? dataDirDefault();
const outDir = arg("out");
const quiet: Logger = { debug() {}, info() {}, warn: (m, d) => console.error("warn", m, d ?? ""), error: (m, d) => console.error("error", m, d ?? ""), child: () => quiet };

const JARVIS =
  "Good evening. The weather tomorrow looks mostly sunny, with a high of twenty four degrees and a light breeze from the west. " +
  "Your first meeting is at nine thirty, and the dentist has moved your appointment to Thursday afternoon. Shall I set a reminder for that?";
const USER = "Set a timer for ten minutes and turn the music down.";

const words = (s: string) => s.toLowerCase().replace(/[^a-z0-9' ]+/g, " ").replace(/'/g, "").split(/\s+/).filter(Boolean);
function wer(ref: string[], hyp: string[]): number {
  const d = Array.from({ length: ref.length + 1 }, (_, i) => [i, ...new Array<number>(hyp.length).fill(0)]);
  for (let j = 1; j <= hyp.length; j++) d[0]![j] = j;
  for (let i = 1; i <= ref.length; i++)
    for (let j = 1; j <= hyp.length; j++) d[i]![j] = Math.min(d[i - 1]![j]! + 1, d[i]![j - 1]! + 1, d[i - 1]![j - 1]! + (ref[i - 1] === hyp[j - 1] ? 0 : 1));
  return ref.length ? d[ref.length]![hyp.length]! / ref.length : 0;
}

function writeWav(file: string, x: Float32Array, sr: number): void {
  const b = Buffer.alloc(44 + x.length * 2);
  b.write("RIFF", 0, "ascii");
  b.writeUInt32LE(36 + x.length * 2, 4);
  b.write("WAVEfmt ", 8, "ascii");
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(sr, 24);
  b.writeUInt32LE(sr * 2, 28);
  b.writeUInt16LE(2, 32);
  b.writeUInt16LE(16, 34);
  b.write("data", 36, "ascii");
  b.writeUInt32LE(x.length * 2, 40);
  for (let i = 0; i < x.length; i++) b.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(x[i]! * 32767))), 44 + i * 2);
  fs.writeFileSync(file, b);
}

async function main() {
  const win = new WindowsTts(quiet);
  if (!win.available()) throw new Error("The Windows voice is only on Windows.");
  const say = async (text: string, voice: string) => {
    const r = await win.synth(text, voice, 1, () => false);
    if (!r) throw new Error("The Windows voice said nothing.");
    return r;
  };
  const far = await say(JARVIS, "bm_charon"); // male voice (David here)
  const nearRaw = await say(USER, "af_kore"); // female voice (Zira here)
  win.dispose();
  const near = new StreamResampler(nearRaw.sampleRate, SR, 32).process(nearRaw.samples);
  // Normalise both to about −20 dBFS speech level; the user is 6 dB quieter at the mic than the echo.
  const norm = (x: Float32Array, rmsTarget: number) => {
    let e = 0;
    for (const v of x) e += v * v;
    const g = rmsTarget / Math.sqrt(e / x.length + 1e-12);
    return x.map((v) => v * g);
  };
  const farN = norm(far.samples, 0.12);
  const nearN = norm(near, 0.05);
  const farSec = farN.length / far.sampleRate;
  const playAt = 0.5;
  const nearAt = playAt + farSec * 0.62; // talks over the second half of the reply
  const stt = new SttEngine(quiet);
  await stt.load(path.join(dataDir, "models", "stt"));

  const room = { rir: roomImpulse({ directMs: 4, rt60: 0.4, gain: 0.6, seed: 11 }), drive: 1.4, noiseDb: -55, outLatencyMs: 60 };
  const base = { far: farN, farRate: far.sampleRate, near: nearN, nearAt, playAt, ...room };
  const off = simulate({ ...base, aec: false });
  const on = simulate({ ...base });
  const alone = simulate({ ...base, near: undefined }); // Argus alone, the follow-up listening case

  const span = (x: Float32Array, a: number, b: number) => x.slice(Math.round(a * SR), Math.round(b * SR));
  const nearEnd = nearAt + nearN.length / SR + 0.3;
  const hear = async (x: Float32Array) => (await stt.transcribe(x)).text;
  const farOnly: [number, number] = [playAt + 1.5, nearAt - 0.1];
  const erleOn = ratioDb(alone.mic, alone.out, playAt + 4, playAt + farSec);
  const erleOnDt = ratioDb(on.mic, on.out, farOnly[0], farOnly[1]);
  const nearRef = words(USER);
  const userAlone = await hear(span(on.near, nearAt - 0.2, nearEnd));
  const heardOff = await hear(span(off.mic, nearAt - 0.2, nearEnd));
  const heardOn = await hear(span(on.out, nearAt - 0.2, nearEnd));
  const tailOff = await hear(span(alone.mic, farOnly[0], playAt + farSec + 0.4));
  const tailOn = await hear(span(alone.out, farOnly[0], playAt + farSec + 0.4));
  const resid = (r: typeof on) => r.out.map((v, i) => v - r.near[i]!);
  const snrIn = ratioDb(on.near, on.echo, nearAt, nearEnd - 0.3);
  const snrOut = ratioDb(on.near, resid(on), nearAt, nearEnd - 0.3);

  console.log(`Argus ${farSec.toFixed(1)} s (${far.sampleRate} Hz), user ${(nearN.length / SR).toFixed(1)} s from ${nearAt.toFixed(1)} s; room RT60 0.4 s, output delay 60 ms, speaker distortion`);
  console.log(`ERLE, Argus alone (after 4 s): 0.0 dB   on ${erleOn.toFixed(1)} dB   (canceller's own estimate ${alone.aec!.stats().erleDb.toFixed(1)} dB, delay ${alone.aec!.stats().delayMs} ms)`);
  console.log(`ERLE, before the user talks: on ${erleOnDt.toFixed(1)} dB`);
  console.log(`User vs Argus at the mic while both talk: ${snrIn.toFixed(1)} dB in → ${snrOut.toFixed(1)} dB out`);
  console.log(`User alone (reference):  "${userAlone}"  WER ${(wer(nearRef, words(userAlone)) * 100).toFixed(0)}%`);
  console.log(`Talking over, AEC off:   "${heardOff}"  WER ${(wer(nearRef, words(heardOff)) * 100).toFixed(0)}%`);
  console.log(`Talking over, AEC on:    "${heardOn}"  WER ${(wer(nearRef, words(heardOn)) * 100).toFixed(0)}%`);
  console.log(`Argus alone, AEC off:   "${tailOff}"  (own voice? ${isEchoOf(tailOff, [JARVIS])})`);
  console.log(`Argus alone, AEC on:    "${tailOn}"  (own voice? ${isEchoOf(tailOn, [JARVIS])})`);
  if (outDir) {
    fs.mkdirSync(outDir, { recursive: true });
    writeWav(path.join(outDir, "mic-off.wav"), off.mic, SR);
    writeWav(path.join(outDir, "mic-on.wav"), on.out, SR);
    writeWav(path.join(outDir, "alone-on.wav"), alone.out, SR);
    console.log(`wavs in ${outDir}`);
  }
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
