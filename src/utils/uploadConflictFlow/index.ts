import { captureError } from "../errorLog";
import {
  findFileConflict,
  isFolderEntry,
  isIdenticalFile,
  nextKeepBothFileName,
  type UploadConflictEntry,
} from "../uploadConflictRules";
import {
  submitUploadConflictBatch,
  withdrawUploadConflicts,
  type UploadConflictChoice,
  type UploadConflictPromptItem,
} from "../uploadConflictCoordinator";
import {
  listDriveChildEntries,
  type DriveLookupEntry,
} from "../uploadDriveLookup";
import { hashUploadFile } from "../uploadHash";
import { failJob, markSkipped } from "../uploadJobState";
import {
  isTerminalStatus,
  toUploadJobError,
  type UploadJob,
  type UploadJobError,
} from "../uploadJobTypes";
import { notifyUploadsNow, subscribeUploads } from "../uploadEvents";
import { ensurePathRegistered, resolveToken } from "../uploadPathGate";
import {
  getUploadConflictMode,
  type UploadConflictMode,
} from "../uploadSettings";

// Upload duplicate-name preflight (Slice 4b).
//
// Runs BEFORE the pool may hand a queued job a stream slot. The queue keeps
// preflight-in-flight jobs in its pending set (`nextQueuedJob` skips them), so a
// Drive lookup or a dialog decision never occupies a stream and never blocks a
// non-conflicting sibling file:
//
//   enqueue -> classify (bypass / resolved / skip / lookup)
//           -> per-parent Drive lookup (one shared call per parent)
//           -> conflict rules against Drive + earlier jobs of the same batch
//           -> apply fixed mode, or submit ONE ask prompt per batch
//           -> release() the job to the queue's pump.
//
// Same-batch replace (conflict is only an earlier job in this batch, no Drive
// file yet) waits for that earlier job to settle, reuses its id when it has one,
// or re-looks up Drive once before falling back to a fresh upload.

const LOG_SOURCE = "uploadConflictFlow";

export interface UploadPreflightHost {
  /** Removes the job from the queue's pending set and pumps if it is queued. */
  release(job: UploadJob): void;
  /** True while the job is still the live queue entry (not discarded/cleared). */
  isCurrent(job: UploadJob): boolean;
}

type PreflightKind = "skip" | "ready" | "lookup";

interface ParentRecord {
  job: UploadJob;
  originalName: string;
  effectiveName?: string;
}

interface PreflightEntry {
  job: UploadJob;
  host: UploadPreflightHost;
  session: BatchSession;
  group: ParentGroup;
  index: number;
  withdrawn: boolean;
  finished: boolean;
  record: ParentRecord;
  virtualOwner?: UploadJob | undefined;
  driveCandidate?: UploadConflictEntry | null | undefined;
  promptSubmitted: boolean;
}

interface PromptDescriptor {
  entry: PreflightEntry;
  item: UploadConflictPromptItem;
  driveCandidate: UploadConflictEntry | null;
}

interface ParentGroup {
  session: BatchSession;
  parentId: string;
  entries: PreflightEntry[];
  records: ParentRecord[];
  driveEntries: DriveLookupEntry[];
  driveNames: Set<string>;
  settled: boolean;
}

interface BatchSession {
  batchId: string;
  mode: UploadConflictMode;
  entries: PreflightEntry[];
  groups: ParentGroup[];
  groupsRemaining: number;
  askDescriptors: PromptDescriptor[];
  promptSubmitted: boolean;
  unfinished: number;
  /** Ask-mode md5 hashes still running for conflict dialog labels. */
  pendingHashes: number;
  aborted: boolean;
}

const activeEntries = new Map<string, PreflightEntry>();
const sessions = new Set<BatchSession>();

function describeError(err: unknown): string {
  return err instanceof Error || err instanceof DOMException
    ? err.name
    : "unknown";
}

/**
 * Decides synchronously whether enqueue must run the async preflight:
 * - resumeSessionUri -> skip the whole preflight (existing engine session);
 * - conflictAction === "skip" -> mark skipped immediately;
 * - any resolved conflict field / action -> bypass detection and upload;
 * - otherwise -> Drive lookup required.
 */
