import { db } from "../db/db";
import { captureError } from "./errorLog";
import { getActiveAccountId } from "./activeAccount";
import { isTelegramAccountId } from "./accountIds";
import { DEFAULT_USER_EMAIL } from "./storageKeys";
import { UPLOAD_SESSION_TTL_MS } from "./uploadSessionStore";

// Where a folder upload's Drive-state CACHE lives (P12d).
//
// `upload_folder_map::<batchId>` holds relDir -> folderId, so a retried batch
// continues the tree it started instead of leaving duplicates on Drive. It is
// not a credential, but it IS per-account state stored in a kv table that has no
// account column, which is why this module exists:
//
// * every value names its OWNER (`userEmail`) so logout can scope a wipe;
// * a row written before P12d carries no owner and cannot be attributed, so it
//   is treated as ownerless: usable, but wiped by ANY logout;
// * nothing here ever throws — the callers are a logout teardown and the boot
//   restore path, and losing the cache costs a duplicate folder at worst.
//
// Lifetime is the resumable-session TTL: a batch is dead after a week, and the
// prune on the restore path is what stops abandoned batches accumulating.

const LOG_SOURCE = "uploadFolderMapStore";

/** `upload_folder_map::<batchId>` - one row per upload batch. */
export const UPLOAD_FOLDER_MAP_KEY_PREFIX = "upload_folder_map::";

/** Same lifetime as a resumable upload session: a batch is dead after a week. */
export const UPLOAD_FOLDER_MAP_TTL_MS = UPLOAD_SESSION_TTL_MS;

/**
 * The `userEmail` a row carries when its owner cannot be named: a row written
 * before P12d (absent field) or one written while no real account was known
 * (`default`, the app's "no account" sentinel — see `isValidLogoutWipeEmail`).
 * Such a row is never another account's *provable* property, so logout treats it
 * as garbage: it is used if it is there, but nobody may keep it across a wipe.
 */
const OWNERLESS = "";

/** Relative directory -> the Drive id of the folder created for it. */
export interface CreatedFolderMap {
  [relativeDir: string]: string;
}

export interface StoredFolderMap {
  /** Account that wrote the row; `""` = owner unknown (legacy/sentinel). */
  userEmail: string;
  /** When this map was first written; ages the row out after the TTL. */
  createdAt: number;
  /** Directories the map has an id for, in creation order. */
  dirs: string[];
  map: CreatedFolderMap;
}

function keyOf(batchId: string): string {
  return `${UPLOAD_FOLDER_MAP_KEY_PREFIX}${batchId}`;
}

/** Error NAME only: a Drive rejection can echo ids, never the token. */
function describe(err: unknown): string {
  return err instanceof Error || err instanceof DOMException
    ? err.name
    : "unknown";
}

/** `default` is the app's "no account" sentinel, not an address. */
function ownerOf(raw: unknown): string {
  if (typeof raw !== "string") return OWNERLESS;
  const owner = raw.trim();
  return owner.length === 0 || owner === DEFAULT_USER_EMAIL ? OWNERLESS : owner;
}

/** `db.kv` holds `unknown`: a row written by an older build is validated, never
 *  trusted. Anything malformed reads as `null` ("no usable map"). */
export function parseStoredFolderMap(raw: unknown): StoredFolderMap | null {
  if (typeof raw !== "object" || raw === null) return null;
  const record = raw as {
    userEmail?: unknown;
    createdAt?: unknown;
    dirs?: unknown;
    map?: unknown;
  };
  if (typeof record.createdAt !== "number") return null;
  if (!Array.isArray(record.dirs)) return null;
  if (typeof record.map !== "object" || record.map === null) return null;

  const dirs = (record.dirs as unknown[]).filter(
    (dir): dir is string => typeof dir === "string",
  );
  const map: CreatedFolderMap = {};
  for (const [dir, id] of Object.entries(
    record.map as Record<string, unknown>,
  )) {
    if (typeof id === "string") map[dir] = id;
  }
  return {
    userEmail: ownerOf(record.userEmail),
    createdAt: record.createdAt,
    dirs,
    map,
  };
}

