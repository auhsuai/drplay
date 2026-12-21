//! The only three IPC entry points for the optional fallback engine.
//!
//! Scope is deliberately narrow:
//!
//! * [`get_mpv_fallback_status`] reads the settled on-disk state and the
//!   engine facts. It never touches the network and never changes the engine.
//! * [`install_mpv_fallback`] downloads/verifies/installs, forwards progress as
//!   a Tauri event, and returns the re-queried status.
//! * [`remove_mpv_fallback`] deletes the installed version directory and
//!   returns the re-queried status. It shares the install slot, so it can never
//!   race an install.
//!
//! There is deliberately **no** command that switches the active engine at
//! runtime: `ACTIVE_ENGINE` and the player `LIFECYCLE_GATE`/`ENGINE` slots are
//! process-lifetime singletons with no mid-session teardown story, so a switch
//! belongs to the next process, not to this slice.
//!
//! ## Wire contract (frozen for Slice 5)
//!
//! ```text
//! get_mpv_fallback_status() -> FallbackStatusDto           (camelCase)
//! install_mpv_fallback()    -> FallbackStatusDto           (camelCase)
//! remove_mpv_fallback()     -> FallbackStatusDto           (camelCase)
//!                           -> Err("<code>: <message>")    on failure
//!
//! engine -> "mpv-fallback-progress"                        (camelCase payload)
//! app    -> "mpv-fallback-changed"                         (FallbackStatusDto)
//! ```
//!
//! `stage` on the status DTO is one of `notInstalled | installed | invalid`.
//! The fourth value a UI will render, `checking`, is a frontend-local state
//! before the invoke resolves; the backend never reports it, because the
//! command answers with settled disk state.
//!
//! ## Error string contract
//!
//! Every `Err` is `"<FallbackError::code()>: <Display>"` (see
//! [`install_error_message`]). The code is a stable snake_case slug, so the
//! frontend branches on the prefix before the first `": "` and may render the
//! remainder verbatim. `AlreadyInProgress` in particular is re-entrancy, not a
//! failure: it means another install is already running in this process.

mod handlers;
mod mapping;
mod types;

pub use handlers::{get_mpv_fallback_status, install_mpv_fallback, remove_mpv_fallback};
#[allow(unused_imports)]
pub use mapping::{install_error_message, progress_dto, status_dto};
#[allow(unused_imports)]
pub use types::{
    EngineKind, FallbackProgressDto, FallbackStage, FallbackStatusDto, ProgressStage,
    UnavailableReasonDto, MPV_FALLBACK_CHANGED_EVENT, MPV_FALLBACK_PROGRESS_EVENT,
};

// `#[tauri::command]` generates wrapper/name macros in `handlers`; re-export
// them here so `generate_handler![playback_runtime::commands::<command>]`
// resolves the path.
pub(crate) use handlers::{
    __cmd__get_mpv_fallback_status, __cmd__install_mpv_fallback, __cmd__remove_mpv_fallback,
    __tauri_command_name_get_mpv_fallback_status, __tauri_command_name_install_mpv_fallback,
    __tauri_command_name_remove_mpv_fallback,
};

#[cfg(test)]
mod tests {
    use super::*;
    use super::handlers::remove_with_slot;
    use crate::playback_runtime::error::FallbackError;
    use crate::playback_runtime::install::status_for;
    use crate::playback_runtime::status::{FallbackProgress, FallbackStatus};
    use crate::player::{ActiveEngine, EngineState, UnavailableReason};
    use crate::playback_runtime::test_support::{temp_scope_dir, SLOT_LOCK};
    use crate::playback_runtime::status::engine_exe_path;
    use crate::playback_runtime::metadata;
    use std::path::PathBuf;

    fn engine(kind: ActiveEngine, sidecar: Option<&str>) -> EngineState {
        EngineState {
            engine: kind,
            sidecar_path: sidecar.map(PathBuf::from),
        }
    }

    fn libmpv() -> EngineState {
        engine(ActiveEngine::Libmpv, None)
    }