export function classifyUploadPreflight(job: UploadJob): PreflightKind {
  if (isTerminalStatus(job.status)) return "ready";
  if (job.resumeSessionUri !== undefined && job.resumeSessionUri.length > 0) {
    return "ready";
  }
  if (job.conflictAction === "skip") return "skip";
  if (
    job.conflictAction !== undefined ||
    job.replaceFileId !== undefined ||
    job.effectiveFileName !== undefined
  ) {
    return "ready";
  }
  return "lookup";
}

function isEntryAlive(entry: PreflightEntry): boolean {
  return (
    !entry.withdrawn &&
    entry.host.isCurrent(entry.job) &&
    !isTerminalStatus(entry.job.status)
  );
}

function finishEntry(entry: PreflightEntry): void {
  if (entry.finished) return;
  entry.finished = true;
  if (activeEntries.get(entry.job.id) === entry) {
    activeEntries.delete(entry.job.id);
  }
  const session = entry.session;
  session.unfinished -= 1;
  if (session.unfinished <= 0) sessions.delete(session);
}

function releaseAndFinish(entry: PreflightEntry): void {
  entry.host.release(entry.job);
  finishEntry(entry);
}

function logUnexpected(entry: PreflightEntry, err: unknown): void {
  void captureError({
    level: "error",
    source: LOG_SOURCE,
    message: `upload-conflict-preflight-failed:${entry.job.fileName}:${describeError(err)}`,
  });
}

function failEntriesWith(group: ParentGroup, error: UploadJobError): void {
  for (const entry of group.entries) {
    if (entry.finished) continue;
    if (isEntryAlive(entry)) {
      failJob(entry.job, error);
    }
    releaseAndFinish(entry);
  }
}

function completeGroupDetection(group: ParentGroup): void {
  if (group.settled) return;
  group.settled = true;
  const session = group.session;
  session.groupsRemaining -= 1;
  maybeFinalizeAskPrompt(session);
}

function maybeFinalizeAskPrompt(session: BatchSession): void {
  if (session.aborted) return;
  if (session.groupsRemaining > 0 || session.pendingHashes > 0) return;
  finalizeAskPrompt(session);
}

function collectExistingNames(group: ParentGroup): Set<string> {
  const names = new Set<string>(group.driveNames);
  for (const record of group.records) {
    names.add(record.originalName);
    if (record.effectiveName !== undefined) names.add(record.effectiveName);
  }
  return names;
}

