/**
 * Offline acoustic fixtures. Each word is a different, amplitude-modulated tone.
 * The mock recognizer can recover only the words present in its actual PCM
 * snapshot. A missing prefix, early endpoint or stale partial changes the text.
 * This tests timing and buffering, not Silero or Parakeet accuracy.
 */
import { rms } from "../src/voice/audio.ts";

export const SR = 16_000;
export const FRAME_MS = 20;
const FRAME = (SR * FRAME_MS) / 1000;
export const INTRO = "Here is the forecast for the whole week.";
const PHRASES = {
  clean: "what time is it",
  noise: "turn on the kitchen light",
  silence: "",
  hesitation: "turn on the|desk lamp",
  correction: "set an alarm for six|no make it seven",
  interruption: "wait please switch to tomorrow",
  stop: "stop",
  overlap: "actually show me the weekend instead",
  echo: "",
  jitter: "will there be rain tonight",
  disconnect: "add apples to my list",
  background: "",
  lateCorrection: "set an alarm for six|no make it seven",
  backchannel: "uh huh",
};
export type Scenario = keyof typeof PHRASES;
export const SCENARIOS = Object.keys(PHRASES) as Scenario[];

function random(seed: number) {
  let state = seed >>> 0;
  return () => ((state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 2 ** 32);
}

/** Use independent seeds per conversation. Replaying one case does not require replaying its predecessors. */
export function fixture(seed: number, index: number) {
  const kind = SCENARIOS[index % SCENARIOS.length];
  const rand = random(seed ^ Math.imul(index + 1, 0x9e3779b1));
  const draw = (lo: number, hi: number) => lo + Math.floor(rand() * (1 + hi - lo));
  const interrupt = kind === "interruption" || kind === "overlap" || kind === "stop";
  const intro = interrupt || kind === "echo" || kind === "backchannel";
  const spoken = PHRASES[kind].replace("|", " ");
  const words = spoken ? spoken.split(" ") : [];
  const expected = kind === "backchannel" ? "" : spoken;
  const pause = kind === "hesitation" ? draw(24, 46) : kind === "correction" ? draw(8, 14) : kind === "lateCorrection" ? draw(17, 20) : 0;
  const pauseAt = PHRASES[kind].split("|")[0].split(" ").length;
  const start = FRAME_MS * (intro ? draw(26, 40) : draw(10, 20));
  const wordMs = FRAME_MS * (kind === "stop" ? draw(13, 17) : draw(7, 11));
  const end = start + wordMs * words.length + FRAME_MS * pause;
  const noise = kind === "silence" ? 0 : ["noise", "background", "overlap"].includes(kind) ? draw(18, 42) / 1000 : 0.003;
  const gain = draw(14, 25) / 100;
  const user = new Int16Array((end + 7000) * 16);
  for (let i = 0; i < user.length; i++) {
    const t = i / 16;
    const burst = kind === "background" && t % 1000 < 80;
    user[i] = 32767 * (rand() * 2 - 1) * (burst ? 0.2 : noise);
  }
  for (let w = 0; w < words.length; w++) {
    const at = (start + w * wordMs + (w >= pauseAt ? FRAME_MS * pause : 0)) * 16;
    for (let i = 0; i < wordMs * 16; i++) {
      const amplitude = gain * (0.85 + 0.15 * Math.sin(i / 200));
      user[at + i] += Math.round(32767 * amplitude * Math.sin(omega(w) * i));
    }
  }
  const jitter = kind === "jitter";
  return {
    index, kind, user, start, end, words, expected, intro, interrupt,
    echoDelay: draw(20, 105), echoGain: draw(32, 60) / 100, deviceMs: draw(8, 38),
    decodeMs: draw(46, 103), loadMs: kind === "jitter" ? draw(510, 1300) : 0,
    network: {
      modelMs: jitter ? draw(230, 710) : draw(60, 245),
      deltaMs: jitter ? draw(90, 310) : draw(25, 70),
      synthMs: jitter ? draw(160, 460) : draw(40, 145),
      pieceMs: Array.from({ length: 8 }, () => jitter ? draw(10, 215) : draw(8, 30)),
    },
  };
}

const omega = (word: number) => (2 * Math.PI * (400 + word * 200)) / SR;

/** Count 20 ms windows with energy in each assigned frequency bin (Goertzel algorithm). */
export function decode(samples: Float32Array, words: string[]): string {
  const present = words.filter((_, i) => {
    const k = 2 * Math.cos(omega(i));
    let hits = 0;
    for (let j = 0; j + FRAME <= samples.length; j += FRAME) {
      let a = 0, b = 0;
      for (let p = j; p < j + FRAME; p++) {
        const next = samples[p] + k * a - b;
        b = a;
        a = next;
      }
      if (a * a + b * b - k * a * b > (FRAME * 0.022) ** 2 && ++hits >= 3) return true;
    }
    return false;
  });
  // An echo-only decode can return Argus's own words. Let the real transcript echo check handle it.
  return present.length ? present.join(" ") : rms(samples) > 0.028 ? INTRO : "";
}

/** Nonstationary far-end reference. The mic hears a delayed copy of bytes actually sent to the speaker. */
export function voiceSamples(ms: number) {
  const rand = random(2378);
  return Float32Array.from({ length: ms * 16 }, (_, i) =>
    0.16 * Math.sin(i / 12 + 3 * Math.sin(i / 1000)) + 0.12 * (rand() - 0.5),
  );
}
