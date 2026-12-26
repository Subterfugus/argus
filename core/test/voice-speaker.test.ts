import "./virtual-time.ts";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { SpeakerProfile } from "../src/voice/speaker.ts";
import { createVoiceService } from "../src/voice/service.ts";
import { floatToInt16 } from "../src/voice/audio.ts";
import { SttEngine } from "../src/voice/engines.ts";
import { defaultSettings } from "../src/settings.ts";
import type { Logger } from "../src/util/log.ts";
import { tempDir } from "./tmp-dirs.ts";

/** Voiced segments with syllable modulation, pitch movement and changing harmonics. */
function sample(hz: number, gain = 0.2, seconds = 4): Float32Array {
  let phase = 0;
  return Float32Array.from({ length: seconds * 16000 }, (_, i) => {
    const t = i / 16000;
    phase += (2 * Math.PI * hz * (1 + 0.06 * Math.sin(7 * t))) / 16000;
    const level = gain * (0.6 + 0.4 * Math.sin(23 * t));
    return level * (Math.sin(phase) + 0.5 * Math.cos(2 * phase) + 0.25 * Math.sin(5 * phase) * Math.cos(5 * t));
  });
}

test("speaker: opt in, remember summary features only, compare and forget across restarts", () => {
  const dataDir = tempDir("voice-profile-");
  const profile = new SpeakerProfile(dataDir);
  const speech = sample(115);
  assert.equal(profile.classify(speech), "unknown");
  assert.deepEqual(fs.readdirSync(dataDir), []);
  profile.enroll(speech);
  assert.equal(profile.classify(sample(115, 0.04)), "match");
  const dir = path.join(dataDir, "voice");
  assert.deepEqual(fs.readdirSync(dir), ["speaker.json"]);
  const json = fs.readFileSync(path.join(dir, "speaker.json"), "utf8");
  assert.ok(json.length < 1500);
  assert.deepEqual(Object.keys(JSON.parse(json)).sort(), ["frames", "pitch", "shape", "spread", "version"]);
  const saved = new SpeakerProfile(dataDir);
  assert.equal(saved.status().enrolled, true);
  assert.equal(saved.classify(sample(228)), "mismatch");
  fs.writeFileSync(path.join(dir, "speaker.json.part"), json);
  saved.enroll(sample(228));
  assert.equal(new SpeakerProfile(dataDir).classify(sample(228)), "match");
  assert.equal(saved.classify(speech), "mismatch");
  fs.writeFileSync(path.join(dir, "speaker.json.part"), json);
  saved.forget();
  assert.equal(saved.classify(speech), "unknown");
  assert.equal(new SpeakerProfile(dataDir).status().enrolled, false);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("speaker: ambiguous or insufficient audio never suppresses speech or replaces an enrollment", () => {
  const profile = new SpeakerProfile(tempDir("voice-profile-"));
  profile.enroll(sample(125));
  for (const clip of [sample(230, 0.1, 0.28), new Float32Array(65000), new Float32Array(32000).fill(NaN),
      Float32Array.from({ length: 48000 }, (_, i) => 0.2 * Math.sin(i * Math.PI / 40))]) {
    assert.equal(profile.classify(clip), "unknown");
    assert.throws(() => profile.enroll(clip), /speech/);
    assert.equal(profile.status().enrolled, true);
  }
  assert.equal(profile.classify(sample(125)), "match");
});

test("speaker: damaged or unsupported profile is ignored and can be forgotten", () => {
  const root = tempDir("voice-profile-");
  fs.mkdirSync(path.join(root, "voice"));
  for (const data of ["{", "null", '{"version":2}', '{"version":1,"frames":100,"shape":[1,2]}']) {
    fs.writeFileSync(path.join(root, "voice", "speaker.json"), data);
    const profile = new SpeakerProfile(root);
    assert.equal(profile.status().enrolled, false);
    assert.equal(profile.classify(sample(120)), "unknown");
    profile.forget();
  }
});

test("speaker: enrollment stays out of recognition, cancellation retains the old profile, PTT bypasses a mismatch", async t => {
  const dataDir = tempDir("voice-profile-");
  const log: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => log };
  let decodes = 0;
  const stt = new SttEngine(log, {
    create: async () => ({ close() {}, async decode() { decodes++; return "what time is it"; } }),
  });
  stt.setDir(dataDir);
  const accepted: string[] = [];
  const svc = createVoiceService({
    dataDir, settings: defaultSettings, log, fallback: null,
    audioOut: { connected: () => false, onPlayed: () => () => {}, begin() {}, write() {}, end() {}, stop() {} },
    onActivate() {}, onState() {}, onTranscript() {}, onBargeIn() {},
    onUtterance: (text) => accepted.push(text.toLowerCase()),
  });
  t.after(() => svc.dispose());
  const inner = svc as unknown as { stt: SttEngine; onVad(speech: boolean): void };
  inner.stt = stt;
  svc.applySettings();

  const enrollment = svc.speaker!("enroll");
  svc.pushAudio(floatToInt16(sample(115, 0.2, 6)));
  assert.deepEqual(await enrollment, { enrolled: true });
  const cancel = assert.rejects(svc.speaker!("enroll"), /cancelled/);
  const visitor = floatToInt16(sample(228));
  svc.pushAudio(visitor);
  await svc.speaker!("cancel");
  await cancel;
  assert.equal(decodes, 0);

  const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));
  svc.listenForReply();
  inner.onVad(true);
  svc.pushAudio(visitor);
  inner.onVad(false);
  await wait(100);
  assert.equal(svc.state(), "idle");
  assert.deepEqual(accepted, []);

  svc.listenForReply();
  svc.ptt(true);
  svc.pushAudio(visitor);
  await wait(400);
  svc.ptt(false);
  await wait(400);
  assert.deepEqual(accepted, ["what time is it"]);
  assert.deepEqual(await svc.speaker!("forget"), { enrolled: false });
});
