import type { FavoriteDocRow, HistoryCollectionsDoc, HistoryWatchDoc, PlaylistDocRow, PinDocRow, RecentTrackDocRow, SettingsDoc, SyncedTrack } from "./index";

export const T1 = "2026-01-01T00:00:00.000Z";

export const T2 = "2026-02-01T00:00:00.000Z";

export const NOW_ISO = "2026-03-01T00:00:00.000Z";

export const NOW_MS = Date.parse(NOW_ISO);

export function track(id = "t1", extra: Partial<SyncedTrack> = {}): SyncedTrack {
  return {
    id,
    title: `Title ${id}`,
    artist: "Artist",
    streamUrl: `/stream/${id}`,
    ...extra,
  };
}

export function rawTrack(extra: Record<string, unknown> = {}) {
  return {
    id: "t1",
    title: "Song",
    artist: "Artist",
    streamUrl: "/stream/t1",
    ...extra,
  };
}

export function settingsDoc(settings: SettingsDoc["settings"]): SettingsDoc {
  return { v: 1, updatedAt: T1, settings };
}

export function watchDoc(
  rows: Partial<
    Pick<HistoryWatchDoc, "recentTracks" | "playCounts" | "folderVisits">
  > = {},
): HistoryWatchDoc {
  return {
    v: 1,
    updatedAt: T1,
    recentTracks: rows.recentTracks ?? [],
    playCounts: rows.playCounts ?? [],
    folderVisits: rows.folderVisits ?? [],
  };
}

export function collectionsDoc(
  rows: Partial<
    Pick<HistoryCollectionsDoc, "favorites" | "playlists" | "pins">
  > = {},
): HistoryCollectionsDoc {
  return {
    v: 1,
    updatedAt: T1,
    favorites: rows.favorites ?? [],
    playlists: rows.playlists ?? [],
    pins: rows.pins ?? [],
  };
}

export function favorite(
  id: string,
  updatedAt: number,
  extra: Partial<FavoriteDocRow> = {},
): FavoriteDocRow {
  return { id, updatedAt, createdAt: 1, track: track(id), ...extra };
}

export function playlist(
  id: string,
  updatedAt: number,
  extra: Partial<PlaylistDocRow> = {},
): PlaylistDocRow {
  return {
    id,
    updatedAt,
    createdAt: 1,
    name: `Playlist ${id}`,
    tracks: [],
    ...extra,
  };
}

export function recentRow(
  id: string,
  watchUpdatedAt: number,
  extra: Partial<RecentTrackDocRow> = {},
): RecentTrackDocRow {
  return {
    id,
    watchUpdatedAt,
    createdAt: watchUpdatedAt,
    track: track(id),
    ...extra,
  };
}

export function pinRow(id: string, updatedAt: number): PinDocRow {
  return { id, updatedAt, createdAt: 1 };
}
