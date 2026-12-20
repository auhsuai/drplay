import Dexie from "dexie";
import { db } from "../../db/db";
import type { RecentTrackRow } from "../../db/db";
import type { Track } from "../../types";
import { ROOT_FOLDER_ID } from "../driveConstants";
import { captureError } from "../errorLog";
import { metadataRowPrefix } from "../metadata/cacheKeys";
import { isRealCacheEntry } from "../metadata/pipelineHelpers";
import { getActiveAccountId } from "../activeAccount";
import { trackIdentityKey } from "../trackIdentity";
import type { RootSource } from "../rootFolders";

const RECENT_CAP = 1000;
const PLAY_COUNT_CAP = 1000;
const FOLDER_VISIT_CAP = 1000;
const HEAVY_ROTATION_LIMIT = 10;
const RANDOM_DISCOVERIES_LIMIT = 12;
const MOST_VISITED_FOLDERS_LIMIT = 4;
const HISTORY_MODULE = "history";

function classifyHistoryError(err: unknown): string {
  const name = err instanceof Error ? err.name : "unknown";
  const message = err instanceof Error ? err.message : String(err);
  return `${name}: ${message}`;
}

// Shared error-log shape: every failure path in this module logs at level
// "error" with the same `${label}: name: message` format and never rethrows.
async function logHistoryError(label: string, err: unknown): Promise<void> {
  await captureError({
    level: "error",
    source: HISTORY_MODULE,
    message: `${label}: ${classifyHistoryError(err)}`,
  });
}

export interface PlayCountEntry {
  track: Track;
  count: number;
}

export interface FolderVisitEntry {
  id: string;
  name: string;
  count: number;
  lastVisited: number;
}

/**
 * A recently-played track plus the timestamp of its last play (epoch ms).
 * `viewDate` feeds FullRecentView's real-date sorting/display; it is the
 * RecentTrackRow.createdAt that getRecentlyPlayed() discards when mapping
 * rows down to bare Tracks.
 */
export interface RecentPlayedEntry {
  track: Track;
  createdAt: number;
  /**
   * Last flushed playhead (seconds) for this file, and the duration at that
   * same flush — the Recent Files card draws its top watch bar from the ratio.
   * Absent until the tracker has written one (or for rows older than the
   * feature). View-only: `recentView.toPlaybackTrack` strips both before a
   * track reaches the queue.
   */
  watchPosition?: number | undefined;
  watchDuration?: number | undefined;
}

/**
 * Record a play: upsert the track into the recently-played list (deduped by
 * id, newest first) and bump its per-user play count, then prune both tables
 * back to their caps so per-user history cannot grow unbounded on disk. Fires
 * a 'recent-updated' window event so live history UI re-renders. Failures are
 * logged, never thrown — a play must not crash the player.
 * @param track The track that just started playing.
 */
export async function recordPlay(track: Track) {
  const email = getActiveAccountId();
  try {
    await db.transaction(
      "rw",
      [db.recentTracks, db.playCounts, db.errorLogs],
      async () => {
        const storageId = trackIdentityKey(track);
        // Compound PK [userEmail+id] (schema v7): the row is addressable by its
        // exact key — no need to scan + filter by id like the old raw-id schema.
        const existing = await db.recentTracks.get([email, storageId]);
        if (existing) {
          await db.recentTracks.delete([email, storageId]);
        }
        // Monotonic per-user timestamp: two plays in the same millisecond would
        // otherwise tie, and the read path's `b.createdAt - a.createdAt` sort
        // leaves ties in arbitrary IndexedDB order (newest-first broke). The
        // newest existing row is one cheap reversed index lookup, read inside
        // this same transaction so concurrent plays cannot both reuse a stamp.
        // A failing lookup must not lose the play: fall back to the clock only
        // (same behaviour as before this fix) and log with context.
        let latestCreatedAt = 0;
        try {
          const latest = await db.recentTracks
            .where("[userEmail+createdAt]")
            .between([email, Dexie.minKey], [email, Dexie.maxKey])
            .reverse()
            .first();
          latestCreatedAt = latest?.createdAt ?? 0;
        } catch (e: unknown) {
          await logHistoryError("recentTracks-latest-failed", e);
        }
        const createdAt = Math.max(Date.now(), latestCreatedAt + 1);
        await db.recentTracks.put({
          id: storageId,
          track,
          userEmail: email,
          createdAt,
          // Carry the watch position forward: this row is deleted and re-put
          // on every play, so without copying the two fields a replay would
          // silently reset the card's progress bar to empty. They live on the
          // ROW (not on `track`), so a spread of `track` cannot carry them.
          ...(existing?.watchPosition !== undefined
            ? { watchPosition: existing.watchPosition }
            : undefined),
          ...(existing?.watchDuration !== undefined
            ? { watchDuration: existing.watchDuration }
            : undefined),
          // Same reason as the two fields above: the row is re-put on every
          // play, and a wiped watch stamp would make the carried-forward
          // position look newer than it is in the sync merge.
          ...(existing?.watchUpdatedAt !== undefined
            ? { watchUpdatedAt: existing.watchUpdatedAt }
            : undefined),
        });
        await pruneRecentTracks(email);

        const countRow = await db.playCounts.get([email, storageId]);
        const nextCount = (countRow?.count || 0) + 1;
        await db.playCounts.put({
          id: storageId,
          track,
          count: nextCount,
          userEmail: email,
        });
        await prunePlayCounts(email);
      },
    );
  } catch (e: unknown) {
    await logHistoryError("recordPlay-failed", e);
  }

  window.dispatchEvent(new Event("recent-updated"));
}

