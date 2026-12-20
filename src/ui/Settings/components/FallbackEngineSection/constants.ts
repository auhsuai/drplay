import type {
  ErrorKey,
  FallbackEngineKind,
  FallbackErrorCode,
  FallbackProgressStage,
  FallbackStage,
  FallbackUnavailableReason,
  ProgressStageKey,
  UnavailableKey,
} from "./types";

// Optional mpv.exe fallback engine (Slice 5). The engine is NEVER required:
// libmpv is the primary engine and this section only manages the on-disk
// fallback binary that libmpv-failure can fall back to on the next process.
export const FALLBACK_ENGINE_SECTION = "FallbackEngineSection";

export const STATUS_COMMAND = "get_mpv_fallback_status";
export const INSTALL_COMMAND = "install_mpv_fallback";

// Every invoke rejection is "<code>: <text>" (see playback_runtime/commands.rs).
export const ERROR_CODE_SEPARATOR = ": ";
export const UNKNOWN_ERROR_CODE = "unknown";

export const SUCCESS_TOAST_MS = 3000;
export const ERROR_TOAST_MS = 4000;

/**
 * Rust event: one step of an in-flight install. There is deliberately NO
 * terminal success/failure stage — the install command's return value (and its
 * rejection) is the only authority for completion. See
 * `src-tauri/src/playback_runtime/commands.rs`.
 */
export const MPV_FALLBACK_PROGRESS_EVENT = "mpv-fallback-progress";

/**
 * Rust event: the settled status changed on disk (a successful install or a
 * removal performed anywhere — the cache dialog can remove this engine, which
 * would otherwise leave this row offering "Reinstall" for a missing file).
 *
 * Payload is the same camelCase `FallbackStatusDto` the commands return. A
 * payload that does not parse falls back to re-reading the status, so a wire
 * drift degrades to "one extra read" rather than a stale row.
 */
export const MPV_FALLBACK_CHANGED_EVENT = "mpv-fallback-changed";

export const FALLBACK_STAGES: readonly FallbackStage[] = [
  "notInstalled",
  "installed",
  "invalid",
];
export const ENGINE_KINDS: readonly FallbackEngineKind[] = [
  "libmpv",
  "legacy",
  "unavailable",
];
export const PROGRESS_STAGES: readonly FallbackProgressStage[] = [
  "downloading",
  "verifying",
  "extracting",
  "publishing",
];
export const UNAVAILABLE_REASONS: readonly FallbackUnavailableReason[] = [
  "libmpvFailedNoSidecar",
  "sidecarRequestedButMissing",
];

export const GENERIC_ERROR_KEY: ErrorKey =
  "settings.playback_components.error_generic";

// Runtime twin of the FallbackErrorCode union: the one place a new backend
// slug has to be registered (the Record below then fails to compile until the
// matching copy key exists).
export const FALLBACK_ERROR_CODES: readonly FallbackErrorCode[] = [
  "already_in_progress",
  "asset_missing",
  "checksum_mismatch",
  "size_mismatch",
  "network",
  "http_status",
  "entry_missing",
  "unsafe_entry",
  "exe_too_small",
  "exe_too_large",
  "version_unreadable",
  "publish_failed",
  "archive_unreadable",
  "path_unavailable",
  "unsupported_platform",
];

export const STAGE_LABEL_KEYS: Record<FallbackProgressStage, ProgressStageKey> = {
  downloading: "settings.playback_components.stage_downloading",
  verifying: "settings.playback_components.stage_verifying",
  extracting: "settings.playback_components.stage_extracting",
  publishing: "settings.playback_components.stage_publishing",
};

export const UNAVAILABLE_REASON_KEYS: Record<
  FallbackUnavailableReason,
  UnavailableKey
> = {
  libmpvFailedNoSidecar:
    "settings.playback_components.unavailable_libmpv_failed_no_sidecar",
  sidecarRequestedButMissing:
    "settings.playback_components.unavailable_sidecar_requested_but_missing",
};

// Complete on purpose: a slug added to the union above fails to compile until
// it gets user-facing copy, so no code can ever fall through to the generic
// message by accident.
export const ERROR_MESSAGE_KEYS: Record<FallbackErrorCode, ErrorKey> = {
  already_in_progress: "settings.playback_components.error_already_in_progress",
  asset_missing: "settings.playback_components.error_asset_missing",
  checksum_mismatch: "settings.playback_components.error_checksum_mismatch",
  size_mismatch: "settings.playback_components.error_size_mismatch",
  network: "settings.playback_components.error_network",
  http_status: "settings.playback_components.error_http_status",
  entry_missing: "settings.playback_components.error_entry_missing",
  unsafe_entry: "settings.playback_components.error_unsafe_entry",
  exe_too_small: "settings.playback_components.error_exe_too_small",
  exe_too_large: "settings.playback_components.error_exe_too_large",
  version_unreadable: "settings.playback_components.error_version_unreadable",
  publish_failed: "settings.playback_components.error_publish_failed",
  archive_unreadable: "settings.playback_components.error_archive_unreadable",
  path_unavailable: "settings.playback_components.error_path_unavailable",
  unsupported_platform:
    "settings.playback_components.error_unsupported_platform",
};
