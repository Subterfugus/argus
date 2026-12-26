/**
 * npm run voice-replay -- --count 420 --seed 42
 * npm run voice-replay -- --case 17 --seed 42
 * npm run voice-replay -- --policy live --local --devices --lists --prefetch --status
 *
 * Deterministic, offline latency/quality experiment. Times are simulated.
 * All policies run the same production code with different timing settings.
 * The fixed policy uses the previous timing constants on the current code.
 */
import "../test/virtual-time.ts";
import { parseArgs } from "node:util";
import { tempDir } from "../test/tmp-dirs.ts";
import { quickCommand } from "../src/quick.ts";
import { estimateTokens } from "../src/providers/budget.ts";
import { defaultSettings } from "../src/settings.ts";
import type { Logger } from "../src/util/log.ts";
import { createVoiceService, type AudioOut, type BorrowedVoice, type UtteranceMeta } from "../src/voice/index.ts";
import type { FallbackVoice } from "../src/voice/windows.ts";
import { LIVE_TUNING, type VoiceTuning } from "../src/voice/realtime.ts";
import { SttEngine } from "../src/voice/engines.ts";
import { rms } from "../src/voice/audio.ts";
import { decode, fixture, FRAME_MS, INTRO, SR, voiceSamples } from "./voice-fixtures.ts";

const stable = { minSpeechMs: 96, minSilenceMs: 128, talkOverMs: 34, settleMs: 128, partialMs: 396, adaptive: true };
export const policies = {
  previous: { minSpeechMs: 96, minSilenceMs: 160, talkOverMs: 132, settleMs: 180, partialMs: 462 },
  fixed: { minSpeechMs: 250, minSilenceMs: 400, talkOverMs: 700, settleMs: 0, partialMs: 1200 },
  aggressive: { minSpeechMs: 96, minSilenceMs: 96, talkOverMs: 66, settleMs: 0, partialMs: 330 },
  short: { ...stable, minSpeechMs: 64 },
  stable,
  live: LIVE_TUNING,
} satisfies Record<string, VoiceTuning>;

type Fixture = ReturnType<typeof fixture>;
type Source = "intro" | "answer" | "status" | "probe" | "other";
type ReplayEvent = { name: string; ms: number; source?: Source };
type Mark = (name: string, source?: Source) => void;
const MODEL_DELTAS = ["All ", "done. You ", "can ask me another question."];
const dataDir = tempDir("argus-voice-replay-"); // Empty, never read the owner's models or keys.
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
const introAudio = voiceSamples(2200), replyAudio = voiceSamples(640);

/** Replace only the neural detector. The service applies its own activity, echo and endpoint logic. */
function detector(tuning: VoiceTuning, changed: (speech: boolean, at: number) => void) {
  let speaking = false, run = 0, total = 0;
  return {
    vadReady: true, kwsReady: false, configure() {}, setKeywords() {}, async stop() {},
    push(pcm: Int16Array) {
      total += pcm.length;
      const loud = rms(pcm) > 0.035;
      run = loud === speaking ? 0 : run + pcm.length;
      if (run * 1000 < SR * (speaking ? tuning.minSilenceMs : tuning.minSpeechMs)) return;
      run = 0;
      speaking = loud;
      changed(speaking, total);
    },
  };
}

