import { db } from "../db/db";
import { upsertFileRowsInTransaction } from "../db/fileRows";
import type { MediaListChain } from "../utils/audioQuery";
import { FOLDER_MIME } from "../utils/driveApi";
import type { DriveFile as DriveFileItem } from "./driveMapping";
import { partitionClassifiableFiles } from "./driveMapping";
import {
  FULL_SYNC_META_KEY,
  fullSyncChainKey,
  type FullSyncChainCheckpoint,
} from "./fullSyncCheckpoint";
import { buildOwnerRow } from "./syncState";

/**
 * The pass lost its right to write: the checkpoint meta is gone, or it names a
 * different pass/account (logout, account switch, another run completing).
 * Thrown INSIDE the page transaction so the page rolls back, and handled by
 * stopping the pass silently — no terminal signal belongs to a pass that no
 * longer owns the data.
 */
export class PassInvalidatedError extends Error {
  constructor() {
    super(
      "full sync pass invalidated: the checkpoint no longer names this pass and account",
    );
    this.name = "PassInvalidatedError";
  }
}

/** Diagnostics of ONE committed page. Logged AFTER the transaction commits. */
export interface PageStats {
  totalCount: number;
  writtenCount: number;
  skippedParentlessCount: number;
  /** Rows the mapper was asked to write (before parentless skips). */
  upsertRowCount: number;
  /** Files dropped for a missing id (historical "skip" log). */
  missingIdCount: number;
  unclassifiableCount: number;
}

export interface PageCommit {
  stats: PageStats;
  /** Cursor to resume from: the page's nextPageToken, "" when finished. */
  nextState: FullSyncChainCheckpoint;
}

// The pass meta read INSIDE the page transaction must still name this pass and
// this account. Anything else (cleared by a completing run, replaced by another
// account's pass) means this pass no longer owns the mirror.
export function isCurrentPassMeta(
  value: unknown,
  passId: string,
  ownerEmail: string,
): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as { passId?: unknown; ownerEmail?: unknown };
  return record.passId === passId && record.ownerEmail === ownerEmail;
}

// One page = ONE transaction over rows AND cursor (slice 3A). The cursor of a
// page that was not persisted would skip that page forever, and rows written
// without their cursor would be re-read on every resume — so both commit
// together or neither does. Network and JSON parsing happen BEFORE this call:
// nothing that is not a Dexie promise may be awaited inside the transaction.
export async function commitPage(
  chain: MediaListChain,
  state: FullSyncChainCheckpoint,
  rawFiles: DriveFileItem[],
  nextPageToken: string,
  ownerEmail: string,
  passId: string,
): Promise<PageCommit> {
  // Classification precondition: a row is only ever built from a resource
  // whose name AND mimeType are usable. Without this, an absent/blank
  // mimeType defaults `isFolder` to false and the completion sweep treats the
  // row as unsupported media.
  const { valid, skippedCount, unclassifiable } =
    partitionClassifiableFiles(rawFiles);
  const filesToUpsert = valid.map((f) =>
    buildOwnerRow(f, f.mimeType === FOLDER_MIME, ownerEmail),
  );
  const unclassifiableIds = unclassifiable.map((f) => f.id);

  const commit: PageCommit = {
    stats: {
      totalCount: rawFiles.length,
      writtenCount: 0,
      skippedParentlessCount: 0,
      upsertRowCount: filesToUpsert.length,
      missingIdCount: skippedCount,
      unclassifiableCount: unclassifiable.length,
    },
    nextState: state,
  };

  // Dexie may wrap a thrown error when it aborts; the flag (kept on an object
  // because the assignment happens inside the transaction closure) makes the
  // sentinel unambiguous either way.
  const passGuard = { invalidated: false };
  try {
    await db.transaction("rw", db.files, db.syncState, async () => {
      const metaRow = await db.syncState.get(FULL_SYNC_META_KEY);
      if (!isCurrentPassMeta(metaRow?.value, passId, ownerEmail)) {
        passGuard.invalidated = true;
        throw new PassInvalidatedError();
      }

      const upsert =
        filesToUpsert.length > 0
          ? await upsertFileRowsInTransaction(
              filesToUpsert,
              ownerEmail,
              undefined,
              { seenPassId: passId },
            )
          : { writtenCount: 0, skippedParentlessCount: 0 };

      // Unclassifiable resources never reach the mapper, so their EXISTING row
      // (e.g. a folder written before the classification precondition) is
      // stamped here instead. That is the whole protection: the sweep deletes
      // only rows the pass did not see. A missing row is a no-op.
      for (const fileId of unclassifiableIds) {
        await db.files.update([ownerEmail, fileId], { seenPassId: passId });
      }

      const nextState: FullSyncChainCheckpoint = {
        ...state,
        pageToken: nextPageToken,
        pagesWritten: state.pagesWritten + 1,
        filesWritten: state.filesWritten + upsert.writtenCount,
      };
      // Same transaction: a cursor without its rows (or the reverse) is exactly
      // the inconsistency this commit exists to prevent.
      await db.syncState.put({
        key: fullSyncChainKey(chain.id),
        value: nextState,
      });

      commit.stats.writtenCount = upsert.writtenCount;
      commit.stats.skippedParentlessCount = upsert.skippedParentlessCount;
      commit.nextState = nextState;
    });
  } catch (err) {
    // Dexie may wrap a thrown error when it aborts; the flag makes the sentinel
    // unambiguous either way.
    if (passGuard.invalidated || err instanceof PassInvalidatedError) {
      throw new PassInvalidatedError();
    }
    throw err;
  }

  return commit;
}
