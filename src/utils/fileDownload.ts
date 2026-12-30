import type { TFunction } from "i18next";
import { fetchWithAuth } from "./apiClient";
import { DRIVE_FILES_URL } from "./driveFiles";
import { normalizeDriveResourceKey, withDriveResourceKeys } from "./driveTypes";
import { captureError } from "./errorLog";
import { sanitizeString } from "./logRedaction";
import {
  isTelegramManifestErrorCode,
  manifestErrorKey,
} from "./telegramManifest";

// Frontend edge of the Rust streaming download (`src-tauri/src/file_download.rs`).
// The Rust command owns the network, the `.part` file, resume and verification;
// this module only fetches the file metadata the command needs (size +
// md5Checksum, which `Track` does not carry) and translates the command's
// stable `"<code>: <message>"` error strings into localised UI copy.

/// Progress event payload from the Rust `Channel`, mirroring
/// `FileDownloadProgress` in `file_download.rs`.
export type FileDownloadProgressEvent =
  | {
      stage: "downloading";
      downloadId: string;
      downloaded: number;
      total?: number | undefined;
      percent?: number | undefined;
      speedBytesPerSec?: number | undefined;
      paused: boolean;
    }
  | {
      stage: "verifying";
      downloadId: string;
      downloaded: number;
      total?: number | undefined;
    }
  | {
      /** HHPanda/STP downloader resting between two episodes (IP-ban guard). */
      stage: "cooldown";
      downloadId: string;
      remainingSecs: number;
    };

/// The progress state the download dialog renders.
export type DownloadProgressState = {
  downloaded: number;
  total?: number | undefined;
  percent?: number | undefined;
  speedBytesPerSec?: number | undefined;
  stage: "downloading" | "verifying" | "cooldown";
  paused: boolean;
  cooldownRemainingSecs?: number | undefined;
};

export function toDownloadProgressState(
  event: FileDownloadProgressEvent,
): DownloadProgressState {
  if (event.stage === "cooldown") {
    return {
      downloaded: 0,
      stage: "cooldown",
      paused: false,
      cooldownRemainingSecs: event.remainingSecs,
    };
  }
  if (event.stage === "verifying") {
    return {
      downloaded: event.downloaded,
      total: event.total,
      percent:
        event.total !== undefined && event.total > 0
          ? Math.min(100, Math.floor((event.downloaded * 100) / event.total))
          : undefined,
      speedBytesPerSec: undefined,
      stage: "verifying",
      paused: false,
    };
  }
  return {
    downloaded: event.downloaded,
    total: event.total,
    percent: event.percent,
    speedBytesPerSec: event.speedBytesPerSec,
    stage: "downloading",
    paused: event.paused,
  };
}

export type DriveFileMetadata = {
  size?: number | undefined;
  md5Checksum?: string | undefined;
  mimeType?: string | undefined;
  /** `false` when Drive says this account may not download the file. */
  canDownload?: boolean | undefined;
};

export class FileMetadataError extends Error {
  readonly status?: number | undefined;
  constructor(message: string, status?: number) {
    super(message);
    this.name = "FileMetadataError";
    this.status = status;
  }
}

/// Fetches `size` + `md5Checksum` for one Drive file. The size feeds the
/// pre-flight free-space check and the progress total; the MD5 feeds the
/// Rust verification gate. Throws `FileMetadataError` (with `.status`) on a
/// non-OK response so the caller can tell "file gone" (404/410) from a
/// transient failure.
export async function fetchDriveFileMetadata(
  fileId: string,
  signal?: AbortSignal,
  resourceKey?: string,
): Promise<DriveFileMetadata> {
  const url = `${DRIVE_FILES_URL}/${encodeURIComponent(fileId)}?fields=size,md5Checksum,mimeType,capabilities/canDownload`;
  const key = normalizeDriveResourceKey(resourceKey);
  const headers =
    key !== undefined
      ? withDriveResourceKeys({}, [{ id: fileId, resourceKey: key }])
      : undefined;
  const response = await fetchWithAuth(url, {
    ...(signal ? { signal } : {}),
    ...(headers !== undefined ? { headers } : {}),
  });
  if (!response.ok) {
    throw new FileMetadataError(
      `Failed to read file metadata (${String(response.status)})`,
      response.status,
    );
  }
  let data: unknown;
  try {
    data = await response.json();
  } catch {
    throw new FileMetadataError(
      "Failed to read file metadata (invalid response)",
    );
  }
  if (typeof data !== "object" || data === null) {
    throw new FileMetadataError(
      "Failed to read file metadata (invalid response)",
    );
  }
  const item = data as {
    size?: unknown;
    md5Checksum?: unknown;
    mimeType?: unknown;
    capabilities?: unknown;
  };
  const size =
    typeof item.size === "string" && item.size !== ""
      ? Number.parseInt(item.size, 10)
      : undefined;
  const capabilities =
    typeof item.capabilities === "object" && item.capabilities !== null
      ? (item.capabilities as { canDownload?: unknown })
      : undefined;
  return {
    size: size !== undefined && Number.isFinite(size) ? size : undefined,
    md5Checksum:
      typeof item.md5Checksum === "string" && item.md5Checksum !== ""
        ? item.md5Checksum
        : undefined,
    mimeType:
      typeof item.mimeType === "string" && item.mimeType !== ""
        ? item.mimeType
        : undefined,
    canDownload:
      typeof capabilities?.canDownload === "boolean"
        ? capabilities.canDownload
        : undefined,
  };
}