    // (1) DTO mapping: the three settled states.
    //
    // The full serialized strings are asserted, not just individual fields:
    // the whole point of a DTO is a stable wire shape, and a field silently
    // appearing or disappearing is exactly the regression this catches.
    #[test]
    fn status_dto_wire_shape_is_frozen() {
        let not_installed = status_dto(&FallbackStatus::NotInstalled, &libmpv());
        assert_eq!(
            serde_json::to_string(&not_installed).unwrap(),
            concat!(
                r#"{"stage":"notInstalled","engine":"libmpv","#,
                r#""pinnedVersion":"2026-10-18-fffe7a23a8"}"#
            )
        );

        let installed = status_dto(
            &FallbackStatus::Installed {
                version: "0.40.0.0".into(),
                path: r"C:\data\engines\mpv\v\mpv.exe".into(),
                size: 121_946_112,
            },
            &engine(ActiveEngine::Legacy, Some(r"C:\data\engines\mpv\v\mpv.exe")),
        );
        assert_eq!(
            serde_json::to_string(&installed).unwrap(),
            concat!(
                r#"{"stage":"installed","version":"0.40.0.0","#,
                r#""path":"C:\\data\\engines\\mpv\\v\\mpv.exe","#,
                r#""size":121946112,"engine":"legacy","#,
                r#""sidecarPath":"C:\\data\\engines\\mpv\\v\\mpv.exe","#,
                r#""pinnedVersion":"2026-10-18-fffe7a23a8"}"#
            )
        );

        let invalid = status_dto(
            &FallbackStatus::Invalid { reason: "the engine file is only 12 bytes".into() },
            &engine(
                ActiveEngine::Unavailable(UnavailableReason::LibmpvFailedNoSidecar),
                None,
            ),
        );
        assert_eq!(
            serde_json::to_string(&invalid).unwrap(),
            concat!(
                r#"{"stage":"invalid","reason":"the engine file is only 12 bytes","#,
                r#""engine":"unavailable","unavailableReason":"libmpvFailedNoSidecar","#,
                r#""pinnedVersion":"2026-10-18-fffe7a23a8"}"#
            )
        );
    }

    #[test]
    fn not_installed_maps_to_not_installed_stage() {
        let dto = status_dto(&FallbackStatus::NotInstalled, &libmpv());
        assert_eq!(dto.stage, FallbackStage::NotInstalled);
        assert_eq!(dto.version, None);
        assert_eq!(dto.path, None);
        assert_eq!(dto.size, None);
        assert_eq!(dto.reason, None);
        let json = serde_json::to_value(&dto).unwrap();
        assert_eq!(json["stage"], "notInstalled");
    }

    #[test]
    fn installed_maps_to_installed_stage_with_version_path_and_size() {
        let status = FallbackStatus::Installed {
            version: "0.40.0.0".into(),
            path: r"C:\data\engines\mpv\v\mpv.exe".into(),
            size: 121_946_112,
        };
        let dto = status_dto(&status, &libmpv());
        assert_eq!(dto.stage, FallbackStage::Installed);
        assert_eq!(dto.version.as_deref(), Some("0.40.0.0"));
        assert_eq!(dto.path.as_deref(), Some(r"C:\data\engines\mpv\v\mpv.exe"));
        assert_eq!(dto.size, Some(121_946_112));
        assert_eq!(dto.reason, None);

        let json = serde_json::to_value(&dto).unwrap();
        assert_eq!(json["stage"], "installed");
        assert_eq!(json["version"], "0.40.0.0");
        assert_eq!(json["size"], 121_946_112_u64);
        assert!(json.get("reason").is_none(), "installed must not carry a reason");
    }

    #[test]
    fn invalid_maps_to_invalid_stage_with_reason() {
        let status = FallbackStatus::Invalid { reason: "the engine file is only 12 bytes".into() };
        let dto = status_dto(&status, &libmpv());
        assert_eq!(dto.stage, FallbackStage::Invalid);
        assert_eq!(dto.reason.as_deref(), Some("the engine file is only 12 bytes"));
        assert_eq!(dto.version, None);
        assert_eq!(dto.size, None);
        let json = serde_json::to_value(&dto).unwrap();
        assert_eq!(json["stage"], "invalid");
        assert_eq!(json["reason"], "the engine file is only 12 bytes");
    }

    // (2) The pinned version is on every DTO, whatever the state.
    #[test]
    fn pinned_version_is_present_in_every_dto() {
        let states = [
            FallbackStatus::NotInstalled,
            FallbackStatus::Installed { version: "1.2.3.4".into(), path: "p".into(), size: 1 },
            FallbackStatus::Invalid { reason: "r".into() },
        ];
        for status in states {
            let dto = status_dto(&status, &libmpv());
            assert_eq!(dto.pinned_version, metadata::MPV_VERSION);
            let json = serde_json::to_value(&dto).unwrap();
            assert_eq!(
                json["pinnedVersion"],
                metadata::MPV_VERSION,
                "pinnedVersion must be on the wire for {status:?}"
            );
        }
    }

