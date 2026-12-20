use std::fs;
use std::sync::Arc;
use std::time::Duration;

use crate::audio_editor::core::CoreProvider;
use crate::audio_editor::engine::{EngineConfig, EngineTrack};
use crate::audio_editor::pcm_cache::{
    DEFAULT_PCM_DISK_BUDGET_BYTES, DEFAULT_PCM_MEMORY_BUDGET_BYTES,
    DEFAULT_PEAKS_DISK_BUDGET_BYTES, DEFAULT_SEEK_DISK_BUDGET_BYTES,
};
use crate::audio_editor::source::{SourceMeta, DEFAULT_SOURCE_DISK_BUDGET_BYTES};
use crate::audio_editor::{AudioEditorCore, SourceRefCount};

use super::{md5_hex, process_memory_bytes, temp_dirs, tree_bytes, tree_files};
    /// Phase 5 benchmark (run explicitly): 10 consecutive episodes through the
    /// real cache/decode/peaks/edit/export/release pipeline with real fixtures.
    /// `cargo test --lib audio_editor::tests::bench::bench_cache_loop_10_episodes -- --ignored --nocapture`
    #[tokio::test(flavor = "current_thread")]
    #[ignore]
    async fn bench_cache_loop_10_episodes() {
        use crate::audio_editor::engine::{EngineClip, StretchPreset};
        use crate::audio_editor::export::{render_export, ExportOptions, ExportRenderRequest};
        use crate::audio_editor::source::MIN_CHUNK_SIZE;

        let (root, cache) = temp_dirs("bench10");
        let export_dir = cache.join("exports");
        fs::create_dir_all(&export_dir).unwrap();
        let core = Arc::new(AudioEditorCore::new(root.clone(), cache.clone()));

        let flac = include_bytes!("../fixtures/tone.flac").to_vec();
        let mp3 = include_bytes!("../fixtures/tone.mp3").to_vec();
        let md5_flac = md5_hex(&flac);
        let md5_mp3 = md5_hex(&mp3);
        let flac_len = flac.len() as u64;
        let mp3_len = mp3.len() as u64;

        let server = tiny_http::Server::http("127.0.0.1:0").unwrap();
        let port = server.server_addr().to_ip().unwrap().port();
        let base_url = format!("http://127.0.0.1:{port}");
        let (stop_tx, stop_rx) = std::sync::mpsc::channel::<()>();
        let server_thread = std::thread::spawn(move || {
            let flac = flac;
            let mp3 = mp3;
            loop {
                if stop_rx.try_recv().is_ok() {
                    break;
                }
                if let Ok(Some(req)) = server.recv_timeout(Duration::from_millis(20)) {
                    let url = req.url().to_string();
                    let body = if url.contains("-dub") { &mp3 } else { &flac };
                    let range = req
                        .headers()
                        .iter()
                        .find(|h| {
                            h.field.as_str().as_str().eq_ignore_ascii_case("range")
                        })
                        .map(|h| h.value.as_str().to_string())
                        .unwrap_or_default();
                    let rest = range.trim_start_matches("bytes=");
                    let (start, end) = rest.split_once('-').unwrap_or(("0", "0"));
                    let start: usize = start.parse().unwrap_or(0);
                    let end: usize = end
                        .parse()
                        .unwrap_or(body.len().saturating_sub(1))
                        .min(body.len().saturating_sub(1));
                    let slice = body[start..=end].to_vec();
                    let resp = tiny_http::Response::from_data(slice)
                        .with_status_code(206)
                        .with_header(
                            tiny_http::Header::from_bytes(
                                &b"Content-Range"[..],
                                format!("bytes {start}-{end}/{}", body.len()).as_bytes(),
                            )
                            .unwrap(),
                        );
                    let _ = req.respond(resp);
                }
            }
        });

        let (mut baseline_ws, _) = process_memory_bytes();
        if baseline_ws == 0 {
            baseline_ws = 0;
        }
        let mut max_ws = baseline_ws;
        let mut process_peak_ws = baseline_ws;
        let mut max_pcm_ram = 0usize;
        let mut max_source_disk = 0u64;
        let mut max_pcm_disk = 0u64;
        let mut max_peaks_disk = 0u64;
        let mut max_seek_disk = 0u64;
        let mut max_episode_cache_total = 0u64;
        let mut first_episode_peak_ws = 0u64;
        let episodes = 10usize;
        for episode in 0..episodes {
            let src_id = format!("bench-{episode}-src");
            let dub_id = format!("bench-{episode}-dub");
            let src_meta = SourceMeta {
                file_id: src_id.clone(),
                name: "tone.flac".into(),
                size_bytes: flac_len,
                md5: md5_flac.clone(),
            };
            let dub_meta = SourceMeta {
                file_id: dub_id.clone(),
                name: "tone.mp3".into(),
                size_bytes: mp3_len,
                md5: md5_mp3.clone(),
            };
            for meta in [&src_meta, &dub_meta] {
                let downloaded = core
                    .download_chunk_with_base(meta, Some(MIN_CHUNK_SIZE), 0, "tok", &base_url)
                    .await
                    .unwrap();
                assert!(downloaded.complete);
            }
            core.sync_source_refs(&[
                SourceRefCount {
                    source_id: src_id.clone(),
                    count: 1,
                },
                SourceRefCount {
                    source_id: dub_id.clone(),
                    count: 1,
                },
            ])
            .unwrap();
            let src_info = core.open_source(&src_id).unwrap();
            let dub_info = core.open_source(&dub_id).unwrap();
            for info in [&src_info, &dub_info] {
                let sr = info.sample_rate.max(1);
                let chunks = (info.duration_frames + u64::from(sr) - 1) / u64::from(sr);
                for idx in 0..chunks {
                    assert!(core.decode_chunk(&info.source_id, idx).is_some());
                }
                let indices: Vec<u64> = (0..chunks).collect();
                let progress = core.build_peaks_step(&info.source_id, &indices).unwrap();
                assert!(progress.fully_ready);
                let view: Vec<u64> = indices.iter().take(2).copied().collect();
                core.set_view_pins(&info.source_id, &view).unwrap();
                core.sync_owner_pins(
                    &format!("playback:clip-{}", info.source_id),
                    &[(info.source_id.clone(), 0)],
                )
                .unwrap();
            }
            {
                let mem = core.pcm_mem.lock().unwrap();
                assert_eq!(mem.ref_count(&format!("{src_id}:0")), 2);
                assert_eq!(mem.ref_count(&format!("{dub_id}:0")), 2);
            }

            let project_sr = 48000u32;
            let clip_frames = 24000u64; // 0.5s export, keeps 10x4 formats quick
            let config = EngineConfig {
                sample_rate: project_sr,
                tracks: vec![
                    EngineTrack {
                        id: "t-src".into(),
                        volume_db: 0.0,
                        muted: false,
                        solo: false,
                        channels: src_info.channels,
                    },
                    EngineTrack {
                        id: "t-dub".into(),
                        volume_db: 0.0,
                        muted: false,
                        solo: false,
                        channels: dub_info.channels,
                    },
                ],
                clips: vec![
                    EngineClip {
                        id: "c-src".into(),
                        track_id: "t-src".into(),
                        source_id: src_id.clone(),
                        start_frame: 0,
                        duration_frames: clip_frames,
                        offset_frames: 0,
                        stretch: 1.0,
                        pitch_semitones: 0.0,
                        source_sample_rate: src_info.sample_rate,
                        formant_compensation: None,
                    },
                    EngineClip {
                        id: "c-dub".into(),
                        track_id: "t-dub".into(),
                        source_id: dub_id.clone(),
                        start_frame: 0,
                        duration_frames: clip_frames,
                        offset_frames: 0,
                        stretch: 1.0,
                        pitch_semitones: 0.0,
                        source_sample_rate: dub_info.sample_rate,
                        formant_compensation: None,
                    },
                ],
                formant_compensation: false,
                stretch_preset: StretchPreset::Speech,
            };
            let mut export_bytes = 0u64;
            let mut snapped_export_peak = 0u64;
            for (fmt, bit_depth) in [("wav", 16u32), ("flac", 24), ("mp3", 16), ("m4a", 16)] {
                let options = ExportOptions {
                    format: fmt.to_string(),
                    channels: "stereo".to_string(),
                    output_channels: 2,
                    channel_matrix: None,
                    sample_rate: project_sr,
                    bit_depth,
                    bit_rate_mode: "constant".to_string(),
                    quality: 2,
                    bitrate_kbps: 128,
                    flac_level: 1,
                };
                let request = ExportRenderRequest {
                    config: config.clone(),
                    options,
                };
                let out_path = export_dir.join(format!("bench-{episode}-{episode}.{fmt}"));
                let provider = CoreProvider { core: core.clone() };
                let artifact = render_export(&provider, &request, &out_path).unwrap();
                assert_eq!(artifact.format, fmt);
                assert!(artifact.size_bytes > 0);
                export_bytes += artifact.size_bytes;
                snapped_export_peak = snapped_export_peak.max(tree_bytes(&export_dir));
                // Success/skip deletes the temp artifact immediately.
                let _ = fs::remove_file(&out_path);
            }

            // Release pins and take "during episode" measurements.
            let (ws, peak_ws) = process_memory_bytes();
            let pcm_ram_used = core.pcm_mem.lock().unwrap().used_bytes();
            let source_disk = core.source_cache.total_bytes();
            let pcm_disk = core.disk.total_bytes("pcm");
            let peaks_disk = core.disk.total_bytes("peaks");
            let seek_disk = core.disk.total_bytes("seek");
            let actual_pcm_disk = tree_bytes(&cache.join("pcm"));
            let actual_peaks_disk = tree_bytes(&cache.join("peaks"));
            let actual_seek_disk = tree_bytes(&cache.join("seek"));
            let sources_dir = root.join("sources");
            let source_index_bytes = fs::metadata(sources_dir.join("index.json"))
                .map(|m| m.len())
                .unwrap_or(0);
            let actual_source_disk = tree_bytes(&sources_dir) - source_index_bytes;
            let episode_total = source_disk + pcm_disk + peaks_disk + seek_disk;
            assert_eq!(pcm_disk, actual_pcm_disk, "index matches PCM files on disk");
            assert_eq!(peaks_disk, actual_peaks_disk, "index matches peaks files on disk");
            assert_eq!(seek_disk, actual_seek_disk, "index matches seek files on disk");
            assert_eq!(source_disk, actual_source_disk, "source index matches disk");
            assert!(pcm_ram_used <= DEFAULT_PCM_MEMORY_BUDGET_BYTES);
            assert!(pcm_disk <= DEFAULT_PCM_DISK_BUDGET_BYTES);
            assert!(peaks_disk <= DEFAULT_PEAKS_DISK_BUDGET_BYTES);
            assert!(seek_disk <= DEFAULT_SEEK_DISK_BUDGET_BYTES);
            assert!(source_disk <= DEFAULT_SOURCE_DISK_BUDGET_BYTES);
            max_ws = max_ws.max(ws);
            process_peak_ws = process_peak_ws.max(peak_ws);
            max_pcm_ram = max_pcm_ram.max(pcm_ram_used);
            max_source_disk = max_source_disk.max(source_disk);
            max_pcm_disk = max_pcm_disk.max(pcm_disk);
            max_peaks_disk = max_peaks_disk.max(peaks_disk);
            max_seek_disk = max_seek_disk.max(seek_disk);
            max_episode_cache_total = max_episode_cache_total.max(episode_total);
            if episode == 0 {
                first_episode_peak_ws = ws;
            }

            let src_file = core.source_cache.source_path(&src_meta);
            let dub_file = core.source_cache.source_path(&dub_meta);
            let src_peaks = core
                .disk
                .peaks_path(&src_id, src_meta.size_bytes, &src_meta.md5);
            let dub_peaks = core
                .disk
                .peaks_path(&dub_id, dub_meta.size_bytes, &dub_meta.md5);
            let src_chunk = core
                .disk
                .chunk_path(&src_id, src_meta.size_bytes, &src_meta.md5, 0);
            let src_seek = core
                .disk
                .seek_path(&src_id, src_meta.size_bytes, &src_meta.md5);
            assert!(src_file.exists() && dub_file.exists());
            assert!(src_peaks.exists() && src_chunk.exists() && src_seek.exists());

            let mode = if episode % 2 == 0 {
                // Deleting the last clip: refcount 0 releases everything.
                core.sync_source_refs(&[]).unwrap();
                assert!(!src_file.exists() && !dub_file.exists());
                assert!(!src_peaks.exists() && !dub_peaks.exists());
                assert!(!src_chunk.exists() && !src_seek.exists());
                assert_eq!(core.disk.total_bytes("pcm"), 0);
                assert_eq!(core.disk.total_bytes("seek"), 0);
                if episode == 0 {
                    // No earlier closed episode kept peaks -> disk is empty.
                    assert_eq!(core.disk.total_bytes("peaks"), 0);
                }
                assert!(core.disk.total_bytes("peaks") <= DEFAULT_PEAKS_DISK_BUDGET_BYTES);
                "sync-zero"
            } else {
                // Closing/switching the editor: release PCM RAM + source/PCM/seek
                // disk caches; peaks stay in the disk LRU budget.
                core.release_all();
                assert!(!src_file.exists() && !dub_file.exists());
                assert!(!src_chunk.exists() && !src_seek.exists());
                assert!(src_peaks.exists(), "peaks cached across editor close");
                assert_eq!(core.disk.total_bytes("pcm"), 0);
                assert_eq!(core.disk.total_bytes("seek"), 0);
                assert!(core.disk.total_bytes("peaks") <= DEFAULT_PEAKS_DISK_BUDGET_BYTES);
                "dispose"
            };
            assert_eq!(core.pcm_mem.lock().unwrap().used_bytes(), 0);
            assert_eq!(core.pcm_mem.lock().unwrap().len(), 0);
            assert_eq!(core.source_cache.entry_count(), 0);
            assert_eq!(core.source_cache.total_bytes(), 0);
            assert!(core.inflight.lock().unwrap().is_empty());
            let (after_ws, _) = process_memory_bytes();
            let after_source = core.source_cache.total_bytes();
            let after_pcm = core.disk.total_bytes("pcm");
            let after_peaks = core.disk.total_bytes("peaks");
            let after_seek = core.disk.total_bytes("seek");
            let after_total = after_source + after_pcm + after_peaks + after_seek;
            eprintln!(
                "episode {:02}: during ws={} MiB pcm_ram={} B source={} B pcm_disk={} B peaks={} B seek={} B total={} B export_bytes={} B export_dir_peak={} B | release={} after ws={} MiB source={} B pcm_disk={} B peaks={} B seek={} B total={} B",
                episode,
                ws / (1024 * 1024),
                pcm_ram_used,
                source_disk,
                pcm_disk,
                peaks_disk,
                seek_disk,
                episode_total,
                export_bytes,
                snapped_export_peak,
                mode,
                after_ws / (1024 * 1024),
                after_source,
                after_pcm,
                after_peaks,
                after_seek,
                after_total
            );
            assert!(after_source == 0 && after_pcm == 0 && after_seek == 0);
        }

        let _ = stop_tx.send(());
        let _ = server_thread.join();
        let (final_ws, _) = process_memory_bytes();
        let final_peaks = core.disk.total_bytes("peaks");
        let final_peaks_files = tree_files(&cache.join("peaks"));
        let final_cache_files = tree_files(&cache);
        core.release_all();
        // After final dispose source files gone; peaks still within budget.
        assert_eq!(core.source_cache.total_bytes(), 0);
        assert_eq!(core.disk.total_bytes("pcm"), 0);
        assert_eq!(core.disk.total_bytes("seek"), 0);
        assert!(final_peaks <= DEFAULT_PEAKS_DISK_BUDGET_BYTES);
        eprintln!(
            "BENCH SUMMARY episodes={} baseline_ws={} MiB final_ws={} MiB max_ws={} MiB episode0_ws={} MiB process_peak_ws={} MiB max_pcm_ram={} B max_source_disk={} B max_pcm_disk={} B max_peaks_disk={} B max_seek_disk={} B max_episode_cache_total={} B final_peaks_disk={} B final_peaks_files={} total_cache_files_before_cleanup={} budgets_pcm_ram={} pcm_disk={} peaks_disk={} seek_disk={} source_disk={}",
            episodes,
            baseline_ws / (1024 * 1024),
            final_ws / (1024 * 1024),
            max_ws / (1024 * 1024),
            first_episode_peak_ws / (1024 * 1024),
            process_peak_ws / (1024 * 1024),
            max_pcm_ram,
            max_source_disk,
            max_pcm_disk,
            max_peaks_disk,
            max_seek_disk,
            max_episode_cache_total,
            final_peaks,
            final_peaks_files,
            final_cache_files,
            DEFAULT_PCM_MEMORY_BUDGET_BYTES,
            DEFAULT_PCM_DISK_BUDGET_BYTES,
            DEFAULT_PEAKS_DISK_BUDGET_BYTES,
            DEFAULT_SEEK_DISK_BUDGET_BYTES,
            DEFAULT_SOURCE_DISK_BUDGET_BYTES
        );
        let _ = fs::remove_dir_all(root.parent().unwrap());
    }
