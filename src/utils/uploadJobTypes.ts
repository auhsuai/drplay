// Upload job vocabulary (P4): the shape of a queued file, the error slugs the
// Rust command reports, and the pure helpers that translate between them.
//
// Split out of `uploadQueue.ts` so the scheduler stays under the 350-line file
// limit and so P5/P7 can import the job types without dragging in the pool.
// Nothing here touches storage, the network or module state: every function is
// a pure mapping, which makes it cheap to reason about and impossible to make
// the queue inconsistent.

/** Drive's per-file ceiling (mirrors Rust `MAX_FILE_BYTES` in
 *  `file_upload/constants.rs`). Checked BEFORE the engine is invoked, so an
 *  impossible file never takes a slot. */
export const MAX_UPLOAD_FILE_BYTES = 5 * 1024 * 1024 * 1024 * 1024;

/** The stable error slugs `UploadErrorDto` may carry: the eleven
 *  `UploadError::code` values plus the registry's `already_in_progress`.
 *  Renaming one here without renaming it in Rust breaks the UI message table. */
export const UPLOAD_ERROR_CODES = [
  "cancelled",
  "paused",
  "session_expired",
  "too_large",
  "empty_file",
  "auth",
  "rate_limited",
  "network",
  "server",
  "io",
  "invalid_response",
  "already_in_progress",
] as const;

export type UploadErrorCode = (typeof UPLOAD_ERROR_CODES)[number];

export interface UploadJobError {
  code: UploadErrorCode;
  message: string;
  retryAfterSecs?: number | undefined;
}

export type UploadJobStatus =
  "queued" | "uploading" | "succeeded" | "failed" | "cancelled" | "paused";

export interface UploadFileInput {
  /** Absolute path of the source file on disk. */
  filePath: string;
  fileName: string;
  mimeType: string;
  totalSize: number;
}

export interface UploadJob {
  id: string;
  filePath: string;
  parentId: string;
  fileName: string;
  mimeType: string;
  totalSize: number;
  status: UploadJobStatus;
  uploaded: number;
  total: number;
  speedBytesPerSec?: number | undefined;
  error?: UploadJobError | undefined;
}

/** Progress payload from the Rust `Channel`, mirroring `UploadProgress`. */
export type UploadProgressEvent =
  | {
      stage: "uploading";
      uploadId: string;
      uploaded: number;
      total: number;
      percent?: number | undefined;
      speedBytesPerSec?: number | undefined;
      paused: boolean;
    }
  | { stage: "finalizing"; uploadId: string };

/** `UploadResult` from the Rust command (not surfaced yet: P5 will persist it). */
export interface UploadResultEvent {
  fileId: string;
  name: string;
  size: number;
  md5Checksum?: string | undefined;
}

const KNOWN_CODES: ReadonlySet<string> = new Set(UPLOAD_ERROR_CODES);

export function isTerminalStatus(status: UploadJobStatus): boolean {
  return (
    status === "succeeded" || status === "failed" || status === "cancelled"
  );
}

/** Concurrent-safe status read: `cancelJob` mutates `job.status` while the job
 *  is awaiting a token or the engine, so TypeScript's narrowing across an
 *  `await` is not valid in the scheduler. */
export function isJobCancelled(job: UploadJob): boolean {
  return job.status === "cancelled";
}

/** Frozen-ish copy for subscribers: the scheduler stays the only writer. */
export function snapshotJob(job: UploadJob): UploadJob {
  return {
    id: job.id,
    filePath: job.filePath,
    parentId: job.parentId,
    fileName: job.fileName,
    mimeType: job.mimeType,
    totalSize: job.totalSize,
    status: job.status,
    uploaded: job.uploaded,
    total: job.total,
    speedBytesPerSec: job.speedBytesPerSec,
    error: job.error ? { ...job.error } : undefined,
  };
}

/** Pre-flight gate: a file the engine is guaranteed to reject never takes a
 *  slot and never reaches Rust. */
export function validateFileInput(
  input: UploadFileInput,
): UploadJobError | null {
  if (!Number.isFinite(input.totalSize) || input.totalSize <= 0) {
    return {
      code: "empty_file",
      message: "empty_file: an empty file cannot be uploaded",
    };
  }
  if (input.totalSize > MAX_UPLOAD_FILE_BYTES) {
    return {
      code: "too_large",
      message: `too_large: the file is ${String(input.totalSize)} bytes, over the ${String(MAX_UPLOAD_FILE_BYTES)} byte limit`,
    };
  }
  return null;
}

/**
 * Normalises whatever `invoke` rejected with into the job error vocabulary.
 * The Rust command rejects with `UploadErrorDto` (an object); a transport-level
 * failure rejects with a string/Error whose prefix may still be a known slug.
 * An unrecognised failure is reported as `server` (the generic "the call
 * failed" bucket) rather than invented as a protocol error.
 */
export function toUploadJobError(err: unknown): UploadJobError {
  if (typeof err === "object" && err !== null) {
    const dto = err as {
      code?: unknown;
      message?: unknown;
      retryAfterSecs?: unknown;
    };
    if (typeof dto.code === "string" && KNOWN_CODES.has(dto.code)) {
      return {
        code: dto.code as UploadErrorCode,
        message: typeof dto.message === "string" ? dto.message : dto.code,
        retryAfterSecs:
          typeof dto.retryAfterSecs === "number"
            ? dto.retryAfterSecs
            : undefined,
      };
    }
  }
  const text =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : String(err);
  const prefix = text.split(":")[0]?.trim() ?? "";
  if (KNOWN_CODES.has(prefix)) {
    return { code: prefix as UploadErrorCode, message: text };
  }
  return { code: "server", message: text };
}
