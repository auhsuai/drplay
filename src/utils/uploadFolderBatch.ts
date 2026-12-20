import { captureError } from "./errorLog";
import {
  UploadFolderCreateError,
  createFolderTree,
  type CreatedFolderMap,
} from "./uploadFolderCreate";
import {
  fileNameOf,
  planFolderUpload,
  type UploadFolderPlan,
} from "./uploadFolderPlan";
import type { UploadFileInput } from "./uploadJobTypes";
import {
  describeError,
  joinDiskPath,
  scanFolderTree,
} from "./uploadFolderScan";
import { basenameFromPath, mimeTypeForPath } from "./uploadPicker";
import { enqueueUploads } from "./uploadQueue";
import { getValidToken } from "./tokenRefresh";

// One folder, from "the user picked it" to "the queue owns its files" (P12c1).
//
// Drive has no folder upload, so this is the orchestration that turns a local
// directory into a batch: scan the tree, decide what is uploadable
// (`planFolderUpload`), make the Drive folders exist (`createFolderTree`), then
// enqueue one job per file with the id of ITS folder. The Rust seam (scope +
// scan + path joining) lives in `uploadFolderScan.ts`.
//
// The order is the contract, so it is spelled out rather than implied:
//
//   1. scan      - register the root, walk it in Rust. One call, no bytes move.
//   2. plan      - pure: dirs to create and every regular file to upload (no
//                  extension filter).
//   3. empty     - STOP. A tree of empty shell folders on the user's Drive for a
//                  folder with nothing to put in it is worse than no upload.
//   4. token     - read AFTER the cheap steps, so an empty folder answers
//                  without needing a session at all.
//   5. batch id  - one per folder: the panel's grouping key AND the idempotency
//                  key of the folder map, so a retry continues, not duplicates.
//   6. create    - Drive folders, parent-before-child, map relDir -> folderId.
//                  The scan reports SUBdirectories only (never the root), so the
//                  picked folder itself is the first entry here: dropping
//                  "Live 2024" onto X creates "Live 2024" inside X and nests the
//                  tree under it, rather than spilling the contents into X.
//   7. map files - each file's own folder id; a file at the picked root belongs
//                  to the new folder, not to the caller's parent.
//   8. enqueue   - one call, one batch, parented at the new folder.
//
// Two things this module deliberately does NOT do: show a toast (the caller owns
// the UI, and a drop of three folders would fight over one toast slot) and log
// an absolute path (the error log carries the folder NAME and relative paths
// only - the same rule `uploadPicker`/`uploadFolderCreate` follow).

const LOG_SOURCE = "uploadFolderBatch";

/** Why a folder upload did not start, in the vocabulary the UI needs:
 *  - `folder_scan_failed`: the folder could not be registered or scanned.
 *  - `folder_create_failed`: the Drive folder tree could not be created (the
 *    relative directory is in the message, never the absolute path).
 *  - `auth`: no usable access token.
 *  - `folder_upload_busy`: another folder upload is still being prepared.
 *  Only `auth` is an engine code (`UPLOAD_ERROR_CODES`); the others are
 *  folder-level failures the caller maps to its own copy. */
export type FolderUploadErrorCode =
  "folder_scan_failed" | "folder_create_failed" | "auth" | "folder_upload_busy";

/**
 * A folder upload that could not be prepared. `reason` is kept for the log and
 * for a caller that wants to distinguish transports; it is never shown to the
 * user (the code is what `uploadFolderFeedback` translates).
 */
export class FolderUploadError extends Error {
  readonly code: FolderUploadErrorCode;
  readonly reason: unknown;

  constructor(code: FolderUploadErrorCode, detail: string, reason?: unknown) {
    super(`${code}: ${detail}`);
    this.name = "FolderUploadError";
    this.code = code;
    this.reason = reason;
  }
}

