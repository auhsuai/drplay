// Upload panel arithmetic (P8): everything the header, the aggregate bar and a
// row need, expressed as pure functions over the job list.
//
// Split out of `UploadPanel.tsx` for two reasons: the component is bounded by
// the 350-line rule, and "how much is uploaded" has edge cases worth their own
// tests — cancelled jobs must not sit in the denominator, an unknown total must
// not divide by zero, and a file at byte 100% is "finalizing", not "100%" — all
// of which are unreadable as JSX conditionals.

import {
  isTerminalStatus,
  type UploadFileInput,
  type UploadJob,
  type UploadJobStatus,
} from "../../../../utils/uploadJobTypes";

/**
 * How long the "Cancel all" button stays armed before it disarms itself.
 *
 * Cancelling throws away the bytes already sent (a cancelled upload cannot be
 * resumed by the queue), so a single stray click must not end the transfer.
 * Three seconds is long enough to read the flipped label and press again, short
 * enough that a forgotten button does not stay dangerous.
 */
export const CANCEL_ALL_CONFIRM_MS = 3000;

/** 0..100, and 0 for a job whose total is not known yet (a 0/0 NaN would be an
 *  invalid style value and leave the bar at its previous width). */
export function percentOf(job: UploadJob): number {
  if (job.total <= 0) return 0;
  const ratio = (job.uploaded / job.total) * 100;
  return Math.max(0, Math.min(100, Math.round(ratio)));
}

/** A job that is moving bytes (or paused mid-flight). Only these two states
 *  have a meaningful percentage to show; `queued` has nothing to report yet and
 *  a terminal row would keep a dead 100% rail on screen. */
export function isLiveStatus(status: UploadJobStatus): boolean {
  return status === "uploading" || status === "paused";
}

/** A job whose row shows a progress bar. One rule for "the bar means
 *  something", used by both the row and the tests. */
export function showsRowProgress(status: UploadJobStatus): boolean {
  return isLiveStatus(status);
}

/** A job whose row shows "sent / total". Once a row is settled, the sent value
 *  equals the total ("44.9 MB / 44.9 MB"): saying the size twice reads as a
 *  glitch, so settled rows show the single total instead. */
export function showsSentOfTotal(status: UploadJobStatus): boolean {
  return isLiveStatus(status);
}

/** A job the engine is still working on: it can be paused. */
export function isActiveStatus(status: UploadJobStatus): boolean {
  return isLiveStatus(status);
}

/** A job "Cancel all" may end: anything the queue has not finished with. */
export function isCancelableStatus(status: UploadJobStatus): boolean {
  return status === "uploading" || status === "paused" || status === "queued";
}

/** An upload that has sent every byte but has not finished: Drive still has to
 *  commit the file, so the row must say "finalizing" instead of parking at
 *  100% forever.
 *
 *  Compared in BYTES, not percent: the displayed percentage is rounded, so
 *  99.9% already reads "100%" and would claim "finalizing" with a chunk left. */
export function isFinalizing(job: UploadJob): boolean {
  return (
    job.status === "uploading" && job.total > 0 && job.uploaded >= job.total
  );
}

export interface TotalProgress {
  uploaded: number;
  total: number;
  /** 0..100 over BYTES, not files: one large file dominates, as it should. */
  percent: number;
}

/**
 * Byte-weighted progress of the whole queue.
 *
 * Cancelled jobs are dropped from BOTH sides: their bytes are never coming, so
 * leaving them in the denominator would freeze the bar short of 100% forever.
 * `null` means "nothing to add up" (no jobs, or every job cancelled).
 */
export function totalProgress(jobs: UploadJob[]): TotalProgress | null {
  const counted = jobs.filter((job) => job.status !== "cancelled");
  if (counted.length === 0) return null;
  let uploaded = 0;
  let total = 0;
  for (const job of counted) {
    uploaded += Math.max(0, Math.min(job.uploaded, job.total));
    total += Math.max(0, job.total);
  }
  const percent =
    total > 0
      ? Math.max(0, Math.min(100, Math.round((uploaded / total) * 100)))
      : 0;
  return { uploaded, total, percent };
}

/** At least one job is actually moving: the only case where the aggregate bar
 *  carries information. A fully settled panel shows no bar at all. */
export function hasLiveJobs(jobs: UploadJob[]): boolean {
  return jobs.some((job) => isLiveStatus(job.status));
}

