import {
  HISTORY_DOC_VERSION,
  SETTINGS_DOC_VERSION,
  TOMBSTONE_MAX_AGE_MS,
} from "./types";
import type {
  FavoriteDocRow,
  FolderVisitDocRow,
  HistoryCollectionsDoc,
  HistoryWatchDoc,
  PinDocRow,
  PlayCountDocRow,
  PlaylistDocRow,
  RecentTrackDocRow,
  SettingEntry,
  SettingsDoc,
  SyncedTrack,
} from "./types";
import { isRecord } from "./shape";

// ─── Merge helpers ──────────────────────────────────────────────────────────

const ISO_WITH_ZONE = /(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Milliseconds for a settings `updatedAt`, or `-Infinity` when unusable.
 *
 * Restricted to strings with an EXPLICIT zone: MDN notes that a date-time form
 * without an offset is parsed as LOCAL time, so accepting one would make the
 * winner depend on the machine's timezone (a merge that is not deterministic).
 * Everything this app writes comes from `Date.prototype.toISOString`, which
 * always ends in `Z`.
 */
function parseIsoMs(value: unknown): number {
  if (typeof value !== "string" || !ISO_WITH_ZONE.test(value)) {
    return Number.NEGATIVE_INFINITY;
  }
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : Number.NEGATIVE_INFINITY;
}

/** Structural equality for JSON-shaped setting values (key order insensitive). */
function sameJsonValue(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) {
    return (
      a.length === b.length && a.every((entry, i) => sameJsonValue(entry, b[i]))
    );
  }
  if (isRecord(a) && isRecord(b)) {
    const aKeys = Object.keys(a);
    const bKeys = Object.keys(b);
    if (aKeys.length !== bKeys.length) return false;
    return aKeys.every((key) => key in b && sameJsonValue(a[key], b[key]));
  }
  return false;
}

/**
 * Resolve one row that exists on both sides: the larger timestamp wins, a tie
 * goes to `remote` (so two devices that derived the same edit converge instead
 * of ping-ponging).
 *
 * `writeLocal` is true only when the winning row genuinely differs from the
 * local one, so a converged pair produces no DB write at all.
 */
function resolveRow<TRow>(
  localRow: TRow | undefined,
  remoteRow: TRow,
  stamp: (row: TRow) => number,
  same: (a: TRow, b: TRow) => boolean,
): { row: TRow; writeLocal: boolean } {
  if (localRow === undefined) return { row: remoteRow, writeLocal: true };
  const localMs = stamp(localRow);
  const remoteMs = stamp(remoteRow);
  if (remoteMs > localMs) {
    return { row: remoteRow, writeLocal: !same(localRow, remoteRow) };
  }
  if (remoteMs < localMs) return { row: localRow, writeLocal: false };
  const identical = same(localRow, remoteRow);
  return {
    row: identical ? localRow : remoteRow,
    writeLocal: !identical,
  };
}

/** Index by id; the first row wins so a duplicated id cannot flap. */
function indexById<TRow extends { id: string }>(
  rows: readonly TRow[],
): Map<string, TRow> {
  const byId = new Map<string, TRow>();
  for (const row of rows) {
    if (!byId.has(row.id)) byId.set(row.id, row);
  }
  return byId;
}

function sameSyncedTrack(a: SyncedTrack, b: SyncedTrack): boolean {
  return (
    a.id === b.id &&
    a.title === b.title &&
    a.artist === b.artist &&
    a.streamUrl === b.streamUrl &&
    a.size === b.size &&
    a.modifiedTime === b.modifiedTime &&
    a.originalName === b.originalName &&
    a.resourceKey === b.resourceKey &&
    a.parentId === b.parentId &&
    a.parentName === b.parentName &&
    a.source === b.source &&
    a.durationSecs === b.durationSecs
  );
}

function sameRecentTrackRow(
  a: RecentTrackDocRow,
  b: RecentTrackDocRow,
): boolean {
  return (
    a.id === b.id &&
    a.watchUpdatedAt === b.watchUpdatedAt &&
    a.createdAt === b.createdAt &&
    a.watchPosition === b.watchPosition &&
    a.watchDuration === b.watchDuration &&
    sameSyncedTrack(a.track, b.track)
  );
}