/** Simulated audio device, with a queue, acoustic delay, flush, and a played acknowledgment. */
function speaker(f: Fixture, now: () => number, mark: Mark) {
  const rendered = new Int16Array(f.user.length);
  // Use real stream IDs to correlate device events, but keep random IDs out of the trace.
  const sources = new Map<string, Source>();
  const source = (id: string) => sources.get(id) ?? (id.startsWith("thinking_") ? "status" : "other");
  let active = "", head = 0, stale = 0, first = false;
  // Device-side gain applies to audio already queued as well as packets still to come.
  const gain = new Float32Array(rendered.length).fill(1);
  const played = new Set<(id: string) => void>();
  const device: AudioOut = {
    connected: () => true,
    onPlayed(cb) {
      played.add(cb);
      return () => { played.delete(cb); };
    },
    begin(id, sr) {
      if (sr !== SR || active) { stale++; return; }
      active = id;
      gain.fill(1, now() * 16);
      first = true;
      head = now() + f.deviceMs;
    },
    write(id, pcm) {
      if (id !== active) { stale++; return; }
      head = Math.max(head, now() + f.deviceMs);
      const chunk = new Int16Array(pcm.buffer, pcm.byteOffset, pcm.length / 2);
      if (head * 16 + chunk.length <= rendered.length) rendered.set(chunk, head * 16);
      const onset = first ? chunk.findIndex(sample => sample !== 0) : -1;
      if (onset >= 0) {
        first = false;
        setTimeout(() => { if (id === active) mark("audible", source(id)); }, Math.ceil(head + onset / 16 - now()));
      }
      head += chunk.length / 16;
    },
    end(id) {
      setTimeout(() => {
        if (id !== active) return;
        active = "";
        mark("ack", source(id));
        for (const cb of played) cb(id);
      }, Math.ceil(head - now()) + 5);
    },
    duck(id, on) {
      if (id !== active) return;
      mark(on ? "attenuate" : "restore", source(id));
      const at = now() * 16;
      const start = gain[at];
      const target = on ? 0.16 : 1;
      const duration = (on ? 12 : 65) * 16;
      for (let i = 0; i < duration; i++) gain[at+i] = start + i / duration * (target - start);
      gain.fill(target, at + duration);
    },
    stop() {
      if (!active) return;
      mark("flush", source(active));
      active = "";
      rendered.fill(0, now() * 16);
    },
  };
  function mic(atMs: number) {
    const pcm = f.user.slice(atMs * 16, (atMs + FRAME_MS) * 16);
    if (f.intro) {
      const offset = (atMs - f.echoDelay) * 16;
      for (let i = 0; i < pcm.length; i++) pcm[i] += Math.round((rendered[offset + i] ?? 0) * (gain[offset + i] ?? 1) * f.echoGain);
    }
    return pcm;
  }
  return { device, mic, sources, stale: () => stale };
}

/** Streaming local voice and, for drop cases, an unavailable main PC followed by a recovery. */
function voices(f: Fixture, mark: Mark, allowPrefetch?: () => boolean) {
  let attempts = 0;
  const base: FallbackVoice = {
    available: () => true, sampleRate: () => SR, voiceName: () => "Mock", warm() {},
    async synth(text, _voice, _rate, cancelled, piece) {
      const intro = text === INTRO;
      const start = Date.now();
      const samples = intro ? introAudio : replyAudio;
      await sleep(intro ? 20 : f.network.synthMs);
      for (let i = 0; i < samples.length; i += 1600) {
        if (i) await sleep(intro ? 52 : f.network.pieceMs[i / 1600]);
        if (cancelled()) return null;
        if (!i && piece) mark("providerAudio");
        piece?.(samples.subarray(i, i + 1600));
      }
      return { samples, sampleRate: SR, ms: Date.now() - start };
    },
  };
  const fallback = allowPrefetch ? localCache(base, mark, allowPrefetch) : base;
  const borrowed: BorrowedVoice = {
    remote: true, available: () => true, sampleRate: () => SR,
    async synth(...args) {
      if (++attempts === 1) {
        await sleep(95);
        mark("disconnect");
        throw new Error("Mock connection dropped");
      }
      mark("reconnected");
      return fallback.synth(...args);
    },
  };
  return { fallback, borrowed: f.kind === "disconnect" ? borrowed : undefined };
}

const voiceKey = (text: string, id: string, speed: number) => JSON.stringify([text, id, speed]);

/** A fresh offline cache per case. The Windows voice returns the complete sentence at once.
 * Preserve the mock's full render cost (all packets), even on an in-flight join. */
