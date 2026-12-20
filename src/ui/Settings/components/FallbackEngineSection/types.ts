/** Settled install state. "installed" is a claim about DISK, not about use. */
export type FallbackStage = "notInstalled" | "installed" | "invalid";
/** Which engine this process will actually use. Only "legacy" means in use. */
export type FallbackEngineKind = "libmpv" | "legacy" | "unavailable";
export type FallbackUnavailableReason =
  | "libmpvFailedNoSidecar"
  | "sidecarRequestedButMissing";
export type FallbackProgressStage =
  | "downloading"
  | "verifying"
  | "extracting"
  | "publishing";

export interface FallbackStatus {
  stage: FallbackStage;
  version?: string;
  size?: number;
  reason?: string;
  engine: FallbackEngineKind;
  unavailableReason?: FallbackUnavailableReason;
  pinnedVersion: string;
}

export interface FallbackProgress {
  stage: FallbackProgressStage;
  downloaded: number | null;
  total: number | null;
  percent: number | null;
}

/**
 * The settled status as it arrives on the wire. Structurally identical to
 * [`FallbackStatus`]; a named alias keeps the `listen<T>` call site honest about
 * what the backend actually sends (the full DTO, not a progress frame).
 */
export type FallbackStatusDtoWire = FallbackStatus;

export interface WireError {
  /** Stable snake_case slug from the backend, or "unknown". */
  code: string;
  /** Full rejection text, appended verbatim for diagnostics. */
  raw: string;
}

// Literal keys (never built from the code slug) so the extractor can see them
// and an unknown code can never render a raw key. The unions below keep every
// lookup statically checkable against the typed i18next resources.
export type FallbackErrorCode =
  | "already_in_progress"
  | "asset_missing"
  | "checksum_mismatch"
  | "size_mismatch"
  | "network"
  | "http_status"
  | "entry_missing"
  | "unsafe_entry"
  | "exe_too_small"
  | "exe_too_large"
  | "version_unreadable"
  | "publish_failed"
  | "archive_unreadable"
  | "path_unavailable"
  | "unsupported_platform";

export type ProgressStageKey =
  `settings.playback_components.stage_${FallbackProgressStage}`;
export type UnavailableKey =
  | "settings.playback_components.unavailable_libmpv_failed_no_sidecar"
  | "settings.playback_components.unavailable_sidecar_requested_but_missing";
export type ErrorKey =
  `settings.playback_components.error_${FallbackErrorCode | "generic"}`;