/** What one folder upload did, for the caller's single toast. */
export interface FolderUploadOutcome {
  /** Files handed to the queue. `0` means the folder had no files to upload. */
  enqueued: number;
  /** Always 0 now that every regular file is uploaded; kept for the outcome shape. */
  skippedFiles: number;
  /** Entries the Rust scan could not read (symlinks, specials, permissions). */
  skippedEntries: number;
  /** The scan hit a limit: the upload covers part of the folder. */
  truncated: boolean;
  /** Drive folders created for this batch (empty dirs included). */
  createdFolders: number;
}

/**
 * A scan + folder create can take seconds on a big tree, so a second call is
 * refused instead of racing the first one: two scans double the IPC work, and
 * two creates are still one batch id apart, leaving two copies of the same tree
 * on Drive. Module scope (not a React ref) because the button and the drop zone
 * are different components.
 */
let busy = false;

/** Test hook: forgets the busy flag (a rejected test can leave it set). */
export function resetFolderUploadForTests(): void {
  busy = false;
}

/**
 * Prepares one folder and hands its files to the upload queue.
 *
 * Resolves with the counts the caller needs for its toast; throws
 * `FolderUploadError` when the folder could not be prepared (nothing is
 * enqueued in that case - the batch is all-or-nothing, because a half-created
 * tree on Drive is worse than no upload).
 */
export async function startFolderUpload(
  folderPath: string,
  parentId: string,
): Promise<FolderUploadOutcome> {
  if (busy) {
    // Not an error the user caused: the run holding the flag reports its own
    // outcome, so this one only has to stay out of the way.
    throw new FolderUploadError(
      "folder_upload_busy",
      `another folder upload is in flight (${basenameFromPath(folderPath)})`,
    );
  }
  busy = true;
  try {
    return await runFolderUpload(folderPath, parentId);
  } finally {
    busy = false;
  }
}

async function runFolderUpload(
  folderPath: string,
  parentId: string,
): Promise<FolderUploadOutcome> {
  const folderName = basenameFromPath(folderPath);

  // 1. scope + scan, in one seam (see `uploadFolderScan`).
  const scanned = await scanFolderTree(folderPath, folderName);
  if (!scanned.ok) {
    throw new FolderUploadError("folder_scan_failed", folderName);
  }

  // 2. plan (pure).
  const plan = planFolderUpload(scanned.tree);

  // 3. No files at all: do NOT create a tree of empty folders for it.
  if (plan.files.length === 0) {
    return {
      enqueued: 0,
      skippedFiles: plan.skippedFiles,
      skippedEntries: scanned.tree.skipped,
      truncated: scanned.tree.truncated,
      createdFolders: 0,
    };
  }

  // 4. token.
  const token = await requireToken(folderName);

  // 5. one batch id for the whole folder.
  const batchId = newBatchId();

  // 6. Drive folders, parent-before-child, starting with the picked folder
  // itself. `tree.dirs` is relative to the picked root and never contains it
  // (see `file_upload::tree`), so dropping "Live 2024" has to create "Live 2024"
  // under `parentId` and put the scanned dirs beneath THAT.
  const treeDirs = [
    folderName,
    ...plan.dirs.map((dir) => `${folderName}/${dir}`),
  ];
  const folderIds = await createTree(
    token,
    parentId,
    treeDirs,
    batchId,
    folderName,
  );

  const rootFolderId = folderIds[folderName];
  if (rootFolderId === undefined) {
    // `createFolderTree` answers for every directory it was handed, so a missing
    // root means the map lost an entry: fail the batch instead of queueing the
    // files beside (or outside) the folder the user asked for.
    void captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `upload-folder-root-missing:${folderName}`,
    });
    throw new FolderUploadError("folder_create_failed", folderName);
  }

  // 7. one queue input per file, each with ITS folder id.
  const inputs = buildInputs(folderPath, folderName, plan, folderIds, batchId);

  // 8. one enqueue for the whole folder: one batch, one notification, parented
  // at the folder that was just created for it.
  enqueueUploads(inputs, rootFolderId);

  return {
    enqueued: inputs.length,
    skippedFiles: plan.skippedFiles,
    skippedEntries: scanned.tree.skipped,
    truncated: scanned.tree.truncated,
    createdFolders: Object.keys(folderIds).length,
  };
}

