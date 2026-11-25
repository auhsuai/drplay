/**
 * Walks the Drive folder tree upward from a file's parent, producing the list of
 * folder ids a track inherits skip segments from.
 *
 * WHY a separate module: the resolution rule is "nearest folder wins", so the
 * caller needs the ancestors ORDERED (direct parent first, root last) and knows
 * whether the walk was cut short. That is a traversal concern, not a domain
 * rule — `logic.resolveLayeredSegments` only consumes the resulting list — and
 * keeping it here means the pure logic stays free of Dexie.
 *
 * The mirror in `db.files` is the only source consulted. Segments may legitimately
 * be stored against a folder the mirror no longer has (a pruned subtree, a
 * folder fetched on another device), so a MISSING row is not an error: the id is
 * still worth visiting for its segments, it just has no parent to continue from.
 */

import { db } from "../../db/db";
import type { DriveFile } from "../../db/db";
import { ROOT_FOLDER_ID } from "../driveConstants";
import { captureError } from "../errorLog";

/**
 * Hard cap on the walk length. Drive itself allows deeply nested folders, but
 * every extra level costs another indexed read on the track-load path, and 32
 * levels of nesting is far past any real music library. The cap also bounds the
 * damage from corrupt `parentId` chains.
 */
export const MAX_ANCESTOR_DEPTH = 32;

const SOURCE = "skipSegments/folderChain";

export interface FolderChainResult {
  /** Folder ids from NEAREST to the file outward (index 0 = direct parent). */
  folderIds: string[];
  /** True when the walk stopped because it hit MAX_ANCESTOR_DEPTH or a cycle. */
  truncated: boolean;
}

/** Name + message only — never the error object, its stack, or any id. */
function classifyError(err: unknown): string {
  const name = err instanceof Error ? err.name : typeof err;
  const message = err instanceof Error ? err.message : String(err);
  return `${name}: ${message}`;
}

/**
 * Folder ids above `directParentId`, nearest first.
 *
 * Stop conditions, in the order they are checked:
 * - no direct parent (a root-level file, or a caller that has not resolved the
 *   file's parent yet) → nothing to inherit;
 * - `ROOT_FOLDER_ID` → the Drive root is not a real folder row and is never
 *   pushed, but reaching it ends the walk normally;
 * - an id already visited → a cycle in the tree; stop and flag `truncated`
 *   (a cycle means the tree is corrupt, and the caller must not trust the list
 *   as the full ancestry);
 * - `MAX_ANCESTOR_DEPTH` reached → stop and flag `truncated`;
 * - a row that is missing → push the id (it may still hold segments) and stop;
 * - a row that is its own parent → same degenerate case as a cycle.
 *
 * A Dexie failure degrades to "no inheritance" instead of throwing: losing
 * folder-level skips on a broken DB connection is far better than breaking
 * playback, which is the only caller that cannot wait.
 */
export async function resolveFolderChain(
  ownerEmail: string,
  directParentId: string | undefined,
): Promise<FolderChainResult> {
  const folderIds: string[] = [];

  if (!directParentId) return { folderIds, truncated: false };

  const visited = new Set<string>();
  let current: string | undefined = directParentId;
  let truncated = false;

  try {
    while (current) {
      if (current === ROOT_FOLDER_ID) break;
      if (visited.has(current)) {
        // Already walked this folder: the chain loops back on itself.
        truncated = true;
        break;
      }

      // Claim the id BEFORE reading its row so "no mirror row" still yields a
      // usable level for segment lookup.
      visited.add(current);
      folderIds.push(current);

      if (folderIds.length >= MAX_ANCESTOR_DEPTH) {
        truncated = true;
        break;
      }

      const row: DriveFile | undefined = await db.files.get([
        ownerEmail,
        current,
      ]);
      if (!row) break;
      if (row.parentId === current) {
        // Self-parent: corrupt row, and continuing would loop forever.
        truncated = true;
        break;
      }
      current = row.parentId;
    }
  } catch (err: unknown) {
    await captureError({
      level: "warn",
      source: SOURCE,
      message: `resolve-failed: ${classifyError(err)}`,
    });
    return { folderIds: [], truncated: false };
  }

  return { folderIds, truncated };
}
