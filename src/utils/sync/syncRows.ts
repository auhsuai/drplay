/**
 * The DB ↔ sync-document boundary for the R2 feature.
 *
 * `./syncDocs` owns the shapes and the MERGE RULES and performs no I/O; this
 * module is the other half: read local rows into a document, and turn a merge
 * result into IndexedDB writes. Keeping the two apart is what lets the merge be
 * tested without a database (and this module with one).
 */

import { db } from "../../db/db";
import type { PlaylistRow } from "../../db/db";
import type { Track } from "../../types";
import { captureError } from "../errorLog";
import { isHhpandaSyntheticId, isHhpandaTrack } from "../hhpandaRoot";
import {
  TOMBSTONE_MAX_AGE_MS,
  emptyCollectionsDoc,
  emptyWatchDoc,
  toSyncedTrack,
} from "./syncDocs";
import type {
  CollectionsMergeResult,
  FavoriteDocRow,
  FolderVisitDocRow,
  HistoryCollectionsDoc,
  HistoryWatchDoc,
  PinDocRow,
  PlayCountDocRow,
  PlaylistDocRow,
  RecentTrackDocRow,
  SyncedTrack,
  WatchMergeResult,
} from "./syncDocs";

const LOG_SOURCE = "sync/syncRows";

/**
 * Log a failed DB step: label + error NAME only.
 *
 * Never the error message, never a track title or a Drive id: an id is not a
 * secret, but a sync failure must not turn the error log into a copy of the
 * user's library. Nothing here throws — a failed sync write must not break the
 * caller (which runs on the boot path and inside a background loop).
 */
async function logSyncRowsFailure(label: string, err: unknown): Promise<void> {
  await captureError({
    level: "error",
    source: LOG_SOURCE,
    message: `${label}: ${err instanceof Error ? err.name : "unknown"}`,
  });
}

/** `SyncedTrack` is a SUBSET of `Track`; spread it into a fresh Track object. */
function trackFromSynced(synced: SyncedTrack): Track {
  return { ...synced };
}

/**
 * The stored track list of a playlist.
 *
 * `PlaylistRow.tracks` is declared required, but rows written before that field
 * existed lack it at runtime (the same legacy shape `utils/playlists` heals) —
 * routing the read through this helper keeps the `??` normalizer honest instead
 * of "provably unnecessary" to the type checker.
 */
function readPlaylistTracks(row: PlaylistRow): Track[] | undefined {
  return row.tracks;
}

// ─── Watch history: read ────────────────────────────────────────────────────

/**
 * The current account's watch history as a document.
 *
 * `watchUpdatedAt` is the merge clock. A row written before the field existed
 * falls back to `createdAt` (best available "when did this row last change")
 * rather than `0`, which would lose every LWW comparison against the remote.
 *
 * `recentTracks` is sorted newest-first before returning: the merge itself is
 * keyed by `id`, but a deterministic document keeps a push stable when nothing
 * changed (byte-identical documents do not burn a CAS retry).
 *
 * Returns an EMPTY document on failure (logged): a read error must not publish
 * garbage, and an empty push is a no-op merge on the other side.
 */
export async function collectWatchDoc(
  email: string,
  nowIso: string,
): Promise<HistoryWatchDoc> {
  try {
    const recentRows = (
      await db.recentTracks.where("userEmail").equals(email).toArray()
    ).filter(
      (row) => !isHhpandaTrack(row.track) && !isHhpandaSyntheticId(row.id),
    );
    recentRows.sort((a, b) => b.createdAt - a.createdAt);

    const recentTracks: RecentTrackDocRow[] = recentRows.map((row) => ({
      id: row.id,
      watchUpdatedAt: row.watchUpdatedAt ?? row.createdAt,
      createdAt: row.createdAt,
      ...(row.watchPosition === undefined
        ? {}
        : { watchPosition: row.watchPosition }),
      ...(row.watchDuration === undefined
        ? {}
        : { watchDuration: row.watchDuration }),
      track: toSyncedTrack(row.track),
    }));

    const playCountRows = (
      await db.playCounts.where("userEmail").equals(email).toArray()
    ).filter(
      (row) => !isHhpandaTrack(row.track) && !isHhpandaSyntheticId(row.id),
    );
    const playCounts: PlayCountDocRow[] = playCountRows.map((row) => ({
      id: row.id,
      count: row.count,
      track: toSyncedTrack(row.track),
    }));

    const visitRows = (
      await db.folderVisits.where("userEmail").equals(email).toArray()
    ).filter((row) => !isHhpandaSyntheticId(row.id));
    const folderVisits: FolderVisitDocRow[] = visitRows.map((row) => ({
      id: row.id,
      name: row.name,
      count: row.count,
      lastVisited: row.lastVisited,
    }));

    return { v: 1, updatedAt: nowIso, recentTracks, playCounts, folderVisits };
  } catch (e: unknown) {
    await logSyncRowsFailure("collect-watch-failed", e);
    return emptyWatchDoc(nowIso);
  }
}

