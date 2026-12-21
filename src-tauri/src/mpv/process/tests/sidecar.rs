use super::*;
use std::path::Path;

// --- Sidecar candidate resolution -------------------------------------------

/// Fresh per-test directory (pid + tag, like `src/tests.rs`).
fn temp_scope_dir(tag: &str) -> PathBuf {
    let dir =
        std::env::temp_dir().join(format!("drplay_mpv_resolve_{}_{}", std::process::id(), tag));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).expect("test fixture dir must be creatable");
    dir
}

/// A sparse file of `len` bytes. `set_len` on Windows extends the file without
/// writing the bytes, so a "100 MiB exe" costs nothing in disk or time.
fn sparse_file(path: &Path, len: u64) {
    let file = std::fs::File::create(path).expect("fixture file must be creatable");
    file.set_len(len).expect("fixture file must be extendable");
}

#[test]
fn a_valid_candidate_wins_and_is_returned_verbatim() {
    let dir = temp_scope_dir("first_valid");
    let first = dir.join("first").join("mpv.exe");
    std::fs::create_dir_all(first.parent().unwrap()).unwrap();
    sparse_file(&first, MPV_EXE_BYTE_FLOOR);
    let second = dir.join("second").join("mpv.exe");
    std::fs::create_dir_all(second.parent().unwrap()).unwrap();
    sparse_file(&second, MPV_EXE_BYTE_FLOOR);

    let resolved = resolve_mpv_exe_in(vec![first.clone(), second])
        .expect("the first valid candidate must resolve");
    assert_eq!(
        resolved, first,
        "the FIRST valid candidate must win, in order"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_too_small_candidate_is_skipped_and_the_next_valid_one_wins() {
    let dir = temp_scope_dir("too_small");
    let truncated = dir.join("truncated.mpv.exe");
    sparse_file(&truncated, MPV_EXE_BYTE_FLOOR.saturating_sub(1));
    let valid = dir.join("valid.mpv.exe");
    sparse_file(&valid, MPV_EXE_BYTE_FLOOR);

    let resolved = resolve_mpv_exe_in(vec![truncated, valid.clone()])
        .expect("a truncated download must be skipped, not launched");
    assert_eq!(resolved, valid);

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_missing_candidate_is_skipped_and_the_next_valid_one_wins() {
    let dir = temp_scope_dir("missing");
    let missing = dir.join("does-not-exist.mpv.exe");
    let valid = dir.join("valid.mpv.exe");
    sparse_file(&valid, MPV_EXE_BYTE_FLOOR);

    let resolved = resolve_mpv_exe_in(vec![missing, valid.clone()])
        .expect("a missing candidate must be skipped");
    assert_eq!(resolved, valid);

    let _ = std::fs::remove_dir_all(&dir);
}

/// Nothing usable: the error is the actionable, user-facing one -- it names the
/// Settings location, the optional download and the override, and never tells
/// an end user to run a build script.
#[test]
fn the_no_candidate_error_is_actionable_and_never_a_build_instruction() {
    let dir = temp_scope_dir("none");
    let truncated = dir.join("truncated.mpv.exe");
    sparse_file(&truncated, 1);
    let missing = dir.join("missing.mpv.exe");

    let error =
        resolve_mpv_exe_in(vec![truncated, missing]).expect_err("no usable candidate must fail");
    assert!(
        error.starts_with(FALLBACK_NOT_INSTALLED_SLUG),
        "the error must carry the stable slug for Slice 3/5, got: {error}"
    );
    assert!(
        error.contains("Settings > Playback > Fallback engine"),
        "got: {error}"
    );
    assert!(error.contains("optional"), "got: {error}");
    assert!(error.contains(MPV_EXE_ENV), "got: {error}");
    assert!(
        error.contains("missing"),
        "the rejection reasons must be reported, got: {error}"
    );
    assert!(
        error.contains("below the"),
        "the too-small reason must be reported, got: {error}"
    );
    if !cfg!(debug_assertions) {
        assert!(
            !error.contains("fetch-mpv"),
            "a release build must never tell an end user to run a build script, got: {error}"
        );
    }

    let _ = std::fs::remove_dir_all(&dir);
}

/// An explicit override is authoritative: set-but-unusable is a DISTINCT error,
/// and no other candidate on disk may be silently substituted.
#[test]
fn an_invalid_override_is_a_distinct_error_and_never_falls_through() {
    let dir = temp_scope_dir("bad_override");
    let override_path = dir.join("typo.mpv.exe");
    sparse_file(&override_path, MPV_EXE_BYTE_FLOOR.saturating_sub(1));
    let perfectly_good = dir.join("installed.mpv.exe");
    sparse_file(&perfectly_good, MPV_EXE_BYTE_FLOOR);

    let error = resolve_mpv_exe_with(
        Some(override_path.clone()),
        Some(perfectly_good),
        Vec::new(),
    )
    .expect_err("an unusable explicit override must fail even when another candidate exists");
    assert!(
        error.starts_with(FALLBACK_OVERRIDE_INVALID_SLUG),
        "the override error must be distinguishable, got: {error}"
    );
    assert!(error.contains(MPV_EXE_ENV), "got: {error}");
    assert!(
        error.contains(&override_path.display().to_string()),
        "the error must name the bad path, got: {error}"
    );
    assert!(
        !error.starts_with(FALLBACK_NOT_INSTALLED_SLUG),
        "the user must be told the override is wrong, not that nothing is installed, got: {error}"
    );

    let _ = std::fs::remove_dir_all(&dir);
}

#[test]
fn a_valid_override_wins_over_every_discovered_candidate() {
    let dir = temp_scope_dir("good_override");
    let override_path = dir.join("custom.mpv.exe");
    sparse_file(&override_path, MPV_EXE_BYTE_FLOOR);
    let installed = dir.join("installed.mpv.exe");
    sparse_file(&installed, MPV_EXE_BYTE_FLOOR);

    let resolved = resolve_mpv_exe_with(Some(override_path.clone()), Some(installed), Vec::new())
        .expect("a valid override must resolve");
    assert_eq!(resolved, override_path, "the explicit choice must win");

    let _ = std::fs::remove_dir_all(&dir);
}

/// The installed per-user fallback is only offered when `status_for` would call
/// it `Installed`; a stub at the pinned path is not.
#[test]
fn a_stub_at_the_installed_path_is_not_offered() {
    use crate::playback_runtime::{metadata, status};

    let root = temp_scope_dir("installed_stub");
    let installed = status::engine_exe_path(&root, metadata::MPV_VERSION);
    std::fs::create_dir_all(installed.parent().unwrap()).unwrap();
    sparse_file(&installed, MPV_EXE_BYTE_FLOOR);
    assert!(
        installed_sidecar_path(&root).is_none(),
        "a size-valid stub without a Windows version resource must not be installed"
    );

    let _ = std::fs::remove_dir_all(&root);
}

/// `externalBin` is empty in this experiment, so nothing renames the bundled
/// `mpv-x86_64-pc-windows-msvc.exe`; the dev layout must accept BOTH names.
/// This walks a synthetic workspace booted from a `deps/` directory, mirroring
/// `cargo test`'s layout.
#[test]
fn dev_candidates_accept_both_the_staged_and_the_bundled_name() {
    for name in [MPV_EXE_NAME, MPV_EXE_BUNDLED_NAME] {
        let workspace = temp_scope_dir(&format!("dev_bin_{name}"));
        let repo = workspace.join("repo");
        // `looks_like_repo` gates the bin/ walk on this marker.
        std::fs::create_dir_all(repo.join("src-tauri")).unwrap();
        let bin = repo.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        sparse_file(&bin.join(name), MPV_EXE_BYTE_FLOOR);

        let exe_dir = repo
            .join("src-tauri")
            .join("target")
            .join("release")
            .join("deps");
        std::fs::create_dir_all(&exe_dir).unwrap();

        let candidates = dev_candidates(&exe_dir);
        let resolved = resolve_mpv_exe_in(candidates.clone())
            .unwrap_or_else(|error| panic!("the dev {name} candidate must resolve: {error}"));
        assert_eq!(resolved, bin.join(name));
        assert!(
            candidates.contains(&bin.join(MPV_EXE_NAME))
                && candidates.contains(&bin.join(MPV_EXE_BUNDLED_NAME)),
            "both bundled names must be tried, got: {candidates:?}"
        );

        let _ = std::fs::remove_dir_all(&workspace);
    }
}

/// A production install lives under `C:\Program Files\...`; no ancestor of it
/// is this repository, so the `bin/` walk must contribute nothing there.
#[test]
fn dev_candidates_ignore_bin_directories_outside_a_repo() {
    let workspace = temp_scope_dir("outside_repo");
    let install_dir = workspace.join("Program Files").join("DrPlay");
    std::fs::create_dir_all(&install_dir).unwrap();
    // An unrelated bin/mpv.exe next to the install must never be picked up.
    let stray_bin = workspace.join("bin");
    std::fs::create_dir_all(&stray_bin).unwrap();
    sparse_file(&stray_bin.join(MPV_EXE_NAME), MPV_EXE_BYTE_FLOOR);

    let candidates = dev_candidates(&install_dir);
    assert!(
        !candidates.contains(&stray_bin.join(MPV_EXE_NAME)),
        "a non-repo ancestor's bin/ must not be a candidate, got: {candidates:?}"
    );
    // Every `bin/` candidate that did survive must belong to an ancestor that
    // actually looks like this repository (the temp dir can itself live inside
    // a checkout, so the assertion is a property, not an exact list).
    for candidate in &candidates {
        if candidate == &install_dir.join(MPV_EXE_NAME) {
            continue;
        }
        let bin = candidate.parent().expect("a candidate has a parent");
        let repo = bin.parent().expect("bin/ has a parent");
        assert!(
            repo.join("Cargo.toml").is_file() || repo.join("src-tauri").is_dir(),
            "only a repo ancestor may contribute a bin/ candidate, got: {}",
            candidate.display()
        );
    }
    assert_eq!(
        candidates.last(),
        Some(&install_dir.join(MPV_EXE_NAME)),
        "the beside-the-exe step must be the last resort, got: {candidates:?}"
    );

    let _ = std::fs::remove_dir_all(&workspace);
}
