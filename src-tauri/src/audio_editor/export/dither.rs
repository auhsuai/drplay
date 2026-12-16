//! TPDF dither at exactly 1 LSB, applied once at the final integer export
//! step (16/24-bit WAV/FLAC). Float32 WAV and lossy encoders never dither.

pub struct TpdfDither {
    state: u64,
}

impl TpdfDither {
    pub fn new(seed: u64) -> Self {
        Self {
            state: if seed == 0 { 0x9e37_79b9_7f4a_7c15 } else { seed },
        }
    }

    fn next_u32(&mut self) -> u32 {
        // xorshift64*
        let mut x = self.state;
        x ^= x >> 12;
        x ^= x << 25;
        x ^= x >> 27;
        self.state = x;
        (x.wrapping_mul(0x2545_f491_4f6c_dd1d) >> 32) as u32
    }

    fn uniform(&mut self) -> f64 {
        // Uniform in [-0.5, 0.5).
        (f64::from(self.next_u32()) / f64::from(u32::MAX)) - 0.5
    }

    /// Triangular PDF noise in [-1, 1] LSB (difference of two uniforms).
    pub fn next_lsb(&mut self) -> f64 {
        self.uniform() - self.uniform()
    }
}

/// Quantize one clamped float sample with TPDF dither. Range is signed
/// two's complement `[-2^(bits-1), 2^(bits-1)-1]`.
pub fn quantize_dithered(sample: f32, bits: u8, dither: &mut TpdfDither) -> i32 {
    debug_assert!(bits == 16 || bits == 24);
    let scale = (1i64 << (bits - 1)) as f64;
    let clamped = f64::from(sample.clamp(-1.0, 1.0));
    let value = clamped * scale + dither.next_lsb();
    let rounded = value.round() as i64;
    let min = -(1i64 << (bits - 1));
    let max = (1i64 << (bits - 1)) - 1;
    rounded.clamp(min, max) as i32
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tpdf_stays_within_one_lsb_peak_and_zero_mean() {
        let mut dither = TpdfDither::new(42);
        let mut sum = 0f64;
        let n = 20_000;
        for _ in 0..n {
            let v = dither.next_lsb();
            assert!(v.abs() <= 1.0);
            sum += v;
        }
        assert!((sum / n as f64).abs() < 0.01, "TPDF mean not ~0: {}", sum / n as f64);
    }

    #[test]
    fn quantization_is_bounded_and_tracks_input() {
        let mut dither = TpdfDither::new(7);
        for bits in [16u8, 24u8] {
            let scale = (1i64 << (bits - 1)) as f64;
            let min = -(1i64 << (bits - 1));
            let max = (1i64 << (bits - 1)) - 1;
            for i in 0..5_000 {
                let x = ((i as f32 / 5_000.0) * 2.6 - 1.3).clamp(-1.0, 1.0);
                let q = quantize_dithered(x, bits, &mut dither);
                assert!(q >= min as i32 && q <= max as i32);
                let err = f64::from(q) - f64::from(x) * scale;
                assert!(err.abs() <= 1.5, "error {err} LSB at {bits} bits");
            }
            assert_eq!(quantize_dithered(1.5, bits, &mut dither), max as i32);
            assert_eq!(quantize_dithered(-1.5, bits, &mut dither), min as i32);
        }
    }

    #[test]
    fn dither_is_deterministic_per_seed() {
        let mut a = TpdfDither::new(99);
        let mut b = TpdfDither::new(99);
        for _ in 0..100 {
            assert_eq!(quantize_dithered(0.123, 16, &mut a), quantize_dithered(0.123, 16, &mut b));
        }
    }
}
