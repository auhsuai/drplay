// Upload job vocabulary (P4): the shape of a queued file, the error slugs the
// Rust command reports, and the pure helpers that translate between them.
//
// Split out of `uploadQueue.ts` so the scheduler stays under the 350-line file
// limit and so P5/P7 can import the job types without dragging in the pool.
// Nothing here touches storage, the network or module state: every function is
// a pure mapping, which makes it cheap to reason about and impossible to make
// the queue inconsistent.
//
// P10: the two VALUES (size ceiling, error slugs) live in
// `uploadJobConstants.ts` — this file was at the 350-line ceiling. They are
// re-exported below, so `from "./uploadJobTypes"` still resolves every name.

import {
  MAX_UPLOAD_FILE_BYTES,
  UPLOAD_ERROR_CODES,
  type UploadErrorCode,
} from "./uploadJobConstants";

export {
  MAX_UPLOAD_FILE_BYTES,
  UPLOAD_ERROR_CODES,
  type UploadErrorCode,
} from "./uploadJobConstants";

export interface UploadJobError {
  code: UploadErrorCode;
  message: string;
  retryAfterSecs?: number | undefined;
}

export type UploadJobStatus =
  | "queued"
  | "uploading"
  | "succeeded"
  | "failed"
  | "cancelled"
  | "paused"
  | "skipped";

/** How a duplicate-name conflict was resolved (Slice 2 plumbing). */
export type UploadConflictAction = "skip" | "replace" | "keepBoth";

/** Backend scope for a Telegram -> Google Drive copy job. */
export interface TelegramCopyJobData {
  peerId: string;
  messageId: number;
  accountId: string;
  /** True when `messageId` is a split-copy manifest document message. */
  manifest?: boolean | undefined;
}

/** Destination chosen for a Drive -> Telegram copy job. `peerId` is `"self"`
 *  for Saved Messages, or the same peer id string the Telegram commands use. */
export interface DriveToTelegramTarget {
  peerId: string;
  topicId?: number | undefined;
  /** Display label kept on the job for the panel row. */
  targetName: string;
}

/** Backend scope for a Google Drive -> Telegram copy job. */
export interface DriveToTelegramJobData extends DriveToTelegramTarget {
  driveFileId: string;
  resourceKey?: string | undefined;
  accountId: string;
}

export type UploadJobKind = "upload" | "telegramCopy" | "driveToTelegram";

