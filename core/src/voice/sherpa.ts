/**
 * Lazy loader + minimal typings for sherpa-onnx-node (native, external to the esbuild bundle).
 * Loaded with createRequire so the bundled core.mjs resolves node_modules/sherpa-onnx-node next to it.
 */
import { createRequire } from "node:module";

export interface SherpaOfflineStream {
  acceptWaveform(o: { sampleRate: number; samples: Float32Array }): void;
}
export interface SherpaOfflineRecognizer {
  createStream(): SherpaOfflineStream;
  decodeAsync(s: SherpaOfflineStream): Promise<{ text: string }>;
}
export interface SherpaModule {
  version: string;
  OfflineRecognizer: { createAsync(config: unknown): Promise<SherpaOfflineRecognizer> };
  LinearResampler: new (inRate: number, outRate: number) => { resample(s: Float32Array, flush: boolean): Float32Array };
}

const req = createRequire(import.meta.url);
let mod: SherpaModule | null = null;
let loadError: Error | null = null;

export function loadSherpa(): SherpaModule {
  if (mod) return mod;
  if (loadError) throw loadError;
  try {
    mod = req("sherpa-onnx-node") as SherpaModule;
    return mod;
  } catch (e) {
    loadError = e instanceof Error ? e : new Error(String(e));
    throw loadError;
  }
}

/** Absolute path of the sherpa-onnx-node entry (handed to the front-end worker). */
export function sherpaEntryPath(): string {
  return req.resolve("sherpa-onnx-node");
}
