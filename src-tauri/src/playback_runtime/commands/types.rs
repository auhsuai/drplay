//! Wire types and frozen event names for the fallback-engine IPC commands.

use serde::Serialize;

/// Event carrying [`FallbackProgressDto`] while an install runs.
///
/// Mirrored by the frontend in Slice 5; changing this string is a breaking
/// change for the UI. Payloads are already throttled inside
/// `download::ProgressThrottle` (200 ms / 1 % step); this module adds no second
/// throttle and must not.
pub const MPV_FALLBACK_PROGRESS_EVENT: &str = "mpv-fallback-progress";

/// Event carrying the settled [`FallbackStatusDto`] after the engine on disk
/// changes (a successful install or a successful removal).
///
/// Mirrored by the frontend as `MPV_FALLBACK_CHANGED_EVENT` in
/// `src/ui/Settings/components/FallbackEngineSection.tsx`; changing this string
/// is a breaking change for the UI.
///
/// Emitted ONLY on success and only AFTER the settled status has been
/// re-derived, so the payload is the authoritative post-change state: a reader
/// that applies it never has to re-query, and a reader that cannot parse it
/// falls back to re-reading the status. An emit failure is logged and swallowed
/// — it must never turn a successful install/removal into an error reply (and
/// during shutdown emit failures are normal).
pub const MPV_FALLBACK_CHANGED_EVENT: &str = "mpv-fallback-changed";

/// Settled install state as the frontend sees it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FallbackStage {
    NotInstalled,
    Installed,
    Invalid,
}

/// Which playback engine this process will actually use.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum EngineKind {
    Libmpv,
    Legacy,
    Unavailable,
}

/// Why [`EngineKind::Unavailable`] is in effect. Kept separate from the kind so
/// the two very different failures stay distinguishable in the UI.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum UnavailableReasonDto {
    LibmpvFailedNoSidecar,
    SidecarRequestedButMissing,
}

/// Status returned by both commands.
///
/// Carries the install state *and* the engine facts on purpose: "installed" is
/// a claim about disk, and only `engine`/`unavailableReason` say whether this
/// process is actually able to use it. `pinnedVersion` is what the installer
/// would fetch, so the UI can name the build before downloading it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FallbackStatusDto {
    pub stage: FallbackStage,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    pub engine: EngineKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unavailable_reason: Option<UnavailableReasonDto>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sidecar_path: Option<String>,
    pub pinned_version: &'static str,
}

/// Stage of an in-flight install. Mirrors [`FallbackProgress`] one-to-one.
///
/// [`FallbackProgress`]: crate::playback_runtime::status::FallbackProgress
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum ProgressStage {
    Downloading,
    Verifying,
    Extracting,
    Publishing,
}

/// Progress event payload.
///
/// All four fields are always present. `total`/`percent`/`downloaded` are
/// `null` -- never zero -- when the value is unknown, so a UI cannot mistake
/// "no Content-Length" for a determinate bar.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FallbackProgressDto {
    pub stage: ProgressStage,
    pub downloaded: Option<u64>,
    pub total: Option<u64>,
    pub percent: Option<u8>,
}
