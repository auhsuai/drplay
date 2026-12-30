import { Channel } from "@tauri-apps/api/core";

import {
  driveToTelegramErrorToJobError,
  normalizeDriveTelegramProgress,
  startDriveToTelegramCopy,
} from "./driveToTelegram";
import { captureError } from "./errorLog";
import {
  applyDriveToTelegramProgress,
  failJob,
  markCancelled,
  markSucceeded,
} from "./uploadJobState";
import { isJobCancelled, type UploadJob } from "./uploadJobTypes";
import { resolveToken } from "./uploadPathGate";

const LOG_SOURCE = "driveToTelegramRunJob";

/** Runs ONE Google Drive -> Telegram copy job to completion. Never throws. */
export async function runDriveToTelegramJob(job: UploadJob): Promise<void> {
  const data = job.driveToTelegram;
  if (data === undefined) {
    failJob(job, {
      code: "copy_failed",
      message: "copy_failed: missing driveToTelegram job metadata",
    });
    return;
  }
  try {
    const tokenOutcome = await resolveToken();
    if (isJobCancelled(job)) return;
    if (!tokenOutcome.ok) {
      failJob(job, tokenOutcome.error);
      return;
    }

    // One Channel per job: stale events can never update another copy.
    const channel = new Channel((raw) => {
      const event = normalizeDriveTelegramProgress(raw);
      if (event === null) {
        void captureError({
          level: "warn",
          source: LOG_SOURCE,
          message: `drive-telegram-progress-invalid:${job.id}`,
        });
        return;
      }
      applyDriveToTelegramProgress(job, event);
    });

    const outcome = await startDriveToTelegramCopy(
      {
        copyId: job.id,
        accountId: data.accountId,
        fileId: data.driveFileId,
        resourceKey: data.resourceKey,
        peerId: data.peerId,
        topicId: data.topicId,
        token: tokenOutcome.token,
      },
      channel,
    );
    if (isJobCancelled(job)) return;
    if (outcome.fileName !== "") job.fileName = outcome.fileName;
    if (outcome.size > 0) {
      job.totalSize = outcome.size;
      job.total = outcome.size;
    }
    if (outcome.partMessageIds !== undefined && outcome.partMessageIds.length > 0) {
      job.partCount = outcome.partMessageIds.length;
    }
    markSucceeded(job);
  } catch (err: unknown) {
    const error = driveToTelegramErrorToJobError(err);
    if (isJobCancelled(job) || error.code === "cancelled") {
      markCancelled(job);
      return;
    }
    failJob(job, error);
  }
}
