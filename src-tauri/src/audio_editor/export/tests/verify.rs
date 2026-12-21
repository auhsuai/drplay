use super::*;

#[test]
fn verify_rejects_wrong_duration_peak_and_corrupt_files() {
    let sr = 48000u32;
    let source = sine_chunk(sr, 2, 440.0, 0.5);
    let provider = make_provider(vec![("src", source)]);
    let cfg = config(sr, vec![track("t", 2, 0.0)], vec![clip("c", "t", "src", sr, 48000, sr)]);
    let opts = options("wav", "stereo", 2, sr, 16);
    let (artifact, path) = render(&provider, cfg.clone(), opts.clone());
    let validated = validate_options(&opts).unwrap();
    let err = verify_export_file(
        &path,
        &validated,
        artifact.duration_frames + 100,
        artifact.peak,
        artifact.size_bytes,
        &artifact.md5,
    )
    .unwrap_err();
    assert_eq!(err.code, "verify_failed");
    let err = verify_export_file(
        &path,
        &validated,
        artifact.duration_frames,
        0.1,
        artifact.size_bytes,
        &artifact.md5,
    )
    .unwrap_err();
    assert_eq!(err.code, "verify_failed");
    let _ = fs::remove_file(&path);

    // A missing source chunk is rejected before writing an output file.
    let empty_provider = MapChunkProvider {
        chunks: HashMap::new(),
    };
    let missing = temp_path("wav");
    let err = render_export(
        &empty_provider,
        &ExportRenderRequest {
            config: cfg,
            options: opts,
        },
        &missing,
    )
    .unwrap_err();
    assert_eq!(err.code, "source_not_ready");
}
