/** CallVoice on top of Argus's own speech engines: a dedicated Silero VAD worker for the far end, Parakeet STT, the Google voice. */
import type { Logger } from "../util/log.ts";
import { floatToInt16 } from "../voice/audio.ts";
import { FrontEnd } from "../voice/frontend.ts";
import type { CallEngines } from "../voice/types.ts";
import type { CallVoice } from "./session.ts";

/**
 * `unavailable` says why the voice can't speak right now (no key, this month's allowance used up), if it
 * can't: a sentence that comes back empty for that reason is an error, so the call doesn't go on in silence.
 */
export function callVoiceFrom(engines: CallEngines, log: Logger, cacheDir: string, unavailable?: () => string | undefined): CallVoice {
  return {
    async createVad(onSpeech) {
      const fe = new FrontEnd({
        log,
        cacheDir,
        models: { vad: engines.vadModel, kws: null },
        keywords: { sensitivity: 0.5, bareName: false },
        onEvent: (e) => {
          if (e.t === "vad") onSpeech(e.speech, e.at);
        },
        // Phone audio is band-limited and a little noisy: slightly stricter speech, quick release.
        vadThreshold: 0.5,
        minSpeech: 0.2,
        minSilence: 0.35,
      });
      const r = await fe.start();
      if (!r.vad) {
        await fe.stop();
        throw new Error("The voice activity model couldn't start.");
      }
      return { push: (pcm) => fe.push(pcm), close: () => void fe.stop() };
    },
    transcribe: (samples) => engines.transcribe(samples),
    async synth(text, isCancelled, onPiece) {
      const r = await engines.synth(text, isCancelled, onPiece && ((x, sr) => onPiece(floatToInt16(x), sr)));
      if (!r) {
        const why = isCancelled() ? undefined : unavailable?.();
        if (why) throw new Error(why);
        return null;
      }
      return { pcm: floatToInt16(r.samples), sampleRate: r.sampleRate };
    },
  };
}
