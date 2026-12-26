import { pauseAfter } from "./text.ts";

const CUE = /^(?:important|warning|caution|remember|note|first|second|third|finally|instead|one more thing)\b/i;

/** Pacing between streamed phrases. Preserve the chosen voice, its speaking rate and its cache key. */
export function phrasePause(text: string, speed: number): number {
  const line = text.trim();
  let ms = pauseAfter(line);
  if (/^(?:yes|no|okay|sure|right|got it|of course|all right)[.!]$/i.test(line)) ms = 85;
  else if (/(?:…|\.\.\.)$/.test(line)) ms = 240;
  else if (/:$/.test(line)) ms = 125;
  else if (/[.!?]$/.test(line) && (CUE.test(line) || /\d/.test(line))) ms += 35;
  else if (ms === 160 && line.length > 80) ms = 90; // a forced break in a long sentence
  return Math.round(ms / Math.sqrt(speed));
}

/** A little stress on opening cues, fading away over ~350 ms. Never modify cached audio.
 * The additional gain goes to zero near full scale so loud recordings cannot clip. */
export function openingStress(text: string, sr: number, speed: number) {
  const samples = Math.round(0.35 * sr / speed);
  let at = CUE.test(text.trim()) || /^\s*\*\*\S/.test(text) ? 0 : samples;
  return (pcm: Float32Array): Float32Array => {
    if (at >= samples || !pcm.length) return pcm;
    const out = pcm.slice();
    for (let i = 0; i < out.length && at < samples; i++, at++) {
      const amplitude = Math.abs(pcm[i]);
      const emphasis = 0.10 * Math.min(1, (samples - at) / (samples * 0.45));
      out[i] *= 1 + emphasis * Math.max(0, Math.min(1, (1 - amplitude) * 4));
    }
    return out;
  };
}
