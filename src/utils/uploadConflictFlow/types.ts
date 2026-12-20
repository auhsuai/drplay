import type { UploadConflictEntry } from "../uploadConflictRules";
import type { UploadConflictPromptItem } from "../uploadConflictCoordinator";
import type { DriveLookupEntry } from "../uploadDriveLookup";
import type { UploadJob } from "../uploadJobTypes";
import type { UploadConflictMode } from "../uploadSettings";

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

export const LOG_SOURCE = "uploadConflictFlow";

export interface UploadPreflightHost {
  /** Removes the job from the queue's pending set and pumps if it is queued. */
  release(job: UploadJob): void;
  /** True while the job is still the live queue entry (not discarded/cleared). */
  isCurrent(job: UploadJob): boolean;
}

export type PreflightKind = "skip" | "ready" | "lookup";

export interface ParentRecord {
  job: UploadJob;
  originalName: string;
  effectiveName?: string;
}

export interface PreflightEntry {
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

export interface PromptDescriptor {
  entry: PreflightEntry;
  item: UploadConflictPromptItem;
  driveCandidate: UploadConflictEntry | null;
}

export interface ParentGroup {
  session: BatchSession;
  parentId: string;
  entries: PreflightEntry[];
  records: ParentRecord[];
  driveEntries: DriveLookupEntry[];
  driveNames: Set<string>;
  settled: boolean;
}

export interface BatchSession {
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