function normalizeSize(size: number | string | undefined): number | undefined {
  if (typeof size === "number") {
    return Number.isFinite(size) ? size : undefined;
  }
  if (typeof size !== "string" || size.trim() === "") return undefined;
  const parsed = Number(size);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function needsIdenticalHash(
  job: UploadJob,
  driveCandidate: UploadConflictEntry | null,
): boolean {
  if (driveCandidate === null) return false;
  const driveMd5 =
    typeof driveCandidate.md5Checksum === "string"
      ? driveCandidate.md5Checksum.trim()
      : "";
  if (driveMd5 === "") return false;
  const driveSize = normalizeSize(driveCandidate.size);
  return driveSize !== undefined && driveSize === job.totalSize;
}

async function computeIdentical(
  job: UploadJob,
  driveCandidate: UploadConflictEntry | null,
): Promise<boolean> {
  if (!needsIdenticalHash(job, driveCandidate)) return false;
  if (driveCandidate === null) return false;
  try {
    await ensurePathRegistered(job);
    const localMd5 = await hashUploadFile(job.filePath);
    return isIdenticalFile(driveCandidate, {
      totalSize: job.totalSize,
      md5: localMd5,
    });
  } catch (err: unknown) {
    // Only a dialog label: never fail the upload because hashing failed.
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-conflict-hash-failed:${job.fileName}:${describeError(err)}`,
    });
    return false;
  }
}

function applySkip(entry: PreflightEntry): void {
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

function applyKeepBoth(entry: PreflightEntry): void {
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

function applyReplaceWithId(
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

async function resolveSameBatchReplace(entry: PreflightEntry): Promise<void> {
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

function handleSameBatchReplaceError(
  entry: PreflightEntry,
  err: unknown,
): void {
  logUnexpected(entry, err);
  if (isEntryAlive(entry)) {
    failJob(entry.job, toUploadJobError(err));
  }
  releaseAndFinish(entry);
}

async function applyAskChoice(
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

function detectEntry(entry: PreflightEntry, group: ParentGroup): void {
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

function finalizeAskPrompt(session: BatchSession): void {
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

async function runParentGroup(group: ParentGroup): Promise<void> {
  try {
    const tokenOutcome = await resolveToken();
    if (!tokenOutcome.ok) {
      failEntriesWith(group, tokenOutcome.error);
      completeGroupDetection(group);
      return;
    }
    let entries: DriveLookupEntry[];
    try {
      entries = await listDriveChildEntries(tokenOutcome.token, group.parentId);
    } catch (err: unknown) {
      void captureError({
        level: "warn",
        source: LOG_SOURCE,
        message: `upload-conflict-lookup-failed:${group.parentId}:${describeError(err)}`,
      });
      failEntriesWith(group, toUploadJobError(err));
      completeGroupDetection(group);
      return;
    }
    group.driveEntries = entries;
    group.driveNames = new Set(
      entries.filter((item) => !isFolderEntry(item)).map((item) => item.name),
    );

    for (const entry of group.entries) {
      if (entry.finished) continue;
      if (!isEntryAlive(entry)) {
        releaseAndFinish(entry);
        continue;
      }
      try {
        detectEntry(entry, group);
      } catch (err: unknown) {
        handleSameBatchReplaceError(entry, err);
      }
    }
    completeGroupDetection(group);
  } catch (err: unknown) {
    void captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `upload-conflict-group-failed:${group.parentId}:${describeError(err)}`,
    });
    failEntriesWith(group, toUploadJobError(err));
    completeGroupDetection(group);
  }
}

/** Starts async conflict preflight for one enqueue batch. */
export function startUploadConflictPreflight(
  jobs: UploadJob[],
  host: UploadPreflightHost,
): void {
  if (jobs.length === 0) return;
  const session: BatchSession = {
    batchId: jobs[0]?.batchId ?? "",
    mode: getUploadConflictMode(),
    entries: [],
    groups: [],
    groupsRemaining: 0,
    askDescriptors: [],
    promptSubmitted: false,
    unfinished: jobs.length,
    pendingHashes: 0,
    aborted: false,
  };
  sessions.add(session);

  const groupByParent = new Map<string, ParentGroup>();
  jobs.forEach((job, index) => {
    let group = groupByParent.get(job.parentId);
    if (group === undefined) {
      group = {
        session,
        parentId: job.parentId,
        entries: [],
        records: [],
        driveEntries: [],
        driveNames: new Set<string>(),
        settled: false,
      };
      groupByParent.set(job.parentId, group);
      session.groups.push(group);
      session.groupsRemaining += 1;
    }
    const entry: PreflightEntry = {
      job,
      host,
      session,
      group,
      index,
      withdrawn: false,
      finished: false,
      record: { job, originalName: job.fileName },
      promptSubmitted: false,
    };
    group.entries.push(entry);
    session.entries.push(entry);
    activeEntries.set(job.id, entry);
  });

  for (const group of session.groups) {
    void runParentGroup(group);
  }
}

/**
 * Cancels one in-flight preflight (queue cancelJob/clear): withdraws its prompt
 * item (resolved "skip") and marks it so any late lookup/decision is a no-op.
 */
export function cancelUploadConflictPreflight(uploadId: string): void {
  const entry = activeEntries.get(uploadId);
  if (entry === undefined) return;
  entry.withdrawn = true;
  if (entry.promptSubmitted) withdrawUploadConflicts([uploadId]);
}

/** Test/logout hook: drops every in-flight preflight entry. */
export function resetUploadConflictFlowForTests(): void {
  for (const session of sessions) session.aborted = true;
  for (const entry of activeEntries.values()) entry.withdrawn = true;
  activeEntries.clear();
  sessions.clear();
}

/** Test hook: number of live preflight entries (not exposed to UI). */
export function getActivePreflightCountForTests(): number {
  return activeEntries.size;
}