function sameFavoriteRow(a: FavoriteDocRow, b: FavoriteDocRow): boolean {
  return (
    a.id === b.id &&
    a.updatedAt === b.updatedAt &&
    a.createdAt === b.createdAt &&
    a.deleted === b.deleted &&
    sameSyncedTrack(a.track, b.track)
  );
}

function samePinRow(a: PinDocRow, b: PinDocRow): boolean {
  return (
    a.id === b.id &&
    a.updatedAt === b.updatedAt &&
    a.createdAt === b.createdAt &&
    a.deleted === b.deleted
  );
}

function samePlaylistRow(a: PlaylistDocRow, b: PlaylistDocRow): boolean {
  if (
    a.id !== b.id ||
    a.updatedAt !== b.updatedAt ||
    a.createdAt !== b.createdAt ||
    a.name !== b.name ||
    a.pinned !== b.pinned ||
    a.deleted !== b.deleted ||
    a.tracks.length !== b.tracks.length
  ) {
    return false;
  }
  return a.tracks.every((track, i) => {
    const other = b.tracks[i];
    return other !== undefined && sameSyncedTrack(track, other);
  });
}

/** `watchUpdatedAt`, falling back to `createdAt` when it is unusable. */
function recentTrackStamp(row: RecentTrackDocRow): number {
  return Number.isFinite(row.watchUpdatedAt)
    ? row.watchUpdatedAt
    : row.createdAt;
}

/**
 * Drop tombstones that are old enough AND already present on the remote side.
 *
 * Matching is by `id` + `deleted` (not by `updatedAt`): the point is "the other
 * device has seen this deletion", and its copy may carry a different timestamp.
 * A tombstone stamped in the FUTURE (clock skew) is never expired — a negative
 * age must not read as "old enough" (`src/utils/skipSegments/sync.ts:195-208`).
 */
function pruneExpiredTombstones<
  TRow extends { id: string; updatedAt: number; deleted?: boolean },
>(
  merged: Map<string, TRow>,
  remoteRows: ReadonlyMap<string, TRow>,
  nowMs: number,
): void {
  for (const [id, row] of merged) {
    if (row.deleted !== true) continue;
    const remoteRow = remoteRows.get(id);
    if (remoteRow === undefined || remoteRow.deleted !== true) continue;
    const age = nowMs - row.updatedAt;
    if (age < 0) continue;
    if (age <= TOMBSTONE_MAX_AGE_MS) continue;
    merged.delete(id);
  }
}

// ─── Merges ─────────────────────────────────────────────────────────────────

export interface SettingsMergeResult {
  doc: SettingsDoc;
  keysToApplyLocally: string[];
}

/**
 * Merge the remote settings document into the local one.
 *
 * Per key: the newer `updatedAt` wins, a tie goes to remote, a key only the
 * remote has is adopted (`keysToApplyLocally`), and a key only the local has is
 * kept so the next push publishes it.
 *
 * `keysToApplyLocally` lists every key whose REMOTE entry must become the local
 * one — including "remote newer but same value", because the local entry still
 * has to pick up the newer `updatedAt` (otherwise the next merge would compare
 * against a stale stamp).
 *
 * Values are copied by reference, not deep-cloned: a document is a snapshot the
 * caller owns, and cloning arbitrary JSON on every merge would cost more than it
 * buys. Callers must not mutate a merged document in place.
 */