export interface UploadFileInput {
  /** Absolute path of the source file on disk. */
  filePath: string;
  fileName: string;
  mimeType: string;
  totalSize: number;
  /**
   * Queue id to reuse instead of minting a new one. Set only by the restore path
   * (P5b), where the id is also the key of the persisted session row: minting a
   * fresh one would orphan that row.
   */
  uploadId?: string | undefined;
  /**
   * The Drive file id this upload owns, when a previous run already minted one
   * (P6). Handed back to the engine so a retry cannot create a second file:
   * Drive answers `409` for a second creation with the same id. Not a
   * credential — unlike `resumeSessionUri`.
   */
  clientGeneratedId?: string | undefined;
  /**
   * Resumable session a previous run persisted. `start_file_upload` continues
   * this session instead of creating a new one. NEVER logged or shown.
   */
  resumeSessionUri?: string | undefined;
  /**
   * Chunk size the session was created with. `undefined`/`0` means "use the
   * current setting" (the engine normalises either way; a resumed session does
   * not require matching chunk boundaries).
   */
  chunkSize?: number | undefined;
  /**
   * Bytes already on Drive, when this input continues a persisted session.
   * Seeded so the pool's first status write does not overwrite the remembered
   * offset with 0 before the engine reports the authoritative one.
   */
  uploaded?: number | undefined;
  /**
   * Restore a persisted session that the user had paused: the job is listed
   * as `paused` and the pool leaves it alone until the user resumes it. Only
   * the restore path sets this; a normal enqueue still starts queued.
   */
  startPaused?: boolean | undefined;
  /**
   * One pick action = one batch (P9): `enqueueUploads` mints ONE id for the
   * whole call, and the restore path carries it over. A grouping key, not a
   * credential.
   */
  batchId?: string | undefined;
  /** Folder name of a folder upload (P9); undefined for loose files. */
  folderName?: string | undefined;
  /** Path inside the upload root (P9): the file name for a loose file, which is
   *  what `createUploadJob` defaults it to. */
  relativePath?: string | undefined;
  /** Drive folder for THIS file, overriding the batch parent (P12b): a folder
   *  upload files each subdirectory under its own id, so one batch can span many
   *  parents. Undefined = the parent the batch was enqueued with. */
  parentId?: string | undefined;
  /** Existing Drive file id whose content is replaced in place (Slice 2). */
  replaceFileId?: string | undefined;
  /** Actual name sent to Drive when it differs from `fileName`. */
  effectiveFileName?: string | undefined;
  /** How a duplicate-name conflict was resolved (Slice 2 plumbing). */
  conflictAction?: UploadConflictAction | undefined;
  kind?: UploadJobKind | undefined;
  copy?: TelegramCopyJobData | undefined;
  driveToTelegram?: DriveToTelegramJobData | undefined;
  /** Error carried by a restored `failed` row so the entry comes back failed
   *  with its reason instead of being dropped or silently retried. */
  initialError?: UploadJobError | undefined;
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
  /**
   * One pick action = one batch (P9): every file of the same pick shares this
   * id, so multi-select/folder uploads can be grouped later.
   */
  batchId: string;
  /** Folder name for a folder upload (P9); undefined for loose files. */
  folderName?: string | undefined;
  /** Path inside the upload root; for a loose file this is `fileName`. */
  relativePath: string;
  speedBytesPerSec?: number | undefined;
  /** Split Drive -> Telegram copy: current 1-based part and total parts. */
  partIndex?: number | undefined;
  partCount?: number | undefined;
  error?: UploadJobError | undefined;
  /** Chunk size in bytes actually used for this transfer (0 = not decided yet). */
  chunkSize?: number | undefined;
  /** Resumable session to continue. A write credential: never leaves the
   *  scheduler — `snapshotJob` deliberately omits it. */
  resumeSessionUri?: string | undefined;
  /** The Drive file id this upload OWNS (P6): minted by Rust
   *  (`files.generateIds`) and reported on the `session` stage, or restored from
   *  the persisted row. Sent back on every attempt, so a retry after a lost
   *  answer cannot create a second file. NOT a credential (unlike the session
   *  URI), so `snapshotJob` copies it for the UI. */
  fileId?: string | undefined;
  /**
   * Internal, memory-only: true when the paused job still has a live Rust
   * worker parked in `wait_for_resume`. A paused job restored after a restart
   * (or paused while still queued) has no worker, so resuming it must go back
   * through the pool (`start_file_upload` with its session URI) instead of
   * signalling a registry entry that no longer exists. Never persisted and
   * never copied by `snapshotJob`.
   */
  enginePaused?: boolean | undefined;
  /** Existing Drive file id replaced in place; never the idempotency id. */
  replaceFileId?: string | undefined;
  /** Actual name sent to Drive when it differs from `fileName`. */
  effectiveFileName?: string | undefined;
  /** How a duplicate-name conflict was resolved (Slice 2 plumbing). */
  conflictAction?: UploadConflictAction | undefined;
  kind?: UploadJobKind | undefined;
  copy?: TelegramCopyJobData | undefined;
  driveToTelegram?: DriveToTelegramJobData | undefined;
}

/** Progress payload from the Rust `Channel`, mirroring `UploadProgress`. */
export type UploadProgressEvent =
  | {
      /**
       * The resumable session exists (created now, or resumed from the URI the
       * frontend handed back), emitted before the first chunk so the URI can be
       * persisted. `sessionUri` is a write credential: store it, never log it.
       */
      stage: "session";
      uploadId: string;
      sessionUri: string;
      total: number;
      /**
       * The pre-generated Drive id this upload owns (P6), absent when the
       * transport could not mint one. Persisted with the session so a retry can
       * hand it back as `clientGeneratedId`.
       */
      fileId?: string | undefined;
    }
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
    status === "succeeded" ||
    status === "failed" ||
    status === "cancelled" ||
    status === "skipped"
  );
}

/** Concurrent-safe status read: `cancelJob` mutates `job.status` while the job
 *  is awaiting a token or the engine, so TypeScript's narrowing across an
 *  `await` is not valid in the scheduler. */
export function isJobCancelled(job: UploadJob): boolean {
  return job.status === "cancelled";
}

/** Frozen-ish copy for subscribers: the scheduler stays the only writer.
 *
 *  `resumeSessionUri` is deliberately NOT copied: it is a write credential for
 *  one file, and everything reachable from here ends up in UI state, a log or a
 *  toast. Subscribers only need the arithmetic and the status.
 *
 *  `fileId` IS copied: a Drive file id is not a credential, and the retry
 *  decision ("this upload already owns a file") is taken from this snapshot. */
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
    // P9: plain grouping data, not a credential, so subscribers may read it.
    batchId: job.batchId,
    folderName: job.folderName,
    relativePath: job.relativePath,
    speedBytesPerSec: job.speedBytesPerSec,
    partIndex: job.partIndex,
    partCount: job.partCount,
    error: job.error ? { ...job.error } : undefined,
    chunkSize: job.chunkSize,
    fileId: job.fileId,
    replaceFileId: job.replaceFileId,
    effectiveFileName: job.effectiveFileName,
    conflictAction: job.conflictAction,
    kind: job.kind,
    copy: job.copy ? { ...job.copy } : undefined,
    driveToTelegram: job.driveToTelegram
      ? { ...job.driveToTelegram }
      : undefined,
  };
}

