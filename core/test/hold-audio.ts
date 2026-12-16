/** Synthetic call audio for the hold tests: hold music (chords, a soft beat) and phone-band noise. */
export function holdMusic(seconds: number, sr = 16000, seed = 1): Float32Array {
  const n = Math.round(seconds * sr);
  const out = new Float32Array(n);
  const chords = [[262, 330, 392], [220, 262, 330], [175, 220, 262], [196, 247, 294]];
  let a = seed;
  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const ch = chords[Math.floor(t / 1.0) % chords.length]!;
    let v = 0;
    for (const f of ch) v += Math.sin(2 * Math.PI * f * t * (1 + 0.002 * Math.sin(2 * Math.PI * 5 * t))) + 0.3 * Math.sin(4 * Math.PI * f * t);
    const beat = 0.8 + 0.2 * Math.exp(-((t % 0.5) * 12)); // a soft pulse, 2 per second
    a = (a * 1103515245 + 12345) & 0x7fffffff;
    out[i] = 0.06 * v * beat + ((a / 0x7fffffff) * 2 - 1) * 0.002;
  }
  return out;
}
