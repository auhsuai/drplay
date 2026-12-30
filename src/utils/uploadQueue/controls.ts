import { invoke } from "@tauri-apps/api/core";

import { captureError } from "../errorLog";
import {
  markCancelled,
  markPaused,
  markQueued,
  markSkipped,
  markUploading,
} from "../uploadJobState";
import { isTerminalStatus, type UploadJob } from "../uploadJobTypes";
import { cancelUploadConflictPreflight } from "../uploadConflictFlow";
import { cancelTelegramCopyPreflight } from "../telegramCopyFlow";
import { withdrawUploadConflicts } from "../uploadConflictCoordinator";
import {
  cancelTelegramCopy,
  pauseTelegramCopy,
  resumeTelegramCopy,
} from "../telegramCopy";
import {
  cancelDriveToTelegramCopy,
  pauseDriveToTelegramCopy,
  resumeDriveToTelegramCopy,
} from "../driveToTelegram";
import { LOG_SOURCE } from "./constants";
import { jobs, pendingPreflight, pump } from "./scheduler";

/** Sends a control command to Rust for a running upload. Returns false (and
 *  logs) when the command fails; the caller then leaves the job state alone. */
async function runControl(
  job: UploadJob,
  action: "pause" | "resume" | "cancel",
): Promise<boolean> {
  try {
    if (job.kind === "telegramCopy") {
      if (action === "pause") return await pauseTelegramCopy(job.id);
      if (action === "resume") return await resumeTelegramCopy(job.id);
      return await cancelTelegramCopy(job.id);
    }
    if (job.kind === "driveToTelegram") {
      if (action === "pause") return await pauseDriveToTelegramCopy(job.id);
      if (action === "resume") return await resumeDriveToTelegramCopy(job.id);
      return await cancelDriveToTelegramCopy(job.id);
    }
    return await invoke<boolean>(`${action}_upload`, { uploadId: job.id });
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `${action}-${job.kind ?? "upload"}-failed:${err instanceof Error ? err.message : String(err)}`,
    });
    return false;
  }
}

/**
 * Pauses a running upload. The engine waits in place for a resume, so the job
 * keeps its slot until it settles: pausing frees CPU and network, not a
 * stream.
 */
export async function pauseJob(id: string): Promise<boolean> {
  const job = jobs.get(id);
  if (!job) return false;
  if (job.status === "queued") {
    // A queued job has no worker yet: pausing is queue state only, so the
    // pump skips it until the user resumes it.
    markPaused(job);
    return true;
  }
  if (job.status !== "uploading") return false;
  const ok = await runControl(job, "pause");
  if (!ok) return false;
  // The worker stays parked in Rust until this job is resumed.
  job.enginePaused = true;
  markPaused(job);
  return true;
}

/** Resumes a paused upload. */
export async function resumeJob(id: string): Promise<boolean> {
  const job = jobs.get(id);
  if (!job || job.status !== "paused") return false;
  if (job.conflictAction === "skip") {
    markSkipped(job);
    pendingPreflight.delete(id);
    return true;
  }
  if (job.enginePaused) {
    // Live worker parked in Rust: clear its pause flag; it continues from
    // the offset it held, on the same session.
    const ok = await runControl(job, "resume");
    if (!ok) return false;
    markUploading(job);
    return true;
  }
  // No live worker (paused while queued, or restored after a restart): hand
  // it back to the pool. `start_file_upload` carries the persisted session
  // URI + Drive id, so Rust queries the server offset instead of restarting
  // from byte 0.
  markQueued(job);
  pump();
  return true;
}

/**
 * Cancels a queued, running or paused upload. A queued job leaves the queue
 * without touching Rust (nothing to stop); a running one is stopped through
 * `cancel_upload`, and its slot is released when that command settles.
 */
export async function cancelJob(id: string): Promise<boolean> {
  const job = jobs.get(id);
  if (!job || isTerminalStatus(job.status)) return false;

  const wasRunning = job.status === "uploading" || job.status === "paused";
  markCancelled(job);
  pendingPreflight.delete(id);
  cancelUploadConflictPreflight(id);
  cancelTelegramCopyPreflight(id);
  withdrawUploadConflicts([id]);
  if (wasRunning) await runControl(job, "cancel");
  // A cancel that emptied a queue slot can be followed immediately by the next
  // file; a running job's own finally does the same when it settles.
  pump();
  return true;
}