// ─── Watch history: write ───────────────────────────────────────────────────

/**
 * Write the rows a merge decided this device must adopt.
 *
 * Rows are written under the CALLER'S `email`, never the current user read from
 * storage: the merge was computed for one account and a switch in between must
 * not file the rows under the other one.
 *
 * One transaction for the three tables so a half-applied merge cannot leave the
 * watch list without its play counts.
 */
export async function applyWatchMerge(
  result: WatchMergeResult,
  email: string,
): Promise<void> {
  const recent = result.recentTracksToWrite.filter((row) => row.id !== "");
  const counts = result.playCountsToWrite.filter((row) => row.id !== "");
  const visits = result.folderVisitsToWrite.filter((row) => row.id !== "");
  if (recent.length === 0 && counts.length === 0 && visits.length === 0) {
    return;
  }
  try {
    await db.transaction(
      "rw",
      [db.recentTracks, db.playCounts, db.folderVisits],
      async () => {
        if (recent.length > 0) {
          await db.recentTracks.bulkPut(
            recent.map((row) => ({
              id: row.id,
              userEmail: email,
              track: trackFromSynced(row.track),
              createdAt: row.createdAt,
              // The document's stamp is authoritative: recomputing `Date.now()`
              // here would make a merge replay look newer than the remote row.
              watchUpdatedAt: row.watchUpdatedAt,
              ...(row.watchPosition === undefined
                ? {}
                : { watchPosition: row.watchPosition }),
              ...(row.watchDuration === undefined
                ? {}
                : { watchDuration: row.watchDuration }),
            })),
          );
        }
        if (counts.length > 0) {
          await db.playCounts.bulkPut(
            counts.map((row) => ({
              id: row.id,
              userEmail: email,
              track: trackFromSynced(row.track),
              count: row.count,
            })),
          );
        }
        if (visits.length > 0) {
          await db.folderVisits.bulkPut(
            visits.map((row) => ({
              id: row.id,
              userEmail: email,
              name: row.name,
              count: row.count,
              lastVisited: row.lastVisited,
            })),
          );
        }
      },
    );
  } catch (e: unknown) {
    await logSyncRowsFailure("apply-watch-failed", e);
  }
}

// ─── Collections: read ──────────────────────────────────────────────────────

/**
 * The current account's favorites + playlists + pins as a document.
 *
 * `coverImage` is DELIBERATELY absent from every playlist row: a cover is a
 * data URL and 15 of them measured 600.6 KB (`docs/sync-measurement.md` §5, ~40
 * KB each). Covers need their own R2 object before they can travel; putting them
 * in the document would multiply the payload for a picture.
 *
 * `updatedAt` falls back to `createdAt` (then `0`) for rows written before the
 * stamp existed, so "old" rows still lose to any real edit.
 */
export async function collectCollectionsDoc(
  email: string,
  nowIso: string,
): Promise<HistoryCollectionsDoc> {
  try {
    const favoriteRows = (
      await db.favorites.where("userEmail").equals(email).toArray()
    ).filter((row) => !isHhpandaTrack(row) && !isHhpandaSyntheticId(row.id));
    const favorites: FavoriteDocRow[] = favoriteRows.map((row) => ({
      id: row.id,
      updatedAt: row.updatedAt ?? row.createdAt ?? 0,
      createdAt: row.createdAt ?? 0,
      ...(row.deleted === true ? { deleted: true } : {}),
      track: toSyncedTrack(row),
    }));

    const playlistRows = await db.playlists
      .where("userEmail")
      .equals(email)
      .toArray();
    const playlists: PlaylistDocRow[] = playlistRows.map((row) => ({
      id: row.id,
      updatedAt: row.updatedAt ?? row.createdAt,
      createdAt: row.createdAt,
      name: row.name,
      tracks: (readPlaylistTracks(row) ?? [])
        .filter((track) => !isHhpandaTrack(track))
        .map(toSyncedTrack),
      ...(row.pinned === undefined ? {} : { pinned: row.pinned }),
      ...(row.deleted === true ? { deleted: true } : {}),
      // NO coverImage — see the header.
    }));

    const pinRows = (
      await db.pins.where("userEmail").equals(email).toArray()
    ).filter((row) => !isHhpandaSyntheticId(row.id));
    const pins: PinDocRow[] = pinRows.map((row) => ({
      id: row.id,
      updatedAt: row.updatedAt ?? row.createdAt ?? 0,
      createdAt: row.createdAt ?? 0,
      ...(row.deleted === true ? { deleted: true } : {}),
    }));

    return { v: 1, updatedAt: nowIso, favorites, playlists, pins };
  } catch (e: unknown) {
    await logSyncRowsFailure("collect-collections-failed", e);
    return emptyCollectionsDoc(nowIso);
  }
}

// ─── Collections: write ─────────────────────────────────────────────────────