/** Every job reached a terminal state. `false` for an empty queue: there is
 *  nothing to announce, and "0 of 0 files uploaded" is noise. */
export function areAllTerminal(jobs: UploadJob[]): boolean {
  return jobs.length > 0 && jobs.every((job) => isTerminalStatus(job.status));
}

export type PanelTitle =
  | { kind: "uploading" }
  | { kind: "done"; done: number; total: number }
  | { kind: "partial"; done: number; total: number; failed: number };

/**
 * What a retry re-queues: the SAME file, handed back with the Drive file id it
 * already owns so a second `files.create` cannot happen (P6). The session URI
 * stays inside the queue — it is a write credential and the UI never sees it, so
 * a retry restarts the bytes but cannot duplicate the file.
 *
 * P9: the pick batch and the folder shape travel with it too. A retry is the
 * same file from the same pick — if the input carried no `batchId`,
 * `enqueueUploads` would mint a fresh one and silently split the file out of its
 * group, and a dropped `relativePath` would collapse `folder/sub/file.mp3` into
 * a loose file once the folder-upload UI groups by path. Plain data, not
 * credentials.
 *
 * ONE copy for both retry paths (`UploadJobRow` per row, `Retry all` in
 * `UploadPanel`): the two used to hold separate copies of this mapping, so
 * teaching one about P9 left the other silently behind.
 */
export function retryInput(job: UploadJob): UploadFileInput {
  return {
    filePath: job.filePath,
    fileName: job.fileName,
    mimeType: job.mimeType,
    totalSize: job.totalSize,
    clientGeneratedId: job.fileId,
    batchId: job.batchId,
    folderName: job.folderName,
    relativePath: job.relativePath,
    replaceFileId: job.replaceFileId,
    effectiveFileName: job.effectiveFileName,
    conflictAction: job.conflictAction,
  };
}

/**
 * Which sentence the header shows.
 *
 * The panel has three truths, not one: work in flight ("Uploading…"), a clean
 * finish ("Uploaded 4 of 4 files"), and a finish with casualties ("Uploaded 3
 * of 4 files, 1 failed"). Collapsing them into one static "Uploads" title hides
 * the failure count exactly when the user needs it.
 */
export function panelTitleState(jobs: UploadJob[]): PanelTitle {
  const total = jobs.length;
  const done = jobs.filter((job) => job.status === "succeeded").length;
  const failed = jobs.filter((job) => job.status === "failed").length;
  if (!jobs.every((job) => isTerminalStatus(job.status))) {
    return { kind: "uploading" };
  }
  if (failed > 0) return { kind: "partial", done, total, failed };
  return { kind: "done", done, total };
}

/** A job that is finished and will never move again: uploaded, or abandoned by
 *  the user. Both are pure history — a cancelled upload cannot even be resumed,
 *  since the queue forgets its session — so both may be hidden by the collapse
 *  and deleted by "Clear completed". */
export function isFinishedStatus(status: UploadJobStatus): boolean {
  return status === "succeeded" || status === "cancelled";
}

export type PanelSummary = "done" | "partial";

export interface PanelDisplayModel {
  /** `null` while anything can still move: the panel then keeps its full list.
   *  Otherwise the panel shows one sentence instead of the finished rows. */
  summary: PanelSummary | null;
  /** Files that reached Drive (the same count the title uses). */
  done: number;
  failed: number;
  total: number;
  /** The rows to render when the panel is collapsed. Never contains a failure. */
  listJobs: UploadJob[];
  /** How many rows the summary stands in for. */
  hiddenCount: number;
}

/**
 * What the panel bodies down to once the queue settles (P10).
 *
 * Eleven finished uploads used to leave eleven permanent rows, so the panel grew
 * with the session and pushed the footer (and "Retry all") out of reach. The
 * rule below keeps the list only where it carries information:
 *
 * - anything still `queued`/`uploading`/`paused` -> no summary, full list. A
 *   collapsing panel mid-flight would hide the row the user is watching.
 * - everything settled, no failure -> `"done"`: the summary alone.
 * - everything settled, at least one failure -> `"partial"`: the summary PLUS
 *   the failed rows. A failure is never hidden: its row owns the retry button,
 *   and it is the only record of which file did not make it.
 *
 * `done` counts `succeeded` only (matching `panelTitleState`), while
 * `hiddenCount` also counts `cancelled` rows — those are hidden too, but the app
 * must not claim it uploaded them.
 */