/** The stored map for one batch, or null when absent, unreadable or expired. */
export async function readFolderMap(
  batchId: string,
): Promise<StoredFolderMap | null> {
  try {
    const row = await db.kv.get(keyOf(batchId));
    const stored = parseStoredFolderMap(row?.value);
    if (stored === null) return null;
    const currentOwner = ownerOf(getActiveAccountId());
    // Another account's map must never be resumed by this account. Ownerless
    // legacy rows stay usable for a real account (upgrade path) but not for
    // the pre-login sentinel.
    if (stored.userEmail !== OWNERLESS) {
      if (stored.userEmail !== currentOwner) return null;
    } else if (isTelegramAccountId(currentOwner)) {
      // Legacy ownerless rows belong to Google/default history, never Telegram.
      return null;
    }
    if (Date.now() - stored.createdAt > UPLOAD_FOLDER_MAP_TTL_MS) return null;
    return stored;
  } catch (err: unknown) {
    // A cache we cannot read is not fatal: every folder is re-created, which is
    // visible (duplicates) and logged here.
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-folder-map-read-failed:${batchId}:${describe(err)}`,
    });
    return null;
  }
}

/**
 * Writes the map, stamping the CURRENT account. The owner is a property of the
 * app's session, not of the caller, so it is never taken from the argument —
 * same rule `putUploadSession` follows.
 */
export async function persistFolderMap(
  batchId: string,
  stored: Omit<StoredFolderMap, "userEmail">,
): Promise<void> {
  try {
    await db.kv.put({
      key: keyOf(batchId),
      value: { ...stored, userEmail: ownerOf(getActiveAccountId()) },
    });
  } catch (err: unknown) {
    // Losing the cache must not lose the upload: the in-memory map still lets
    // this run finish. A later run for the same batch may create duplicates.
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-folder-map-write-failed:${batchId}:${describe(err)}`,
    });
  }
}

/** Every folder-map row currently in `db.kv`. */
async function listFolderMapRows(): Promise<{ key: string; value: unknown }[]> {
  return db.kv.where("key").startsWith(UPLOAD_FOLDER_MAP_KEY_PREFIX).toArray();
}

/**
 * Account-boundary wipe (logout): deletes every folder map owned by
 * `userEmail`, plus every row whose owner cannot be named (legacy pre-P12d
 * rows, rows written with the "no account" sentinel, malformed rows).
 *
 * Rows of OTHER accounts survive — `batchId` is client-generated, so two
 * accounts can legitimately hold the same key space and a shared-machine logout
 * must not delete the other account's tree cache.
 *
 * Never throws: logout is fire-and-forget, so a failure is logged and logout
 * continues (an unreadable anonymous argument is logged too, not thrown — the
 * caller already gated on a real email).
 */
export async function wipeUploadFolderMapsForUser(
  userEmail: string,
): Promise<void> {
  const owner = ownerOf(userEmail);
  if (owner === OWNERLESS) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: "upload-folder-map-wipe-skipped:no-account",
    });
    return;
  }

  try {
    const rows = await listFolderMapRows();
    const doomed = rows
      .filter((row) => {
        const stored = parseStoredFolderMap(row.value);
        // An unreadable row under OUR prefix has no provable owner either, so it
        // falls in the same bucket as a legacy row: nobody can claim it.
        if (stored === null) return true;
        return stored.userEmail === OWNERLESS || stored.userEmail === owner;
      })
      .map((row) => row.key);
    if (doomed.length === 0) return;
    await db.kv.bulkDelete(doomed);
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-folder-map-wipe-failed:${describe(err)}`,
    });
  }
}

/**
 * Deletes the folder maps older than the session TTL and returns how many went
 * away. `createdAt` is never refreshed, so the clock starts at the batch's first
 * run: a week-old batch is dead whatever its last write was.
 *
 * Called once per boot restore. Unreadable rows are left to the owner wipe — the
 * prune only removes rows it can positively date.
 */
export async function pruneExpiredFolderMaps(): Promise<number> {
  try {
    const cutoff = Date.now() - UPLOAD_FOLDER_MAP_TTL_MS;
    const rows = await listFolderMapRows();
    const expired = rows
      .filter((row) => {
        const stored = parseStoredFolderMap(row.value);
        return stored !== null && stored.createdAt <= cutoff;
      })
      .map((row) => row.key);
    if (expired.length === 0) return 0;
    await db.kv.bulkDelete(expired);
    return expired.length;
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: LOG_SOURCE,
      message: `upload-folder-map-prune-failed:${describe(err)}`,
    });
    return 0;
  }
}