/**
 * Write the collections a merge decided this device must adopt.
 *
 * The PLAYLIST write is a read-modify-write on purpose: the document carries no
 * `coverImage`, so a blind `put(remoteRow)` would DELETE this machine's cover —
 * data loss the merge never intended (the user picked that image here, and the
 * other device simply has none). The local cover therefore survives every remote
 * update.
 *
 * Deletes are idempotent (a second pass finds nothing and does nothing) and are
 * account-scoped: a delete instruction computed for one account must never
 * remove another account's row with the same id.
 */
export async function applyCollectionsMerge(
  result: CollectionsMergeResult,
  email: string,
): Promise<void> {
  try {
    await db.transaction(
      "rw",
      [db.favorites, db.playlists, db.pins],
      async () => {
        for (const row of result.favoritesToWrite) {
          if (row.id === "") continue;
          await db.favorites.put({
            // Favorites rows are FLAT Tracks (not nested under `track`).
            ...trackFromSynced(row.track),
            userEmail: email,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            ...(row.deleted === true ? { deleted: true } : {}),
          });
        }
        for (const id of result.favoritesToDelete) {
          if (id === "") continue;
          await db.favorites.delete([email, id]);
        }

        for (const row of result.playlistsToWrite) {
          if (row.id === "") continue;
          const existing = await db.playlists.get(row.id);
          await db.playlists.put({
            id: row.id,
            userEmail: email,
            name: row.name,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            tracks: row.tracks.map(trackFromSynced),
            ...(row.pinned === undefined ? {} : { pinned: row.pinned }),
            ...(row.deleted === true ? { deleted: true } : {}),
            // Keep THIS machine's cover: the document never carries one.
            ...(existing?.coverImage === undefined
              ? {}
              : { coverImage: existing.coverImage }),
          });
        }
        for (const id of result.playlistsToDelete) {
          if (id === "") continue;
          const existing = await db.playlists.get(id);
          if (existing === undefined) continue;
          if (existing.userEmail !== email) continue;
          await db.playlists.delete(id);
        }

        for (const row of result.pinsToWrite) {
          if (row.id === "") continue;
          await db.pins.put({
            id: row.id,
            userEmail: email,
            createdAt: row.createdAt,
            updatedAt: row.updatedAt,
            ...(row.deleted === true ? { deleted: true } : {}),
          });
        }
        for (const id of result.pinsToDelete) {
          if (id === "") continue;
          // Compound PK [userEmail+id]: the account prefix keeps a delete
          // instruction from reaching another account's pin of the same item.
          await db.pins.delete([email, id]);
        }
      },
    );
  } catch (e: unknown) {
    await logSyncRowsFailure("apply-collections-failed", e);
  }
}

// ─── Tombstone pruning ──────────────────────────────────────────────────────

/**
 * Delete this account's tombstones once they are older than
 * `TOMBSTONE_MAX_AGE_MS`.
 *
 * A tombstone is kept so the deletion keeps travelling; after a month any device
 * that is still offline will re-push its live row and last-write-wins resolves it
 * in favour of that row, which is the documented limit of the rule. Keeping them
 * forever would grow both the document and the local tables without bound.
 *
 * A stamp in the FUTURE (clock skew) is never "old enough": a negative age must
 * not read as expired (same guard as `pruneTombstones` in
 * `utils/skipSegments/sync.ts`).
 */
export async function pruneLocalTombstones(
  email: string,
  nowMs: number,
): Promise<void> {
  const isExpired = (updatedAt: number | undefined): boolean => {
    if (updatedAt === undefined) return false;
    const age = nowMs - updatedAt;
    if (age < 0) return false;
    return age > TOMBSTONE_MAX_AGE_MS;
  };

  try {
    const favoriteRows = await db.favorites
      .where("userEmail")
      .equals(email)
      .toArray();
    const expiredFavorites = favoriteRows.filter(
      (row) => row.deleted === true && isExpired(row.updatedAt),
    );
    if (expiredFavorites.length > 0) {
      await db.favorites.bulkDelete(
        expiredFavorites.map((row): [string, string] => [email, row.id]),
      );
    }
  } catch (e: unknown) {
    await logSyncRowsFailure("prune-favorites-failed", e);
  }

  try {
    const playlistRows = await db.playlists
      .where("userEmail")
      .equals(email)
      .toArray();
    const expiredPlaylists = playlistRows.filter(
      (row) => row.deleted === true && isExpired(row.updatedAt),
    );
    if (expiredPlaylists.length > 0) {
      await db.playlists.bulkDelete(expiredPlaylists.map((row) => row.id));
    }
  } catch (e: unknown) {
    await logSyncRowsFailure("prune-playlists-failed", e);
  }

  try {
    const pinRows = await db.pins.where("userEmail").equals(email).toArray();
    const expiredPins = pinRows.filter(
      (row) => row.deleted === true && isExpired(row.updatedAt),
    );
    if (expiredPins.length > 0) {
      await db.pins.bulkDelete(
        expiredPins.map((row): [string, string] => [email, row.id]),
      );
    }
  } catch (e: unknown) {
    await logSyncRowsFailure("prune-pins-failed", e);
  }
}