export function localCache(base: FallbackVoice, mark: Mark, allowed: () => boolean): FallbackVoice {
  const cache = new Map<string, Float32Array>();
  const pending = new Map<string, Promise<Float32Array | undefined>>();
  return {
    ...base,
    prefetch(text, id, speed, signal) {
      const k = voiceKey(text, id, speed);
      // Isolate local speculation from the ordinary model's sentence-ahead prefetch.
      if (!allowed() || signal?.aborted || pending.has(k) || cache.has(k)) return;
      mark("localPrefetch");
      const remove = () => {
        if (pending.get(k) === work) pending.delete(k);
        signal?.removeEventListener("abort", remove);
      };
      const work = base.synth(text, id, speed, () => !!signal?.aborted, undefined, signal).then(result => {
        if (!result || signal?.aborted) return;
        cache.set(k, result.samples);
        mark("localPrefetchReady");
        return result.samples;
      }, () => undefined).finally(remove);
      pending.set(k, work);
      signal?.addEventListener("abort", remove, { once: true });
    },
    async synth(text, id, speed, cancelled, piece, signal) {
      const start = Date.now();
      const k = voiceKey(text, id, speed);
      const hit = cache.get(k);
      const samples = hit ?? (pending.has(k) ? await pending.get(k) : undefined);
      if (cancelled() || signal?.aborted) return null;
      if (!samples) return base.synth(text, id, speed, cancelled, piece, signal);
      mark(hit ? "localPrefetchHit" : "localPrefetchJoin");
      mark("providerAudio");
      piece?.(samples);
      return { samples, sampleRate: SR, ms: Date.now() - start };
    },
  };
}

/** Optional optimistic control. The mock model repeatedly says the same acknowledgment.
 * Only its opening sentence can reuse a complete local render from a previous passing case.
 * A fresh instance per policy keeps comparisons independent and starts every run cold. */
export class WarmVoice {
  private readonly clips = new Map<string, Float32Array>();

  forCase(base: FallbackVoice, mark: Mark) {
    const clips = this.clips;
    let opening = false;
    let staged: { key: string; samples: Float32Array } | undefined;
    const voice: FallbackVoice = {
      ...base,
      async synth(text, id, speed, cancelled, piece, signal) {
        // Status synthesis requests a complete clip without a playback callback.
        if (!opening || !piece || text === INTRO)
          return base.synth(text, id, speed, cancelled, piece, signal);
        opening = false;
        if (signal?.aborted || cancelled()) return null;
        const key = voiceKey(text, id, speed);
        const samples = clips.get(key);
        if (samples) {
          mark("warmVoiceHit");
          mark("providerAudio");
          piece(samples);
          return { samples, sampleRate: base.sampleRate(), ms: 0 };
        }
        mark("warmVoiceMiss");
        const result = await base.synth(text, id, speed, cancelled, piece, signal);
        if (result?.samples.length && !signal?.aborted && !cancelled())
          staged = { key, samples: result.samples.slice() };
        return result;
      },
    };
    return {
      voice,
      beginModelReply() { opening = true; },
      commit() { if (staged) clips.set(staged.key, staged.samples); },
    };
  }
}

interface ReplayOptions {
  devices?: boolean;
  lists?: boolean;
  prefetch?: boolean;
  status?: boolean;
  warmVoice?: WarmVoice;
}