/**
 * Store the playhead the user last reached in this file — the Recent Files
 * card draws a thin cyan bar from `positionSec / durationSec`.
 *
 * Deliberately an OVERWRITE of the last position, never an accumulation and
 * never a max: if the user reached 10:00, left, then reached 7:00, the stored
 * position is 7:00 (the bar gets shorter). That is the requested behaviour —
 * this is "where the user actually was", not "how much was listened".
 *
 * Only rows that already exist are touched: the recent row is created by
 * `recordPlay` on the play intent, so a missing row means this file was never
 * played and there is nothing to attach a position to. `.update()` returns 0
 * for an absent key — a silent no-op, never a throw, and not an error worth
 * logging (a track that finished before its play record committed is normal).
 *
 * @param trackId Drive id of the played file.
 * @param positionSec Last playhead, in seconds.
 * @param durationSec Engine duration at that playhead, in seconds.
 */
export async function recordWatchPosition(
  trackId: string,
  positionSec: number,
  durationSec: number,
  source?: RootSource,
): Promise<void> {
  // Invalid input is dropped before touching IDB: a NaN position would make
  // the card's ratio NaN, and a non-positive duration would divide by zero.
  if (!Number.isFinite(positionSec) || positionSec < 0) return;
  if (!Number.isFinite(durationSec) || durationSec <= 0) return;
  try {
    const email = getActiveAccountId();
    const patch = {
      watchPosition: positionSec,
      watchDuration: durationSec,
      // LWW clock for the watch-history sync merge: this is the moment the
      // POSITION was written, which is what the other devices compare. Without
      // it a position flushed minutes ago would look as fresh as the play.
      watchUpdatedAt: Date.now(),
    };
    const key = source === "telegram" ? `telegram:${trackId}` : trackId;
    let updated = await db.recentTracks.update([email, key], patch);
    if (updated === 0 && source === "shared") {
      // Legacy row written while shared tracks used the `shared:` prefix.
      updated = await db.recentTracks.update(
        [email, `shared:${trackId}`],
        patch,
      );
    }
    if (
      updated === 0 &&
      source === undefined &&
      !trackId.startsWith("telegram:") &&
      !trackId.startsWith("shared:")
    ) {
      // Legacy caller with only a raw id: resolve a Telegram/shared-source row
      // when no Google row owns that exact key.
      updated = await db.recentTracks.update(
        [email, `telegram:${trackId}`],
        patch,
      );
      if (updated === 0) {
        await db.recentTracks.update([email, `shared:${trackId}`], patch);
      }
    }
  } catch (e: unknown) {
    // A failed write must never break playback — log with context and move on.
    await logHistoryError("recordWatchPosition-failed", e);
  }
}

/**
 * The stored playhead of one file, as the library views feed into the card's
 * top watch bar: the position (seconds) at the last flush and the duration at
 * that same flush.
 */
export interface WatchPosition {
  watchPosition: number;
  watchDuration: number;
}

/**
 * Bulk read of the stored playheads for a WHOLE listing — one IndexedDB call
 * per list, never one call per row and never from inside a render.
 *
 * The rows live in `recentTracks` (compound PK `[userEmail+id]`), which is the
 * single source of truth for "where the user last was in this file". A row
 * only contributes when BOTH halves of the ratio exist: a position without a
 * duration (or vice versa) cannot be drawn, so it is skipped rather than
 * surfaced as a meaningless bar.
 *
 * Returns an empty map for an empty id list (empty folder / empty search
 * result — no IDB round trip), for a runtime without IndexedDB (tests/SSR),
 * and on failure (logged with context, never thrown): a missing bar must not
 * break a library view.
 *
 * @param trackIds Drive ids of the visible rows (duplicates/empty ids allowed).
 */
