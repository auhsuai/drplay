import type { FavoriteDocRow, FolderVisitDocRow, HistoryCollectionsDoc, HistoryWatchDoc, PinDocRow, PlayCountDocRow, PlaylistDocRow, RecentTrackDocRow, SettingEntry, SettingsDoc, SyncedTrack } from "./index";

export const T1 = "2026-01-01T00:00:00.000Z";

export const T2 = "2026-02-01T00:00:00.000Z";

export const NOW_ISO = "2026-03-01T00:00:00.000Z";

export const NOW_MS = Date.parse(NOW_ISO);

export function must<T>(value: T | null): T {
  if (value === null) throw new Error("expected a parsed document");
  return value;
}

export function syncedTrack(id: string, title?: string, size?: number): SyncedTrack {
  const base: SyncedTrack = {
    id,
    title: title ?? `Title ${id}`,
    artist: "Artist",
    streamUrl: `/drive-stream/${id}`,
  };
  return size === undefined ? base : { ...base, size };
}

export function settingsDoc(settings: Record<string, SettingEntry>): SettingsDoc {
  return { v: 1, updatedAt: T1, settings };
}

export function watchDoc(rows: {
  recentTracks?: RecentTrackDocRow[];
  playCounts?: PlayCountDocRow[];
  folderVisits?: FolderVisitDocRow[];
}): HistoryWatchDoc {
  return {
    v: 1,
    updatedAt: T1,
    recentTracks: rows.recentTracks ?? [],
    playCounts: rows.playCounts ?? [],
    folderVisits: rows.folderVisits ?? [],
  };
}

export function collectionsDoc(rows: {
  favorites?: FavoriteDocRow[];
  playlists?: PlaylistDocRow[];
  pins?: PinDocRow[];
}): HistoryCollectionsDoc {
  return {
    v: 1,
    updatedAt: T1,
    favorites: rows.favorites ?? [],
    playlists: rows.playlists ?? [],
    pins: rows.pins ?? [],
  };
}

export function pinRow(
  id: string,
  updatedAt: number,
  extra: { deleted?: boolean } = {},
): PinDocRow {
  const row: PinDocRow = { id, updatedAt, createdAt: 1 };
  return extra.deleted === true ? { ...row, deleted: true } : row;
}

export function recentRow(
  id: string,
  watchUpdatedAt: number,
  title?: string,
): RecentTrackDocRow {
  return {
    id,
    watchUpdatedAt,
    createdAt: watchUpdatedAt,
    track: syncedTrack(id, title),
  };
}

export function playCountRow(id: string, count: number): PlayCountDocRow {
  return { id, count, track: syncedTrack(id) };
}

export function folderVisitRow(
  id: string,
  count: number,
  lastVisited: number,
): FolderVisitDocRow {
  return { id, name: `Folder ${id}`, count, lastVisited };
}

export function favoriteRow(
  id: string,
  updatedAt: number,
  extra: { deleted?: boolean } = {},
): FavoriteDocRow {
  const row: FavoriteDocRow = {
    id,
    updatedAt,
    createdAt: 1,
    track: syncedTrack(id),
  };
  return extra.deleted === true ? { ...row, deleted: true } : row;
}

export function playlistRow(
  id: string,
  updatedAt: number,
  extra: { name?: string; deleted?: boolean } = {},
): PlaylistDocRow {
  const row: PlaylistDocRow = {
    id,
    updatedAt,
    createdAt: 1,
    name: extra.name ?? `Playlist ${id}`,
    tracks: [],
  };
  return extra.deleted === true ? { ...row, deleted: true } : row;
}