export async function replay(f: Fixture, tuning: VoiceTuning, local = false, options: ReplayOptions = {}) {
  if (process.env.JARVIS_REAL_TIME) throw new Error("Voice replay requires virtual time. Unset JARVIS_REAL_TIME.");
  if (options.warmVoice && !(local && options.prefetch)) throw new Error("Use --warm-voice with --local --prefetch.");
  const start = Date.now();
  const now = () => Date.now() - start;
  const events: ReplayEvent[] = [];
  const mark: Mark = (name, source) => events.push({ name, ms: now(), ...(source && { source }) });
  const output = speaker(f, now, mark);
  const settings = defaultSettings();
  settings.voice.earcons = false;
  settings.voice.talkOver = settings.voice.echoCancel = f.intro;
  const actions: string[] = [], finals: string[] = [], partials: string[] = [];
  const modelCalls: { input: string; output: string }[] = [];
  const controller = new AbortController();
  // A fixed local clock and simulated tools only. Never register an action runner.
  const planFor = (command: string) => quickCommand(command, {
    name: "Argus", now: new Date(2026, 0, 1, 14, 30).getTime(), rooms: ["Kitchen"],
    ...(options.devices && { devices: [{ id: "desk-lamp", name: "Desk lamp" }] }),
    ...(options.lists && { lists: ["Shopping"] }),
    presets: [], usable: name => name === "lights_set" || (!!options.lists && name === "list"), voiceQuestions: true,
  });
  const prefetch = local && options.prefetch;
  let interruptions = 0, decodes = 0;
  const stt = new SttEngine(quiet, {
    create: async () => {
      mark("load");
      if (f.loadMs) await sleep(f.loadMs);
      mark("ready");
      return {
        close() {},
        async decode(samples) {
          decodes++;
          mark("recognizer");
          const text = decode(samples, f.words);
          await sleep(f.decodeMs + Math.round(samples.length / 1600));
          return text;
        },
      };
    },
  });
  stt.setDir(dataDir);
  const engines = voices(f, mark, prefetch ? () => !finals.length : undefined);
  const warm = options.warmVoice?.forCase(engines.fallback, mark);
  const service = createVoiceService({
    dataDir, log: quiet, tuning, settings: () => settings,
    audioOut: output.device, ...engines, fallback: warm?.voice ?? engines.fallback,
    ...(prefetch && { onPrepareReply: (text: string) => planFor(text)?.reply(true, "Done.") }),
    onLatency: (e) => mark(e.stage),
    onState() {}, onActivate() {},
    onTranscript: (text, final) => { if (!final) partials.push(text); },
    onBargeIn: () => { interruptions++; mark("interrupted"); },
    onUtterance(text, meta) {
      const command = text.toLowerCase();
      finals.push(command);
      mark("utterance");
      if (command === "stop") service.endTurn();
      else void answer(command, meta);
    },
  });
  function stream(source: "intro" | "answer" | "probe", latency?: UtteranceMeta["latency"]) {
    const speech = service.createSpeech({ target: "desktop", latency, resumable: source === "answer" });
    output.sources.set(speech.id, source);
    return speech;
  }
  async function answer(command: string, { latency }: UtteranceMeta) {
    // Keep the end-of-listening tone out of the fixed corpus. Optionally exercise
    // the production spoken status while the mock provider is generating.
    settings.voice.earcons = !!options.status;
    service.setThinking(options.status ? controller.signal : undefined);
    latency?.mark("dispatch");
    await sleep(3);
    const plan = local && planFor(command);
    if (plan) {
      mark("local");
      actions.push(command);
      if (plan.tool) await sleep(12); // mock tool acknowledgment
      const result = plan.tool === "list" && Array.isArray(plan.args.items)
        ? `Added ${plan.args.items[0]}. Shopping now has 1 item.` : "Done.";
      const speech = stream("answer", latency);
      latency?.mark("delta");
      speech.push(plan.reply(true, result));
      await speech.end();
      service.endTurn();
      mark("complete");
      return;
    }
    latency?.mark("recall");
    await sleep(7);
    latency?.mark("recalled");
    // Only delivered commands enter this simulated provider/action log.
    actions.push(command);
    const call = { input: command, output: "" };
    modelCalls.push(call);
    latency?.mark("model");
    await sleep(f.network.modelMs);
    const speech = stream("answer", latency);
    latency?.mark("delta");
    warm?.beginModelReply();
    for (const [i, text] of MODEL_DELTAS.entries()) {
      if (i) await sleep(i * f.network.deltaMs);
      call.output += text;
      speech.push(text);
    }
    latency?.mark("modelDone");
    await speech.end();
    service.endTurn();
    mark("complete");
  }

  // Same injection boundary as the voice-turn tests. Retain the real recognizer
  // queue, capture state machine, playback lifecycle, fallback and timers.
  const inner = service as unknown as {
    loadModels(): Promise<void>;
    frontEnd: ReturnType<typeof detector>;
    onFrontEnd(e: { t: "vad"; speech: boolean; at: number }): void;
    stt: SttEngine;
  };
  inner.loadModels = async () => {};
  inner.stt = stt;
  inner.frontEnd = detector(tuning, (speech, at) => {
    mark(speech ? "onset" : "silence");
    inner.onFrontEnd({ t: "vad", speech, at });
  });
  try {
    await service.init();
    if (f.intro) {
      const intro = stream("intro");
      intro.push(INTRO);
      void intro.end().then(() => mark("introDone"));
    } else service.listenForReply();
    for (let at = 0; at < f.end + 7000; at += FRAME_MS) {
      await sleep(FRAME_MS);
      service.pushAudio(output.mic(at));
      if (at > f.end + 500 && service.state() === "idle") break;
    }
    const idle = service.state() === "idle";
    if (f.kind === "disconnect" && idle) {
      // Let the real failed-voice hold expire, then exercise the recovered path.
      await sleep(31_000);
      mark("probe");
      const probe = stream("probe");
      probe.push("Ready again.");
      await probe.end();
    }
    const errors: string[] = [];
    const ms = latencies(events, f);
    const wanted = f.expected && f.expected !== "stop" ? 1 : 0;
    if (finals.length !== Number(!!f.expected) || (f.expected && finals[0] !== f.expected)) errors.push("transcript");
    if (actions.length !== wanted || actions.some((a) => a !== f.expected)) errors.push("action");
    if (actions.length > wanted) errors.push("excessCalls");
    if (interruptions < Number(f.interrupt)) errors.push("missedInterrupt");
    if (interruptions > Number(f.interrupt)) errors.push("falseInterrupt");
    if (f.interrupt && ms.speechToFlush === undefined) errors.push("noFlush");
    if (output.stale()) errors.push("staleAudio");
    if (wanted && (ms.endToAnswerAudio === undefined || ms.playback === undefined || !events.some(e => e.name === "complete")))
      errors.push("noReply");
    if (f.kind === "disconnect") {
      const resumed = events.find((e) => e.name === "reconnected");
      if (!events.some(e => e.name === "disconnect") || !resumed || resumed.ms !== events.find(e => e.name === "probe")?.ms ||
          !(ms.recoveredFirstAudio > 0 && ms.recoveredPlayback > 0))
        errors.push("recovery");
    }
    if (!idle) errors.push("stuck");
    const extraDucks = events.filter(e => e.name === "attenuate" &&
      (!f.intro || !f.words.length || e.ms < f.start || e.ms > f.end + 100)).length;
    if (!errors.length) warm?.commit();
    return { index: f.index, kind: f.kind, extraDucks, expected: f.expected, actions, modelCalls, finals, partials, decodes, events, errors, ms,
      ...(warm && { warmVoice: true }) };
  } finally {
    controller.abort();
    await service.dispose();
  }
}