export function mergeSettings(
  local: SettingsDoc,
  remote: SettingsDoc | null,
  nowIso: string,
): SettingsMergeResult {
  const settings: Record<string, SettingEntry> = {};
  const keysToApplyLocally: string[] = [];
  const localEntries = local.settings;
  const remoteEntries = remote?.settings ?? {};

  for (const [key, localEntry] of Object.entries(localEntries)) {
    const remoteEntry = remoteEntries[key];
    if (remoteEntry === undefined) {
      settings[key] = {
        value: localEntry.value,
        updatedAt: localEntry.updatedAt,
      };
      continue;
    }

    const localMs = parseIsoMs(localEntry.updatedAt);
    const remoteMs = parseIsoMs(remoteEntry.updatedAt);
    if (remoteMs > localMs) {
      settings[key] = {
        value: remoteEntry.value,
        updatedAt: remoteEntry.updatedAt,
      };
      keysToApplyLocally.push(key);
      continue;
    }
    if (remoteMs < localMs) {
      settings[key] = {
        value: localEntry.value,
        updatedAt: localEntry.updatedAt,
      };
      continue;
    }

    // Tie: remote wins, but an identical value is not re-applied locally (that
    // would be an echo of the same edit, not a change).
    settings[key] = {
      value: remoteEntry.value,
      updatedAt: remoteEntry.updatedAt,
    };
    if (!sameJsonValue(localEntry.value, remoteEntry.value)) {
      keysToApplyLocally.push(key);
    }
  }

  for (const [key, remoteEntry] of Object.entries(remoteEntries)) {
    if (key in localEntries) continue;
    settings[key] = {
      value: remoteEntry.value,
      updatedAt: remoteEntry.updatedAt,
    };
    keysToApplyLocally.push(key);
  }

  return {
    doc: { v: SETTINGS_DOC_VERSION, updatedAt: nowIso, settings },
    keysToApplyLocally,
  };
}

export interface WatchMergeResult {
  doc: HistoryWatchDoc;
  recentTracksToWrite: RecentTrackDocRow[];
  playCountsToWrite: PlayCountDocRow[];
  folderVisitsToWrite: FolderVisitDocRow[];
}

export function mergeWatch(
  local: HistoryWatchDoc,
  remote: HistoryWatchDoc | null,
  nowIso: string,
): WatchMergeResult {
  const recentTracks = new Map<string, RecentTrackDocRow>();
  const recentWrites = new Map<string, RecentTrackDocRow>();
  for (const row of local.recentTracks) {
    if (!recentTracks.has(row.id)) recentTracks.set(row.id, row);
  }
  for (const remoteRow of remote?.recentTracks ?? []) {
    const resolved = resolveRow(
      recentTracks.get(remoteRow.id),
      remoteRow,
      recentTrackStamp,
      sameRecentTrackRow,
    );
    recentTracks.set(remoteRow.id, resolved.row);
    if (resolved.writeLocal) recentWrites.set(remoteRow.id, resolved.row);
  }

  const playCounts = new Map<string, PlayCountDocRow>();
  const playCountWrites = new Map<string, PlayCountDocRow>();
  for (const row of local.playCounts) {
    if (!playCounts.has(row.id)) playCounts.set(row.id, row);
  }
  for (const remoteRow of remote?.playCounts ?? []) {
    const localRow = playCounts.get(remoteRow.id);
    if (localRow === undefined) {
      playCounts.set(remoteRow.id, remoteRow);
      playCountWrites.set(remoteRow.id, remoteRow);
      continue;
    }
    if (remoteRow.count > localRow.count) {
      // A play count is a monotonic fold across devices: the higher count wins
      // and the track it came with is the one written locally.
      playCounts.set(remoteRow.id, remoteRow);
      playCountWrites.set(remoteRow.id, remoteRow);
      continue;
    }
    if (remoteRow.count === localRow.count) {
      // Same count: the remote row is authoritative for the document, but there
      // is nothing new to write locally.
      playCounts.set(remoteRow.id, remoteRow);
    }
  }

  const folderVisits = new Map<string, FolderVisitDocRow>();
  const folderVisitWrites = new Map<string, FolderVisitDocRow>();
  for (const row of local.folderVisits) {
    if (!folderVisits.has(row.id)) folderVisits.set(row.id, row);
  }
  for (const remoteRow of remote?.folderVisits ?? []) {
    const localRow = folderVisits.get(remoteRow.id);
    if (localRow === undefined) {
      folderVisits.set(remoteRow.id, remoteRow);
      folderVisitWrites.set(remoteRow.id, remoteRow);
      continue;
    }
    const count = Math.max(localRow.count, remoteRow.count);
    if (remoteRow.lastVisited > localRow.lastVisited) {
      const merged: FolderVisitDocRow = { ...remoteRow, count };
      folderVisits.set(remoteRow.id, merged);
      folderVisitWrites.set(remoteRow.id, merged);
      continue;
    }
    // Local (or a tie, where remote owns the row) decides `lastVisited`; the
    // count still folds to the max in the document.
    const merged: FolderVisitDocRow = {
      ...(remoteRow.lastVisited === localRow.lastVisited
        ? remoteRow
        : localRow),
      count,
    };
    folderVisits.set(remoteRow.id, merged);
  }

  return {
    doc: {
      v: HISTORY_DOC_VERSION,
      updatedAt: nowIso,
      recentTracks: [...recentTracks.values()],
      playCounts: [...playCounts.values()],
      folderVisits: [...folderVisits.values()],
    },
    recentTracksToWrite: [...recentWrites.values()],
    playCountsToWrite: [...playCountWrites.values()],
    folderVisitsToWrite: [...folderVisitWrites.values()],
  };
}