export async function getWatchPositions(
  trackIds: readonly string[],
): Promise<Map<string, WatchPosition>> {
  // Dedup + drop ids that cannot address a row. The map is keyed by the ids
  // actually queried, so the caller can look each row up directly.
  const ids = [...new Set(trackIds.filter((id) => id !== ""))];
  if (ids.length === 0) return new Map();
  // A window-less/test runtime has no IndexedDB at all: nothing to read.
  if (typeof indexedDB === "undefined") return new Map();
  const email = getActiveAccountId();
  try {
    // ONE bulkGet for the whole list (compound PK [userEmail+id]) — the
    // requirement this function exists for: N visible rows must never mean N
    // IDB reads. Each raw id probes the legacy Google key plus the source-
    // prefixed Telegram/shared keys so mixed listings find their row.
    const candidatesById = new Map<string, string[]>();
    const lookupKeys: [string, string][] = [];
    for (const id of ids) {
      const prefixed = id.startsWith("telegram:") || id.startsWith("shared:");
      const candidates = prefixed
        ? [id]
        : [id, `telegram:${id}`, `shared:${id}`];
      candidatesById.set(id, candidates);
      for (const key of candidates) lookupKeys.push([email, key]);
    }
    const rows = await db.recentTracks.bulkGet(lookupKeys);
    const rowByKey = new Map<string, RecentTrackRow>();
    rows.forEach((row, index) => {
      const lookup = lookupKeys[index];
      if (lookup !== undefined && row !== undefined) {
        rowByKey.set(lookup[1], row);
      }
    });
    const positions = new Map<string, WatchPosition>();
    for (const id of ids) {
      for (const key of candidatesById.get(id) ?? []) {
        const row = rowByKey.get(key);
        // Both halves are required for the ratio — skip partial rows.
        if (
          row === undefined ||
          row.watchPosition === undefined ||
          row.watchDuration === undefined
        ) {
          continue;
        }
        positions.set(id, {
          watchPosition: row.watchPosition,
          watchDuration: row.watchDuration,
        });
        break;
      }
    }
    return positions;
  } catch (e: unknown) {
    await logHistoryError("getWatchPositions-failed", e);
    return new Map();
  }
}

// Keeps playCounts bounded at PLAY_COUNT_CAP rows per user on disk. Rows are
// one-per-track upserts keyed by track id, so growth equals the number of
// distinct tracks ever played — without a cap the table (and every full-table
// read in getHeavyRotation) grows forever. Runs after every play: evicts the
// least-played rows first via the [userEmail+count] index (schema v6) — those
// are exactly the rows a top-10 by count read would never return. When under
// the cap this is a no-op after one count().
async function prunePlayCounts(email: string): Promise<void> {
  try {
    const range = db.playCounts
      .where("[userEmail+count]")
      .between([email, Dexie.minKey], [email, Dexie.maxKey]);
    const total = await range.count();
    const excess = total - PLAY_COUNT_CAP;
    if (excess <= 0) return;
    const evict = await range.limit(excess).toArray();
    if (evict.length === 0) return;
    // Compound PK [userEmail+id] (schema v7) — bulkDelete needs full keys.
    await db.playCounts.bulkDelete(
      evict.map((r): [string, string] => [r.userEmail, r.id]),
    );
  } catch (e: unknown) {
    // Prune failure must not lose the play record — log with context only.
    await logHistoryError("playCounts-prune-failed", e);
  }
}

// Keeps recentTracks bounded at RECENT_CAP per user on disk (the read path
// already caps at RECENT_CAP, but rows were never pruned at write time, so
// the table grew unbounded over time). Runs on every write: each new unique
// track adds at most one row (recordPlay dedupes by id), so steady-state the
// excess above the cap is tiny and only a handful of oldest rows are evicted.
// Uses the [userEmail+createdAt] index (schema v5): a native range count plus
// a short offset skip — never reads the whole table. When the table is under
// the cap this is a no-op after one count().
async function pruneRecentTracks(email: string): Promise<void> {
  try {
    const range = db.recentTracks
      .where("[userEmail+createdAt]")
      .between([email, Dexie.minKey], [email, Dexie.maxKey]);
    const total = await range.count();
    const excess = total - RECENT_CAP;
    if (excess <= 0) return;
    // 0-based: the first row to keep is the excess-th oldest. Only skip
    // `excess` entries (small in practice) instead of offset(RECENT_CAP).
    const cutoff = await range.offset(excess).first();
    if (!cutoff) return;
    // Exclusive upper bound: rows sharing the cutoff's exact timestamp are as
    // recent as the cutoff row and must survive. recordPlay now stamps each
    // play strictly newer than the user's previous one, so an equal-timestamp
    // group can only be legacy rows written before that guarantee existed.
    await db.recentTracks
      .where("[userEmail+createdAt]")
      .between([email, Dexie.minKey], [email, cutoff.createdAt], false, false)
      .delete();
  } catch (e: unknown) {
    // Prune failure must not lose the play record — log with context only.
    await logHistoryError("recentTracks-prune-failed", e);
  }
}