/**
 * Builds the record the scheduler keeps for one file. Pure apart from the id the
 * caller passes in, so "what a queued job looks like" (including the fields the
 * pre-flight gate rejected it for) is one testable mapping instead of an inline
 * object literal.
 */
export function createUploadJob(
  id: string,
  input: UploadFileInput,
  parentId: string,
  error: UploadJobError | null,
  batchId: string,
): UploadJob {
  return {
    id,
    filePath: input.filePath,
    // P12b: a folder upload knows the id of each file's folder, so a per-file
    // override wins; a loose file/pick keeps the batch parent it came with.
    parentId: input.parentId ?? parentId,
    fileName: input.fileName,
    mimeType: input.mimeType,
    totalSize: input.totalSize,
    status: error ? "failed" : input.startPaused ? "paused" : "queued",
    uploaded: input.uploaded ?? 0,
    total: input.totalSize,
    // P9: the batch belongs to the PICK, so `enqueueUploads` passes one id in.
    batchId,
    folderName: input.folderName,
    // A loose file's "path inside the upload" is simply its name.
    relativePath: input.relativePath ?? input.fileName,
    speedBytesPerSec: undefined,
    error: error ?? undefined,
    chunkSize: input.chunkSize,
    resumeSessionUri: input.resumeSessionUri,
    fileId: input.clientGeneratedId,
    replaceFileId: input.replaceFileId,
    effectiveFileName: input.effectiveFileName,
    conflictAction: input.conflictAction,
    kind: input.kind,
    copy: input.copy,
  };
}

/** One retry input built from a settled upload job (keeps its grouping/idempotency). */
export function retryInput(job: UploadJob): UploadFileInput {
  return {
    filePath: job.filePath,
    fileName: job.fileName,
    mimeType: job.mimeType,
    totalSize: job.totalSize,
    clientGeneratedId: job.fileId,
    batchId: job.batchId,
    folderName: job.folderName,
    relativePath: job.relativePath,
    replaceFileId: job.replaceFileId,
    effectiveFileName: job.effectiveFileName,
    conflictAction: job.conflictAction,
  };
}

/**
 * The `UploadRequest` payload of `start_file_upload`, in the exact shape Rust
 * deserialises (`file_upload/types.rs`, `#[serde(rename_all = "camelCase")]`).
 *
 * One mapping instead of an inline literal in the scheduler: the wire names are
 * a contract with Rust, and "the retry forgot to send the id back" is the kind
 * of regression a single named object makes visible. Optional fields are
 * `undefined` rather than absent so the type stays stable; `undefined` keys
 * disappear from the JSON that crosses the IPC boundary, which is what the
 * `#[serde(default)]` fields on the Rust side expect.
 */
export interface UploadStartRequest {
  uploadId: string;
  filePath: string;
  parentId: string;
  fileName: string;
  mimeType: string;
  totalSize: number;
  chunkSize: number;
  /** Bearer token for this attempt. Never logged. */
  token: string;
  /** Persisted session to continue (P5b). A write credential: never logged. */
  resumeSessionUri?: string | undefined;
  /** The Drive id this upload already owns (P6): the idempotency key. */
  clientGeneratedId?: string | undefined;
  /** Existing Drive file id to replace in place via PATCH (Slice 2). */
  replaceFileId?: string | undefined;
  /** Actual name sent to Drive, overriding `fileName` (Slice 2). */
  effectiveFileName?: string | undefined;
  /** Resolved duplicate-name conflict action (Slice 2 plumbing). */
  conflictAction?: UploadConflictAction | undefined;
}

export function buildUploadRequest(
  job: UploadJob,
  token: string,
  chunkSize: number,
): UploadStartRequest {
  return {
    uploadId: job.id,
    filePath: job.filePath,
    parentId: job.parentId,
    fileName: job.fileName,
    mimeType: job.mimeType,
    totalSize: job.totalSize,
    chunkSize,
    token,
    resumeSessionUri: job.resumeSessionUri,
    // P6: hand the id back so Drive refuses to create a second file. Absent for
    // an upload that never learned one (the engine mints it then). A replace
    // target is NEVER an idempotency id, so it is not sent here.
    clientGeneratedId: job.replaceFileId ? undefined : job.fileId,
    replaceFileId: job.replaceFileId,
    effectiveFileName: job.effectiveFileName,
    conflictAction: job.conflictAction,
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
