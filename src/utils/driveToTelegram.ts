import { invoke } from "@tauri-apps/api/core";
import type { Channel } from "@tauri-apps/api/core";

import type { DriveItem } from "../types";
import { isHhpandaItem } from "./hhpandaRoot";
import { isPlayableMediaFile } from "./mediaKind";
import { mimeTypeForPath } from "./uploadPicker";
import type { UploadErrorCode, UploadJobError } from "./uploadJobTypes";

// Wire contract for the Rust Drive -> Telegram copy commands
// (`src-tauri/src/telegram/send/`). Field names mirror serde camelCase.

export const DRIVE_TO_TELEGRAM_COMMANDS = {
  start: "drive_telegram_copy_start",
  pause: "drive_telegram_copy_pause",
  resume: "drive_telegram_copy_resume",
  cancel: "drive_telegram_copy_cancel",
  clearSessions: "drive_telegram_copy_clear_sessions",
} as const;

export interface DriveTelegramCopyRequest {
  copyId: string;
  accountId: string;
  fileId: string;
  resourceKey?: string | undefined;
  peerId: string;
  topicId?: number | undefined;
  token: string;
}

export interface DriveTelegramCopyOutcome {
  status: "completed";
  copyId: string;
  /** Single file: document message id. Split file: manifest message id. */
  messageId: number;
  fileName: string;
  size: number;
  peerId: string;
  topicId: number | null;
  manifestMessageId?: number | undefined;
  partMessageIds?: number[] | undefined;
}

export type DriveTelegramCopyProgress =
  | {
      stage: "uploading";
      copyId: string;
      uploaded: number;
      total: number;
      percent: number | null;
      speedBytesPerSec: number | null;
      paused: boolean;
      partIndex?: number | undefined;
      partCount?: number | undefined;
    }
  | { stage: "sending"; copyId: string; total: number }
  | { stage: "completed"; copyId: string; messageId: number };

export class DriveTelegramCopyCommandError extends Error {
  readonly code: string;
  readonly retryAfterSecs: number | null;