export function latencies(events: ReplayEvent[], f: Fixture) {
  // Older saved traces have no source tags, and never contained status clips.
  const tagged = events.some(e => e.source !== undefined);
  const first = (name: string, from = 0, until = Infinity, source?: Source) =>
    events.find((e) => e.name === name && e.ms >= from && e.ms <= until &&
      (!source || e.source === source || (!tagged && source !== "status")))?.ms;
  const last = (name: string) => events.findLast((e) => e.name === name)?.ms;
  const ms: Record<string, number> = {};
  function span(name: string, a?: number, b?: number) {
    if (a !== undefined && b !== undefined && b >= a) ms[name] = b - a;
  }
  span("load", first("load"), first("ready"));
  const flush = first("flush", f.start, Infinity, "intro");
  if (f.interrupt) span("speechToDuck", f.start, first("attenuate", f.start, flush, "intro"));
  if (!f.expected) return ms;
  // An echo can leave VAD high before the user starts. In that case there
  // was no new start edge to time. A later edge can belong to reply echo.
  span("vadStart", f.start, first("onset", f.start, f.end));
  span("firstPartial", f.start, first("partial"));
  span("partialDecode", first("partialStart"), first("partial"));
  span("vadEnd", f.end, first("silence", f.end, first("utterance")));
  span("endpoint", f.end, last("endpoint"));
  span("recognizerQueue", last("endpoint"), last("decodeStart"));
  span("finalDecode", last("decodeStart"), last("decoded"));
  span("endpointHold", last("decoded"), first("final"));
  span("endToFinal", f.end, first("utterance"));
  span("dispatch", first("utterance"), first("recall") ?? first("local"));
  span("localAnswer", first("local"), first("delta"));
  span("localRender", first("localPrefetch"), first("localPrefetchReady"));
  span("recall", first("recall"), first("recalled"));
  span("modelFirstDelta", first("model"), first("delta"));
  span("modelFull", first("model"), first("modelDone"));
  span("chunk", first("delta"), first("chunk"));
  span("synthQueue", first("chunk"), first("synth"));
  // The answer clock's PCM event excludes synthesis of a separate thinking cue.
  span("synthFirstPiece", first("synth"), first("pcm"));
  span("trim", first("pcm"), first("trimmed"));
  span("outputQueue", first("trimmed"), first("output"));
  const complete = first("complete");
  const audible = first("audible", f.end, complete ?? first("probe"), "answer");
  const status = first("audible", f.end, complete, "status");
  span("device", first("output"), audible);
  span("playback", audible, first("ack", audible, complete, "answer"));
  span("endToAudible", f.end, audible);
  span("endToAnswerAudio", f.end, audible);
  span("endToStatusAudio", f.end, status);
  span("finalToAnswerAudio", first("utterance"), audible);
  span("deltaToAnswerAudio", first("delta"), audible);
  if (first("local") !== undefined) span("endToLocalAudio", f.end, audible);
  if (first("model") !== undefined) span("endToModelAudio", f.end, audible);
  const verified = first("verified");
  if (verified !== undefined) {
    // A previous VAD edge may have been only speaker echo. Time the accepted overlap.
    const verify = events.findLast((e) => e.name === "verify" && e.ms <= verified)?.ms;
    span("verification", verify, verified);
    span("verifiedToFlush", verified, flush);
  }
  span("speechToFlush", f.start, flush);
  span("flushToCancel", flush, first("interrupted"));
  span("flushToStreamEnd", flush, first("introDone"));
  span("dropToFallback", first("disconnect"), audible);
  const recovered = first("audible", first("probe") ?? Infinity, Infinity, "probe");
  span("recoveredFirstAudio", first("probe"), recovered);
  span("recoveredPlayback", recovered, first("ack", recovered, Infinity, "probe"));
  return ms;
}

