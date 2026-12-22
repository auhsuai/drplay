import { db, type DriveFile } from "./db";
import Dexie from "dexie";
import { captureError } from "../utils/errorLog";

// Log source label for this module's fire-and-forget error reports.
const FILE_ROWS_MODULE = "db/fileRows";

/**
 * Canonical parent rule: a file's parentId comes ONLY from a source that
 * proves the parent — the row's own non-empty `parents[0]` (Drive response of
 * the very request that returned the file), or `knownParents[0]` supplied by a
 * writer whose request/operation proves it (see upsertFileRows). There is NO
 * root fallback: a row with neither source cannot be located truthfully, so it
 * is not persisted instead of being planted under My Drive root.
 */
export function canonicalParent(
  parents?: readonly string[],
): string | undefined {
  const parent = parents?.[0];
  return parent !== undefined && parent.trim() !== "" ? parent : undefined;
}

/** Raw row shape straight from a Drive API response: identical to DriveFile
 *  but carrying `parents[]` instead of the derived `parentId`. */
export type UpsertableFileRow = Omit<DriveFile, "parentId"> & {
  parents?: readonly string[];
};

/**
 * Machine-readable outcome of a write call. A caller that awaits
 * upsertFileRows can no longer mistake "the change was consumed" for "the row
 * was written": `skippedParentlessCount` names rows that were deliberately
 * kept out of `db.files` because no source proved their parent.
 *
 * A parentless row is NOT an error and NOT an upsert success — it is an
 * intentional skip (out of Search scope). Keeping it distinguishable is the
 * whole point of this shape: writers report it, they never retry it.
 */
export interface UpsertFileRowsResult {
  writtenCount: number;
  skippedParentlessCount: number;
}

// Stored rows carry the owning account so per-user scoping can never mix two
// accounts' mirrors. Declared here because DriveFile itself only gains
// `userEmail` in the schema migration that follows this helper.
type OwnedDriveFile = DriveFile & { userEmail: string };

/**
 * Per-call options of the row writer.
 *
 * `seenPassId` is the full-sync pass stamp (slice 3A): when the writing pass
 * provides its id, every row it writes carries it, which is what lets the
 * completion sweep tell "this pass saw the file" apart from "nobody has seen
 * it yet". Omitting the option PRESERVES a stored stamp (writers that do not
 * know about passes — delta sync, on-demand folder listing, upload completion —
 * must never erase it), exactly like `metadata`.
 */
export interface UpsertFileRowsOptions {
  seenPassId?: string | undefined;
}

/** The single owner-email precondition, shared by both write entry points. */
function assertOwnerEmail(ownerEmail: string): void {
  if (typeof ownerEmail !== "string" || ownerEmail.trim().length === 0) {
    throw new TypeError(
      `Expected upsertFileRows ownerEmail to be a non-empty account email identifying the row owner, got \`${ownerEmail}\``,
    );
  }
}

/**
 * THE write path of `db.files`, but WITHOUT opening the transaction: the
 * caller must already be inside one that covers `db.files` (and every other
 * store the call touches). Only Dexie promises are awaited, so it participates
 * in the caller's transaction instead of committing on its own.
 *
 * `upsertFileRows` is the public, self-contained version; full sync calls this
 * one so a page's rows and its resume checkpoint commit together (slice 3A:
 * row + cursor are one atomic page). It deliberately does NOT log: a log sink
 * touches the errorLogs table, which is outside a caller's transaction scope —
 * the caller emits its summary lines after the commit instead.
 */
export async function upsertFileRowsInTransaction(
  rows: readonly UpsertableFileRow[],
  ownerEmail: string,
  knownParents?: readonly string[],
  options?: UpsertFileRowsOptions,
): Promise<UpsertFileRowsResult> {
  assertOwnerEmail(ownerEmail);

  const ownedRows: OwnedDriveFile[] = [];
  let skippedCount = 0;
  for (const row of rows) {
    const parentId =
      canonicalParent(row.parents) ?? canonicalParent(knownParents);
    if (parentId === undefined) {
      skippedCount += 1;
      continue;
    }
    ownedRows.push({
      id: row.id,
      name: row.name,
      mimeType: row.mimeType,
      parentId,
      size: row.size,
      ...(row.createdTime !== undefined
        ? { createdTime: row.createdTime }
        : {}),
      modifiedTime: row.modifiedTime,
      ...(row.md5Checksum !== undefined
        ? { md5Checksum: row.md5Checksum }
        : {}),
      trashed: row.trashed,
      isFolder: row.isFolder,
      metadata: row.metadata,
      userEmail: ownerEmail,
      capabilities: row.capabilities,
      resourceKey: row.resourceKey,
      seenPassId: options?.seenPassId,
    });
  }

  // Storage invariant: no verified parent -> no row. Dropping is not an error
  // (the whole-library query can surface shared items whose parents Drive
  // omits); the caller reports the count, never the ids.
  // Nothing-to-write is a successful zero-write call, not a missing result. The
  // Dexie rejection below deliberately propagates instead of resolving with a
  // partial count.
  if (ownedRows.length === 0) {
    return { writtenCount: 0, skippedParentlessCount: skippedCount };
  }

  // Metadata and the pass stamp are app-local state: they NEVER come from a
  // Drive response, so sync-mapped rows always arrive without them. bulkPut
  // replaces WHOLE rows, which would erase both on every sync — re-attach the
  // stored values when the incoming row carries none. bulkGet fetches all prior
  // rows in one round trip (never an N+1 per row); it resolves to undefined for
  // missing keys, so brand-new rows keep both fields undefined.
  const keys = ownedRows.map(
    (row) => [row.userEmail, row.id] as [string, string],
  );
  const existingRows = await db.files.bulkGet(keys);
  ownedRows.forEach((row, i) => {
    const existing = existingRows[i];
    if (row.metadata === undefined) row.metadata = existing?.metadata;
    if (row.seenPassId === undefined) row.seenPassId = existing?.seenPassId;
    if (row.capabilities === undefined) {
      row.capabilities = existing?.capabilities;
    }
    if (row.resourceKey === undefined) row.resourceKey = existing?.resourceKey;
    if (row.createdTime === undefined) row.createdTime = existing?.createdTime;
    if (row.md5Checksum === undefined) row.md5Checksum = existing?.md5Checksum;
  });

  await db.files.bulkPut(ownedRows);

  return {
    writtenCount: ownedRows.length,
    skippedParentlessCount: skippedCount,
  };
}

