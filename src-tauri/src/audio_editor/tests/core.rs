use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::time::Duration;

use base64::Engine as _;

use crate::audio_editor::pcm_cache::{
    decode_peaks_header, DiskCache, DEFAULT_PEAKS_DISK_BUDGET_BYTES,
};
use crate::audio_editor::source::{SourceMeta, DEFAULT_CHUNK_SIZE};
use crate::audio_editor::{AudioEditorCore, AudioEditorState, SourceRefCount};

use super::{install_complete_source, md5_hex, temp_dirs, wav_bytes};
    #[tokio::test]
    async fn end_to_end_download_open_decode_peaks_and_cache_reopen() {
        let (root, cache) = temp_dirs("e2e");
        let payload = wav_bytes(48000, 2, 2.0, 440.0);
        let md5 = {
            use md5::{Digest, Md5};
            let mut h = Md5::new();
            h.update(&payload);
            format!("{:x}", h.finalize())
        };
        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let base_url = format!("http://127.0.0.1:{port}");
        let payload_srv = payload.clone();
        let server_thread = std::thread::spawn(move || {
            for _ in 0..4 {
                let Ok(Some(req)) = server.recv_timeout(Duration::from_secs(3)) else {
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
            file_id: "wav-1".into(),
            name: "tone.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5.clone(),
        };
        let core = AudioEditorCore::new(root.clone(), cache.clone());
        let dl = core
            .download_chunk_with_base(&meta, None, 0, "token", &base_url)
            .await
            .unwrap();
        assert!(dl.complete);
        let info = core.open_source("wav-1").unwrap();
        assert_eq!(info.format, "wav");
        assert_eq!(info.sample_rate, 48000);
        assert_eq!(info.channels, 2);
        assert_eq!(info.duration_frames, 96000);
        assert_eq!(info.md5, md5);
        assert!(info.seek_anchors >= 2);

        // Peaks snapshot for one decoded second: 188 base buckets, the last
        // bucket crosses the 1s boundary and stays unready until chunk 1.
        let chunk = core.decode_chunk("wav-1", 0).unwrap();
        assert_eq!(chunk.frames, 48000);
        let range = core.peaks_range("wav-1", 256, 0, 48000).unwrap();
        let range_bytes = base64::engine::general_purpose::STANDARD
            .decode(&range.data_base64)
            .unwrap();
        assert!(decode_peaks_header(&range_bytes).is_some());
        // chunks cover frames 0..48000=187.5 base buckets; snapshot waits for
        // full buckets, so at least 187 base buckets are ready.
        assert!(range.ready.iter().filter(|r| **r).count() >= 187);

        let win = core.pcm_window("wav-1", 1000, 1100).unwrap();
        assert_eq!(win.frames, 100);
        assert_eq!(win.channels, 2);
        assert_eq!(win.start_frame, 1000);
        let raw = base64::engine::general_purpose::STANDARD
            .decode(&win.data_base64)
            .unwrap();
        let first = f32::from_le_bytes(raw[0..4].try_into().unwrap());
        let expected = ((2.0 * std::f32::consts::PI * 440.0 * 1000.0 / 48000.0).sin()
            * 0.5
            * 32767.0) as i16;
        let expected = f32::from(expected) / 32768.0;
        assert!((first - expected).abs() < 0.01);
        assert_eq!(core.chunk_for_frame("wav-1", 48000).unwrap(), 0);

        // Refcount pin wiring: view pins keep chunks pinned; replacing pins
        // unpins old chunks and refcount 0 frees RAM immediately.
        core.sync_owner_pins("view:wav-1", &[("wav-1".into(), 0)])
            .unwrap();
        {
            let mem = core.pcm_mem.lock().unwrap();
            assert_eq!(mem.ref_count("wav-1:0"), 1);
        }
        core.sync_owner_pins("view:wav-1", &[("wav-1".into(), 1)])
            .unwrap();
        {
            let mut mem = core.pcm_mem.lock().unwrap();
            assert_eq!(mem.ref_count("wav-1:0"), 0);
            assert!(mem.get("wav-1:0").is_none());
            assert_eq!(mem.ref_count("wav-1:1"), 1);
        }
        core.release_owner("view:wav-1");
        {
            let mem = core.pcm_mem.lock().unwrap();
            assert_eq!(mem.ref_count("wav-1:1"), 0);
        }

        // Decode second chunk and build full peaks cache.
        assert!(core.decode_chunk("wav-1", 1).is_some());
        let progress = core.build_peaks_step("wav-1", &[0, 1]).unwrap();
        assert!(progress.total_buckets > 0);
        // The final base bucket (frame 95744..96000) may be partial; peaks
        // store marks it ready once enough samples from chunk 1 arrive.
        let disk = DiskCache::new(cache.clone());
        let peaks_file = disk.peaks_path("wav-1", meta.size_bytes, &md5);
        assert!(peaks_file.exists());

        // Reopen a new core from disk: seek index + gzip peaks cache load.
        let core2 = AudioEditorCore::new(root.clone(), cache.clone());
        core2.prepare(&meta, None).unwrap();
        let info2 = core2.open_source("wav-1").unwrap();
        assert!(info2.peaks_cached);
        let chunk_from_disk = core2.decode_chunk("wav-1", 0).unwrap();
        assert_eq!(chunk_from_disk.frames, 48000);
        assert_eq!(core2.decode_chunk("wav-1", 1).unwrap().frames, 48000);

        // Release source frees open state + pins; dispose clears everything.
        core.release_source("wav-1");
        assert!(core.pcm_window("wav-1", 0, 10).is_err());
        core.release_all();
        core2.clear_memory();
        assert!(core2.pcm_window("wav-1", 0, 10).is_err());
        server_thread.join().unwrap();
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn sync_source_refs_keeps_referenced_source_and_deletes_on_last_clip() {
        let (root, cache) = temp_dirs("refs_life");
        let payload = wav_bytes(48000, 2, 2.0, 440.0);
        let md5 = md5_hex(&payload);
        let meta = SourceMeta {
            file_id: "life-1".into(),
            name: "life.wav".into(),
            size_bytes: payload.len() as u64,
            md5,
        };
        let core = AudioEditorCore::new(root.clone(), cache.clone());
        let source_file = install_complete_source(&core, &meta, &payload);
        let info = core.open_source("life-1").unwrap();
        assert_eq!(info.sample_rate, 48000);
        assert!(core.decode_chunk("life-1", 0).is_some());
        let progress = core.build_peaks_step("life-1", &[0, 1]).unwrap();
        assert!(progress.fully_ready);
        let peaks_path = core
            .disk
            .peaks_path("life-1", meta.size_bytes, &meta.md5);
        let chunk_path = core.disk.chunk_path("life-1", meta.size_bytes, &meta.md5, 0);
        let seek_path = core.disk.seek_path("life-1", meta.size_bytes, &meta.md5);
        assert!(source_file.exists() && peaks_path.exists() && chunk_path.exists() && seek_path.exists());
        core.set_view_pins("life-1", &[0]).unwrap();
        core.sync_owner_pins("playback:clip-1", &[("life-1".into(), 0)])
            .unwrap();
        {
            let mem = core.pcm_mem.lock().unwrap();
            assert_eq!(mem.ref_count("life-1:0"), 2);
        }

        // Two clips reference the source: refcount = 2.
        let two = core
            .sync_source_refs(&[SourceRefCount {
                source_id: "life-1".into(),
                count: 2,
            }])
            .unwrap();
        assert!(two.missing.is_empty());
        assert_eq!(core.source_cache.ref_count(&meta), 2);
        // Removing one clip keeps the source and all caches alive.
        let one = core
            .sync_source_refs(&[SourceRefCount {
                source_id: "life-1".into(),
                count: 1,
            }])
            .unwrap();
        assert!(one.missing.is_empty());
        assert_eq!(core.source_cache.ref_count(&meta), 1);
        assert!(source_file.exists());
        assert!(peaks_path.exists());
        assert!(chunk_path.exists());
        assert!(seek_path.exists());
        assert!(core.pcm_window("life-1", 0, 10).is_ok());

        // Last clip removed -> refcount 0 deletes RAM + disk immediately.
        let none = core.sync_source_refs(&[]).unwrap();
        assert!(none.missing.is_empty());
        assert_eq!(core.source_cache.ref_count(&meta), 0);
        assert_eq!(core.source_cache.entry_count(), 0);
        assert!(!source_file.exists(), "source cache file must be deleted");
        assert!(!peaks_path.exists(), "peaks cache file must be deleted");
        assert!(!chunk_path.exists(), "PCM disk chunk must be deleted");
        assert!(!seek_path.exists(), "seek cache file must be deleted");
        assert_eq!(core.pcm_mem.lock().unwrap().used_bytes(), 0);
        assert_eq!(core.pcm_mem.lock().unwrap().len(), 0);
        assert_eq!(core.disk.total_bytes("pcm"), 0);
        assert_eq!(core.disk.total_bytes("peaks"), 0);
        assert_eq!(core.disk.total_bytes("seek"), 0);
        assert!(core.pcm_window("life-1", 0, 10).is_err());

        // Re-appearing reference (undo after deletion) is reported as missing.
        let back = core
            .sync_source_refs(&[SourceRefCount {
                source_id: "life-1".into(),
                count: 1,
            }])
            .unwrap();
        assert_eq!(back.missing, vec!["life-1".to_string()]);
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn release_all_dispose_frees_pcm_ram_deletes_source_pcm_keeps_peaks() {
        let (root, cache) = temp_dirs("dispose_life");
        let payload = wav_bytes(48000, 2, 2.0, 330.0);
        let md5 = md5_hex(&payload);
        let meta = SourceMeta {
            file_id: "dispose-1".into(),
            name: "dispose.wav".into(),
            size_bytes: payload.len() as u64,
            md5,
        };
        let core = AudioEditorCore::new(root.clone(), cache.clone());
        let source_file = install_complete_source(&core, &meta, &payload);
        core.open_source("dispose-1").unwrap();
        assert!(core.decode_chunk("dispose-1", 0).is_some());
        assert!(core.build_peaks_step("dispose-1", &[0, 1]).unwrap().fully_ready);
        let peaks_path = core
            .disk
            .peaks_path("dispose-1", meta.size_bytes, &meta.md5);
        let chunk_path = core
            .disk
            .chunk_path("dispose-1", meta.size_bytes, &meta.md5, 0);
        let seek_path = core
            .disk
            .seek_path("dispose-1", meta.size_bytes, &meta.md5);
        core.set_view_pins("dispose-1", &[0]).unwrap();
        core.sync_source_refs(&[SourceRefCount {
            source_id: "dispose-1".into(),
            count: 1,
        }])
        .unwrap();

        core.release_all();
        assert_eq!(core.pcm_mem.lock().unwrap().used_bytes(), 0);
        assert!(!source_file.exists(), "source deleted on dispose/switch");
        assert!(!chunk_path.exists(), "PCM disk cache deleted on dispose");
        assert!(!seek_path.exists(), "seek cache deleted on dispose");
        assert!(peaks_path.exists(), "peaks stay within disk LRU budget");
        assert!(core.disk.total_bytes("peaks") <= DEFAULT_PEAKS_DISK_BUDGET_BYTES);
        assert!(core.pcm_window("dispose-1", 0, 10).is_err());

        // Reopening the same file after dispose rebuilds source but reuses peaks.
        let core2 = AudioEditorCore::new(root.clone(), cache.clone());
        install_complete_source(&core2, &meta, &payload);
        let info2 = core2.open_source("dispose-1").unwrap();
        assert!(info2.peaks_cached, "peaks cache must survive editor close");
        core2.release_source("dispose-1");
        assert!(!core2.source_cache.source_path(&meta).exists());
        assert!(!core2.disk.peaks_path("dispose-1", meta.size_bytes, &meta.md5).exists());
        assert_eq!(core2.disk.total_bytes("peaks"), 0);
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn decode_chunk_does_not_leak_inflight_on_none() {
        let (root, cache) = temp_dirs("inflight");
        let payload = wav_bytes(48000, 2, 1.0, 220.0);
        let md5 = md5_hex(&payload);
        let meta = SourceMeta {
            file_id: "inflight-1".into(),
            name: "inflight.wav".into(),
            size_bytes: payload.len() as u64,
            md5,
        };
        let core = AudioEditorCore::new(root.clone(), cache);
        install_complete_source(&core, &meta, &payload);
        core.open_source("inflight-1").unwrap();
        assert!(core.decode_chunk("inflight-1", 99).is_none());
        assert!(core.decode_chunk("inflight-1", 98).is_none());
        assert!(
            core.inflight.lock().unwrap().is_empty(),
            "inflight entries must be removed on every return path"
        );
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn dispose_cleanup_bounds_failed_export_temp_files() {
        let (root, cache) = temp_dirs("exports_cleanup");
        let state = AudioEditorState::new(root.clone(), cache.clone());
        let export_dir = cache.join("exports");
        fs::create_dir_all(&export_dir).unwrap();
        for i in 1..=5 {
            fs::write(export_dir.join(format!("export-{i}.mp3")), b"x").unwrap();
        }
        state.dispose_engine().unwrap();
        let remaining: Vec<String> = fs::read_dir(&export_dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().to_string())
            .collect();
        assert_eq!(remaining.len(), 3, "temp exports bounded, got {remaining:?}");
        assert!(remaining.contains(&"export-5.mp3".to_string()));
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn prepare_resets_bitmap_when_md5_changes_or_cache_broken() {
        let (root, cache) = temp_dirs("reset");
        let _ = cache;
        let core = AudioEditorCore::new(root.clone(), cache);
        let payload = wav_bytes(48000, 1, 0.1, 100.0);
        let meta = SourceMeta {
            file_id: "x".into(),
            name: "x.wav".into(),
            size_bytes: payload.len() as u64,
            md5: "bad-md5".into(),
        };
        let prepared = core.prepare(&meta, None).unwrap();
        // Write real payload to the prepared sparse file and mark complete
        // bitmap with a wrong md5 -> integrity check must reset chunks.
        fs::write(&prepared.path, &payload).unwrap();
        let mut sidecar = PathBuf::from(&prepared.path);
        let os = sidecar.as_os_str().to_os_string();
        let mut os2 = os;
        os2.push(".chunks");
        sidecar = PathBuf::from(os2);
        let bitmap = format!(
            r#"{{"version":1,"chunkSize":{},"chunkCount":1,"sizeBytes":{},"md5":"bad-md5","done":[0]}}"#,
            DEFAULT_CHUNK_SIZE,
            payload.len()
        );
        let mut f = fs::File::create(&sidecar).unwrap();
        f.write_all(bitmap.as_bytes()).unwrap();
        drop(f);
        let reset = core.prepare(&meta, None).unwrap();
        assert!(!reset.complete);
        assert!(reset.done_chunks.is_empty());
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn prepare_applies_early_synced_source_refs() {
        let (root, cache) = temp_dirs("early_refs");
        let payload = wav_bytes(48000, 1, 1.0, 440.0);
        let md5 = md5_hex(&payload);
        let meta = SourceMeta {
            file_id: "early-1".into(),
            name: "early.wav".into(),
            size_bytes: payload.len() as u64,
            md5,
        };
        let core = AudioEditorCore::new(root.clone(), cache);
        // UI syncs refs before prepare/download completes.
        let synced = core
            .sync_source_refs(&[SourceRefCount {
                source_id: "early-1".into(),
                count: 1,
            }])
            .unwrap();
        assert_eq!(synced.missing, vec!["early-1".to_string()]);
        install_complete_source(&core, &meta, &payload);
        assert_eq!(core.source_cache.ref_count(&meta), 1);
        // Tracked source can be deleted from cache even before it was opened.
        core.sync_source_refs(&[]).unwrap();
        assert_eq!(core.source_cache.entry_count(), 0);
        assert!(!core.source_cache.source_path(&meta).exists());
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn multiple_pin_owners_refcount_pcm_and_free_on_last_release() {
        let (root, cache) = temp_dirs("owner_refs");
        let payload = wav_bytes(48000, 2, 1.0, 440.0);
        let md5 = md5_hex(&payload);
        let meta = SourceMeta {
            file_id: "own-1".into(),
            name: "own.wav".into(),
            size_bytes: payload.len() as u64,
            md5,
        };
        let core = AudioEditorCore::new(root.clone(), cache);
        install_complete_source(&core, &meta, &payload);
        core.open_source("own-1").unwrap();
        assert!(core.decode_chunk("own-1", 0).is_some());
        core.sync_owner_pins("view:own-1", &[("own-1".into(), 0)])
            .unwrap();
        core.sync_owner_pins("playback:c1", &[("own-1".into(), 0)])
            .unwrap();
        {
            let mem = core.pcm_mem.lock().unwrap();
            assert_eq!(mem.ref_count("own-1:0"), 2);
        }
        core.release_owner("view:own-1");
        {
            let mut mem = core.pcm_mem.lock().unwrap();
            assert_eq!(mem.ref_count("own-1:0"), 1);
            assert!(mem.get("own-1:0").is_some());
        }
        core.release_owner("playback:c1");
        {
            let mut mem = core.pcm_mem.lock().unwrap();
            assert_eq!(mem.ref_count("own-1:0"), 0);
            assert!(mem.get("own-1:0").is_none());
        }
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }

    #[test]
    fn closed_episode_peaks_stay_within_disk_budget_lru() {
        let payload = wav_bytes(48000, 1, 2.0, 550.0);
        let md5 = md5_hex(&payload);
        // First measure one compressed peaks file size with default budgets.
        let (probe_root, probe_cache) = temp_dirs("peaks_probe");
        let probe = AudioEditorCore::new(probe_root.clone(), probe_cache.clone());
        let probe_meta = SourceMeta {
            file_id: "probe".into(),
            name: "probe.wav".into(),
            size_bytes: payload.len() as u64,
            md5: md5.clone(),
        };
        install_complete_source(&probe, &probe_meta, &payload);
        probe.open_source("probe").unwrap();
        assert!(probe.build_peaks_step("probe", &[0, 1]).unwrap().fully_ready);
        probe.release_all();
        let one_peaks = probe.disk.total_bytes("peaks");
        assert!(one_peaks > 0);
        let _ = fs::remove_dir_all(probe_root.parent().unwrap());

        // Budget for exactly one peaks file: closing episode N keeps only its
        // peaks and evicts the previous one (LRU), always within budget.
        let (root, cache) = temp_dirs("peaks_budget_loop");
        let core = AudioEditorCore::with_budgets(
            root.clone(),
            cache.clone(),
            8 * 1024 * 1024,
            8 * 1024 * 1024,
            8 * 1024 * 1024,
            one_peaks,
            1024 * 1024,
        );
        let mut last_peaks: Option<PathBuf> = None;
        for i in 0..3 {
            let id = format!("peaks-ep-{i}");
            let meta = SourceMeta {
                file_id: id.clone(),
                name: "p.wav".into(),
                size_bytes: payload.len() as u64,
                md5: md5.clone(),
            };
            install_complete_source(&core, &meta, &payload);
            core.open_source(&id).unwrap();
            assert!(core.build_peaks_step(&id, &[0, 1]).unwrap().fully_ready);
            let peaks_path = core.disk.peaks_path(&id, meta.size_bytes, &meta.md5);
            assert!(peaks_path.exists());
            core.release_all();
            assert!(peaks_path.exists(), "latest closed episode peaks kept");
            if let Some(prev) = last_peaks.take() {
                assert!(!prev.exists(), "older peaks evicted by budget LRU");
            }
            last_peaks = Some(peaks_path);
            assert!(
                core.disk.total_bytes("peaks") <= one_peaks,
                "peaks disk {} > budget {}",
                core.disk.total_bytes("peaks"),
                one_peaks
            );
        }
        assert_eq!(core.disk.entry_count("peaks"), 1);
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }
