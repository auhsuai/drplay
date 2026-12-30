import { invoke } from "@tauri-apps/api/core";
import type { Channel } from "@tauri-apps/api/core";
import { UPLOAD_ERROR_CODES } from "./uploadJobConstants";
import type {
  UploadErrorCode,
  UploadJobError,
  UploadProgressEvent,
} from "./uploadJobTypes";

// Wire contract for the Rust Telegram -> Google Drive copy commands
// (`src-tauri/src/telegram/copy.rs`). Field names mirror serde camelCase.

export const TELEGRAM_COPY_COMMANDS = {
  start: "telegram_copy_start",
  inspect: "telegram_copy_inspect",
  pause: "telegram_copy_pause",
  resume: "telegram_copy_resume",
  cancel: "telegram_copy_cancel",
  clearSessions: "telegram_copy_clear_sessions",
} as const;

export type TelegramCopyConflictAction =
  "ask" | "skip" | "replace" | "keepBoth";

export interface TelegramCopyRequest {
  copyId: string;
  accountId: string;
  peerId: string;
  messageId: number;
  /** Present only when copying a split-copy manifest as one Drive file. */
  manifestMessageId?: number | undefined;
  parentId: string;
  token: string;
  conflictAction?: TelegramCopyConflictAction | undefined;
  replaceFileId?: string | undefined;
  effectiveFileName?: string | undefined;
  chunkSize?: number | undefined;
}

export interface TelegramCopyInspectRequest {
  peerId: string;
  messageId: number;
  manifestMessageId?: number | undefined;
  parentId: string;
  token: string;
}

export interface TelegramCopyConflictCandidate {
  fileId: string;
  name: string;
  mimeType: string;
  size: number | null;
  md5Checksum: string | null;
  modifiedTime: string | null;
  identical: boolean;
}

export interface TelegramCopyConflictInfo {
  fileName: string;
  mimeType: string;
  size: number;
  md5: string | null;
  conflict: TelegramCopyConflictCandidate | null;
  keepBothName: string;
}

export type TelegramCopyOutcome =
  | {
      status: "uploaded";
      fileId: string;
      name: string;
      size: number;
      md5: string;
    }
  | { status: "skipped"; reason: string }
  | { status: "conflict"; info: TelegramCopyConflictInfo };

export class TelegramCopyCommandError extends Error {
  readonly code: string;
  readonly retryAfterSecs: number | null;

  constructor(code: string, message: string, retryAfterSecs: number | null) {
    super(message);
    this.name = "TelegramCopyCommandError";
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

const KNOWN_UPLOAD_CODES: ReadonlySet<string> = new Set(UPLOAD_ERROR_CODES);

/** Maps a Telegram copy rejection onto the upload job error vocabulary. */
export function telegramCopyErrorToJobError(err: unknown): UploadJobError {
  const normalized = normalizeError(err);
  let code: UploadErrorCode;
  if (KNOWN_UPLOAD_CODES.has(normalized.code)) {
    code = normalized.code as UploadErrorCode;
  } else if (normalized.code === "unauthorized") {
    code = "auth";
  } else if (
    normalized.code === "file_not_found" ||
    normalized.code === "file_missing"
  ) {
    code = "network";
  } else {
    code = "server";
  }
  return {
    code,
    message: normalized.message || normalized.code,
    retryAfterSecs: normalized.retryAfterSecs ?? undefined,
  };
}

function normalizeError(err: unknown): TelegramCopyCommandError {
  if (err instanceof TelegramCopyCommandError) return err;
  if (isRecord(err) && typeof err.code === "string") {
    return new TelegramCopyCommandError(
      err.code,
      typeof err.message === "string" ? err.message : err.code,
      readNumber(err.retryAfterSecs),
    );
  }
  const message =
    err instanceof Error ? err.message : typeof err === "string" ? err : "";
  return new TelegramCopyCommandError("server", message, null);
}

function normalizeConflictCandidate(
  value: unknown,
): TelegramCopyConflictCandidate | null {
  if (!isRecord(value) || typeof value.fileId !== "string") return null;
  return {
    fileId: value.fileId,
    name: readString(value.name) ?? "",
    mimeType: readString(value.mimeType) ?? "",
    size: readNumber(value.size),
    md5Checksum: readString(value.md5Checksum),
    modifiedTime: readString(value.modifiedTime),
    identical: value.identical === true,
  };
}

export function normalizeTelegramCopyConflictInfo(
  value: unknown,
): TelegramCopyConflictInfo {
  if (!isRecord(value)) {
    throw new TelegramCopyCommandError(
      "invalid_response",
      "invalid_response",
      null,
    );
  }
  return {
    fileName: readString(value.fileName) ?? "",
    mimeType: readString(value.mimeType) ?? "",
    size: readNumber(value.size) ?? 0,
    md5: readString(value.md5),
    conflict: normalizeConflictCandidate(value.conflict),
    keepBothName: readString(value.keepBothName) ?? "",
  };
}

function normalizeOutcome(value: unknown): TelegramCopyOutcome {
  if (!isRecord(value)) {
    throw new TelegramCopyCommandError(
      "invalid_response",
      "invalid_response",
      null,
    );
  }
  if (value.status === "uploaded") {
    return {
      status: "uploaded",
      fileId: readString(value.fileId) ?? "",
      name: readString(value.name) ?? "",
      size: readNumber(value.size) ?? 0,
      md5: readString(value.md5) ?? "",
    };
  }
  if (value.status === "skipped") {
    return { status: "skipped", reason: readString(value.reason) ?? "" };
  }
  if (value.status === "conflict") {
    return {
      status: "conflict",
      info: normalizeTelegramCopyConflictInfo(value.info),
    };
  }
  throw new TelegramCopyCommandError(
    "invalid_response",
    "invalid_response",
    null,
  );
}

export async function startTelegramCopy(
  request: TelegramCopyRequest,
  onProgress: Channel<UploadProgressEvent>,
): Promise<TelegramCopyOutcome> {
  try {
    const raw = await invoke<unknown>(TELEGRAM_COPY_COMMANDS.start, {
      request: {
        copyId: request.copyId,
        accountId: request.accountId,
        peerId: request.peerId,
        messageId: request.messageId,
        ...(request.manifestMessageId !== undefined
          ? { manifestMessageId: request.manifestMessageId }
          : {}),
        parentId: request.parentId,
        token: request.token,
        conflictAction: request.conflictAction ?? "ask",
        replaceFileId: request.replaceFileId ?? null,
        effectiveFileName: request.effectiveFileName ?? null,
        chunkSize: request.chunkSize ?? 0,
      },
      onProgress,
    });
    return normalizeOutcome(raw);
  } catch (err: unknown) {
    throw normalizeError(err);
  }
}

export async function inspectTelegramCopy(
  request: TelegramCopyInspectRequest,
): Promise<TelegramCopyConflictInfo> {
  try {
    const raw = await invoke<unknown>(TELEGRAM_COPY_COMMANDS.inspect, {
      request: {
        peerId: request.peerId,
        messageId: request.messageId,
        ...(request.manifestMessageId !== undefined
          ? { manifestMessageId: request.manifestMessageId }
          : {}),
        parentId: request.parentId,
        token: request.token,
      },
    });
    return normalizeTelegramCopyConflictInfo(raw);
  } catch (err: unknown) {
    throw normalizeError(err);
  }
}

async function control(command: string, copyId: string): Promise<boolean> {
  try {
    const raw = await invoke<unknown>(command, { copyId });
    return raw === true;
  } catch (err: unknown) {
    throw normalizeError(err);
  }
}

export function pauseTelegramCopy(copyId: string): Promise<boolean> {
  return control(TELEGRAM_COPY_COMMANDS.pause, copyId);
}

export function resumeTelegramCopy(copyId: string): Promise<boolean> {
  return control(TELEGRAM_COPY_COMMANDS.resume, copyId);
}

export function cancelTelegramCopy(copyId: string): Promise<boolean> {
  return control(TELEGRAM_COPY_COMMANDS.cancel, copyId);
}

export async function clearTelegramCopySessions(
  accountId?: string,
): Promise<void> {
  try {
    await invoke<unknown>(TELEGRAM_COPY_COMMANDS.clearSessions, {
      accountId: accountId ?? null,
    });
  } catch (err: unknown) {
    throw normalizeError(err);
  }
}
