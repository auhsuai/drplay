import type { UploadSessionRow } from "../db/db";
import { captureError } from "./errorLog";
import type { UploadJob } from "./uploadJobTypes";
// P12d: the queue already imports this module (`adoptUploadSession`), so this is
// the back edge of one deliberate cycle. Safe because it is only READ at call
// time -- nothing below touches `hasUploadJob` while either module is still
// being evaluated, so no initialization order depends on it.
import { hasUploadJob } from "./uploadQueue";
import {
  deleteUploadSession,
  patchUploadSession,
  putUploadSession,
} from "./uploadSessionStore";
import { getActiveAccountId } from "./activeAccount";

// "Persist this upload so a restart can resume it" (P5b) — the write side.
//
// Split out of `uploadQueue.ts` / `uploadJobState.ts` so the throttle, the
// memory-only session table and the terminal transitions live together and stay
// testable on their own.
//
// Two levels of state:
//
// * `sessionUris` — uploadId -> URI the engine handed back. MEMORY ONLY. This
//   map is what proves "this upload has a session worth persisting"; it is
//   never logged, never put in a job snapshot and never shown.
// * the Dexie row — written at three moments only: when the session appears,
//   once per UPLOAD_SESSION_PERSIST_MS of progress, and on a status change.
//   Writing every progress event would put one IndexedDB transaction behind
//   every 200 ms tick, which is both slow and pointless: the engine re-reads the
//   authoritative offset from the session anyway.
//
// Durable queue: every entry is also written at enqueue time (without a session
// URI) so waiting/paused/failed-before-session entries survive a restart. The
// row is then updated on every status transition; only the URI itself is
// learned from the engine's `session` stage.

const LOG_SOURCE = "uploadSessionPersist";

/** Minimum gap between two progress writes for the same upload. */
export const UPLOAD_SESSION_PERSIST_MS = 5000;

/** uploadId -> session URI learned from the engine or adopted at restore. */
const sessionUris = new Map<string, string>();
/** uploadId -> Date.now() of the last Dexie write (the throttle window start). */
const lastWriteAt = new Map<string, number>();

/**
 * Remembers a session URI in memory only, without writing Dexie. Used by the
 * restore path, whose row is already stored: it just re-arms the "this upload
 * has a resumable session" state so a pause/failure right after the restart
 * still updates the right row.
 */
export function adoptUploadSession(uploadId: string, sessionUri: string): void {
  if (sessionUri.length === 0) return;
  sessionUris.set(uploadId, sessionUri);
}

type PersistedStatus = UploadSessionRow["status"];

/** Full row for a live queue entry. `sessionUri` is only included when the
 *  engine (or a restore) has already supplied one; the URI is never logged. */
function rowFromJob(
  job: UploadJob,
  status: PersistedStatus,
  now: number,
): UploadSessionRow {
  const sessionUri = sessionUris.get(job.id) ?? job.resumeSessionUri;
  const failed = status === "failed" && job.error !== undefined;
  return {
    uploadId: job.id,
    userEmail: getActiveAccountId(),
    filePath: job.filePath,
    parentId: job.parentId,
    fileName: job.fileName,
    mimeType: job.mimeType,
    totalSize: job.totalSize,
    chunkSize: job.chunkSize ?? 0,
    ...(sessionUri !== undefined && sessionUri.length > 0
      ? { sessionUri }
      : {}),
    uploadedBytes: clampBytes(job.uploaded, job.totalSize),
    status,
    // P6: the Drive id this upload owns rides along with the queue entry, so a
    // retry hands it back instead of minting a second file.
    fileId: job.fileId,
    // P9: the pick batch + folder-upload shape ride along so a restored job is
    // grouped exactly like the pick that created it.
    batchId: job.batchId,
    folderName: job.folderName,
    relativePath: job.relativePath,
    // Slice 2: conflict-resolution fields survive a restart with the session.
    replaceFileId: job.replaceFileId,
    effectiveFileName: job.effectiveFileName,
    conflictAction: job.conflictAction,
    ...(job.kind === "telegramCopy" && job.copy !== undefined
      ? {
          kind: "telegramCopy" as const,
          telegramPeerId: job.copy.peerId,
          telegramMessageId: job.copy.messageId,
          telegramAccountId: job.copy.accountId,
          ...(job.copy.manifest === true ? { telegramManifest: true } : {}),
        }
      : {}),
    ...(job.kind === "driveToTelegram" && job.driveToTelegram !== undefined
      ? {
          kind: "driveToTelegram" as const,
          driveFileId: job.driveToTelegram.driveFileId,
          driveResourceKey: job.driveToTelegram.resourceKey,
          telegramPeerId: job.driveToTelegram.peerId,
          telegramTopicId: job.driveToTelegram.topicId,
          telegramTargetName: job.driveToTelegram.targetName,
          telegramAccountId: job.driveToTelegram.accountId,
        }
      : {}),
    ...(failed
      ? {
          errorCode: job.error?.code,
          errorMessage: job.error?.message,
          retryAfterSecs: job.error?.retryAfterSecs,
        }
      : {}),
    updatedAt: now,
  };
}

