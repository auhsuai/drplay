import { captureError } from "../errorLog";
import { notifyUploadsNow } from "../uploadEvents";
import { markSkipped } from "../uploadJobState";
import {
  createUploadJob,
  validateFileInput,
  type DriveToTelegramTarget,
  type UploadConflictAction,
  type UploadFileInput,
  type UploadJob,
} from "../uploadJobTypes";
import {
  classifyUploadPreflight,
  startUploadConflictPreflight,
} from "../uploadConflictFlow";
import {
  classifyTelegramCopyPreflight,
  startTelegramCopyPreflight,
} from "../telegramCopyFlow";
import {
  adoptUploadSession,
  persistQueuedUpload,
} from "../uploadSessionPersist";
import { getUploadSession } from "../uploadSessionStore";
import { getActiveGoogleAccountId } from "../activeAccount";
import { LOG_SOURCE } from "./constants";
import {
  jobs,
  order,
  pendingPreflight,
  preflightHost,
  pump,
} from "./scheduler";

function newUploadId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `up-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}

/** Queues one job per file and starts as many as the pool allows. A file that
 *  can never upload (0 byte / over the 5 TiB ceiling) is recorded as `failed`
 *  immediately, so the UI can list it without a wasted engine call. */
export function enqueueUploads(
  files: UploadFileInput[],
  parentId: string,
): string[] {
  const ids: string[] = [];
  const preflightJobs: UploadJob[] = [];
  // P9: ONE batch for the whole call — a 10-file multi-select is one batch, not
  // ten. A caller that already owns the id (the restore path, which persists it)
  // keeps it, so a restarted job does not land in a brand-new group.
  const batchId =
    files.find((input) => input.batchId !== undefined)?.batchId ??
    newUploadId();
  for (const input of files) {
    const id = input.uploadId ?? newUploadId();
    const invalid = validateFileInput(input);
    const job = createUploadJob(
      id,
      input,
      parentId,
      invalid ?? input.initialError ?? null,
      batchId,
    );
    // Memory-only echo of the stored URI: a pause/failure right after a restore
    // must update THAT row before the engine re-reports the session.
    if (input.resumeSessionUri) {
      adoptUploadSession(id, input.resumeSessionUri);
    }
    // A retry re-enqueues under the same id: replace the terminal job in place
    // without adding a second order entry or a duplicate row in the panel.
    const existed = jobs.has(id);
    jobs.set(id, job);
    if (!existed) order.push(id);
    pendingPreflight.delete(id);
    ids.push(id);
    // Durable queue: every entry (waiting included) is on disk before any
    // upload starts, so a crash/hot-reload restores the whole queue.
    persistQueuedUpload(job);
    if (invalid) {
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `upload-rejected (${invalid.code}): ${input.fileName}`,
      });
    }
    const preflight = classifyUploadPreflight(job);
    if (preflight === "skip") {
      markSkipped(job);
    } else if (preflight === "lookup") {
      pendingPreflight.add(id);
      preflightJobs.push(job);
    }
  }
  // Mark every preflight job pending BEFORE the first pump: the pool must never
  // dispatch a job whose duplicates were not checked yet.
  if (preflightJobs.length > 0) {
    startUploadConflictPreflight(preflightJobs, preflightHost);
  }
  notifyUploadsNow();
  pump();
  return ids;
}

export interface TelegramCopyInput {
  copyId?: string | undefined;
  peerId: string;
  messageId: number;
  fileName: string;
  mimeType?: string | undefined;
  totalSize?: number | undefined;
  accountId?: string | undefined;
  manifest?: boolean | undefined;
  chunkSize?: number | undefined;
  uploaded?: number | undefined;
  startPaused?: boolean | undefined;
  batchId?: string | undefined;
  resumeSessionUri?: string | undefined;
  replaceFileId?: string | undefined;
  effectiveFileName?: string | undefined;
  conflictAction?: UploadConflictAction | undefined;
  initialError?: UploadJob["error"] | undefined;
}

/** Queues Telegram -> Google Drive copy jobs in the shared transfer queue. */
export function enqueueTelegramCopies(
  inputs: TelegramCopyInput[],
  parentId: string,
): string[] {
  const ids: string[] = [];
  const preflightJobs: UploadJob[] = [];
  const batchId =
    inputs.find((input) => input.batchId !== undefined)?.batchId ??
    newUploadId();
  for (const input of inputs) {
    const id = input.copyId ?? newUploadId();
    const accountId = input.accountId ?? getActiveGoogleAccountId();
    const totalSize = input.totalSize ?? 0;
    const initialError = input.initialError;
    const job: UploadJob = {
      id,
      filePath: "",
      parentId,
      fileName: input.fileName,
      mimeType: input.mimeType ?? "",
      totalSize,
      status: initialError ? "failed" : input.startPaused ? "paused" : "queued",
      uploaded: input.uploaded ?? 0,
      total: totalSize,
      batchId: input.batchId ?? batchId,
      relativePath: input.fileName,
      speedBytesPerSec: undefined,
      error: initialError,
      chunkSize: input.chunkSize,
      resumeSessionUri: input.resumeSessionUri,
      fileId: undefined,
      replaceFileId: input.replaceFileId,
      effectiveFileName: input.effectiveFileName,
      conflictAction: input.conflictAction,
      kind: "telegramCopy",
      copy: {
        peerId: input.peerId,
        messageId: input.messageId,
        accountId,
        ...(input.manifest === true ? { manifest: true } : {}),
      },
    };
    if (input.resumeSessionUri) {
      adoptUploadSession(id, input.resumeSessionUri);
    }
    const existed = jobs.has(id);
    jobs.set(id, job);
    if (!existed) order.push(id);
    pendingPreflight.delete(id);
    ids.push(id);
    persistQueuedUpload(job);
    const preflight = classifyTelegramCopyPreflight(job);
    if (preflight === "skip") {
      markSkipped(job);
    } else if (preflight === "lookup") {
      pendingPreflight.add(id);
      preflightJobs.push(job);
    }
  }
  if (preflightJobs.length > 0) {
    startTelegramCopyPreflight(preflightJobs, preflightHost);
  }
  notifyUploadsNow();
  pump();
  return ids;
}

export interface DriveToTelegramInput {
  uploadId?: string | undefined;
  driveFileId: string;
  resourceKey?: string | undefined;
  fileName: string;
  mimeType?: string | undefined;
  totalSize?: number | undefined;
  /** Overrides the batch-level parent (search results/mixed folders). */
  parentId?: string | undefined;
  target: DriveToTelegramTarget;
  /** Google account scope for the backend copy session. */
  accountId?: string | undefined;
  uploaded?: number | undefined;
  startPaused?: boolean | undefined;
  batchId?: string | undefined;
  initialError?: UploadJob["error"] | undefined;
}

function hasQueuedDriveToTelegramDuplicate(
  input: DriveToTelegramInput,
  id: string,
): boolean {
  const target = input.target;
  for (const job of jobs.values()) {
    if (job.id === id) continue;
    if (job.kind !== "driveToTelegram" || job.driveToTelegram === undefined) {
      continue;
    }
    const data = job.driveToTelegram;
    if (
      data.driveFileId === input.driveFileId &&
      data.peerId === target.peerId &&
      (data.topicId ?? null) === (target.topicId ?? null)
    ) {
      return true;
    }
  }
  return false;
}

/** Queues Google Drive -> Telegram copy jobs in the shared transfer queue. */
export function enqueueDriveToTelegramCopies(
  inputs: DriveToTelegramInput[],
  parentId: string,
): string[] {
  const ids: string[] = [];
  const batchId =
    inputs.find((input) => input.batchId !== undefined)?.batchId ??
    newUploadId();
  for (const input of inputs) {
    const id = input.uploadId ?? newUploadId();
    if (hasQueuedDriveToTelegramDuplicate(input, id)) continue;
    const accountId = input.accountId ?? getActiveGoogleAccountId();
    const totalSize = input.totalSize ?? 0;
    const initialError = input.initialError;
    const target = input.target;
    const job: UploadJob = {
      id,
      filePath: "",
      parentId: input.parentId ?? parentId,
      fileName: input.fileName,
      mimeType: input.mimeType ?? "",
      totalSize,
      status: initialError ? "failed" : input.startPaused ? "paused" : "queued",
      uploaded: input.uploaded ?? 0,
      total: totalSize,
      batchId: input.batchId ?? batchId,
      relativePath: input.fileName,
      speedBytesPerSec: undefined,
      error: initialError,
      kind: "driveToTelegram",
      driveToTelegram: {
        driveFileId: input.driveFileId,
        resourceKey: input.resourceKey,
        peerId: target.peerId,
        topicId: target.topicId,
        targetName: target.targetName,
        accountId,
      },
    };
    const existed = jobs.has(id);
    jobs.set(id, job);
    if (!existed) order.push(id);
    pendingPreflight.delete(id);
    ids.push(id);
    persistQueuedUpload(job);
  }
  notifyUploadsNow();
  pump();
  return ids;
}

/** Retries a settled Drive -> Telegram copy under its existing id so the Rust
 *  session store can answer Completed idempotently (or retry cleanly). */
export async function retryDriveToTelegramJob(job: UploadJob): Promise<void> {
  if (job.kind !== "driveToTelegram" || job.driveToTelegram === undefined) {
    return;
  }
  const data = job.driveToTelegram;
  const row = await getUploadSession(job.id);
  enqueueDriveToTelegramCopies(
    [
      {
        uploadId: job.id,
        driveFileId: data.driveFileId,
        resourceKey: data.resourceKey,
        fileName: job.fileName,
        mimeType: job.mimeType,
        totalSize: job.totalSize,
        parentId: job.parentId,
        target: {
          peerId: data.peerId,
          topicId: data.topicId,
          targetName: data.targetName,
        },
        accountId: data.accountId,
        uploaded: row?.uploadedBytes,
        batchId: job.batchId,
      },
    ],
    job.parentId,
  );
}

/** Retries a settled copy job under its existing id (Rust resumes its own
 *  persisted copy session by metadata key; the persisted row restores the
 *  resume marker that skips duplicate preflight). */
export async function retryTelegramCopyJob(job: UploadJob): Promise<void> {
  if (job.kind !== "telegramCopy" || job.copy === undefined) return;
  const row = await getUploadSession(job.id);
  enqueueTelegramCopies(
    [
      {
        copyId: job.id,
        peerId: job.copy.peerId,
        messageId: job.copy.messageId,
        accountId: job.copy.accountId,
        manifest: job.copy.manifest,
        fileName: job.fileName,
        mimeType: job.mimeType,
        totalSize: job.totalSize,
        chunkSize: row?.chunkSize,
        uploaded: row?.uploadedBytes,
        resumeSessionUri: row?.sessionUri,
        replaceFileId: job.replaceFileId,
        effectiveFileName: job.effectiveFileName,
        conflictAction: job.conflictAction,
      },
    ],
    job.parentId,
  );
}