    // (3) Engine facts: the UI must not claim "active" from "installed".
    #[test]
    fn engine_facts_map_libmpv() {
        let dto = status_dto(&FallbackStatus::NotInstalled, &libmpv());
        assert_eq!(dto.engine, EngineKind::Libmpv);
        assert_eq!(dto.unavailable_reason, None);
        assert_eq!(dto.sidecar_path, None);
        assert_eq!(serde_json::to_value(&dto).unwrap()["engine"], "libmpv");
    }

    #[test]
    fn engine_facts_map_legacy_and_report_the_sidecar_path() {
        let state = engine(ActiveEngine::Legacy, Some(r"C:\data\engines\mpv\v\mpv.exe"));
        let dto = status_dto(&FallbackStatus::NotInstalled, &state);
        assert_eq!(dto.engine, EngineKind::Legacy);
        assert_eq!(dto.unavailable_reason, None);
        assert_eq!(dto.sidecar_path.as_deref(), Some(r"C:\data\engines\mpv\v\mpv.exe"));
        assert_eq!(serde_json::to_value(&dto).unwrap()["engine"], "legacy");
    }

    #[test]
    fn engine_facts_map_unavailable_with_each_reason() {
        let libmpv_failed = engine(
            ActiveEngine::Unavailable(UnavailableReason::LibmpvFailedNoSidecar),
            None,
        );
        let dto = status_dto(&FallbackStatus::NotInstalled, &libmpv_failed);
        assert_eq!(dto.engine, EngineKind::Unavailable);
        assert_eq!(
            dto.unavailable_reason,
            Some(UnavailableReasonDto::LibmpvFailedNoSidecar)
        );
        let json = serde_json::to_value(&dto).unwrap();
        assert_eq!(json["engine"], "unavailable");
        assert_eq!(json["unavailableReason"], "libmpvFailedNoSidecar");

        let requested = engine(
            ActiveEngine::Unavailable(UnavailableReason::SidecarRequestedButMissing),
            None,
        );
        let dto = status_dto(&FallbackStatus::Installed {
            version: "1.0.0.0".into(),
            path: "p".into(),
            size: 2,
        }, &requested);
        assert_eq!(dto.engine, EngineKind::Unavailable);
        assert_eq!(
            dto.unavailable_reason,
            Some(UnavailableReasonDto::SidecarRequestedButMissing)
        );
        let json = serde_json::to_value(&dto).unwrap();
        assert_eq!(json["unavailableReason"], "sidecarRequestedButMissing");
    }

    // (4) Error-string contract: the frontend branches on the code prefix.
    #[test]
    fn error_strings_start_with_the_stable_code() {
        let cases = [
            FallbackError::AlreadyInProgress,
            FallbackError::AssetMissing { status: 404 },
            FallbackError::ChecksumMismatch { expected: "aa".into(), actual: "bb".into() },
        ];
        for error in cases {
            let message = install_error_message(&error);
            assert!(
                message.starts_with(error.code()),
                "{message:?} must start with {:?}",
                error.code()
            );
            assert!(
                message.starts_with(&format!("{}: ", error.code())),
                "{message:?} must be '<code>: <message>'"
            );
            assert!(message.len() > error.code().len() + 2, "the prose must follow the code");
        }
        // The specific slugs the frontend will branch on.
        assert_eq!(
            install_error_message(&FallbackError::AlreadyInProgress),
            "already_in_progress: a fallback engine install is already running"
        );
        assert!(install_error_message(&FallbackError::AssetMissing { status: 410 })
            .starts_with("asset_missing: "));
        assert!(install_error_message(&FallbackError::ChecksumMismatch {
            expected: "53eabe4d".into(),
            actual: "deadbeef".into()
        })
        .starts_with("checksum_mismatch: "));
        // The checksum itself must never reach the frontend.
        assert!(!install_error_message(&FallbackError::ChecksumMismatch {
            expected: "53eabe4d".into(),
            actual: "deadbeef".into()
        })
        .contains("53eabe4d"));
    }

