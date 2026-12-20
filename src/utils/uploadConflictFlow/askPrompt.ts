import { findFileConflict } from "../uploadConflictRules";
import {
  submitUploadConflictBatch,
  type UploadConflictPromptItem,
} from "../uploadConflictCoordinator";
import { failJob } from "../uploadJobState";
import { toUploadJobError } from "../uploadJobTypes";
import {
  applyAskChoice,
  applyKeepBoth,
  applyReplaceWithId,
  applySkip,
  handleSameBatchReplaceError,
  resolveSameBatchReplace,
} from "./actions";
import {
  computeIdentical,
  isEntryAlive,
  logUnexpected,
  needsIdenticalHash,
  normalizeSize,
  releaseAndFinish,
} from "./entryLifecycle";
import {
  type BatchSession,
  type ParentGroup,
  type ParentRecord,
  type PreflightEntry,
  type PromptDescriptor,
} from "./types";

export function maybeFinalizeAskPrompt(session: BatchSession): void {
  if (session.aborted) return;
  if (session.groupsRemaining > 0 || session.pendingHashes > 0) return;
  finalizeAskPrompt(session);
}

export function completeGroupDetection(group: ParentGroup): void {
  if (group.settled) return;
  group.settled = true;
  const session = group.session;
  session.groupsRemaining -= 1;
  maybeFinalizeAskPrompt(session);
}

export function detectEntry(entry: PreflightEntry, group: ParentGroup): void {
  const { job } = entry;
  const earlierMatches = group.records.filter(
    (record) =>
      record.originalName === job.fileName ||
      record.effectiveName === job.fileName,
  );
  const record: ParentRecord = { job, originalName: job.fileName };
  group.records.push(record);
  entry.record = record;
  entry.virtualOwner =
    earlierMatches.length > 0
      ? earlierMatches[earlierMatches.length - 1]?.job
      : undefined;

  // Retry self: a Drive entry this job already owns (same fileId) is not a
  // conflict; other same-name entries still are.
  const driveCandidate = findFileConflict(
    group.driveEntries.filter((item) => item.id !== job.fileId),
    job.fileName,
  );
  const hasVirtualConflict = earlierMatches.length > 0;
  if (driveCandidate === null && !hasVirtualConflict) {
    record.effectiveName = job.fileName;
    releaseAndFinish(entry);
    return;
  }

  const mode = entry.session.mode;
  if (mode === "skip") {
    applySkip(entry);
    return;
  }
  if (mode === "keepBoth") {
    applyKeepBoth(entry);
    return;
  }
  if (mode === "replace") {
    record.effectiveName = job.fileName;
    if (!hasVirtualConflict && driveCandidate !== null) {
      applyReplaceWithId(entry, driveCandidate.id);
      return;
    }
    // Conflict with an earlier job of this batch (with or without a Drive
    // candidate): always wait for that job before touching any file id.
    void resolveSameBatchReplace(entry).catch((err: unknown) => {
      handleSameBatchReplaceError(entry, err);
    });
    return;
  }

  // Ask mode: hash only when a same-name same-size Drive candidate has an md5
  // (dialog label only). Hashing runs off the detection loop so later
  // non-conflicting jobs in this parent are released immediately; only the
  // dialog submission waits for the label.
  entry.driveCandidate = driveCandidate;
  const item: UploadConflictPromptItem = {
    uploadId: job.id,
    fileName: job.fileName,
    existingName: driveCandidate?.name ?? job.fileName,
    existingId: driveCandidate?.id,
    existingSize: normalizeSize(driveCandidate?.size),
    identical: false,
  };
  entry.session.askDescriptors.push({ entry, item, driveCandidate });
  if (!needsIdenticalHash(job, driveCandidate)) return;

  const session = entry.session;
  session.pendingHashes += 1;
  void computeIdentical(job, driveCandidate)
    .then((identical) => {
      item.identical = identical;
    })
    .catch((err: unknown) => {
      logUnexpected(entry, err);
    })
    .finally(() => {
      session.pendingHashes -= 1;
      maybeFinalizeAskPrompt(session);
    });
}

export function finalizeAskPrompt(session: BatchSession): void {
  if (session.promptSubmitted || session.aborted) return;
  session.promptSubmitted = true;
  if (session.askDescriptors.length === 0) return;

  const alive: PromptDescriptor[] = [];
  for (const descriptor of session.askDescriptors) {
    if (isEntryAlive(descriptor.entry)) {
      alive.push(descriptor);
    } else if (!descriptor.entry.finished) {
      releaseAndFinish(descriptor.entry);
    }
  }
  alive.sort((a, b) => a.entry.index - b.entry.index);
  if (alive.length === 0) return;

  const decisions = submitUploadConflictBatch(
    session.batchId,
    alive.map((descriptor) => descriptor.item),
  );
  for (const descriptor of alive) {
    const entry = descriptor.entry;
    entry.promptSubmitted = true;
    const decision = decisions.get(entry.job.id);
    if (decision === undefined) {
      releaseAndFinish(entry);
      continue;
    }
    void decision
      .then((choice) => applyAskChoice(entry, choice))
      .catch((err: unknown) => {
        logUnexpected(entry, err);
        if (isEntryAlive(entry)) failJob(entry.job, toUploadJobError(err));
        releaseAndFinish(entry);
      });
  }
}
