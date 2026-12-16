/**
 * The Windows fallback voice. With a stand-in for PowerShell: which installed voice is used, the rate,
 * that the text only ever reaches the script as data, and what comes back. With JARVIS_REAL_WINDOWS_VOICE=1
 * on Windows, one sentence is rendered for real into memory (never to a sound device) and checked.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { WindowsTts, pcmFromBase64, pickWindowsVoice, sapiRate, shortVoiceName, synthScript, type PsRunner, type WindowsVoiceInfo } from "../src/voice/windows.ts";
import type { Logger } from "../src/util/log.ts";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };

const WIN11: WindowsVoiceInfo[] = [
  { name: "Microsoft David Desktop", gender: "male", culture: "en-US" },
  { name: "Microsoft Zira Desktop", gender: "female", culture: "en-US" },
];
const UK: WindowsVoiceInfo[] = [...WIN11, { name: "Microsoft Hazel Desktop", gender: "female", culture: "en-GB" }, { name: "Microsoft George", gender: "male", culture: "en-GB" }];

test("windows voice: the closest installed voice by gender, then accent", () => {
  assert.equal(pickWindowsVoice(WIN11, "bm_charon")!.name, "Microsoft David Desktop", "a British man without George installed: David");
  assert.equal(pickWindowsVoice(WIN11, "bf_kore")!.name, "Microsoft Zira Desktop");
  assert.equal(pickWindowsVoice(UK, "bf_kore")!.name, "Microsoft Hazel Desktop");
  assert.equal(pickWindowsVoice(UK, "bm_puck")!.name, "Microsoft George");
  assert.equal(pickWindowsVoice(UK, "am_charon")!.name, "Microsoft David Desktop");
  assert.equal(pickWindowsVoice([{ name: "Microsoft Hortense", gender: "female", culture: "fr-FR" }], "am_charon")!.name, "Microsoft Hortense", "anything beats silence");
  assert.equal(pickWindowsVoice([], "am_charon"), undefined);
  assert.equal(shortVoiceName("Microsoft Hazel Desktop"), "Hazel");
  assert.equal(shortVoiceName("Microsoft Mark"), "Mark");
});

test("windows voice: speech rate maps onto System.Speech's −10…10", () => {
  assert.equal(sapiRate(1), 0);
  assert.equal(sapiRate(1.25), 2);
  assert.equal(sapiRate(0.5), -6);
  assert.equal(sapiRate(2), 6);
  assert.equal(sapiRate(Number.NaN), 0);
});

test("windows voice: the text reaches PowerShell only as base64 data, and output never goes to a device", () => {
  const evil = "It's done'; Remove-Item C:\\ -Recurse; $(calc) `whoami`";
  const script = synthScript(evil, "Microsoft Zira Desktop", 3);
  assert.ok(!script.includes("Remove-Item"));
  assert.ok(!script.includes("whoami"));
  assert.ok(!script.includes("Zira"), "the voice name is data too");
  assert.ok(script.includes(Buffer.from(evil, "utf8").toString("base64")));
  assert.match(script, /\$__s\.Rate = 3\n/);
  // Output is pointed at a memory stream before Speak and back at null after; never SetOutputToDefaultAudioDevice.
  assert.ok(!/DefaultAudioDevice|SoundPlayer|\.Play\(/.test(script));
  assert.ok(script.indexOf("SetOutputToNull()") < script.indexOf("SetOutputToAudioStream"));
  assert.ok(script.indexOf("SetOutputToAudioStream") < script.indexOf(".Speak("));
  assert.ok(script.lastIndexOf("SetOutputToNull()") > script.indexOf(".Speak("));
  assert.match(script, /SpeechAudioFormatInfo\(24000, .*Sixteen.*Mono\)/);
});

test("windows voice: a sentence comes back as 24 kHz samples, cached; a cancel doesn't wait", async () => {
  const scripts: string[] = [];
  const pcm = Buffer.alloc(4800 * 2);
  for (let i = 0; i < 4800; i++) pcm.writeInt16LE(Math.round(8000 * Math.sin(i / 10)), i * 2);
  const ps: PsRunner = {
    run: async (script) => {
      scripts.push(script);
      if (script.includes("GetInstalledVoices")) return JSON.stringify(UK);
      return pcm.toString("base64");
    },
  };
  const tts = new WindowsTts(quiet, { ps, platform: "win32" });
  assert.equal(tts.available(), true);
  assert.equal(tts.sampleRate(), 24000);
  assert.equal(tts.voiceName("bf_kore"), undefined, "not known before the voices are loaded");
  const pieces: number[] = [];
  const r = (await tts.synth("Good evening.", "bf_kore", 1, () => false, (p) => pieces.push(p.length)))!;
  assert.equal(r.sampleRate, 24000);
  assert.equal(r.samples.length, 4800);
  assert.deepEqual(pieces, [4800]);
  assert.ok(Math.abs(r.samples[16] - 8000 * Math.sin(1.6) / 32768) < 1e-3);
  assert.equal(tts.voiceName("bf_kore"), "Hazel");
  assert.equal(scripts.length, 2);
  assert.ok(scripts[1].includes(Buffer.from("Microsoft Hazel Desktop").toString("base64")));
  await tts.synth("Good evening.", "bf_kore", 1, () => false);
  assert.equal(scripts.length, 2, "the same line again comes from the cache");
  assert.equal(await tts.synth("Cancelled.", "bf_kore", 1, () => true), null);
  // Not Windows: not available, and nothing is run.
  const mac = new WindowsTts(quiet, { ps, platform: "darwin" });
  assert.equal(mac.available(), false);
  await assert.rejects(mac.synth("Hi.", "am_charon", 1, () => false));
});

test("windows voice: gives up for the run when its voices can't be loaded twice", async () => {
  const ps: PsRunner = { run: async () => Promise.reject(new Error("Add-Type: System.Speech not found")) };
  const tts = new WindowsTts(quiet, { ps, platform: "win32" });
  await assert.rejects(tts.synth("One.", "am_charon", 1, () => false));
  assert.equal(tts.available(), true, "one failure may be a slow start");
  await assert.rejects(tts.synth("Two.", "am_charon", 1, () => false));
  assert.equal(tts.available(), false);
});

test("pcmFromBase64 reads little-endian samples and refuses text", () => {
  assert.deepEqual([...pcmFromBase64(Buffer.from([1, 0, 0xff, 0xff, 7]).toString("base64"))], [1, -1]);
  assert.throws(() => pcmFromBase64("Exception calling Speak: no voice"));
});

test("windows voice, for real: one sentence rendered into memory on this PC", { skip: process.platform !== "win32" || process.env.JARVIS_REAL_WINDOWS_VOICE !== "1" }, async () => {
  const tts = new WindowsTts(quiet);
  const t0 = performance.now();
  const r = (await tts.synth("Good evening. The fan is on, and it's twenty-one degrees.", "bm_charon", 1, () => false))!;
  const firstMs = performance.now() - t0;
  const t1 = performance.now();
  const again = (await tts.synth("Second sentence, to see how fast a warm one is.", "bf_kore", 1.25, () => false))!;
  const warmMs = performance.now() - t1;
  const seconds = r.samples.length / r.sampleRate;
  let peak = 0;
  let sum = 0;
  for (const x of r.samples) {
    peak = Math.max(peak, Math.abs(x));
    sum += x * x;
  }
  const rmsDb = 20 * Math.log10(Math.sqrt(sum / r.samples.length));
  console.log(JSON.stringify({ voices: [tts.voiceName("bm_charon"), tts.voiceName("bf_kore")], sampleRate: r.sampleRate, seconds: +seconds.toFixed(2), peak: +peak.toFixed(3), rmsDb: +rmsDb.toFixed(1), firstMs: Math.round(firstMs), warmMs: Math.round(warmMs), warmSeconds: +(again.samples.length / 24000).toFixed(2) }));
  assert.equal(r.sampleRate, 24000);
  assert.ok(seconds > 2 && seconds < 8, `a ~3.5 s sentence, got ${seconds}`);
  assert.ok(peak > 0.05 && peak <= 1, `audible, not clipped: peak ${peak}`);
  assert.ok(again.samples.length > 24000);
});