/// Stable error kinds, derived from the `<code>` prefix of the Rust error
/// string. Unknown codes fall through to "unknown" (generic message) rather
/// than crashing the toast.
export type DownloadErrorKind =
  | "network"
  | "timeout"
  | "not_found"
  | "forbidden"
  | "rate_limited"
  | "unauthorized"
  | "no_space"
  | "checksum"
  | "size"
  | "destination"
  | "save"
  | "cancelled"
  | "already_in_progress"
  | "already_exists"
  | "telegram_limited"
  | "telegram_not_found"
  | "telegram_unavailable"
  | "telegram_failed"
  | "telegram_manifest"
  | "media_unavailable"
  | "unsupported"
  | "unknown";

/** Stable error code from either a Rust `<code>: detail` string or a
 *  TelegramErrorPayload object `{ code, ... }`. */
export function extractDownloadErrorCode(err: unknown): string {
  if (typeof err === "object" && err !== null) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string") return code.trim();
  }
  const text =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return text.split(":")[0]?.trim() ?? "";
}

export function classifyDownloadError(err: unknown): DownloadErrorKind {
  const code = extractDownloadErrorCode(err);
  if (isTelegramManifestErrorCode(code)) return "telegram_manifest";
  switch (code) {
    case "network":
    case "http_status":
      return "network";
    case "invalid_path":
      // The destination itself is unusable (outside the registered root,
      // blocked folder, invalid name), not a mid-write disk failure.
      return "destination";
    case "io":
    case "publish_failed":
    case "io_error":
      // Local write/publish failure (incl. disk full mid-write): the bytes
      // arrived, the disk did not take them.
      return "save";
    case "idle_timeout":
      return "timeout";
    case "file_missing":
      return "not_found";
    case "file_not_found":
      return "telegram_not_found";
    case "flood_wait":
    case "premium_flood_wait":
    case "waiting":
      return "telegram_limited";
    case "not_configured":
      return "telegram_unavailable";
    case "invalid_peer":
    case "invalid_request":
    case "file_reference_error":
    case "file_reference_expired":
    case "file_reference_invalid":
    case "file_migrate":
    case "cdn_redirect":
    case "cdn_verify_failed":
    case "cdn_error":
    case "transfer_failed":
    case "cache_error":
    case "scheduler_error":
    case "unknown_download":
    case "server_error":
      return "telegram_failed";
    case "forbidden":
      return "forbidden";
    case "rate_limited":
      return "rate_limited";
    case "unauthorized":
    case "auth_refresh":
      return "unauthorized";
    case "insufficient_space":
      return "no_space";
    case "checksum_mismatch":
      return "checksum";
    case "size_mismatch":
      return "size";
    case "cancelled":
      return "cancelled";
    case "already_in_progress":
      return "already_in_progress";
    case "already_exists":
      return "already_exists";
    case "media_unavailable":
      return "media_unavailable";
    case "unsupported_format":
    case "decrypt_failed":
      return "unsupported";
    default:
      return "unknown";
  }
}

/// Localised message for a download failure kind. `cancelled` has no message
/// (a user-initiated cancel is silent by design) and returns `null`.
export function downloadErrorMessage(
  kind: DownloadErrorKind,
  t: TFunction,
  code?: string,
): string | null {
  switch (kind) {
    case "network":
      return t("menu.download_failed_network");
    case "timeout":
      return t("menu.download_failed_timeout");
    case "not_found":
      return t("menu.download_failed_not_found");
    case "forbidden":
      return t("menu.download_failed_forbidden");
    case "rate_limited":
      return t("menu.download_failed_rate_limited");
    case "unauthorized":
      return t("menu.download_failed_token");
    case "no_space":
      return t("menu.download_failed_no_space");
    case "checksum":
      return t("menu.download_failed_checksum");
    case "size":
      return t("menu.download_failed_size");
    case "destination":
      return t("menu.download_failed_invalid_path");
    case "save":
      return t("menu.download_failed_save");
    case "already_in_progress":
      return t("menu.download_failed");
    case "already_exists":
      return t("menu.download_failed_exists");
    case "telegram_limited":
      return t("menu.download_failed_telegram_limited");
    case "telegram_not_found":
      return t("menu.download_failed_telegram_not_found");
    case "telegram_unavailable":
      return t("menu.download_failed_telegram_unavailable");
    case "telegram_failed":
      return t("menu.download_failed_telegram_failed");
    case "telegram_manifest":
      return t(manifestErrorKey(code));
    case "media_unavailable":
      return t("menu.download_failed_media");
    case "unsupported":
      return t("menu.download_failed_unsupported");
    case "cancelled":
      return null;
    case "unknown":
    default:
      return t("menu.download_failed");
  }
}

/** Best-effort metadata read: a metadata failure must not block a download
 * whose token is fine — the Rust command falls back to the server's
 * Content-Length. Only a 404/410 (file gone) is fatal, and it is reported
 * as such instead of being swallowed. */
export async function fetchMetadataBestEffort(
  fileId: string,
  signal?: AbortSignal,
  resourceKey?: string,
): Promise<{ metadata: DriveFileMetadata; fileGone: boolean }> {
  try {
    const metadata = await fetchDriveFileMetadata(fileId, signal, resourceKey);
    return { metadata, fileGone: false };
  } catch (err: unknown) {
    const status = err instanceof FileMetadataError ? err.status : undefined;
    if (status === 404 || status === 410) {
      return { metadata: {}, fileGone: true };
    }
    void captureError({
      level: "warn",
      source: "fileDownload",
      message: `Download metadata read failed, continuing without size/md5: ${sanitizeString(String(err))}`,
    });
    return { metadata: {}, fileGone: false };
  }
}