/**
 * The user's play history, newest first, deduped by track id and capped at
 * RECENT_CAP. Scoped to the current user's email. Returns [] (logged) when
 * the read fails rather than throwing.
 */
export async function getRecentlyPlayed(): Promise<Track[]> {
  const email = getActiveAccountId();
  try {
    const rows = await db.recentTracks
      .where("userEmail")
      .equals(email)
      .toArray();
    rows.sort((a, b) => b.createdAt - a.createdAt);
    const deduped: Track[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      deduped.push(row.track);
    }
    return deduped.slice(0, RECENT_CAP);
  } catch (e: unknown) {
    await logHistoryError("getRecentlyPlayed-failed", e);
    return [];
  }
}

/**
 * Same read as getRecentlyPlayed (newest first, deduped, capped) but keeps
 * each row's last-played timestamp so the Recent Files full view can sort and
 * display real dates instead of an array-position proxy. Returns [] (logged)
 * when the read fails, mirroring getRecentlyPlayed.
 */
export async function getRecentlyPlayedWithDates(): Promise<
  RecentPlayedEntry[]
> {
  const email = getActiveAccountId();
  try {
    const rows = await db.recentTracks
      .where("userEmail")
      .equals(email)
      .toArray();
    rows.sort((a, b) => b.createdAt - a.createdAt);
    const deduped: RecentPlayedEntry[] = [];
    const seen = new Set<string>();
    for (const row of rows) {
      if (seen.has(row.id)) continue;
      seen.add(row.id);
      deduped.push({
        track: row.track,
        createdAt: row.createdAt,
        ...(row.watchPosition !== undefined
          ? { watchPosition: row.watchPosition }
          : undefined),
        ...(row.watchDuration !== undefined
          ? { watchDuration: row.watchDuration }
          : undefined),
      });
    }
    return deduped.slice(0, RECENT_CAP);
  } catch (e: unknown) {
    await logHistoryError("getRecentlyPlayedWithDates-failed", e);
    return [];
  }
}

/**
 * The current user's top tracks by play count (top 10, straight from the
 * [userEmail+count] index so it never materializes the whole table) — the
 * "on repeat" / heavy rotation section. Returns [] (logged) on failure.
 */
export async function getHeavyRotation(): Promise<Track[]> {
  const email = getActiveAccountId();
  try {
    // Top 10 by count straight from the [userEmail+count] index (schema v6):
    // a reversed compound range capped at 10 — never materializes the whole
    // table in memory (previously every call loaded every playCounts row).
    const rows = await db.playCounts
      .where("[userEmail+count]")
      .between([email, Dexie.minKey], [email, Dexie.maxKey])
      .reverse()
      .limit(HEAVY_ROTATION_LIMIT)
      .toArray();
    return rows.map((row) => row.track);
  } catch (e: unknown) {
    await logHistoryError("getHeavyRotation-failed", e);
    return [];
  }
}

/**
 * Random sample of tracks the user has real metadata for (picks keys from the
 * CURRENT ACCOUNT's metadata-cache rows with real, non-placeholder entries and
 * shuffles them) — the "discover something" row. Track titles are the generic
 * placeholder until a fetch fills them in. Returns [] when nothing cached, or
 * on failure.
 */
