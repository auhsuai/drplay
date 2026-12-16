//! Channel conversion shared by playback and export (9A.8).
//!
//! - mono -> stereo: duplicate the mono channel to both sides
//! - stereo -> mono: (L + R) / 2
//! - 5.1 -> stereo: ITU-R BS.775 downmix L' = L + 0.707 C + 0.707 Ls,
//!   R' = R + 0.707 C + 0.707 Rs (LFE discarded)
//! - custom export mapping: destination channel = a * L + b * R
//!
//! No loudness normalisation is applied: only the documented matrix gains.

pub const ITU_SURROUND_GAIN: f32 = std::f32::consts::FRAC_1_SQRT_2;

pub fn downmix_to_stereo(source_channels: u32, sample: impl Fn(usize) -> f32) -> (f32, f32) {
    match source_channels {
        0 | 1 => {
            let mono = sample(0);
            (mono, mono)
        }
        2 => (sample(0), sample(1)),
        n if n >= 6 => {
            let left = sample(0);
            let right = sample(1);
            let center = sample(2);
            // channel 3 is LFE, intentionally dropped in stereo downmix.
            let left_surround = sample(4);
            let right_surround = sample(5);
            (
                left + ITU_SURROUND_GAIN * center + ITU_SURROUND_GAIN * left_surround,
                right + ITU_SURROUND_GAIN * center + ITU_SURROUND_GAIN * right_surround,
            )
        }
        _ => (sample(0), sample(1)),
    }
}

/// Convert a decoded clip's channels into the target track's channel layout,
/// then into the stereo mix bus used by monitoring and export.
pub fn to_track_stereo(
    source_channels: u32,
    target_channels: u32,
    sample: impl Fn(usize) -> f32 + Copy,
) -> (f32, f32) {
    let (left, right) = downmix_to_stereo(source_channels, sample);
    if target_channels == 1 {
        let mono = (left + right) * 0.5;
        (mono, mono)
    } else {
        (left, right)
    }
}

pub fn map_custom_output(
    left: f32,
    right: f32,
    matrix: &[[f32; 2]],
) -> Vec<f32> {
    matrix
        .iter()
        .map(|row| row[0] * left + row[1] * right)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use approx_close::is_close;

    mod approx_close {
        pub fn is_close(a: f32, b: f32) -> bool {
            (a - b).abs() <= 1e-5
        }
    }

    #[test]
    fn mono_duplicates_and_stereo_averages() {
        let (l, r) = to_track_stereo(1, 2, |_| 0.4);
        assert!(is_close(l, 0.4) && is_close(r, 0.4));
        let (l, r) = to_track_stereo(2, 1, |ch| if ch == 0 { 0.6 } else { 0.2 });
        assert!(is_close(l, 0.4) && is_close(r, 0.4));
    }

    #[test]
    fn five_one_uses_itu_coefficients_and_drops_lfe() {
        let values = [0.1f32, 0.2, 0.3, 0.9, 0.1, 0.2];
        let (l, r) = downmix_to_stereo(6, |ch| values[ch]);
        let c = ITU_SURROUND_GAIN;
        assert!(is_close(l, 0.1 + c * 0.3 + c * 0.1));
        assert!(is_close(r, 0.2 + c * 0.3 + c * 0.2));
        // LFE 0.9 must not appear.
        assert!((l - (0.1 + 0.3 + 0.1)).abs() > 0.1);
    }

    #[test]
    fn custom_matrix_maps_stereo_bus_without_normalising() {
        let out = map_custom_output(0.4, 0.2, &[[1.0, 0.0], [0.0, 1.0], [0.5, 0.5]]);
        assert_eq!(out.len(), 3);
        assert!(is_close(out[0], 0.4));
        assert!(is_close(out[1], 0.2));
        assert!(is_close(out[2], 0.3));
    }
}
