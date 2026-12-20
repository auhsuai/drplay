//! Pure mappings from engine/status state to the command wire DTOs.

use super::super::error::FallbackError;
use super::super::metadata::MPV_VERSION;
use super::super::status::{FallbackProgress, FallbackStatus};
use super::types::{
    EngineKind, FallbackProgressDto, FallbackStage, FallbackStatusDto, ProgressStage,
    UnavailableReasonDto,
};
use crate::player::{ActiveEngine, EngineState, UnavailableReason};

/// Pure status -> DTO mapping, so the wire shape is testable without an
/// `AppHandle`.
pub fn status_dto(status: &FallbackStatus, engine: &EngineState) -> FallbackStatusDto {
    let (kind, unavailable_reason) = engine_facts(engine.engine);
    let mut dto = FallbackStatusDto {
        stage: FallbackStage::NotInstalled,
        version: None,
        path: None,
        size: None,
        reason: None,
        engine: kind,
        unavailable_reason,
        sidecar_path: engine
            .sidecar_path
            .as_deref()
            .map(|path| path.to_string_lossy().into_owned()),
        pinned_version: MPV_VERSION,
    };
    match status {
        FallbackStatus::NotInstalled => {}
        FallbackStatus::Installed { version, path, size } => {
            dto.stage = FallbackStage::Installed;
            dto.version = Some(version.clone());
            dto.path = Some(path.clone());
            dto.size = Some(*size);
        }
        FallbackStatus::Invalid { reason } => {
            dto.stage = FallbackStage::Invalid;
            dto.reason = Some(reason.clone());
        }
    }
    dto
}

/// Pure progress -> event payload mapping.
pub fn progress_dto(progress: &FallbackProgress) -> FallbackProgressDto {
    match progress {
        FallbackProgress::Downloading { downloaded, total } => FallbackProgressDto {
            stage: ProgressStage::Downloading,
            downloaded: Some(*downloaded),
            total: *total,
            percent: progress.percent(),
        },
        FallbackProgress::Verifying => FallbackProgressDto {
            stage: ProgressStage::Verifying,
            downloaded: None,
            total: None,
            percent: None,
        },
        FallbackProgress::Extracting => FallbackProgressDto {
            stage: ProgressStage::Extracting,
            downloaded: None,
            total: None,
            percent: None,
        },
        FallbackProgress::Publishing => FallbackProgressDto {
            stage: ProgressStage::Publishing,
            downloaded: None,
            total: None,
            percent: None,
        },
    }
}

/// The command error string: a stable code prefix, then the user-safe prose.
pub fn install_error_message(error: &FallbackError) -> String {
    format!("{}: {error}", error.code())
}

fn engine_facts(engine: ActiveEngine) -> (EngineKind, Option<UnavailableReasonDto>) {
    match engine {
        ActiveEngine::Libmpv => (EngineKind::Libmpv, None),
        ActiveEngine::Legacy => (EngineKind::Legacy, None),
        ActiveEngine::Unavailable(reason) => (EngineKind::Unavailable, Some(unavailable_reason(reason))),
    }
}

fn unavailable_reason(reason: UnavailableReason) -> UnavailableReasonDto {
    match reason {
        UnavailableReason::LibmpvFailedNoSidecar => UnavailableReasonDto::LibmpvFailedNoSidecar,
        UnavailableReason::SidecarRequestedButMissing => UnavailableReasonDto::SidecarRequestedButMissing,
    }
}
