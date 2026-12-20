use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Arc;

use crate::audio_editor::decode::DecodedChunk;

mod disk;
mod memory;
mod peaks;

    static SEQ: AtomicU64 = AtomicU64::new(1);
    fn temp_dir(label: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "drplay_ae_cache_{label}_{}_{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn chunk(sr: u32, channels: u32, frames: usize, start: u64, fill: f32) -> Arc<DecodedChunk> {
        Arc::new(DecodedChunk {
            sample_rate: sr,
            channels,
            start_frame: start,
            frames,
            data: vec![vec![fill; frames]; channels as usize],
            packets_decoded: 1,
        })
    }
