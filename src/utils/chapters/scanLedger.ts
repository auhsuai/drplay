/**
 * The per-folder record of WHAT the last chapter scan covered.
 *
 * ## Why a ledger exists at all
 *
 * The chapter cache is keyed `(userEmail, trackId, fileSize, modifiedTime)` and
 * holds no idea of a folder: a row says "this file version was read", never
 * "this file was in folder X". That is enough for "may I skip the network?"
 * but not for the two questions an incremental folder refresh must answer:
 *
 * - was this file ALREADY in the folder last time (a mutation) or is it new?
 *   Without a previous version to compare against, both look like a plain cache
 *   miss, and the scan could not tell the user "1 changed" from "1 new".
 * - which files LEFT the folder? A row cannot be deleted on evidence that does
 *   not exist, so the scan needs its OWN list of what it saw last time to diff
 *   against; otherwise a deleted file's cache row lives forever.
 *
 * ## Why Dexie `kv` and not localStorage
 *
 * One folder of 1000 episodes is ~1000 entries. localStorage is a ~5 MB shared
 * budget that a large library would eat into (and a quota failure there is
 * silent), while `kv` is a real table with no such ceiling. The key embeds the
 * account, so a second Google account can never read this one's ledger, and a
 * logout leaves an unreachable row behind — exactly the lifetime the chapter
 * cache rows already have.
 *
 * ## Why a corrupt ledger is DISCARDED rather than repaired
 *
 * A ledger is pure bookkeeping: losing it costs one full scan (every file pays
 * a cache HIT, so usually zero requests) and never a wrong answer about a file.
 * Merging partially-valid data instead would risk "this file changed" claims
 * the app cannot substantiate.
 */

import { del, get, set } from "../../db/kv";
import { captureError } from "../errorLog";

const SOURCE = "chapters/scanLedger";

/**
 * Prefix of every ledger row. Versioned like the other persisted keys: a shape
 * change is a new prefix so an old row is ignored instead of misinterpreted.
 */
export const SCAN_LEDGER_KEY_PREFIX = "drplay_chapters_scan_v1";

/** One file the previous scan saw, with the version it saw. */
export interface ScanLedgerEntry {
  trackId: string;
  /** Drive `size` normalised to a number; `0` = unknown (same as the cache). */
  fileSize: number;
  /** Drive `modifiedTime`; `""` = unknown (same as the cache). */
  modifiedTime: string;
}

/** What one folder's previous scan saw. */
export interface FolderScanLedger {
  folderId: string;
  /** Epoch ms of the scan that produced this list — diagnostics only. */
  scannedAt: number;
  entries: ScanLedgerEntry[];
}

/** The `kv` key of one (account, folder) pair; exported so tests can seed it. */
export function scanLedgerKey(userEmail: string, folderId: string): string {
  return `${SCAN_LEDGER_KEY_PREFIX}:${userEmail}:${folderId}`;
}

function isLedgerEntry(value: unknown): value is ScanLedgerEntry {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate["trackId"] !== "string") return false;
  if (candidate["trackId"] === "") return false;
  const fileSize = candidate["fileSize"];
  if (typeof fileSize !== "number" || !Number.isFinite(fileSize)) return false;
  return typeof candidate["modifiedTime"] === "string";
}

/** One stored ledger, or `null` when absent / unusable. */
export async function readFolderScanLedger(
  userEmail: string,
  folderId: string,
): Promise<FolderScanLedger | null> {
  const key = scanLedgerKey(userEmail, folderId);
  let stored: unknown;
  try {
    stored = await get(key);
  } catch (err: unknown) {
    // `kv` already logged the storage failure; the scan then behaves as if this
    // folder had never been scanned (a full pass that is mostly cache HITS).
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `read-failed: ${err instanceof Error ? err.name : typeof err}`,
    });
    return null;
  }
  if (typeof stored !== "object" || stored === null) return null;
  const candidate = stored as Record<string, unknown>;
  if (candidate["folderId"] !== folderId) return null;
  if (!Array.isArray(candidate["entries"])) return null;
  const scannedAt = candidate["scannedAt"];
  const entries = candidate["entries"].filter(isLedgerEntry);
  return {
    folderId,
    scannedAt: typeof scannedAt === "number" ? scannedAt : 0,
    entries,
  };
}

/**
 * Replace one folder's ledger after a COMPLETED scan.
 *
 * Called only when the scan ran to the end: a cancelled scan must leave the
 * previous ledger intact, because its own list is exactly the evidence that a
 * file was in the folder — recording a partial list would make the next scan
 * report files it never reached as "removed" and delete their valid cache rows.
 *
 * A failed write is logged and swallowed: the scan's results are already in the
 * chapter cache, so the only cost is one redundant pass next time.
 */
export async function writeFolderScanLedger(
  userEmail: string,
  ledger: FolderScanLedger,
): Promise<void> {
  const key = scanLedgerKey(userEmail, ledger.folderId);
  try {
    // A plain array (not a Set/Map) so the row stays JSON-shaped and readable
    // by an older build, exactly like every other kv value in this app.
    await set(key, {
      folderId: ledger.folderId,
      scannedAt: ledger.scannedAt,
      entries: ledger.entries,
    });
  } catch (err: unknown) {
    void captureError({
      level: "warn",
      source: SOURCE,
      message: `write-failed: ${err instanceof Error ? err.name : typeof err}`,
    });
  }
}

/**
 * Test-only: drop every ledger row.
 *
 * Filtered in memory instead of by an index: this is the only caller that ever
 * needs "all ledgers", and adding a `$prefix` index to the `kv` schema for a
 * test would be a schema version bump for no production reader.
 */
export async function clearScanLedgerForTest(): Promise<void> {
  const { db } = await import("../../db/db");
  const rows = await db.kv.toArray();
  const keys = rows
    .map((row) => row.key)
    .filter((key) => key.startsWith(SCAN_LEDGER_KEY_PREFIX));
  for (const key of keys) {
    await del(key);
  }
}
