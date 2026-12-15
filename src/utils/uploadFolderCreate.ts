import { createFolder } from "./driveFiles";
import { captureError } from "./errorLog";
import { findFolderMergeTarget } from "./uploadConflictRules";
import {
  listDriveChildEntries,
  type DriveLookupEntry,
} from "./uploadDriveLookup";
import { fileNameOf, parentDirOf } from "./uploadFolderPlan";
import {
  persistFolderMap,
  readFolderMap,
  type CreatedFolderMap,
  type StoredFolderMap,
} from "./uploadFolderMapStore";

// Creating the Drive half of a folder upload (P12b).
//
// The engine uploads one file per call and only addresses a parent by id, so the
// directories must exist - in order - before the first file moves. Two
// properties carry the whole design:
//
// 1. ORDER. `dirs` arrives parent-before-child (the Rust scan guarantees it), so
//    a parent's id is always in the map by the time its child is created.
//    `withMissingAncestors` repairs a tree that skipped a level, so a child is
//    never filed at the batch root by accident.
// 2. IDEMPOTENCY. Creating a folder twice leaves two identical folders on the
//    user's Drive, and the second run of a batch (a retry after a failed file)
//    must not do that. The relDir -> folderId map is therefore written to
//    `db.kv` under `upload_folder_map::<batchId>`, and a later call for the same
//    batch continues from it instead of starting over.
//
// The map itself - its shape, its owner (`userEmail`), the TTL prune and the
// logout wipe - lives in `uploadFolderMapStore.ts`; this module only decides
// WHICH folders to create. The map is a CACHE of Drive state, not a credential:
// it holds no token, and a failed write only costs a possible duplicate folder
// on the next run - which is logged rather than thrown, because losing the
// upload over a bookkeeping write would be worse.

const LOG_SOURCE = "uploadFolderCreate";

// Re-exported for the batch orchestration and the tests, which treat the key
// prefix and the TTL as part of this module's contract.
export {
  UPLOAD_FOLDER_MAP_KEY_PREFIX,
  UPLOAD_FOLDER_MAP_TTL_MS,
} from "./uploadFolderMapStore";
export type { CreatedFolderMap } from "./uploadFolderMapStore";

/**
 * A folder that could not be created. Carries the relative path so the caller
 * can fail the whole batch with "cannot create the folder X" instead of a
 * transport-level message, and the reason (`Error.name`, never a response body)
 * for the log.
 */
export class UploadFolderCreateError extends Error {
  readonly code = "folder_create_failed";
  readonly relativeDir: string;
  readonly reason: unknown;

  constructor(relativeDir: string, reason: unknown) {
    super(`folder_create_failed: cannot create the folder "${relativeDir}"`);
    this.name = "UploadFolderCreateError";
    this.relativeDir = relativeDir;
    this.reason = reason;
  }
}

/** Error NAME only: a Drive rejection can echo ids, never the token. */
function describe(err: unknown): string {
  return err instanceof Error || err instanceof DOMException
    ? err.name
    : "unknown";
}

/**
 * Every directory of `dirs` plus any ancestor it omitted, deduped and still
 * parent-before-child. A scan that reports "a/b/c" without "a" would otherwise
 * force the child into the batch root.
 */
export function withMissingAncestors(dirs: readonly string[]): string[] {
  const ordered: string[] = [];
  const seen = new Set<string>();

  const add = (dir: string): void => {
    if (dir === "" || seen.has(dir)) return;
    add(parentDirOf(dir));
    if (seen.has(dir)) return;
    seen.add(dir);
    ordered.push(dir);
  };

  for (const dir of dirs) add(dir);
  return ordered;
}

/** The stored map, or null when absent, unreadable or older than the TTL. */
function readStoredMap(batchId: string): Promise<StoredFolderMap | null> {
  return readFolderMap(batchId);
}

function persistMap(
  batchId: string,
  stored: Omit<StoredFolderMap, "userEmail">,
): Promise<void> {
  return persistFolderMap(batchId, stored);
}

/**
 * Creates `dirs` under `parentId` and returns relDir -> folderId for the whole
 * tree. A second call with the same `batchId` creates only what the stored map
 * does not already know.
 *
 * Throws `UploadFolderCreateError` on the first folder Drive refuses. What was
 * created before the failure is persisted first, so the retry continues instead
 * of duplicating it.
 */
export async function createFolderTree(
  token: string,
  parentId: string,
  dirs: string[],
  batchId: string,
): Promise<CreatedFolderMap> {
  const ordered = withMissingAncestors(dirs);
  const stored = await readStoredMap(batchId);
  const createdAt = stored?.createdAt ?? Date.now();
  const map: CreatedFolderMap = { ...(stored?.map ?? {}) };
  const createdDirs: string[] = stored?.dirs ?? [];

  const pending = ordered.filter((dir) => map[dir] === undefined);
  if (pending.length === 0) return map;

  // One child listing per target parent for this run: sibling directories share
  // the same parent, so the second one reuses the cached listing. Cache entry
  // data is never persisted - only the folder ids are.
  const listingsByParent = new Map<string, DriveLookupEntry[]>();

  for (const dir of pending) {
    const parentDir = parentDirOf(dir);
    const targetParent = parentDir === "" ? parentId : map[parentDir];
    if (targetParent === undefined) {
      // `withMissingAncestors` attempts every ancestor first, so a miss means the
      // stored map knows a child but not its parent. Filing it at the batch root
      // would build the wrong tree - refuse instead.
      throw new UploadFolderCreateError(
        dir,
        new Error("parent id is missing from the folder map"),
      );
    }

    try {
      const dirName = fileNameOf(dir);
      let existingEntries = listingsByParent.get(targetParent);
      if (existingEntries === undefined) {
        existingEntries = await listDriveChildEntries(token, targetParent);
        listingsByParent.set(targetParent, existingEntries);
      }
      const existingFolder = findFolderMergeTarget(existingEntries, dirName);
      if (existingFolder !== null) {
        // A folder of the same name already lives in the destination: reuse it
        // (recursive merge) instead of creating a second folder on Drive.
        map[dir] = existingFolder.id;
      } else {
        const folder = await createFolder(token, dirName, targetParent);
        map[dir] = folder.id;
      }
      createdDirs.push(dir);
    } catch (err: unknown) {
      void captureError({
        level: "error",
        source: LOG_SOURCE,
        // The relative path and the failure NAME only: no token, no body.
        message: `upload-folder-create-failed:${dir}:${describe(err)}`,
      });
      if (createdDirs.length > 0) {
        await persistMap(batchId, { createdAt, dirs: createdDirs, map });
      }
      throw new UploadFolderCreateError(dir, err);
    }
  }

  await persistMap(batchId, { createdAt, dirs: createdDirs, map });
  return map;
}
