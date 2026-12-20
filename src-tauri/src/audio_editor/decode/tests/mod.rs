use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

mod containers;
mod decode_range;
mod probe;

static SEQ: AtomicU64 = AtomicU64::new(1);

pub(super) fn temp_file(name: &str) -> PathBuf {
    let dir = std::env::temp_dir().join(format!(
        "drplay_ae_decode_{}_{}",
        std::process::id(),
        SEQ.fetch_add(1, Ordering::Relaxed)
    ));
    std::fs::create_dir_all(&dir).unwrap();
    dir.join(name)
}

pub(super) fn write_wav(path: &Path, sample_rate: u32, channels: u16, seconds: f32, freq: f32) {
    let frames = (sample_rate as f32 * seconds) as u32;
    let bits = 16u16;
    let block_align = channels * bits / 8;
    let data_len = frames * u32::from(block_align);
    let mut f = std::fs::File::create(path).unwrap();
    f.write_all(b"RIFF").unwrap();
    f.write_all(&(36 + data_len).to_le_bytes()).unwrap();
    f.write_all(b"WAVE").unwrap();
    f.write_all(b"fmt ").unwrap();
    f.write_all(&16u32.to_le_bytes()).unwrap();
    f.write_all(&1u16.to_le_bytes()).unwrap();
    f.write_all(&channels.to_le_bytes()).unwrap();
    f.write_all(&sample_rate.to_le_bytes()).unwrap();
    f.write_all(&(sample_rate * u32::from(block_align)).to_le_bytes()).unwrap();
    f.write_all(&block_align.to_le_bytes()).unwrap();
    f.write_all(&bits.to_le_bytes()).unwrap();
    f.write_all(b"data").unwrap();
    f.write_all(&data_len.to_le_bytes()).unwrap();
    for i in 0..frames {
        let t = i as f32 / sample_rate as f32;
        let v = (2.0 * std::f32::consts::PI * freq * t).sin() * 0.5;
        let s = (v * 32767.0) as i16;
        for c in 0..channels {
            let sample = if c == 0 { s } else { s / 2 };
            f.write_all(&sample.to_le_bytes()).unwrap();
        }
    }
}
