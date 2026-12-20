use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};

use crate::audio_editor::source::{SourceMeta, DEFAULT_CHUNK_SIZE};
use crate::audio_editor::AudioEditorCore;

mod bench;
mod core;
mod workspace_cache;
mod workspace_retention;

static SEQ: AtomicU64 = AtomicU64::new(1);
    fn temp_dirs(label: &str) -> (PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!(
            "drplay_ae_state_{label}_{}_{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let _ = fs::remove_dir_all(&base);
        let root = base.join("data");
        let cache = base.join("cache");
        fs::create_dir_all(&root).unwrap();
        fs::create_dir_all(&cache).unwrap();
        (root, cache)
    }

    fn wav_bytes(sample_rate: u32, channels: u16, seconds: f32, freq: f32) -> Vec<u8> {
        let frames = (sample_rate as f32 * seconds) as u32;
        let block_align = channels * 2;
        let data_len = frames * u32::from(block_align);
        let mut out = Vec::with_capacity((44 + data_len) as usize);
        out.extend_from_slice(b"RIFF");
        out.extend_from_slice(&(36 + data_len).to_le_bytes());
        out.extend_from_slice(b"WAVE");
        out.extend_from_slice(b"fmt ");
        out.extend_from_slice(&16u32.to_le_bytes());
        out.extend_from_slice(&1u16.to_le_bytes());
        out.extend_from_slice(&channels.to_le_bytes());
        out.extend_from_slice(&sample_rate.to_le_bytes());
        out.extend_from_slice(&(sample_rate * u32::from(block_align)).to_le_bytes());
        out.extend_from_slice(&block_align.to_le_bytes());
        out.extend_from_slice(&16u16.to_le_bytes());
        out.extend_from_slice(b"data");
        out.extend_from_slice(&data_len.to_le_bytes());
        for i in 0..frames {
            let t = i as f32 / sample_rate as f32;
            let v = (2.0 * std::f32::consts::PI * freq * t).sin() * 0.5;
            let s = (v * 32767.0) as i16;
            for c in 0..channels {
                let sample = if c == 0 { s } else { s / 2 };
                out.extend_from_slice(&sample.to_le_bytes());
            }
        }
        out
    }

    fn md5_hex(bytes: &[u8]) -> String {
        use md5::{Digest, Md5};
        let mut h = Md5::new();
        h.update(bytes);
        format!("{:x}", h.finalize())
    }

    fn install_complete_source(
        core: &AudioEditorCore,
        meta: &SourceMeta,
        payload: &[u8],
    ) -> PathBuf {
        let rec = core.source_cache.prepare(meta, DEFAULT_CHUNK_SIZE).unwrap();
        fs::write(&rec.path, payload).unwrap();
        let mut sidecar = rec.path.as_os_str().to_os_string();
        sidecar.push(".chunks");
        let bitmap = serde_json::json!({
            "version": 1,
            "chunkSize": rec.chunk_size,
            "chunkCount": rec.chunk_count,
            "sizeBytes": meta.size_bytes,
            "md5": meta.md5,
            "done": (0..rec.chunk_count).collect::<Vec<u32>>(),
        });
        fs::write(
            PathBuf::from(sidecar),
            serde_json::to_vec(&bitmap).unwrap(),
        )
        .unwrap();
        let prepared = core.prepare(meta, None).unwrap();
        assert!(prepared.complete);
        rec.path
    }

    #[cfg(windows)]
    fn process_memory_bytes() -> (u64, u64) {
        #[repr(C)]
        #[derive(Default)]
        struct ProcessMemoryCounters {
            cb: u32,
            page_fault_count: u32,
            peak_working_set_size: usize,
            working_set_size: usize,
            quota_peak_paged_pool_usage: usize,
            quota_paged_pool_usage: usize,
            quota_peak_non_paged_pool_usage: usize,
            quota_non_paged_pool_usage: usize,
            pagefile_usage: usize,
            peak_pagefile_usage: usize,
        }
        #[link(name = "kernel32")]
        extern "system" {
            fn GetCurrentProcess() -> *mut std::ffi::c_void;
            fn GetProcessMemoryInfo(
                process: *mut std::ffi::c_void,
                counters: *mut ProcessMemoryCounters,
                cb: u32,
            ) -> i32;
        }
        let mut counters = ProcessMemoryCounters {
            cb: std::mem::size_of::<ProcessMemoryCounters>() as u32,
            ..Default::default()
        };
        let ok = unsafe {
            GetProcessMemoryInfo(GetCurrentProcess(), &mut counters, counters.cb) != 0
        };
        if ok {
            (
                counters.working_set_size as u64,
                counters.peak_working_set_size as u64,
            )
        } else {
            (0, 0)
        }
    }

    #[cfg(not(windows))]
    fn process_memory_bytes() -> (u64, u64) {
        (0, 0)
    }

    fn tree_bytes(path: &std::path::Path) -> u64 {
        let Ok(read_dir) = fs::read_dir(path) else {
            return 0;
        };
        let mut total = 0;
        for entry in read_dir.flatten() {
            let p = entry.path();
            if let Ok(meta) = entry.metadata() {
                if meta.is_dir() {
                    total += tree_bytes(&p);
                } else if meta.is_file() {
                    total += meta.len();
                }
            }
        }
        total
    }

    fn tree_files(path: &std::path::Path) -> usize {
        let Ok(read_dir) = fs::read_dir(path) else {
            return 0;
        };
        let mut count = 0;
        for entry in read_dir.flatten() {
            let p = entry.path();
            if let Ok(meta) = entry.metadata() {
                if meta.is_dir() {
                    count += tree_files(&p);
                } else if meta.is_file() {
                    count += 1;
                }
            }
        }
        count
    }
