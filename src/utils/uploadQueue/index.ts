// Upload queue / scheduler (P4): the public entry point for uploads.
//
// The Rust engine (P1) uploads ONE file per `start_file_upload` call and the
// commands (P2) can only address an upload that is already registered, so
// "how many at once, and in what order" is answered here, in plain TypeScript:
// no React, no Dexie (P5), no idempotency (P6), no UI (P7).
//
// - A BOUNDED worker pool, not `Promise.all`. `pump()` is the only dispatcher:
//   it hands at most `getUploadStreams()` jobs to the engine, re-reading the
//   setting every pass, so a change applies to the next dispatch and never
//   kills an upload that is already moving.
// - `createSemaphore` is the slot primitive (the same one bulk download uses).
//   One semaphore per stream count, reused: the setting can move up or down
//   without the fixed `maxConcurrent` of an old instance capping the pool.
// - Each file is its OWN state machine: a failure, a cancel or a token miss is
//   recorded on that job and the pool keeps draining. No job aborts the queue.
// - `invoke` never escapes: every call is caught and folded into the job.
//
// Job vocabulary (types, validation, error mapping) lives in uploadJobTypes.ts,
// the per-file worker body in uploadRunJob.ts, the per-job fs-scope + token
// preflight in uploadPathGate.ts, and every status write in uploadJobState.ts.

export { cancelJob, pauseJob, resumeJob } from "./controls";
export {
  enqueueDriveToTelegramCopies,
  enqueueTelegramCopies,
  enqueueUploads,
  retryDriveToTelegramJob,
  retryTelegramCopyJob,
} from "./enqueue";
export type { DriveToTelegramInput, TelegramCopyInput } from "./enqueue";
export {
  clearFinishedJobs,
  discardAllUploads,
  getUploadJob,
  getUploadJobs,
  hasUploadJob,
  markSkippedJobForTests,
  resetUploadsForTests,
  retryJob,
} from "./lifecycle";
export { subscribeUploads } from "../uploadEvents";
export {
  MAX_UPLOAD_FILE_BYTES,
  UPLOAD_ERROR_CODES,
} from "../uploadJobTypes";
export type {
  DriveToTelegramJobData,
  DriveToTelegramTarget,
  UploadConflictAction,
  UploadErrorCode,
  UploadFileInput,
  UploadJob,
  UploadJobError,
  UploadJobStatus,
  UploadProgressEvent,
} from "../uploadJobTypes";