    // (5) Progress payload JSON, determinate vs indeterminate.
    #[test]
    fn progress_payload_is_determinate_only_with_a_total() {
        let known = FallbackProgress::Downloading { downloaded: 12, total: Some(48) };
        let json = serde_json::to_string(&progress_dto(&known)).unwrap();
        assert_eq!(
            json, r#"{"stage":"downloading","downloaded":12,"total":48,"percent":25}"#,
            "a known total must produce a real percentage"
        );

        let unknown = FallbackProgress::Downloading { downloaded: 42, total: None };
        let json = serde_json::to_string(&progress_dto(&unknown)).unwrap();
        assert_eq!(
            json, r#"{"stage":"downloading","downloaded":42,"total":null,"percent":null}"#,
            "an unknown total must be null, never a fabricated percentage"
        );
    }

    #[test]
    fn progress_payload_covers_the_non_downloading_stages() {
        let cases = [
            (FallbackProgress::Verifying, r#"{"stage":"verifying","downloaded":null,"total":null,"percent":null}"#),
            (FallbackProgress::Extracting, r#"{"stage":"extracting","downloaded":null,"total":null,"percent":null}"#),
            (FallbackProgress::Publishing, r#"{"stage":"publishing","downloaded":null,"total":null,"percent":null}"#),
        ];
        for (progress, expected) in cases {
            assert_eq!(serde_json::to_string(&progress_dto(&progress)).unwrap(), expected);
        }
    }

    #[test]
    fn progress_event_name_is_the_frozen_slug() {
        assert_eq!(MPV_FALLBACK_PROGRESS_EVENT, "mpv-fallback-progress");
    }

    // The settled-change channel is mirrored by name in the frontend, so the
    // slug is part of the wire contract exactly like the progress one.
    #[test]
    fn changed_event_name_is_the_frozen_slug() {
        assert_eq!(MPV_FALLBACK_CHANGED_EVENT, "mpv-fallback-changed");
    }

    // The announcement payload is the same DTO the command returns: a reader
    // applying it and a reader re-querying must land on identical state.
    #[test]
    fn changed_event_payload_is_the_returned_dto() {
        let after_removal = status_dto(&FallbackStatus::NotInstalled, &libmpv());
        let json = serde_json::to_value(&after_removal).unwrap();
        assert_eq!(json["stage"], "notInstalled");
        assert!(
            json.get("version").is_none(),
            "a removed engine must not announce a version"
        );
        assert!(json.get("size").is_none());
    }

    // (6) Regression: a file that EXISTS but fails validation is never
    // reported as installed. This is the "file exists therefore installed"
    // trap, exercised through the exact functions the command uses.
    #[test]
    fn an_existing_but_invalid_file_never_reports_installed() {
        let dir = temp_scope_dir("commands_status_junk");
        let target = engine_exe_path(&dir, metadata::MPV_VERSION);
        std::fs::create_dir_all(target.parent().unwrap()).unwrap();
        // Small junk: exists, wrong size, and not a PE at all.
        std::fs::write(&target, b"not an engine").unwrap();
        assert!(target.exists(), "the fixture must exist to be a regression test");

        let status = status_for(&dir);
        assert!(
            matches!(status, FallbackStatus::Invalid { .. }),
            "an existing invalid file must be Invalid, got {status:?}"
        );
        let dto = status_dto(&status, &libmpv());
        assert_eq!(dto.stage, FallbackStage::Invalid);
        assert_ne!(dto.stage, FallbackStage::Installed);
        assert!(dto.reason.is_some(), "invalid must explain itself");
        let json = serde_json::to_value(&dto).unwrap();
        assert_ne!(json["stage"], "installed");

        let _ = std::fs::remove_dir_all(&dir);
    }

    // The wrapping guarantee: a blocking-pool thread may drive the install
    // future with `block_on`, and the tokio drivers are live there. This is
    // what makes `install_mpv_fallback`'s shape safe; if it ever stops
    // holding, this test panics or hangs instead of shipping a dead command.
    // It deliberately includes a timer and a real `tokio::fs` read, because
    // `install_fallback` awaits reqwest IO and a stream inside this exact
    // shape: a plain closure would prove nothing about the reactor.
    #[test]
    fn a_blocking_pool_thread_can_reenter_the_async_runtime_with_live_drivers() {
        let dir = temp_scope_dir("commands_reentrant_runtime");
        let probe = dir.join("probe.txt");
        std::fs::write(&probe, b"driven").unwrap();

        let value = tauri::async_runtime::block_on(async {
            tauri::async_runtime::spawn_blocking(move || {
                tauri::async_runtime::block_on(async move {
                    tokio::time::sleep(std::time::Duration::from_millis(1)).await;
                    let bytes = tokio::fs::read(&probe).await.expect("tokio::fs must work here");
                    bytes.len() as u32
                })
            })
            .await
            .expect("the blocking task must not be cancelled")
        });
        assert_eq!(value, 6, "the timer fired and the file was read");
        let _ = std::fs::remove_dir_all(&dir);
    }

    // (8) Removal deletes the WHOLE version directory (not just the exe) and
    // reports the re-derived settled state.
    #[test]
    fn remove_mpv_fallback_deletes_the_version_dir_and_reports_not_installed() {
        let _lock = SLOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp_scope_dir("commands_remove_dir");
        let version_dir = crate::playback_runtime::status::engine_version_dir(&dir, metadata::MPV_VERSION);
        std::fs::create_dir_all(&version_dir).unwrap();
        // A real-looking install: the exe plus sibling leftovers a half-written
        // publish could leave behind.
        std::fs::write(version_dir.join(metadata::MPV_EXE_ENTRY), b"engine").unwrap();
        std::fs::write(version_dir.join(".mpv.exe.123.abc.tmp"), b"temp").unwrap();
        assert!(version_dir.exists());

        let status = remove_with_slot(&dir).expect("removal must succeed");

        assert_eq!(status, FallbackStatus::NotInstalled);
        assert!(
            !version_dir.exists(),
            "the whole version directory must be gone, not just the exe"
        );
        assert_eq!(
            status_dto(&status, &libmpv()).stage,
            FallbackStage::NotInstalled,
            "the DTO stage must be notInstalled after removal"
        );
        // The parent `mpv/` directory is NOT the unit of removal.
        assert!(version_dir.parent().unwrap().exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    // (9) Idempotent: removing with nothing installed succeeds and still answers
    // `notInstalled` (a UI retry after a partial removal must not error).
    #[test]
    fn remove_mpv_fallback_is_idempotent_when_nothing_is_installed() {
        let _lock = SLOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp_scope_dir("commands_remove_idempotent");

        let first = remove_with_slot(&dir).expect("removing a missing engine must succeed");
        assert_eq!(first, FallbackStatus::NotInstalled);

        // A second call on the same (still empty) root behaves identically.
        let second = remove_with_slot(&dir).expect("a repeated removal must still succeed");
        assert_eq!(second, FallbackStatus::NotInstalled);
        assert_eq!(
            status_dto(&second, &libmpv()).stage,
            FallbackStage::NotInstalled
        );

        let _ = std::fs::remove_dir_all(&dir);
    }

    // (10) A held install slot makes removal REFUSE (distinct slug) instead of
    // deleting a directory an install is actively writing into.
    #[test]
    fn remove_mpv_fallback_refuses_while_an_install_is_in_progress() {
        let _lock = SLOT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        let dir = temp_scope_dir("commands_remove_busy");
        let version_dir = crate::playback_runtime::status::engine_version_dir(&dir, metadata::MPV_VERSION);
        std::fs::create_dir_all(&version_dir).unwrap();
        std::fs::write(version_dir.join(metadata::MPV_EXE_ENTRY), b"engine").unwrap();

        let held = crate::playback_runtime::install::try_acquire_install_slot()
            .expect("taking the slot simulates a running install");

        let err = remove_with_slot(&dir).expect_err("a held slot must reject the removal");
        assert!(matches!(err, FallbackError::AlreadyInProgress), "{err:?}");
        assert_eq!(err.code(), "already_in_progress");
        assert_eq!(
            install_error_message(&err),
            "already_in_progress: a fallback engine install is already running"
        );
        assert!(
            version_dir.join(metadata::MPV_EXE_ENTRY).exists(),
            "nothing may be deleted while an install holds the slot"
        );

        drop(held);
        // Once the slot is free the same call goes through.
        let status = remove_with_slot(&dir).expect("removal must work after the slot is released");
        assert_eq!(status, FallbackStatus::NotInstalled);

        let _ = std::fs::remove_dir_all(&dir);
    }

    // The retryable/slug contract for the new filesystem failure.
    #[test]
    fn remove_failed_carries_its_own_stable_code() {
        let err = FallbackError::RemoveFailed { detail: "permission denied".into() };
        assert_eq!(err.code(), "remove_failed");
        assert_eq!(
            install_error_message(&err),
            "remove_failed: could not remove the fallback engine: permission denied"
        );
        assert!(err.is_retryable(), "a filesystem removal failure is retryable");
    }
}
