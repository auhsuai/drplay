use super::*;

/// The pull complement (`video_host_first_frame_presented`, player/mod.rs)
/// must answer false while no render surface exists — no engine spawned,
/// headless engine, or the legacy engine — so the frontend keeps waiting for
/// the push event exactly like before the pull existed. The `true` case needs
/// a real composition surface and is covered by the runtime verification, not
/// by this process-local test.
#[test]
fn first_frame_pull_is_false_without_a_render_surface() {
    let _serial = serial();
    assert!(!super::super::video_surface_first_frame_presented());
}

// --- Engine preference / startup decision (pure, env-free) ------------------

/// libmpv is the default; only the explicit legacy aliases (trimmed,
/// case-insensitive) opt into the sidecar.
#[test]
fn preferred_engine_defaults_to_libmpv_and_only_legacy_aliases_opt_out() {
    assert_eq!(preferred_engine_from(None), ActiveEngine::Libmpv);
    assert_eq!(preferred_engine_from(Some("libmpv")), ActiveEngine::Libmpv);
    assert_eq!(preferred_engine_from(Some("anything-else")), ActiveEngine::Libmpv);
    assert_eq!(preferred_engine_from(Some("")), ActiveEngine::Libmpv);
    assert_eq!(preferred_engine_from(Some("legacy")), ActiveEngine::Legacy);
    assert_eq!(preferred_engine_from(Some(" LEGACY ")), ActiveEngine::Legacy);
    assert_eq!(preferred_engine_from(Some("sidecar")), ActiveEngine::Legacy);
    assert_eq!(preferred_engine_from(Some(" SIDECAR ")), ActiveEngine::Legacy);
}

/// The whole startup truth table, over the two probes. `Legacy` now requires a
/// usable sidecar: with the installer no longer shipping mpv.exe, a libmpv
/// failure without one used to claim `Legacy` and then fail at spawn.
#[test]
fn startup_engine_is_exact_over_preference_libmpv_and_sidecar_availability() {
    // libmpv preferred and ready: the sidecar's presence is irrelevant.
    assert_eq!(startup_engine(ActiveEngine::Libmpv, true, false), ActiveEngine::Libmpv);
    assert_eq!(startup_engine(ActiveEngine::Libmpv, true, true), ActiveEngine::Libmpv);
    // libmpv preferred but unavailable: the sidecar may take over only if it
    // actually exists.
    assert_eq!(startup_engine(ActiveEngine::Libmpv, false, true), ActiveEngine::Legacy);
    assert_eq!(
        startup_engine(ActiveEngine::Libmpv, false, false),
        ActiveEngine::Unavailable(UnavailableReason::LibmpvFailedNoSidecar)
    );
    // Sidecar explicitly requested: never falls through to libmpv, and a
    // missing sidecar is reported, not silently ignored.
    assert_eq!(startup_engine(ActiveEngine::Legacy, true, true), ActiveEngine::Legacy);
    assert_eq!(startup_engine(ActiveEngine::Legacy, false, true), ActiveEngine::Legacy);
    assert_eq!(
        startup_engine(ActiveEngine::Legacy, true, false),
        ActiveEngine::Unavailable(UnavailableReason::SidecarRequestedButMissing)
    );
    assert_eq!(
        startup_engine(ActiveEngine::Legacy, false, false),
        ActiveEngine::Unavailable(UnavailableReason::SidecarRequestedButMissing)
    );
}

/// The failure states are never `Legacy`, and never `Libmpv`: both must route
/// to the actionable "install the fallback" error instead of pretending an
/// engine is up.
#[test]
fn unavailable_states_never_impersonate_a_working_engine() {
    let both_missing = ActiveEngine::Unavailable(UnavailableReason::LibmpvFailedNoSidecar);
    assert_ne!(both_missing, ActiveEngine::Legacy);
    assert_ne!(both_missing, ActiveEngine::Libmpv);

    let requested_missing =
        ActiveEngine::Unavailable(UnavailableReason::SidecarRequestedButMissing);
    assert_ne!(requested_missing, ActiveEngine::Legacy);
    assert_ne!(requested_missing, ActiveEngine::Libmpv);
    assert_ne!(
        requested_missing, both_missing,
        "an explicit request that cannot be honoured must stay distinguishable"
    );
}