export async function getRandomDiscoveries(): Promise<Track[]> {
  try {
    // Account-scoped prefix (C11): the row key is
    // `metadata_<email>_<fileId>`, so a prefix scan returns ONLY the current
    // account's rows — another account's cached titles can never surface here.
    const prefix = metadataRowPrefix(getActiveAccountId());
    // Key-only scan: the metadata-key prefix is applied to the primary key
    // inside IndexedDB (':id'), so building the candidate list deserializes
    // no entry payloads. The v predicate lives inside each entry value, so
    // candidate rows are validated lazily while walking the shuffled keys —
    // the walk stops as soon as RANDOM_DISCOVERIES_LIMIT real entries are
    // collected and the whole table never materializes in memory at once.
    const candidateKeys = await db.metadataCache
      .where(":id")
      .startsWith(prefix)
      .primaryKeys();
    if (candidateKeys.length === 0) return [];

    const shuffled = [...candidateKeys];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const a = shuffled[i];
      const b = shuffled[j];
      if (a === undefined || b === undefined) continue;
      [shuffled[i], shuffled[j]] = [b, a];
    }

    const tracks: Track[] = [];
    for (const key of shuffled) {
      if (tracks.length >= RANDOM_DISCOVERIES_LIMIT) break;
      // A row can vanish between the key scan and this get — skip it.
      const row = await db.metadataCache.get(key);
      if (!row) continue;
      // One corrupt row (null entry/data, stale version, non-number v, v:9
      // placeholder) must be skipped, never thrown on — a throw here discards
      // every valid row too. Shared predicate with the search index
      // (pipelineHelpers.isRealCacheEntry) so the rule cannot drift again.
      if (!isRealCacheEntry(row.entry)) continue;
      tracks.push({
        // `key.slice(prefix.length)` — NEVER key.replace("metadata_", ""):
        // the prefix is exactly what was scanned, so an email whose local-part
        // contains "_" (e.g. john_doe@x.com) still yields the bare Drive id.
        id: key.slice(prefix.length),
        title: "Audio Track",
        artist: "",
        streamUrl: "",
      });
    }
    return tracks;
  } catch (e: unknown) {
    await logHistoryError("getRandomDiscoveries-failed", e);
    return [];
  }
}

/**
 * Record that the user opened a folder: upsert its per-user visit count and
 * last-visited time, pruning back to FOLDER_VISIT_CAP afterwards. The root
 * folder is ignored (visiting root is the default state, not a signal).
 * Failures are logged, never thrown.
 * @param folderId Drive id of the visited folder.
 * @param folderName Its display name at visit time (stored for later display).
 */
export async function recordFolderVisit(folderId: string, folderName: string) {
  if (folderId === ROOT_FOLDER_ID) return;
  const email = getActiveAccountId();
  try {
    await db.transaction("rw", [db.folderVisits, db.errorLogs], async () => {
      // Compound PK [userEmail+id] (schema v7): the row is addressable by its
      // exact key — no need to scan + filter by id like the old raw-id schema.
      const existing = await db.folderVisits.get([email, folderId]);
      const now = Date.now();
      const count = (existing?.count || 0) + 1;
      await db.folderVisits.put({
        id: folderId,
        name: folderName,
        count,
        lastVisited: now,
        userEmail: email,
      });
      await pruneFolderVisits(email);
    });
  } catch (e: unknown) {
    await logHistoryError("recordFolderVisit-failed", e);
  }
}

// Keeps folderVisits bounded at FOLDER_VISIT_CAP rows per user on disk. Rows
// are one-per-folder upserts keyed by folder id, so growth equals the number
// of distinct folders ever visited — unbounded otherwise. Runs after every
// visit: evicts the least-visited rows first via the [userEmail+count] index
// (schema v6) — those are never top-4 candidates for getMostVisitedFolders.
// When under the cap this is a no-op after one count().
async function pruneFolderVisits(email: string): Promise<void> {
  try {
    const range = db.folderVisits
      .where("[userEmail+count]")
      .between([email, Dexie.minKey], [email, Dexie.maxKey]);
    const total = await range.count();
    const excess = total - FOLDER_VISIT_CAP;
    if (excess <= 0) return;
    const evict = await range.limit(excess).toArray();
    if (evict.length === 0) return;
    // Compound PK [userEmail+id] (schema v7) — bulkDelete needs full keys.
    await db.folderVisits.bulkDelete(
      evict.map((r): [string, string] => [r.userEmail, r.id]),
    );
  } catch (e: unknown) {
    // Prune failure must not lose the visit record — log with context only.
    await logHistoryError("folderVisits-prune-failed", e);
  }
}

/**
 * The current user's most-visited folders (top 4, ties broken by recency) —
 * the quick-navigation row. Returns [] (logged) on failure.
 */
export async function getMostVisitedFolders(): Promise<FolderVisitEntry[]> {
  const email = getActiveAccountId();
  try {
    const rows = await db.folderVisits
      .where("userEmail")
      .equals(email)
      .toArray();
    return rows
      .sort((a, b) => b.count - a.count || b.lastVisited - a.lastVisited)
      .slice(0, MOST_VISITED_FOLDERS_LIMIT)
      .map((r) => ({
        id: r.id,
        name: r.name,
        count: r.count,
        lastVisited: r.lastVisited,
      }));
  } catch (e: unknown) {
    await logHistoryError("getMostVisitedFolders-failed", e);
    return [];
  }
}
