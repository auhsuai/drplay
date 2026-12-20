use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::time::Duration;

use crate::audio_editor::pcm_cache::{
    DEFAULT_PCM_DISK_BUDGET_BYTES, DEFAULT_PCM_MEMORY_BUDGET_BYTES,
    DEFAULT_PEAKS_DISK_BUDGET_BYTES, DEFAULT_SEEK_DISK_BUDGET_BYTES,
};
use crate::audio_editor::source::{SourceCache, SourceMeta, DEFAULT_SOURCE_DISK_BUDGET_BYTES};
use crate::audio_editor::AudioEditorCore;

use super::{install_complete_source, md5_hex, process_memory_bytes, temp_dirs, tree_bytes, tree_files, wav_bytes};
    #[test]
    fn workspace_files_spill_to_temp_and_decode_serves_without_source_files() {
        use crate::audio_editor::workspace_cache::WorkspaceTier;
        let (root, cache) = temp_dirs("ws_tiers");
        let payload_a = wav_bytes(48000, 2, 2.0, 440.0);
        let payload_b = wav_bytes(48000, 2, 1.0, 660.0);
        let meta_a = SourceMeta {
            file_id: "ws-a".into(),
            name: "a.wav".into(),
            size_bytes: payload_a.len() as u64,
            md5: md5_hex(&payload_a),
        };
        let meta_b = SourceMeta {
            file_id: "ws-b".into(),
            name: "b.wav".into(),
            size_bytes: payload_b.len() as u64,
            md5: md5_hex(&payload_b),
        };
        let one = payload_a.len() as u64;
        let workspace_budget = one + 1024;
        let core = AudioEditorCore::with_budgets_and_workspace(
            root.clone(),
            cache.clone(),
            DEFAULT_SOURCE_DISK_BUDGET_BYTES,
            DEFAULT_PCM_MEMORY_BUDGET_BYTES,
            DEFAULT_PCM_DISK_BUDGET_BYTES,
            DEFAULT_PEAKS_DISK_BUDGET_BYTES,
            DEFAULT_SEEK_DISK_BUDGET_BYTES,
            workspace_budget,
        );
        let source_file_a = install_complete_source(&core, &meta_a, &payload_a);
        let source_file_b = install_complete_source(&core, &meta_b, &payload_b);
        let key_a = SourceCache::entry_key(&meta_a);
        let key_b = SourceCache::entry_key(&meta_b);
        assert!(!core.workspace_files.contains(&key_a));

        core.open_source("ws-a").unwrap();
        assert_eq!(core.workspace_files.tier_of(&key_a), Some(WorkspaceTier::Ram));
        core.open_source("ws-b").unwrap();
        // Second open exceeds the RAM budget -> LRU entry a spills to temp.
        assert_eq!(core.workspace_files.tier_of(&key_a), Some(WorkspaceTier::Temp));
        assert_eq!(core.workspace_files.tier_of(&key_b), Some(WorkspaceTier::Ram));
        assert_eq!(
            core.workspace_files.ram_used_bytes(),
            payload_b.len() as u64
        );
        assert!(core.workspace_files.ram_used_bytes() <= workspace_budget);
        assert_eq!(core.workspace_files.temp_used_bytes(), one);
        assert_eq!(core.workspace_files.temp_file_count(), 1);
        assert_eq!(tree_bytes(core.workspace_files.temp_dir()), one);
        assert_eq!(
            core.workspace_files.read_range(&key_a, 0, 4).unwrap(),
            b"RIFF"
        );

        // Workspace reads/decodes continue from RAM + temp even after the
        // original source files are gone (no re-download, no re-prepare).
        fs::remove_file(&source_file_a).unwrap();
        fs::remove_file(&source_file_b).unwrap();
        assert!(core.decode_chunk("ws-a", 0).is_some());
        assert!(core.decode_chunk("ws-b", 0).is_some());
        assert_eq!(core.pcm_window("ws-a", 0, 64).unwrap().frames, 64);

        // Temp failure is reported with a clear code and leaves open/source
        // metadata intact; the other workspace file keeps working.
        let temp_path = fs::read_dir(core.workspace_files.temp_dir())
            .unwrap()
            .flatten()
            .next()
            .map(|e| e.path())
            .unwrap();
        fs::remove_file(&temp_path).unwrap();
        let err = core.pcm_window("ws-a", 48000, 48064).unwrap_err();
        assert_eq!(err.code, "workspace_temp_corrupt");
        assert!(err.message.contains(&key_a), "context missing: {}", err.message);
        assert!(core.get_open("ws-a").is_some(), "source open state must survive");
        assert!(core.decode_chunk("ws-b", 0).is_some(), "other file still readable");

        core.release_source("ws-a");
        assert!(!core.workspace_files.contains(&key_a));
        assert!(core.workspace_files.contains(&key_b));
        core.release_all();
        assert_eq!(core.workspace_files.entry_count(), 0);
        assert_eq!(core.workspace_files.ram_used_bytes(), 0);
        assert_eq!(core.workspace_files.temp_used_bytes(), 0);
        assert_eq!(tree_files(core.workspace_files.temp_dir()), 0);
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[tokio::test]
    async fn download_chunk_populates_workspace_cache_for_partial_and_complete_sources() {
        use crate::audio_editor::source::MIN_CHUNK_SIZE;
        use crate::audio_editor::workspace_cache::WorkspaceTier;
        let (root, cache) = temp_dirs("ws_download");
        let payload = wav_bytes(48000, 2, 22.0, 440.0);
        assert!(payload.len() as u64 > MIN_CHUNK_SIZE);
        let md5 = md5_hex(&payload);
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let base_url = format!("http://127.0.0.1:{port}");
        let payload_srv = payload.clone();
        let server_thread = std::thread::spawn(move || {
            for _ in 0..2 {
                let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(5)) else {
                    break;
                };
                let range = req
                    .headers()
                    .iter()
                    .find(|h| h.field.as_str().as_str().eq_ignore_ascii_case("range"))
                    .map(|h| h.value.as_str().to_string())
                    .unwrap_or_default();
                let rest = range.trim_start_matches("bytes=");
                let (s, e) = rest.split_once('-').unwrap();
                let start: usize = s.parse().unwrap();
                let end: usize = e.parse().unwrap();
                let slice = payload_srv[start..=end].to_vec();
                let resp = tiny_http::Response::from_data(slice)
                    .with_status_code(206)
                    .with_header(
                        tiny_http::Header::from_bytes(
                            &b"Content-Range"[..],
                            format!("bytes {start}-{end}/{}", payload_srv.len()).as_bytes(),
                        )
                        .unwrap(),
                    );
                let _ = req.respond(resp);
            }
        });
        let meta = SourceMeta {
            file_id: "ws-dl".into(),
            name: "dl.wav".into(),
            size_bytes: payload.len() as u64,
            md5,
        };
        let core = AudioEditorCore::new(root.clone(), cache.clone());
        let key = SourceCache::entry_key(&meta);
        let chunk_len = MIN_CHUNK_SIZE as usize;
        let first = core
            .download_chunk_with_base(&meta, Some(MIN_CHUNK_SIZE), 0, "tok", &base_url)
            .await
            .unwrap();
        assert!(!first.complete);
        assert_eq!(core.workspace_files.tier_of(&key), Some(WorkspaceTier::Ram));
        assert_eq!(
            core.workspace_files.read_range(&key, 0, chunk_len).unwrap(),
            payload[..chunk_len]
        );
        // Partial open reads metadata + chunk 0 straight from the workspace file.
        let partial = core.open_source("ws-dl").unwrap();
        assert_eq!(partial.format, "wav");
        assert!(core.decode_chunk("ws-dl", 0).is_some());

        let second = core
            .download_chunk_with_base(&meta, Some(MIN_CHUNK_SIZE), 1, "tok", &base_url)
            .await
            .unwrap();
        assert!(second.complete);
        assert_eq!(core.workspace_files.read_all(&key).unwrap(), payload);
        assert!(core.decode_chunk("ws-dl", 1).is_some());
        // Complete open reuses the already-loaded workspace entry.
        let full = core.open_source("ws-dl").unwrap();
        assert_eq!(full.duration_frames, partial.duration_frames);
        core.release_all();
        assert_eq!(core.workspace_files.entry_count(), 0);
        assert_eq!(tree_files(core.workspace_files.temp_dir()), 0);
        server_thread.join().unwrap();
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    fn install_large_sparse_wav(
        core: &AudioEditorCore,
        id: &str,
        file_bytes: u64,
    ) -> SourceMeta {
        let meta = SourceMeta {
            file_id: id.into(),
            name: format!("{id}.wav"),
            size_bytes: file_bytes,
            md5: String::new(),
        };
        let prepared = core.prepare(&meta, None).unwrap();
        let data_len = (file_bytes - 44) as u32;
        let channels = 1u16;
        let sample_rate = 48000u32;
        let block_align = channels * 2;
        let mut header = Vec::with_capacity(44);
        header.extend_from_slice(b"RIFF");
        header.extend_from_slice(&(36 + data_len).to_le_bytes());
        header.extend_from_slice(b"WAVE");
        header.extend_from_slice(b"fmt ");
        header.extend_from_slice(&16u32.to_le_bytes());
        header.extend_from_slice(&1u16.to_le_bytes());
        header.extend_from_slice(&channels.to_le_bytes());
        header.extend_from_slice(&sample_rate.to_le_bytes());
        header.extend_from_slice(&(sample_rate * u32::from(block_align)).to_le_bytes());
        header.extend_from_slice(&block_align.to_le_bytes());
        header.extend_from_slice(&16u16.to_le_bytes());
        header.extend_from_slice(b"data");
        header.extend_from_slice(&data_len.to_le_bytes());
        {
            use std::io::{Seek, SeekFrom};
            let mut file = fs::OpenOptions::new()
                .write(true)
                .open(&prepared.path)
                .unwrap();
            file.seek(SeekFrom::Start(0)).unwrap();
            file.write_all(&header).unwrap();
        }
        let mut sidecar = PathBuf::from(&prepared.path);
        let mut os = sidecar.as_os_str().to_os_string();
        os.push(".chunks");
        sidecar = PathBuf::from(os);
        let bitmap = serde_json::json!({
            "version": 1,
            "chunkSize": prepared.chunk_size,
            "chunkCount": prepared.chunk_count,
            "sizeBytes": meta.size_bytes,
            "md5": "",
            "done": (0..prepared.chunk_count).collect::<Vec<u32>>(),
        });
        fs::write(sidecar, serde_json::to_vec(&bitmap).unwrap()).unwrap();
        let done = core.prepare(&meta, None).unwrap();
        assert!(done.complete);
        meta
    }

    /// Acceptance (run explicitly): load 900 MiB of real workspace files
    /// through the default 700 MiB RAM budget; verify RAM cap, temp spill,
    /// transparent temp reads/decodes without source files, and cleanup.
    /// `cargo test --manifest-path src-tauri/Cargo.toml --lib audio_editor::tests::workspace_cache::acceptance_workspace_files_700mb_ram_temp -- --ignored --nocapture --test-threads=1`
    #[test]
    #[ignore]
    fn acceptance_workspace_files_700mb_ram_temp() {
        use crate::audio_editor::workspace_cache::{
            WorkspaceTier, DEFAULT_WORKSPACE_FILE_RAM_BUDGET_BYTES,
        };
        use std::time::Instant;
        let file_size = 300u64 * 1024 * 1024; // 300 MiB each, 3 files = 900 MiB
        let (root, cache) = temp_dirs("ws_accept_700");
        let core = AudioEditorCore::new(root.clone(), cache.clone());
        assert_eq!(
            core.workspace_files.ram_budget_bytes(),
            DEFAULT_WORKSPACE_FILE_RAM_BUDGET_BYTES
        );
        let ids = ["ws-big-1", "ws-big-2", "ws-big-3"];
        let metas: Vec<SourceMeta> = ids
            .iter()
            .map(|id| install_large_sparse_wav(&core, id, file_size))
            .collect();
        let keys: Vec<String> = metas
            .iter()
            .map(SourceCache::entry_key)
            .collect();
        let (baseline_ws, _) = process_memory_bytes();
        for (id, _meta) in ids.iter().zip(metas.iter()) {
            let started = Instant::now();
            let info = core.open_source(id).unwrap();
            assert_eq!(info.size_bytes, file_size);
            eprintln!(
                "open {id}: elapsed={} ms workspace ram={} B temp={} B entries={}",
                started.elapsed().as_millis(),
                core.workspace_files.ram_used_bytes(),
                core.workspace_files.temp_used_bytes(),
                core.workspace_files.entry_count()
            );
        }
        let (loaded_ws, peak_ws) = process_memory_bytes();
        let ram_used = core.workspace_files.ram_used_bytes();
        let temp_used = core.workspace_files.temp_used_bytes();
        let actual_temp = tree_bytes(core.workspace_files.temp_dir());
        let (temp_dir_meta_len, temp_files) = {
            let mut len = 0u64;
            let mut count = 0usize;
            for entry in fs::read_dir(core.workspace_files.temp_dir())
                .unwrap()
                .flatten()
            {
                if entry.path().is_file() {
                    len += entry.metadata().unwrap().len();
                    count += 1;
                }
            }
            (len, count)
        };
        eprintln!(
            "ACCEPTANCE loaded: files={} total_loaded_bytes={} ram_budget={} ram_used={} temp_used={} entries={} tiers=[{:?},{:?},{:?}] actual_temp_bytes={} actual_temp_metadata_bytes={} temp_files={} baseline_rss={} MiB loaded_rss={} MiB peak_rss={} MiB",
            3,
            file_size * 3,
            DEFAULT_WORKSPACE_FILE_RAM_BUDGET_BYTES,
            ram_used,
            temp_used,
            core.workspace_files.entry_count(),
            core.workspace_files.tier_of(&keys[0]),
            core.workspace_files.tier_of(&keys[1]),
            core.workspace_files.tier_of(&keys[2]),
            actual_temp,
            temp_dir_meta_len,
            temp_files,
            baseline_ws / (1024 * 1024),
            loaded_ws / (1024 * 1024),
            peak_ws / (1024 * 1024),
        );
        assert_eq!(core.workspace_files.tier_of(&keys[0]), Some(WorkspaceTier::Temp));
        assert_eq!(core.workspace_files.tier_of(&keys[1]), Some(WorkspaceTier::Ram));
        assert_eq!(core.workspace_files.tier_of(&keys[2]), Some(WorkspaceTier::Ram));
        assert!(ram_used <= DEFAULT_WORKSPACE_FILE_RAM_BUDGET_BYTES);
        assert_eq!(ram_used, 2 * file_size);
        assert_eq!(temp_used, file_size);
        assert_eq!(actual_temp, file_size);
        assert_eq!(temp_files, 1);
        // Transparent range read from the temp tier.
        let header = core.workspace_files.read_range(&keys[0], 0, 12).unwrap();
        assert_eq!(&header[..4], b"RIFF");
        let started = Instant::now();
        let probe = core
            .workspace_files
            .read_range(&keys[0], 200 * 1024 * 1024, 4 * 1024 * 1024)
            .unwrap();
        let temp_read_ms = started.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(probe.len(), 4 * 1024 * 1024);
        assert!(probe.iter().all(|b| *b == 0));
        // Remove the sparse drive-cache files: decode must still work from
        // workspace RAM/temp (no re-download, no re-prepare).
        for meta in &metas {
            fs::remove_file(core.source_cache.source_path(meta)).unwrap();
        }
        let started = Instant::now();
        let temp_chunk = core.decode_chunk(ids[0], 0).unwrap();
        let temp_decode_ms = started.elapsed().as_secs_f64() * 1000.0;
        assert_eq!(temp_chunk.frames, 48000);
        let ram_chunk = core.decode_chunk(ids[2], 0).unwrap();
        assert_eq!(ram_chunk.frames, 48000);
        let (after_decode_ws, _) = process_memory_bytes();
        eprintln!(
            "ACCEPTANCE read/decode after deleting source files: temp_range_4MiB_ms={:.2} temp_decode_chunk_ms={:.2} pcm_ram_bytes={} rss_after_decode={} MiB",
            temp_read_ms,
            temp_decode_ms,
            core.pcm_mem.lock().unwrap().used_bytes(),
            after_decode_ws / (1024 * 1024)
        );
        core.release_all();
        assert_eq!(core.workspace_files.entry_count(), 0);
        assert_eq!(core.workspace_files.ram_used_bytes(), 0);
        assert_eq!(core.workspace_files.temp_used_bytes(), 0);
        assert_eq!(tree_files(core.workspace_files.temp_dir()), 0);
        assert_eq!(tree_bytes(core.workspace_files.temp_dir()), 0);
        eprintln!(
            "ACCEPTANCE cleanup: entries={} ram={} B temp={} B temp_files={}",
            core.workspace_files.entry_count(),
            core.workspace_files.ram_used_bytes(),
            core.workspace_files.temp_used_bytes(),
            tree_files(core.workspace_files.temp_dir())
        );
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }
