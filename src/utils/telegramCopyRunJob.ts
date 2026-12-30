import { Channel } from "@tauri-apps/api/core";
import {
  applyUploadProgress,
  failJob,
  markCancelled,
  markSkipped,
  markSucceeded,
} from "./uploadJobState";
import {
  isJobCancelled,
  type UploadJob,
  type UploadProgressEvent,
} from "./uploadJobTypes";
import {
  nextKeepBothFileName,
  type UploadConflictEntry,
} from "./uploadConflictRules";
import {
  submitUploadConflictBatch,
  withdrawUploadConflicts,
  type UploadConflictChoice,
} from "./uploadConflictCoordinator";
import {
  startTelegramCopy,
  telegramCopyErrorToJobError,
  type TelegramCopyConflictInfo,
  type TelegramCopyOutcome,
  type TelegramCopyRequest,
} from "./telegramCopy";
import { resolveToken } from "./uploadPathGate";
import {
  effectiveChunkBytes,
  getUploadChunkMib,
  getUploadStreams,
} from "./uploadSettings";

async function askConflictChoice(
  job: UploadJob,
  info: TelegramCopyConflictInfo,
): Promise<UploadConflictChoice> {
  const decisions = submitUploadConflictBatch(job.batchId, [
    {
      uploadId: job.id,
      fileName: info.fileName || job.fileName,
      existingName: info.conflict?.name ?? info.fileName,
      existingId: info.conflict?.fileId,
      existingSize:
        info.conflict?.size !== null && info.conflict?.size !== undefined
          ? info.conflict.size
          : undefined,
      identical: info.conflict?.identical === true,
    },
  ]);
  const decision = decisions.get(job.id);
  if (decision === undefined) return "skip";
  try {
    return await decision;
  } finally {
    withdrawUploadConflicts([job.id]);
  }
}

function applyFallbackChoice(
  job: UploadJob,
  choice: UploadConflictChoice,
  info: TelegramCopyConflictInfo,
): void {
  if (choice === "replace") {
    job.conflictAction = "replace";
    job.replaceFileId = info.conflict?.fileId;
    job.effectiveFileName = undefined;
    return;
  }
  if (choice === "keepBoth") {
    const existing: UploadConflictEntry | null =
      info.conflict !== null
        ? {
            id: info.conflict.fileId,
            name: info.conflict.name,
            mimeType: info.conflict.mimeType,
          }
        : null;
    const fallback = nextKeepBothFileName(
      job.fileName,
      new Set(existing !== null ? [existing.name] : []),
    );
    job.conflictAction = "keepBoth";
    job.effectiveFileName = info.keepBothName.trim() || fallback;
  }
}

/** Runs ONE Telegram -> Google Drive copy job to completion. Never throws. */
export async function runTelegramCopyJob(job: UploadJob): Promise<void> {
  if (job.copy === undefined) {
    failJob(job, { code: "server", message: "missing copy job metadata" });
    return;
  }
  try {
    const tokenOutcome = await resolveToken();
    if (isJobCancelled(job)) return;
    if (!tokenOutcome.ok) {
      failJob(job, tokenOutcome.error);
      return;
    }
    const chunkSize =
      job.chunkSize && job.chunkSize > 0
        ? job.chunkSize
        : effectiveChunkBytes(getUploadStreams(), getUploadChunkMib());
    job.chunkSize = chunkSize;

    // One Channel per job: stale events can never update another copy.
    const channel = new Channel<UploadProgressEvent>((event) => {
      applyUploadProgress(job, event);
    });
    const buildRequest = (): TelegramCopyRequest => ({
      copyId: job.id,
      accountId: job.copy?.accountId ?? "",
      peerId: job.copy?.peerId ?? "",
      messageId: job.copy?.messageId ?? 0,
      ...(job.copy?.manifest === true
        ? { manifestMessageId: job.copy.messageId }
        : {}),
      parentId: job.parentId,
      token: tokenOutcome.token,
      conflictAction: job.conflictAction ?? "ask",
      replaceFileId: job.replaceFileId,
      effectiveFileName: job.effectiveFileName,
      chunkSize,
    });

    let outcome: TelegramCopyOutcome = await startTelegramCopy(
      buildRequest(),
      channel,
    );
    if (isJobCancelled(job)) return;

    if (outcome.status === "conflict") {
      const choice = await askConflictChoice(job, outcome.info);
      if (isJobCancelled(job)) return;
      if (choice === "skip") {
        markSkipped(job);
        return;
      }
      applyFallbackChoice(job, choice, outcome.info);
      outcome = await startTelegramCopy(buildRequest(), channel);
      if (isJobCancelled(job)) return;
      if (outcome.status === "conflict") {
        failJob(job, {
          code: "server",
          message: "conflict could not be resolved",
        });
        return;
      }
    }

    if (outcome.status === "uploaded") {
      if (outcome.fileId !== "") job.fileId = outcome.fileId;
      if (outcome.name !== "") job.fileName = outcome.name;
      markSucceeded(job);
    } else {
      markSkipped(job);
    }
  } catch (err: unknown) {
    const error = telegramCopyErrorToJobError(err);
    if (isJobCancelled(job) || error.code === "cancelled") {
      markCancelled(job);
      return;
    }
    failJob(job, error);
  }
}
