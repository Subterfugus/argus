/**
 * The speech pipeline (voice/speech.ts) fetches at most PREFETCH_AHEAD sentences past the one being said, and
 * nothing after a stop, however the reply streams in and however slowly the voice answers. Checked as a state
 * machine: the voice answers only when the test lets it. See docs/invariants/voice-calls.md.
 */
import { test } from "node:test";
import fc from "fast-check";
import { PREFETCH_AHEAD, SpeechImpl, type SpeechHost } from "../../src/voice/speech.ts";
import type { SpeechEngine } from "../../src/voice/types.ts";
import type { Logger } from "../../src/util/log.ts";

const quiet: Logger = { debug() {}, info() {}, warn() {}, error() {}, child: () => quiet };
const settle = () => new Promise<void>((r) => setImmediate(r));

function rig() {
  const started: string[] = [];
  const fetched = new Set<string>();
  const gates: (() => void)[] = [];
  const e: SpeechEngine = {
    sampleRate: () => 24000,
    prefetch: (text) => void fetched.add(text),
    synth: async (text, _v, _s, isCancelled, onPiece) => {
      started.push(text);
      fetched.add(text);
      await new Promise<void>((r) => gates.push(r));
      if (isCancelled()) return null;
      const x = new Float32Array(240);
      onPiece?.(x);
      return { samples: x, sampleRate: 24000, ms: 1 };
    },
  };
  const host = {
    log: quiet,
    audioOut: {} as SpeechHost["audioOut"],
    pickTts: () => e,
    synthFailed: () => null,
    synthOk: () => {},
    defaultVoice: () => "am_charon",
    defaultSpeed: () => 1,
    acquirePlayback: async () => {},
    onSpeakingStart: () => {},
    onSpeakingEnd: () => {},
    waitPlayed: async () => {},
  } as SpeechHost;
  return { host, started, fetched, gates };
}

const SENTENCES = ["Alpha is first.", "Bravo comes next.", "Charlie is third.", "Delta is fourth here.", "Echo is fifth.", "Foxtrot is sixth.", "Golf is seventh.", "Hotel is eighth.", "India is ninth.", "Juliet is tenth."];
type Step = { kind: "push"; n: number } | { kind: "commit" } | { kind: "answer" } | { kind: "cancel" };
const step: fc.Arbitrary<Step> = fc.oneof(
  { weight: 3, arbitrary: fc.integer({ min: 1, max: 3 }).map((n) => ({ kind: "push" as const, n })) },
  { weight: 1, arbitrary: fc.constant({ kind: "commit" as const }) },
  { weight: 3, arbitrary: fc.constant({ kind: "answer" as const }) },
  { weight: 1, arbitrary: fc.constant({ kind: "cancel" as const }) },
);

test("speech prefetch: never more than the next two sentences are fetched, and nothing after a stop", async () => {
  await fc.assert(
    fc.asyncProperty(fc.array(step, { minLength: 1, maxLength: 25 }), async (steps) => {
      const r = rig();
      const s = new SpeechImpl(r.host, { target: () => {} });
      let next = 0;
      let cancelledAt = -1;
      for (const st of steps) {
        if (st.kind === "push") {
          const words = SENTENCES.slice(next, next + st.n).join(" ");
          next = Math.min(SENTENCES.length, next + st.n);
          if (words) s.push(words + " ");
        } else if (st.kind === "commit") s.commit();
        else if (st.kind === "answer") r.gates.shift()?.();
        else if (cancelledAt < 0) {
          s.cancel();
          cancelledAt = r.fetched.size;
        }
        await settle();
        await settle();
        // Fetched (prefetched or being said) never runs more than PREFETCH_AHEAD past what the voice started on.
        if (r.fetched.size > r.started.length + PREFETCH_AHEAD) return false;
        if (cancelledAt >= 0 && r.fetched.size !== cancelledAt) return false;
      }
      s.cancel();
      while (r.gates.length) r.gates.shift()!();
      await settle();
      return true;
    }),
    { numRuns: 300 },
  );
});
