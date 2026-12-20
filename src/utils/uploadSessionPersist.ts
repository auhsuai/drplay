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
// A job with no session URI (a brand-new upload that has not reached the
// engine's `session` stage yet) touches Dexie not at all.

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
  const now = Date.now();
  lastWriteAt.set(job.id, now);
  void putUploadSession({
    uploadId: job.id,
    userEmail: getActiveAccountId(),
    filePath: job.filePath,
    parentId: job.parentId,
    fileName: job.fileName,
    mimeType: job.mimeType,
    totalSize: job.totalSize,
    chunkSize: job.chunkSize ?? 0,
    sessionUri,
    uploadedBytes: clampBytes(job.uploaded, total),
    status: "uploading",
    // P6: the Drive id this upload owns rides along with the session, so a retry
    // after a restart hands it back instead of minting a second file. Not a
    // credential: the URI above never leaves this function in a log or a message.
    fileId: job.fileId,
    // P9: the pick batch + folder-upload shape ride along with the session, so a
    // restored job is grouped exactly like the pick that created it.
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
        }
      : {}),
    updatedAt: now,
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
  if (!sessionUris.has(job.id)) return;
  const now = Date.now();
  const last = lastWriteAt.get(job.id) ?? 0;
  if (now - last < UPLOAD_SESSION_PERSIST_MS) return;
  lastWriteAt.set(job.id, now);
  void patchUploadSession(job.id, {
    uploadedBytes: clampBytes(job.uploaded, job.totalSize),
  });
}

/**
 * Status change on an upload that owns a session: pause (flushing the byte
 * counter immediately — a crash while paused must not lose the last window),
 * resume, or failure.
 */
export function noteUploadStatus(
  job: UploadJob,
  status: "uploading" | "paused" | "failed",
): void {
  if (!sessionUris.has(job.id)) return;
  lastWriteAt.set(job.id, Date.now());
  void patchUploadSession(job.id, {
    status,
    uploadedBytes: clampBytes(job.uploaded, job.totalSize),
  });
}

/**
 * The upload can no longer be resumed (accepted, cancelled, or abandoned):
 * drop the row and the in-memory URI. The URI itself is never logged, so the
 * only trace left is the upload id.
 */
export function forgetUploadSession(uploadId: string): void {
  const had = sessionUris.delete(uploadId);
  lastWriteAt.delete(uploadId);
  if (!had) return;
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