/**
 * Single write path for `db.files`: maps each raw response row into its stored
 * shape (parentId via canonicalParent, stamped with ownerEmail, every other
 * field passed through untouched) and writes them with ONE bulkPut — idempotent
 * by primary key (writing the same id twice overwrites, it never duplicates).
 * Rows are mapped explicitly instead of spread so the raw `parents` array is
 * not leaked into IndexedDB rows.
 *
 * `knownParents` is the fallback parent source for responses that do NOT echo
 * a `parents[]` back (e.g. resumable-upload completions narrowed by
 * asDriveFileItem, or an on-demand folder listing whose query already proves
 * direct membership): the caller passes the parents ITSELF sent in the very
 * request that produced the row (e.g. the upload request's target folder).
 * A row's own non-empty `parents` always wins; a row with neither source is
 * SKIPPED (never written under a sentinel parent) and the whole call reports
 * ONE summary warning with the skipped/total counts.
 *
 * Error contract: only parentless rows are dropped (non-fatal). Dexie failures
 * (quota, aborted transaction, invalid key) propagate to the caller — each
 * writer owns its own error path (worker SYNC_ERROR vs UI error surface).
 *
 * Returns the per-call counts so a caller can tell a written row from an
 * intentionally skipped one (see UpsertFileRowsResult).
 */
export async function upsertFileRows(
  rows: readonly UpsertableFileRow[],
  ownerEmail: string,
  knownParents?: readonly string[],
  options?: UpsertFileRowsOptions,
): Promise<UpsertFileRowsResult> {
  assertOwnerEmail(ownerEmail);

  // Empty input never opens a transaction: the shared mapper returns the zero
  // result without reading or writing a single row.
  if (rows.length === 0) {
    return upsertFileRowsInTransaction([], ownerEmail, knownParents, options);
  }

  // The read-modify-write MUST be atomic: as two auto-committing table calls
  // (bulkGet, then bulkPut) a competing writer can land between them and be
  // overwritten by the stale snapshot — e.g. a local mirror db.files.update
  // (MoreMenu/useMenuMove). ONE readwrite transaction keeps the snapshot and
  // the write-back under the same store lock; only Dexie promises may be
  // awaited inside it (a non-Dexie await drops out of the zone).
  let result: UpsertFileRowsResult = {
    writtenCount: 0,
    skippedParentlessCount: 0,
  };
  await db.transaction("rw", db.files, async () => {
    result = await upsertFileRowsInTransaction(
      rows,
      ownerEmail,
      knownParents,
      options,
    );
  });

  // After the commit, outside the transaction: the log sink writes to the
  // errorLogs table, which is not part of this transaction's store scope.
  if (result.skippedParentlessCount > 0) {
    void captureError({
      level: "warn",
      source: FILE_ROWS_MODULE,
      message: `parentless-rows-skipped: skippedCount=${String(result.skippedParentlessCount)} total=${String(rows.length)}`,
    });
  }

  return result;
}

/**
 * Account-boundary wipe (logout): deletes EVERY filesV2 row owned by
 * `ownerEmail` by ranging over the compound primary key [userEmail+id] —
 * Dexie supports range queries on the leading part of a compound key via
 * between([email, minKey], [email, maxKey]) (dexie.org/docs/Compound-Index,
 * "Matching First Part Only"). Rows of OTHER accounts are never touched.
 *
 * NEVER-REJECT contract mirrors wipePersistedMetadataCache: a Dexie failure
 * is logged and RESOLVED — a fire-and-forget caller treats resolution as
 * "wipe finished", so logout must proceed. Only an invalid ownerEmail
 * (empty/whitespace/non-string) rejects eagerly with a named TypeError BEFORE
 * touching the database, mirroring the upsert helpers above.
 */
export async function wipeFileRowsForUser(ownerEmail: string): Promise<void> {
  if (typeof ownerEmail !== "string" || ownerEmail.trim().length === 0) {
    throw new TypeError(
      `Expected wipeFileRowsForUser ownerEmail to be a non-empty account email identifying the rows to wipe, got \`${ownerEmail}\``,
    );
  }

  try {
    // includeUpper must be explicit: WhereClause.between defaults it to false
    // (dexie.org/docs/WhereClause/WhereClause.between()), and an upper bound
    // of Dexie.maxKey only matches every row when inclusive.
    await db.files
      .where("[userEmail+id]")
      .between(
        [ownerEmail, Dexie.minKey],
        [ownerEmail, Dexie.maxKey],
        true,
        true,
      )
      .delete();
  } catch (e: unknown) {
    // Logged, not rethrown: fire-and-forget callers treat resolution as "wipe
    // finished", and a failed delete is recoverable (the next full sync after
    // login re-mirrors the account anyway).
    void captureError({
      level: "warn",
      source: FILE_ROWS_MODULE,
      message: `files-wipe-failed: ${
        e instanceof Error ? `${e.name}: ${e.message}` : String(e)
      }`,
    });
  }
}