/** Persists a freshly enqueued (or restored) entry immediately, before any
 *  upload starts. Waiting jobs keep their row with `status: "queued"`. */
export function persistQueuedUpload(job: UploadJob): void {
  if (!hasUploadJob(job.id)) return;
  const status: PersistedStatus =
    job.status === "failed"
      ? "failed"
      : job.status === "paused"
        ? "paused"
        : "queued";
  void putUploadSession(rowFromJob(job, status, Date.now()));
}

/**
 * The engine created (or resumed) the resumable session: store it now, before
 * the first chunk is sent. The first progress write is deliberately deferred by
 * one full window — the row just written already carries `uploadedBytes`.
 */
export function noteUploadSession(
  job: UploadJob,
  sessionUri: string,
  total: number,
): void {
  if (sessionUri.length === 0) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-session-empty-uri:${job.id}`,
    });
    return;
  }
  // A late event after `discardAllUploads()` (logout) still holds the dead job
  // object. Writing its URI now would re-create the row the logout wipe just
  // removed, leaving a write credential alive for the full TTL after sign-out.
  // The job is gone from the queue, so the event is stale: drop it on the floor.
  if (!hasUploadJob(job.id)) return;
  sessionUris.set(job.id, sessionUri);
  job.resumeSessionUri = sessionUri;
  const now = Date.now();
  lastWriteAt.set(job.id, now);
  void putUploadSession({
    ...rowFromJob(job, "uploading", now),
    uploadedBytes: clampBytes(job.uploaded, total),
  });
}

/**
 * Progress tick: writes the byte counter, but at most once per
 * UPLOAD_SESSION_PERSIST_MS per upload. Cheap enough to call on every event.
 */
export function noteUploadProgress(job: UploadJob): void {
  // Same stale-event guard as `noteUploadSession` (P12d): a progress tick that
  // lands after the logout teardown discarded the job must not touch Dexie.
  if (!hasUploadJob(job.id)) return;
  // Drive -> Telegram copy rows exist from enqueue time and have no session URI;
  // they still persist the byte counter so a restart restores the progress.
  if (!sessionUris.has(job.id) && job.kind !== "driveToTelegram") return;
  const now = Date.now();
  const last = lastWriteAt.get(job.id) ?? 0;
  if (now - last < UPLOAD_SESSION_PERSIST_MS) return;
  lastWriteAt.set(job.id, now);
  void patchUploadSession(job.id, {
    uploadedBytes: clampBytes(job.uploaded, job.totalSize),
    ...(job.kind === "driveToTelegram" && job.totalSize > 0
      ? { totalSize: Math.floor(job.totalSize) }
      : {}),
  });
}

/**
 * Status change on any queued entry: pause, resume, or failure. A full upsert
 * is used because the row now exists from enqueue time (even with no session
 * URI yet), and it must drop stale error fields when the job moves back to a
 * live state. An expired session is forgotten here so a later retry starts a
 * fresh session instead of hammering a dead URI forever.
 */
export function noteUploadStatus(
  job: UploadJob,
  status: "uploading" | "paused" | "failed",
): void {
  if (!hasUploadJob(job.id)) return;
  if (status === "failed" && job.error?.code === "session_expired") {
    sessionUris.delete(job.id);
    job.resumeSessionUri = undefined;
  }
  const now = Date.now();
  lastWriteAt.set(job.id, now);
  void putUploadSession(rowFromJob(job, status, now));
}

/**
 * The upload can no longer be resumed (accepted, cancelled, or abandoned):
 * drop the row and the in-memory URI. The URI itself is never logged, so the
 * only trace left is the upload id.
 */
export function forgetUploadSession(uploadId: string): void {
  // Stale event after logout teardown: the job is gone, so do not touch Dexie.
  if (!hasUploadJob(uploadId)) return;
  sessionUris.delete(uploadId);
  lastWriteAt.delete(uploadId);
  void deleteUploadSession(uploadId);
}

/** Byte counters are u64 on the Rust side and must never exceed the file. */
function clampBytes(uploaded: number, total: number): number {
  if (!Number.isFinite(uploaded) || uploaded <= 0) return 0;
  if (!Number.isFinite(total) || total <= 0) return Math.floor(uploaded);
  return Math.min(Math.floor(uploaded), Math.floor(total));
}

/** Test hook: forgets the in-memory session table and throttle clocks. */
export function resetUploadSessionPersistForTests(): void {
  sessionUris.clear();
  lastWriteAt.clear();
}
