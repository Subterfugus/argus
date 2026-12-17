import type { AudioDevice } from "./native";

/** Same VB-Audio endpoints as core's audio guard. The device Argus opened may differ from the saved choice. */
export function isCallCable(name?: string | null): boolean {
  return !!name && /^CABLE(-[A-Z])?\s+(In|Out)put\b|VB-Audio\s+(Virtual\s+)?Cable|\bHi-Fi Cable\b/i.test(name);
}

/** Never offer a recording of the PC's own output as a one-click fix. The full picker still lists everything. */
export function availableMics(inputs: AudioDevice[], selected: string): AudioDevice[] {
  return inputs.filter(({ name }) =>
    !!name && name !== selected && !isCallCable(name) &&
    !/stereo mix|what u hear|wave out mix|loopback|steam streaming|voicemeeter|virtual/i.test(name)
  );
}

export function builtInMic(name: string): boolean {
  return /\bbuilt.in\b|\binternal mic|\bintegrated mic|microphone array.*realtek/i.test(name);
}

export function suggestedMic(mics: AudioDevice[]): AudioDevice | undefined {
  return mics.find((d) => d.isDefault) ?? mics.find((d) => builtInMic(d.name)) ?? mics[0];
}

/** Matches audio/mod.rs rms_to_level. A reading of 1 is already saturated at −6 dBFS. */
export function micDb(level: number): number {
  return Math.round(-60 + 54 * level);
}

/** Measure sustained input, so a single click at the start of a test doesn't count as a useful signal. */
export function micTestResult(samples: number[]): string {
  if (samples.length < 10) return "Level unavailable";
  if (samples.filter((v) => micDb(v) >= -40).length >= 5) return "Signal detected";
  if (samples.some((v) => v > 0)) return "Low signal";
  return "No signal";
}