function distribution(values: number[]) {
  values.sort((a, b) => a - b);
  const n = values.length;
  return { n, p50: values[Math.ceil(n * 0.5) - 1], p95: values[Math.ceil(n * 0.95) - 1], max: values[n - 1] };
}

type Result = Awaited<ReturnType<typeof replay>>;
const comparable = new Set([
  "endToAnswerAudio", "endToModelAudio", "endToLocalAudio", "endToStatusAudio",
  "endToAudible", "endToFinal", "finalToAnswerAudio", "speechToDuck", "speechToFlush",
  "endpoint", "recognizerQueue", "finalDecode", "endpointHold", "modelFirstDelta", "chunk", "synthFirstPiece",
]);

function summarizeGroup(rows: Result[]) {
  const errors: Record<string, number> = {}, scenarios: Record<string, number> = {};
  const samples: Record<string, number[]> = {};
  let decodes = 0, requests = 0, partials = 0, requestedChars = 0, expectedChars = 0;
  let echoDucks = 0, anticipatoryDucks = 0, extraDucks = 0, localAnswers = 0, modelRequests = 0;
  let expectedReplies = 0, audibleStatuses = 0, inputChars = 0, outputChars = 0;
  let localPrefetch = 0, localPrefetchHits = 0, localPrefetchJoins = 0;
  let warmVoiceHits = 0, warmVoiceMisses = 0;
  let estimatedInputTokens = 0, estimatedOutputTokens = 0, extraModelRequests = 0, extraEstimatedTokens = 0;
  const perRequest: number[] = [];
  for (const row of rows) {
    scenarios[row.kind] = (scenarios[row.kind] ?? 0) + 1;
    extraDucks += row.extraDucks;
    localAnswers += row.events.filter(e => e.name === "local").length;
    localPrefetch += row.events.filter(e => e.name === "localPrefetch").length;
    localPrefetchHits += row.events.filter(e => e.name === "localPrefetchHit").length;
    localPrefetchJoins += row.events.filter(e => e.name === "localPrefetchJoin").length;
    if (row.warmVoice) {
      warmVoiceHits += row.events.filter(e => e.name === "warmVoiceHit").length;
      warmVoiceMisses += row.events.filter(e => e.name === "warmVoiceMiss").length;
    }
    audibleStatuses += row.events.filter(e => e.name === "audible" && e.source === "status").length;
    // Account for every mock request, even when the reply failed. Compare each case to
    // its own one-call budget so a shortcut cannot conceal extra traffic elsewhere.
    const allowed = Number(!!row.expected && row.expected !== "stop");
    expectedReplies += allowed;
    const callCount = row.modelCalls?.length ?? row.events.filter(e => e.name === "model").length;
    modelRequests += callCount;
    extraModelRequests += Math.max(0, callCount - allowed);
    let used = 0;
    for (const { input, output } of row.modelCalls ?? []) {
      const sent = estimateTokens(input), received = estimateTokens(output);
      inputChars += input.length;
      outputChars += output.length;
      estimatedInputTokens += sent;
      estimatedOutputTokens += received;
      used += sent + received;
      perRequest.push(sent + received);
    }
    const budget = allowed * (estimateTokens(row.expected) + estimateTokens(MODEL_DELTAS.join("")));
    extraEstimatedTokens += Math.max(0, used - budget);
    if (row.kind === "echo" && row.events.some(e => e.name === "attenuate")) echoDucks++;
    if (row.ms.speechToDuck !== undefined) anticipatoryDucks++;
    for (const error of row.errors) errors[error] = (errors[error] ?? 0) + 1;
    decodes += row.decodes;
    partials += row.partials.length;
    requests += row.actions.length;
    requestedChars += row.actions.join("").length;
    if (row.expected !== "stop") expectedChars += row.expected.length;
    // A clipped utterance isn't a latency win. Only compare correct outcomes.
    if (!row.errors.length) for (const [stage, ms] of Object.entries(row.ms)) (samples[stage] ??= []).push(ms);
  }
  const failed = rows.filter((r) => r.errors.length);
  return {
    conversations: rows.length, scenarios, passed: rows.length - failed.length, expectedReplies, audibleStatuses,
    errors, failingCases: failed.map((r) => r.index),
    requests, requestedChars, expectedChars, modelRequests, localAnswers, decodes, partials, echoDucks, anticipatoryDucks, extraDucks,
    localPrefetch, localPrefetchHits, localPrefetchJoins,
    ...(rows.some(row => row.warmVoice) && { warmVoiceHits, warmVoiceMisses }),
    // Estimate only the mock user text and streamed reply, excluding prompts, tools, and history.
    modelText: {
      recordedCalls: perRequest.length, inputChars, outputChars, estimatedInputTokens, estimatedOutputTokens,
      estimatedTokensPerRequest: perRequest.length ? distribution(perRequest) : null,
      extraModelRequests, extraEstimatedTokens,
    },
    simulatedMs: Object.fromEntries(Object.entries(samples).map(([name, times]) => [name, distribution(times)])),
  };
}