export interface CollectionsMergeResult {
  doc: HistoryCollectionsDoc;
  favoritesToWrite: FavoriteDocRow[];
  favoritesToDelete: string[];
  playlistsToWrite: PlaylistDocRow[];
  playlistsToDelete: string[];
  pinsToWrite: PinDocRow[];
  pinsToDelete: string[];
}

export function mergeCollections(
  local: HistoryCollectionsDoc,
  remote: HistoryCollectionsDoc | null,
  nowMs: number,
  nowIso: string,
): CollectionsMergeResult {
  const remoteFavorites = indexById(remote?.favorites ?? []);
  const remotePlaylists = indexById(remote?.playlists ?? []);
  const remotePins = indexById(remote?.pins ?? []);

  const favorites = indexById(local.favorites);
  const favoriteWrites = new Map<string, FavoriteDocRow>();
  const favoriteDeletes: string[] = [];
  for (const remoteRow of remoteFavorites.values()) {
    const localRow = favorites.get(remoteRow.id);
    const resolved = resolveRow(
      localRow,
      remoteRow,
      (row) => row.updatedAt,
      sameFavoriteRow,
    );
    favorites.set(remoteRow.id, resolved.row);
    if (!resolved.writeLocal) continue;
    if (resolved.row.deleted === true) favoriteDeletes.push(remoteRow.id);
    else favoriteWrites.set(remoteRow.id, resolved.row);
  }

  const playlists = indexById(local.playlists);
  const playlistWrites = new Map<string, PlaylistDocRow>();
  const playlistDeletes: string[] = [];
  for (const remoteRow of remotePlaylists.values()) {
    const localRow = playlists.get(remoteRow.id);
    const resolved = resolveRow(
      localRow,
      remoteRow,
      (row) => row.updatedAt,
      samePlaylistRow,
    );
    playlists.set(remoteRow.id, resolved.row);
    if (!resolved.writeLocal) continue;
    if (resolved.row.deleted === true) playlistDeletes.push(remoteRow.id);
    else playlistWrites.set(remoteRow.id, resolved.row);
  }

  const pins = indexById(local.pins);
  const pinWrites = new Map<string, PinDocRow>();
  const pinDeletes: string[] = [];
  for (const remoteRow of remotePins.values()) {
    const localRow = pins.get(remoteRow.id);
    const resolved = resolveRow(
      localRow,
      remoteRow,
      (row) => row.updatedAt,
      samePinRow,
    );
    pins.set(remoteRow.id, resolved.row);
    if (!resolved.writeLocal) continue;
    if (resolved.row.deleted === true) pinDeletes.push(remoteRow.id);
    else pinWrites.set(remoteRow.id, resolved.row);
  }

  // Pruning happens on the merged document only: the local delete instructions
  // above must survive, because the local row still has to go away.
  pruneExpiredTombstones(favorites, remoteFavorites, nowMs);
  pruneExpiredTombstones(playlists, remotePlaylists, nowMs);
  pruneExpiredTombstones(pins, remotePins, nowMs);

  return {
    doc: {
      v: HISTORY_DOC_VERSION,
      updatedAt: nowIso,
      favorites: [...favorites.values()],
      playlists: [...playlists.values()],
      pins: [...pins.values()],
    },
    favoritesToWrite: [...favoriteWrites.values()],
    favoritesToDelete: favoriteDeletes,
    playlistsToWrite: [...playlistWrites.values()],
    playlistsToDelete: playlistDeletes,
    pinsToWrite: [...pinWrites.values()],
    pinsToDelete: pinDeletes,
  };
}