export function panelDisplayModel(jobs: UploadJob[]): PanelDisplayModel {
  const total = jobs.length;
  const done = jobs.filter((job) => job.status === "succeeded").length;
  const failedJobs = jobs.filter((job) => job.status === "failed");
  const finished = jobs.filter((job) => isFinishedStatus(job.status)).length;

  // An empty queue is not a finished one: the panel shows its empty state.
  if (total === 0 || !jobs.every((job) => isTerminalStatus(job.status))) {
    return {
      summary: null,
      done,
      failed: failedJobs.length,
      total,
      listJobs: jobs,
      hiddenCount: 0,
    };
  }
  if (failedJobs.length > 0) {
    return {
      summary: "partial",
      done,
      failed: failedJobs.length,
      total,
      listJobs: failedJobs,
      hiddenCount: finished,
    };
  }
  return {
    summary: "done",
    done,
    failed: 0,
    total,
    listJobs: [],
    hiddenCount: finished,
  };
}

// ---------------------------------------------------------------------------
// P12c2: folder grouping
// ---------------------------------------------------------------------------

export interface UploadFolderGroup {
  batchId: string;
  folderName: string;
  jobs: UploadJob[];
  /** `succeeded` only: the same count the panel title and summary use. */
  done: number;
  /** Every job in the group, i.e. what the header's "3/12" denominator says. */
  total: number;
  failed: number;
  /** Failure is never hidden behind a fold (P10 rule, applied per group). */
  hasFailure: boolean;
}

/** One row of the rendered body, in the order the queue received them. */
export type UploadPanelEntry =
  | { kind: "folder"; group: UploadFolderGroup }
  | { kind: "job"; job: UploadJob };

export interface UploadPanelGroups {
  /** Folder groups, in the order their batch first appeared. */
  folders: UploadFolderGroup[];
  /** Jobs without a folder name (loose files), in list order. */
  loose: UploadJob[];
  /**
   * `folders` + `loose` flattened back into ONE sequence, so the body can render
   * without reordering: folder, loose file, another folder is a story the panel
   * must keep telling in order. A group sits at its FIRST job's position.
   */
  entries: UploadPanelEntry[];
}

/**
 * Folds a flat job list into "one entry per folder pick" + "loose files".
 *
 * Fifty rows from one folder said nothing about which pick they came from. The
 * queue already knows (`batchId` = one pick, `folderName` = the folder's
 * basename), so the grouping is a pure projection, not new state:
 *
 * - a job WITH a folder name joins the group of its `batchId`;
 * - a job WITHOUT one is a loose file, even when it shares a `batchId` with a
 *   folder pick (a single file cannot be named after a folder);
 * - an empty folder name is treated as loose, so a restored row can never
 *   produce an unlabelled header;
 * - the group's `folderName` is the FIRST job's (one pick = one folder);
 * - nothing is sorted and the input is never mutated: the same job objects come
 *   back, so a row keeps tracking the object the queue mutates.
 */
export function groupUploadJobs(jobs: UploadJob[]): UploadPanelGroups {
  const folders: UploadFolderGroup[] = [];
  const loose: UploadJob[] = [];
  const entries: UploadPanelEntry[] = [];
  const byBatch = new Map<string, UploadFolderGroup>();

  for (const job of jobs) {
    const folderName = job.folderName;
    if (folderName === undefined || folderName.length === 0) {
      loose.push(job);
      entries.push({ kind: "job", job });
      continue;
    }
    let group = byBatch.get(job.batchId);
    if (group === undefined) {
      group = {
        batchId: job.batchId,
        folderName,
        jobs: [],
        done: 0,
        total: 0,
        failed: 0,
        hasFailure: false,
      };
      byBatch.set(job.batchId, group);
      folders.push(group);
      entries.push({ kind: "folder", group });
    }
    group.jobs.push(job);
  }

  // Tallies in a second pass: counting while building would double-count the
  // first job of every group (it is both the group's creator and a member).
  for (const group of folders) {
    group.total = group.jobs.length;
    group.done = group.jobs.filter((job) => job.status === "succeeded").length;
    group.failed = group.jobs.filter((job) => job.status === "failed").length;
    group.hasFailure = group.failed > 0;
  }

  return { folders, loose, entries };
}