type Times = ReturnType<typeof summarizeGroup>["simulatedMs"];
const selectTimes = (times: Times) => Object.fromEntries(Object.entries(times).filter(([name]) => comparable.has(name)));

export function summarize(rows: Result[]) {
  const byScenario = Object.fromEntries([...new Set(rows.map(row => row.kind))].map(name => {
    const s = summarizeGroup(rows.filter(row => row.kind === name));
    return [name, {
      conversations: s.conversations, passed: s.passed, expectedReplies: s.expectedReplies,
      modelRequests: s.modelRequests, localAnswers: s.localAnswers, audibleStatuses: s.audibleStatuses,
      localPrefetch: s.localPrefetch, localPrefetchHits: s.localPrefetchHits, localPrefetchJoins: s.localPrefetchJoins,
      ...(s.warmVoiceHits !== undefined && { warmVoiceHits: s.warmVoiceHits, warmVoiceMisses: s.warmVoiceMisses }),
      simulatedMs: selectTimes(s.simulatedMs),
    }];
  }));
  return { ...summarizeGroup(rows), byScenario };
}

if (import.meta.main) {
  const { values } = parseArgs({ options: {
    seed: { type: "string", default: "42" },
    count: { type: "string", default: "420" },
    case: { type: "string" },
    policy: { type: "string" },
    local: { type: "boolean", default: false },
    devices: { type: "boolean", default: false },
    lists: { type: "boolean", default: false },
    prefetch: { type: "boolean", default: false },
    status: { type: "boolean", default: false },
    "warm-voice": { type: "boolean", default: false },
  } });
  const seed = Number(values.seed);
  const single = values.case !== undefined;
  const start = single ? Number(values.case) : 0;
  const count = single ? 1 : Number(values.count);
  if (![seed, start, count].every((n) => Number.isSafeInteger(n) && n >= 0) || count < 1)
    throw new Error("Specify a nonnegative seed and case, and a positive count.");
  const selected = Object.entries(policies).filter(([name]) => !values.policy || values.policy === name);
  if (!selected.length) throw new Error("Use --policy " + Object.keys(policies).join(", ") + ".");
  if ((values.devices || values.lists || values.prefetch) && !values.local)
    throw new Error("Use --devices, --lists and --prefetch with --local.");
  const warmVoice = values["warm-voice"];
  if (warmVoice && !(values.local && values.prefetch)) throw new Error("Use --warm-voice with --local --prefetch.");
  const runs = selected.map(([name, tuning]) => ({
    name, tuning, rows: [] as Result[],
    options: { ...values, warmVoice: warmVoice ? new WarmVoice() : undefined },
  }));
  const matched = new Set<number>();
  for (let i = 0; i < count; i++) {
    const f = fixture(seed, start + i);
    for (const run of runs) run.rows.push(await replay(f, run.tuning, values.local, run.options));
    if (runs.every((run) => !run.rows[i].errors.length)) matched.add(f.index);
  }
  const result: Record<string, unknown> = {};
  for (const { name, tuning, rows } of runs) {
    // Paired comparison on exactly the same successful conversations. A
    // policy that loses difficult cases can otherwise look artificially fast.
    const paired = summarizeGroup(rows.filter((r) => matched.has(r.index))).simulatedMs;
    result[name] = {
      tuning, ...summarize(rows),
      ...(runs.length > 1 && { pairedMs: selectTimes(paired) }),
      ...(single && { trace: rows[0] }),
    };
  }
  const { local, devices, lists, prefetch, status } = values;
  console.log(JSON.stringify({ seed, local, devices, lists, prefetch, status, ...(warmVoice && { warmVoice }), matched: matched.size, result }, null, 2));
}
