/**
 * Whole simulated calls through Argus's REAL speech engines: the far end ("Mom") is Google speech in another
 * voice, squeezed to phone bandwidth (8 kHz) with a little line noise, fed as audio; Argus hears it with the
 * call's own Silero VAD worker and Parakeet, and answers in the persona voice through Google, streamed into
 * the call as it is made (the same callSentence the app uses). The brain is scripted (it reacts to what
 * Parakeet actually heard), so the test checks the audio loop, not a model.
 *
 * Opt-in: needs the voice models. Set JARVIS_CALL_MODELS to a models folder (…\Argus\models); its files are
 * only read; the Google voice key comes from the data folder's voice\ (a run spends ~500 free characters).
 * No phone is dialled and nothing is played on the PC.
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { test } from "node:test";
import type { CallBrain } from "../src/calls/brain.ts";
import { CallSession, CALL_SR } from "../src/calls/session.ts";
import { callVoiceFrom } from "../src/calls/voice.ts";
import { createLogger } from "../src/util/log.ts";
import { floatToInt16, resampleLinear } from "../src/voice/audio.ts";
import { SttEngine } from "../src/voice/engines.ts";
import { GoogleTts, callSentence } from "../src/voice/google.ts";
import { SimCall, sleep, type Step } from "./calls-sim.ts";
import { tempDir } from "./tmp-dirs.ts";

const MODELS = process.env.JARVIS_CALL_MODELS ?? "";
const DATA = MODELS && path.dirname(path.resolve(MODELS));
const have = !!MODELS && ["stt/encoder.int8.onnx", "vad/silero_vad.onnx"].every((f) => fs.existsSync(path.join(MODELS, f))) && new GoogleTts(createLogger("probe"), DATA).usable();

test("real engines: a whole errand call over simulated phone audio", { skip: !have && "set JARVIS_CALL_MODELS to run", timeout: 900_000 }, async () => {
  const log = createLogger("call-real");
  const tmp = tempDir("jarvis-call-");
  const stt = new SttEngine(log);
  await stt.load(path.join(MODELS, "stt"));
  const tts = new GoogleTts(log, DATA);

  const say = async (text: string, voice: string): Promise<{ samples: Float32Array; sampleRate: number }> => {
    const r = await callSentence(tts, text, voice, 1.0, () => false);
    assert.ok(r, "the voice produced audio");
    return r;
  };
  // The far end: "af_sulafat" at phone quality.
  let seed = 7;
  const noise = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff - 0.5) * 0.004;
  const phone = (s: { samples: Float32Array; sampleRate: number }): Int16Array => {
    const narrow = resampleLinear(resampleLinear(s.samples, s.sampleRate, 8000), 8000, CALL_SR);
    for (let i = 0; i < narrow.length; i++) narrow[i] = narrow[i]! * 0.7 + noise();
    return floatToInt16(narrow);
  };
  const lines = ["Hello?", "Oh, hi Argus. Sure, I can pick up milk and bread on my way home.", "You're welcome, bye bye."];
  const audio = new Map<string, Int16Array>();
  for (const l of lines) audio.set(l, phone(await say(l, "af_sulafat")));

  const timing: string[] = [];
  const engines = {
    vadModel: path.join(MODELS, "vad", "silero_vad.onnx"),
    transcribe: async (s: Float32Array) => {
      const r = await stt.transcribe(s);
      timing.push(`stt ${r.ms}ms (${Math.round((s.length / CALL_SR) * 1000)}ms audio)`);
      return r.text;
    },
    synth: async (text: string, cancelled: () => boolean, onPiece?: (x: Float32Array, sr: number) => void) => {
      if (cancelled()) return null;
      const t = Date.now();
      let first = 0;
      const r = await callSentence(tts, text, "am_charon", 1.0, cancelled, onPiece && ((x: Float32Array, sr: number) => {
        first ||= Date.now() - t;
        onPiece(x, sr);
      }));
      timing.push(`tts first ${first}ms, all ${Date.now() - t}ms "${text.slice(0, 24)}"`);
      return r;
    },
  };
  const voice = callVoiceFrom(engines, log, path.join(tmp, "vad"));

  const heard: string[] = [];
  const replyAt: number[] = [];
  const brain: CallBrain = async (system, prompt, onDelta) => {
    if (system.startsWith("You summarise")) return "Mom will pick up milk and bread.";
    const them = prompt.split("\n").filter((l) => l.startsWith("Them: ")).at(-1)?.slice(6) ?? "";
    heard.push(them);
    replyAt.push(Date.now());
    const text = !prompt.includes("You: ")
      ? "Hi Mom, it's Argus calling for Casey. Could you pick up milk and bread from the store today?"
      : /milk|bread|sure/i.test(them)
        ? "Wonderful, thank you so much. Bye for now!\nEND: Mom said she'll pick up milk and bread on her way home."
        : "Sorry, could you say that again?";
    onDelta(text);
    return text;
  };

  const steps: Step[] = [
    { when: "answer", audio: audio.get(lines[0]!) },
    { when: "reply", audio: audio.get(lines[1]!) },
  ];
  const sim = new SimCall({ steps, encode: () => new Int16Array(0), answerAfterMs: 300, speed: Number(process.env.CALL_SIM_SPEED) || 2 });
  const session = new CallSession({
    info: { callId: "real1", conversationId: "cv", name: "Mom", number: "(312) 555-2368", goal: "ask her to pick up milk and bread" },
    brief: { assistantName: "Argus", userName: "Casey", calleeName: "Mom", goal: "ask her to pick up milk and bread", maxSeconds: 120 },
    audio: sim,
    line: sim,
    voice,
    brain,
    log,
    timings: { statusPollMs: 200, idleGraceMs: 500, hangupDelayMs: 100 },
  });
  const t0 = Date.now();
  const info = await session.run();
  const ms = Date.now() - t0;
  // Response gap: end of their line → first audio of Argus's reply (wall ms; brain is instant here).
  const gaps = sim.saidEnds.map((end) => sim.heard.find((h) => h.at >= end)).map((h, i) => (h ? h.at - sim.saidEnds[i]! : -1));
  log.info("real call finished", { ms, heard, gaps, timing, lines: info.lines.map((l) => `${l.who}: ${l.text}`) });

  assert.equal(info.endReason, "done", JSON.stringify(info.lines));
  assert.equal(sim.hungUp, 1);
  assert.match(info.lines[0]!.text, /hello/i, "Parakeet heard the greeting over phone-quality audio");
  assert.match(info.lines.find((l, i) => i > 1 && l.who === "them")!.text, /milk/i);
  assert.match(info.lines.find((l) => l.who === "jarvis")!.text, /calling for Casey/);
  assert.ok(sim.heard.length >= 2, "Argus spoke into the call");
  await sleep(50);
  fs.rmSync(tmp, { recursive: true, force: true });
});