  constructor(code: string, message: string, retryAfterSecs: number | null) {
    super(message);
    this.name = "DriveTelegramCopyCommandError";
    this.code = code;
    this.retryAfterSecs = retryAfterSecs;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function readString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

export function normalizeDriveTelegramError(
  err: unknown,
): DriveTelegramCopyCommandError {
  if (err instanceof DriveTelegramCopyCommandError) return err;
  if (isRecord(err) && typeof err.code === "string") {
    return new DriveTelegramCopyCommandError(
      err.code,
      typeof err.message === "string" ? err.message : err.code,
      readNumber(err.retryAfterSecs),
    );
  }
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return new DriveTelegramCopyCommandError("copy_failed", message, null);
}

const ERROR_CODE_MAP: Readonly<Record<string, UploadErrorCode>> = {
  invalid_request: "copy_failed",
  invalid_response: "copy_invalid_response",
  already_in_progress: "already_in_progress",
  source_not_downloadable: "not_downloadable",
  source_too_large: "copy_too_large",
  source_changed: "source_changed",
  empty_file: "empty_file",
  drive_not_found: "drive_not_found",
  drive_auth: "auth",
  drive_rate_limited: "rate_limited",
  drive_server: "server",
  drive_network: "network",
  drive_invalid_response: "invalid_response",
  telegram_forbidden: "telegram_forbidden",
  telegram_topic_invalid: "telegram_topic_invalid",
  flood_wait: "flood_wait",
  premium_flood_wait: "flood_wait",
  telegram_network: "network",
  telegram_auth: "telegram_auth",
  telegram_rpc_error: "telegram_rejected",
  telegram_target_unavailable: "telegram_target_unavailable",
  message_id_unavailable: "copy_invalid_response",
  cancelled: "cancelled",
  session_store_error: "copy_failed",
  // TelegramErrorPayload codes (login/session prerequisites and transport).
  not_configured: "telegram_auth",
  unauthorized: "telegram_auth",
  restart_required: "telegram_auth",
  sign_up_required: "telegram_auth",
  network: "network",
  server_error: "telegram_rejected",
  io_error: "copy_failed",
};

/** Maps a Drive -> Telegram copy rejection onto the shared job error table. */
export function driveToTelegramErrorToJobError(err: unknown): UploadJobError {
  const normalized = normalizeDriveTelegramError(err);
  const code = ERROR_CODE_MAP[normalized.code] ?? "copy_failed";
  return {
    code,
    message: normalized.message || normalized.code,
    retryAfterSecs: normalized.retryAfterSecs ?? undefined,
  };
}

export function normalizeDriveTelegramProgress(
  value: unknown,
): DriveTelegramCopyProgress | null {
  if (!isRecord(value) || typeof value.stage !== "string") return null;
  const copyId = readString(value.copyId);
  if (copyId === null || copyId === "") return null;
  if (value.stage === "uploading") {
    const uploaded = readNumber(value.uploaded);
    const total = readNumber(value.total);
    if (uploaded === null || total === null) return null;
    const partIndex = readNumber(value.partIndex);
    const partCount = readNumber(value.partCount);
    return {
      stage: "uploading",
      copyId,
      uploaded,
      total,
      percent: readNumber(value.percent),
      speedBytesPerSec: readNumber(value.speedBytesPerSec),
      paused: value.paused === true,
      ...(partIndex !== null ? { partIndex } : {}),
      ...(partCount !== null ? { partCount } : {}),
    };
  }
  if (value.stage === "sending") {
    const total = readNumber(value.total);
    if (total === null) return null;
    return { stage: "sending", copyId, total };
  }
  if (value.stage === "completed") {
    const messageId = readNumber(value.messageId);
    if (messageId === null) return null;
    return { stage: "completed", copyId, messageId };
  }
  return null;
}

function normalizeOutcome(value: unknown): DriveTelegramCopyOutcome {
  if (!isRecord(value) || value.status !== "completed") {
    throw new DriveTelegramCopyCommandError(
      "invalid_response",
      "invalid_response: unexpected copy outcome",
      null,
    );
  }
  const copyId = readString(value.copyId) ?? "";
  const messageId = readNumber(value.messageId);
  const fileName = readString(value.fileName) ?? "";
  const size = readNumber(value.size) ?? 0;
  const peerId = readString(value.peerId) ?? "";
  if (messageId === null) {
    throw new DriveTelegramCopyCommandError(
      "invalid_response",
      "invalid_response: missing message id",
      null,
    );
  }
  const manifestMessageId = readNumber(value.manifestMessageId);
  const partMessageIds = Array.isArray(value.partMessageIds)
    ? value.partMessageIds.filter(
        (entry): entry is number =>
          typeof entry === "number" && Number.isFinite(entry),
      )
    : [];
  return {
    status: "completed",
    copyId,
    messageId,
    fileName,
    size,
    peerId,
    topicId: readNumber(value.topicId),
    ...(manifestMessageId !== null ? { manifestMessageId } : {}),
    ...(partMessageIds.length > 0 ? { partMessageIds } : {}),
  };
}

export async function startDriveToTelegramCopy(
  request: DriveTelegramCopyRequest,
  onProgress: Channel,
): Promise<DriveTelegramCopyOutcome> {
  try {
    const raw = await invoke<unknown>(DRIVE_TO_TELEGRAM_COMMANDS.start, {
      request: {
        copyId: request.copyId,
        accountId: request.accountId,
        fileId: request.fileId,
        resourceKey: request.resourceKey ?? null,
        peerId: request.peerId,
        topicId: request.topicId ?? null,
        token: request.token,
      },
      onProgress,
    });
    return normalizeOutcome(raw);
  } catch (err: unknown) {
    throw normalizeDriveTelegramError(err);
  }
}

async function control(command: string, copyId: string): Promise<boolean> {
  try {
    const raw = await invoke<unknown>(command, { copyId });
    return raw === true;
  } catch (err: unknown) {
    throw normalizeDriveTelegramError(err);
  }
}

export function pauseDriveToTelegramCopy(copyId: string): Promise<boolean> {
  return control(DRIVE_TO_TELEGRAM_COMMANDS.pause, copyId);
}

export function resumeDriveToTelegramCopy(copyId: string): Promise<boolean> {
  return control(DRIVE_TO_TELEGRAM_COMMANDS.resume, copyId);
}

export function cancelDriveToTelegramCopy(copyId: string): Promise<boolean> {
  return control(DRIVE_TO_TELEGRAM_COMMANDS.cancel, copyId);
}

export async function clearDriveToTelegramCopySessions(
  accountId?: string,
): Promise<void> {
  try {
    await invoke<unknown>(DRIVE_TO_TELEGRAM_COMMANDS.clearSessions, {
      accountId: accountId ?? null,
    });
  } catch (err: unknown) {
    throw normalizeDriveTelegramError(err);
  }
}

export interface DriveToTelegramFileInput {
  driveFileId: string;
  resourceKey?: string | undefined;
  fileName: string;
  mimeType: string;
  totalSize: number;
  parentId?: string | undefined;
}

/** Maps a Drive/Shared file row to copy metadata, or null when it is not a
 *  playable Drive file (folders and Telegram rows are not sources here). */
export function driveToTelegramFileInputForItem(
  item: Pick<
    DriveItem,
    | "id"
    | "title"
    | "isFolder"
    | "size"
    | "parentId"
    | "resourceKey"
    | "sourceKind"
    | "trackInfo"
  >,
): DriveToTelegramFileInput | null {
  if (item.isFolder) return null;
  if (item.sourceKind === "telegram" || item.trackInfo?.source === "telegram") {
    return null;
  }
  if (isHhpandaItem(item)) return null;
  const fileName = item.trackInfo?.originalName?.trim() || item.title.trim();
  if (fileName === "" || !isPlayableMediaFile(fileName)) return null;
  const resourceKey = item.resourceKey ?? item.trackInfo?.resourceKey;
  const totalSize = item.size ?? item.trackInfo?.size ?? 0;
  return {
    driveFileId: item.id,
    ...(resourceKey !== undefined && resourceKey !== "" ? { resourceKey } : {}),
    fileName,
    mimeType: mimeTypeForPath(fileName),
    totalSize,
    ...(item.parentId !== undefined ? { parentId: item.parentId } : {}),
  };
}

/** A Drive folder (not a Telegram forum/channel pseudo-folder) can be copied
 *  to Telegram file-by-file. */
export function isDriveToTelegramFolderItem(
  item: Pick<DriveItem, "id" | "isFolder" | "sourceKind" | "trackInfo">,
): boolean {
  return (
    item.isFolder &&
    item.id.trim() !== "" &&
    item.sourceKind !== "telegram" &&
    item.trackInfo?.source !== "telegram" &&
    !isHhpandaItem(item)
  );
}