/** Step 4: a usable token, or `auth`. The token itself is never logged. */
async function requireToken(folderName: string): Promise<string> {
  let token: string | null;
  try {
    token = await getValidToken(false);
  } catch (err: unknown) {
    void captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `upload-folder-token-failed:${folderName}:${describeError(err)}`,
    });
    throw new FolderUploadError("auth", folderName, err);
  }
  if (!token) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-folder-token-missing:${folderName}`,
    });
    throw new FolderUploadError("auth", folderName);
  }
  return token;
}

/** Step 6: the Drive tree, folded into `folder_create_failed`. */
async function createTree(
  token: string,
  parentId: string,
  dirs: string[],
  batchId: string,
  folderName: string,
): Promise<CreatedFolderMap> {
  try {
    return await createFolderTree(token, parentId, dirs, batchId);
  } catch (err: unknown) {
    // `createFolderTree` already logged the directory it died on; this line is
    // the batch-level record ("which folder upload failed"), with the relative
    // path so the log stays free of the user's disk layout. The map key of the
    // picked folder IS its name, so the root case reads as `Live 2024`, not
    // `Live 2024/Live 2024`.
    if (err instanceof UploadFolderCreateError) {
      const detail =
        err.relativeDir === folderName ||
        err.relativeDir.startsWith(`${folderName}/`)
          ? err.relativeDir
          : `${folderName}/${err.relativeDir}`;
      throw new FolderUploadError("folder_create_failed", detail, err);
    }
    void captureError({
      level: "error",
      source: LOG_SOURCE,
      message: `upload-folder-create-failed:${folderName}:${describeError(err)}`,
    });
    throw new FolderUploadError("folder_create_failed", folderName, err);
  }
}

/**
 * Step 7: plan entries -> queue inputs, one folder id each.
 *
 * `relativePath` stays relative to the PICKED ROOT (that is what the panel
 * shows), while the id comes from the map keyed by the same relative path under
 * `folderName`; a file at the picked root belongs to the new folder itself.
 *
 * A relative folder the map does not know is a broken invariant (the create
 * step covers every `relativeDir`), so it fails the batch instead of filing the
 * file one level up.
 */
function buildInputs(
  folderPath: string,
  folderName: string,
  plan: UploadFolderPlan,
  folderIds: CreatedFolderMap,
  batchId: string,
): UploadFileInput[] {
  const inputs: UploadFileInput[] = [];
  for (const file of plan.files) {
    const folderKey =
      file.relativeDir === ""
        ? folderName
        : `${folderName}/${file.relativeDir}`;
    const targetId = folderIds[folderKey];
    if (targetId === undefined) {
      void captureError({
        level: "error",
        source: LOG_SOURCE,
        message: `upload-folder-map-missing:${folderKey}`,
      });
      throw new FolderUploadError(
        "folder_create_failed",
        `no folder id for "${folderKey}"`,
      );
    }
    const fileName = fileNameOf(file.relativePath);
    inputs.push({
      filePath: joinDiskPath(folderPath, file.relativePath),
      fileName,
      mimeType: mimeTypeForPath(fileName),
      totalSize: file.size,
      // Per-file parent: a batch can span many Drive folders.
      parentId: targetId,
      relativePath: file.relativePath,
      folderName,
      batchId,
    });
  }
  return inputs;
}

/** A batch id, with the same fallback the queue uses (jsdom has no v4 UUID in
 *  older runtimes, and a batch id only has to be unique, not cryptographic). */
function newBatchId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }
  return `folder-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
}
