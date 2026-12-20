import {
  findFileConflict,
  nextKeepBothFileName,
} from "../uploadConflictRules";
import type { UploadConflictChoice } from "../uploadConflictCoordinator";
import { listDriveChildEntries, type DriveLookupEntry } from "../uploadDriveLookup";
import { failJob, markSkipped } from "../uploadJobState";
import {
  isTerminalStatus,
  toUploadJobError,
  type UploadJob,
  type UploadJobError,
} from "../uploadJobTypes";
import { notifyUploadsNow, subscribeUploads } from "../uploadEvents";
import { resolveToken } from "../uploadPathGate";
import { captureError } from "../errorLog";
import {
  collectExistingNames,
  describeError,
  isEntryAlive,
  logUnexpected,
  releaseAndFinish,
} from "./entryLifecycle";
import {
  LOG_SOURCE,
  type PreflightEntry,
} from "./types";

export function applySkip(entry: PreflightEntry): void {
  const { job } = entry;
  if (isEntryAlive(entry)) {
    if (job.status === "paused") {
      job.conflictAction = "skip";
      notifyUploadsNow();
    } else {
      markSkipped(job);
    }
  }
  releaseAndFinish(entry);
}

export function applyKeepBoth(entry: PreflightEntry): void {
  const { job } = entry;
  if (isEntryAlive(entry)) {
    const effective = nextKeepBothFileName(
      job.fileName,
      collectExistingNames(entry.group),
    );
    job.conflictAction = "keepBoth";
    job.effectiveFileName = effective;
    entry.record.effectiveName = effective;
    notifyUploadsNow();
  }
  releaseAndFinish(entry);
}

export function applyReplaceWithId(
  entry: PreflightEntry,
  replaceFileId: string,
): void {
  const { job } = entry;
  entry.record.effectiveName = job.fileName;
  if (isEntryAlive(entry)) {
    job.conflictAction = "replace";
    job.replaceFileId = replaceFileId;
    notifyUploadsNow();
  }
  releaseAndFinish(entry);
}

function waitForPreviousSettled(
  entry: PreflightEntry,
  previous: UploadJob,
): Promise<void> {
  if (isTerminalStatus(previous.status)) return Promise.resolve();
  if (!isEntryAlive(entry)) return Promise.resolve();
  return new Promise((resolve) => {
    const unsubscribe = subscribeUploads(() => {
      if (isTerminalStatus(previous.status) || !isEntryAlive(entry)) {
        unsubscribe();
        resolve();
      }
    });
  });
}

async function lookupDriveForReplace(
  entry: PreflightEntry,
): Promise<
  | { ok: true; entries: DriveLookupEntry[] }
  | { ok: false; error: UploadJobError }
> {
  const tokenOutcome = await resolveToken();
  if (!tokenOutcome.ok) return { ok: false, error: tokenOutcome.error };
  try {
    const entries = await listDriveChildEntries(
      tokenOutcome.token,
      entry.job.parentId,
    );
    return { ok: true, entries };
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-conflict-lookup-failed:${entry.job.parentId}:${describeError(err)}`,
    });
    return { ok: false, error: toUploadJobError(err) };
  }
}

export async function resolveSameBatchReplace(entry: PreflightEntry): Promise<void> {
  const { job } = entry;
  entry.record.effectiveName = job.fileName;
  const previous = entry.virtualOwner;
  if (previous !== undefined) {
    await waitForPreviousSettled(entry, previous);
  }
  if (!isEntryAlive(entry)) {
    releaseAndFinish(entry);
    return;
  }

  let targetId: string | undefined;
  if (previous !== undefined && previous.status === "succeeded") {
    const preferred =
      previous.conflictAction === "replace" && previous.replaceFileId
        ? previous.replaceFileId
        : previous.fileId;
    if (typeof preferred === "string" && preferred.length > 0) {
      targetId = preferred;
    }
  }

  if (targetId !== undefined) {
    applyReplaceWithId(entry, targetId);
    return;
  }

  const lookup = await lookupDriveForReplace(entry);
  if (!isEntryAlive(entry)) {
    releaseAndFinish(entry);
    return;
  }
  if (!lookup.ok) {
    failJob(job, lookup.error);
    releaseAndFinish(entry);
    return;
  }

  const candidate = findFileConflict(
    lookup.entries.filter((item) => item.id !== job.fileId),
    job.fileName,
  );
  if (candidate !== null) {
    applyReplaceWithId(entry, candidate.id);
    return;
  }
  job.conflictAction = undefined;
  job.replaceFileId = undefined;
  notifyUploadsNow();
  releaseAndFinish(entry);
}

export function handleSameBatchReplaceError(
  entry: PreflightEntry,
  err: unknown,
): void {
  logUnexpected(entry, err);
  if (isEntryAlive(entry)) {
    failJob(entry.job, toUploadJobError(err));
  }
  releaseAndFinish(entry);
}

export async function applyAskChoice(
  entry: PreflightEntry,
  choice: UploadConflictChoice,
): Promise<void> {
  if (!isEntryAlive(entry)) {
    releaseAndFinish(entry);
    return;
  }
  if (choice === "skip") {
    applySkip(entry);
    return;
  }
  if (choice === "keepBoth") {
    applyKeepBoth(entry);
    return;
  }
  entry.record.effectiveName = entry.job.fileName;
  // A conflict with an earlier job of this batch must serialize through that
  // job even when a Drive candidate also exists, or two jobs would PATCH the
  // same Drive file concurrently.
  if (entry.virtualOwner !== undefined) {
    await resolveSameBatchReplace(entry);
    return;
  }
  if (entry.driveCandidate !== null && entry.driveCandidate !== undefined) {
    applyReplaceWithId(entry, entry.driveCandidate.id);
    return;
  }
  await resolveSameBatchReplace(entry);
}
