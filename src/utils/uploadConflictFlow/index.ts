import { withdrawUploadConflicts } from "../uploadConflictCoordinator";
import {
  isTerminalStatus,
  type UploadJob,
} from "../uploadJobTypes";
import { getUploadConflictMode } from "../uploadSettings";
import { activeEntries, sessions } from "./entryLifecycle";
import { runParentGroup } from "./parentGroup";
import {
  type BatchSession,
  type ParentGroup,
  type PreflightEntry,
  type PreflightKind,
  type UploadPreflightHost,
} from "./types";

export type { UploadPreflightHost } from "./types";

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
