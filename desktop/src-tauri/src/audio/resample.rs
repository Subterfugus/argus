//! Streaming windowed-sinc resampler (polyphase table with linear phase interpolation).
//!
//! Good quality for speech in both directions (48 k → 16 k mic, 24 k → 48 k TTS). The low-pass
//! cutoff follows the lower of the two Nyquist frequencies so downsampling does not alias.

use std::f64::consts::PI;

const HALF_TAPS: usize = 16; // 32 taps total
const TAPS: usize = HALF_TAPS * 2;
const PHASES: usize = 128;

pub struct Resampler {
    in_rate: u32,
    out_rate: u32,
    /// Input samples consumed per output sample.
    step: f64,
    /// `(PHASES + 1) * TAPS` coefficients; row p is for fractional offset p / PHASES.
    table: Vec<f32>,
    /// Pending input (history + not yet consumed samples).
    buf: Vec<f32>,
    /// Position (in `buf` index space) of the next output sample.
    pos: f64,
    passthrough: bool,
}

impl Resampler {
    pub fn new(in_rate: u32, out_rate: u32) -> Self {
        let in_rate = in_rate.max(1);
        let out_rate = out_rate.max(1);
        let step = in_rate as f64 / out_rate as f64;
        let passthrough = in_rate == out_rate;
        // Normalised cutoff relative to the input rate (1.0 = input Nyquist), with a little
        // headroom for the transition band.
        let cutoff = (out_rate as f64 / in_rate as f64).min(1.0) * 0.92;
        let mut table = vec![0f32; (PHASES + 1) * TAPS];
        for p in 0..=PHASES {
            let frac = p as f64 / PHASES as f64;
            let row = &mut table[p * TAPS..(p + 1) * TAPS];
            let mut sum = 0.0f64;
            let mut vals = [0f64; TAPS];
            for (k, v) in vals.iter_mut().enumerate() {
                // Tap k covers input sample (i - HALF_TAPS + 1 + k); distance from the output time.
                let d = (k as f64 - (HALF_TAPS as f64 - 1.0)) - frac;
                let x = d * cutoff;
                let sinc = if x.abs() < 1e-9 { 1.0 } else { (PI * x).sin() / (PI * x) };
                // Blackman window over (-HALF_TAPS, HALF_TAPS).
                let w = (d + HALF_TAPS as f64) / (2.0 * HALF_TAPS as f64);
                let win = if (0.0..=1.0).contains(&w) {
                    0.42 - 0.5 * (2.0 * PI * w).cos() + 0.08 * (4.0 * PI * w).cos()
                } else {
                    0.0
                };
                *v = sinc * win;
                sum += *v;
            }
            for (dst, v) in row.iter_mut().zip(vals.iter()) {
                *dst = if sum.abs() > 1e-12 { (*v / sum) as f32 } else { 0.0 };
            }
        }
        let mut r = Self {
            in_rate,
            out_rate,
            step,
            table,
            buf: Vec::with_capacity(8192),
            pos: 0.0,
            passthrough,
        };
        r.reset();
        r
    }

    pub fn in_rate(&self) -> u32 {
        self.in_rate
    }

    pub fn out_rate(&self) -> u32 {
        self.out_rate
    }

    /// Clears history (call on discontinuities such as a stop/flush).
    pub fn reset(&mut self) {
        self.buf.clear();
        // Prime with zeros so the first output sample is centred on the first input sample.
        self.buf.resize(HALF_TAPS - 1, 0.0);
        self.pos = (HALF_TAPS - 1) as f64;
    }

    /// Resamples `input`, appending output samples to `out`.
    pub fn process(&mut self, input: &[f32], out: &mut Vec<f32>) {
        if self.passthrough {
            out.extend_from_slice(input);
            return;
        }
        self.buf.extend_from_slice(input);
        let avail = self.buf.len();
        loop {
            let i = self.pos.floor() as usize;
            // Need samples up to i + HALF_TAPS.
            if i + HALF_TAPS >= avail {
                break;
            }
            let frac = self.pos - i as f64;
            let pf = frac * PHASES as f64;
            let p = (pf.floor() as usize).min(PHASES - 1);
            let t = (pf - p as f64) as f32;
            let row_a = &self.table[p * TAPS..(p + 1) * TAPS];
            let row_b = &self.table[(p + 1) * TAPS..(p + 2) * TAPS];
            let src = &self.buf[i + 1 - HALF_TAPS..i + 1 + HALF_TAPS];
            let mut acc_a = 0f32;
            let mut acc_b = 0f32;
            for k in 0..TAPS {
                acc_a += src[k] * row_a[k];
                acc_b += src[k] * row_b[k];
            }
            out.push(acc_a + (acc_b - acc_a) * t);
            self.pos += self.step;
        }
        // Drop consumed input, keeping HALF_TAPS - 1 samples of history before the next position.
        let keep_from = (self.pos.floor() as usize).saturating_sub(HALF_TAPS - 1).min(self.buf.len());
        if keep_from > 0 {
            self.buf.drain(..keep_from);
            self.pos -= keep_from as f64;
        }
    }

    /// Pushes enough silence through the filter to emit the remaining buffered tail.
    pub fn flush(&mut self, out: &mut Vec<f32>) {
        if self.passthrough {
            return;
        }
        let zeros = [0f32; HALF_TAPS + 1];
        self.process(&zeros, out);
        self.reset();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sine(rate: u32, freq: f64, n: usize) -> Vec<f32> {
        (0..n)
            .map(|i| (2.0 * PI * freq * i as f64 / rate as f64).sin() as f32 * 0.5)
            .collect()
    }

    fn rms(x: &[f32]) -> f32 {
        (x.iter().map(|v| v * v).sum::<f32>() / x.len() as f32).sqrt()
    }

    #[test]
    fn downsample_length_and_amplitude() {
        let mut r = Resampler::new(48_000, 16_000);
        let input = sine(48_000, 440.0, 48_000);
        let mut out = Vec::new();
        for chunk in input.chunks(480) {
            r.process(chunk, &mut out);
        }
        assert!((out.len() as i64 - 16_000).abs() < 20, "len {}", out.len());
        let a = rms(&out[1000..15_000]);
        assert!((a - 0.3536).abs() < 0.01, "rms {a}");
    }

    #[test]
    fn downsample_rejects_alias() {
        // 12 kHz tone is above the 8 kHz output Nyquist and must be strongly attenuated.
        let mut r = Resampler::new(48_000, 16_000);
        let input = sine(48_000, 12_000.0, 48_000);
        let mut out = Vec::new();
        r.process(&input, &mut out);
        assert!(rms(&out[1000..15_000]) < 0.01);
    }

    #[test]
    fn upsample_length_and_amplitude() {
        let mut r = Resampler::new(24_000, 48_000);
        let input = sine(24_000, 1000.0, 24_000);
        let mut out = Vec::new();
        for chunk in input.chunks(333) {
            r.process(chunk, &mut out);
        }
        r.flush(&mut out);
        assert!((out.len() as i64 - 48_000).abs() < 40, "len {}", out.len());
        let a = rms(&out[2000..46_000]);
        assert!((a - 0.3536).abs() < 0.01, "rms {a}");
    }

    #[test]
    fn odd_ratio() {
        let mut r = Resampler::new(44_100, 16_000);
        let input = sine(44_100, 300.0, 44_100);
        let mut out = Vec::new();
        for chunk in input.chunks(441) {
            r.process(chunk, &mut out);
        }
        assert!((out.len() as i64 - 16_000).abs() < 20, "len {}", out.len());
    }
}
