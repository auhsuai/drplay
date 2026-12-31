import type { Track } from "../../../types";
import { isHhpandaSyntheticId } from "../../hhpandaRoot";
import {
  isNonEmptyString,
  isRecord,
  optionalFinite,
  optionalString,
} from "./shape";

/** Shape version of the settings document. Bump when the entry shape changes. */
export const SETTINGS_DOC_VERSION = 1;

/** Shape version of both history documents. Bump when a row shape changes. */
export const HISTORY_DOC_VERSION = 1;

/**
 * How long a tombstone keeps being advertised, in ms.
 *
 * Deliberately the SAME rule (and value) as `TOMBSTONE_MAX_AGE_MS` in
 * `src/utils/skipSegments/sync.ts:66`: 30 days is far longer than any device
 * stays offline in practice, while keeping tombstones forever would grow the
 * document without bound. It is re-declared instead of imported so this module
 * stays free of the Drive/DB dependency graph that file pulls in.
 */
export const TOMBSTONE_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;

// ─── Track allowlist ────────────────────────────────────────────────────────

/**
 * The ONLY track fields that cross the wire. See the header for what is
 * stripped and why.
 */
export type SyncedTrack = {
  id: string;
  title: string;
  artist: string;
  streamUrl: string;
  size?: number;
  modifiedTime?: string;
  originalName?: string;
  resourceKey?: string;
  parentId?: string;
  parentName?: string;
  source?:
    | "google"
    | "telegram"
    | "shared"
    | "hhpanda"
    | "sieutamphim"
    | "sports"
    | "source3";
  durationSecs?: number;
};

/**
 * Copy the portable fields of a `Track` into the wire shape.
 *
 * Copies rather than spreads: a new `Track` field must be opted in here, so a
 * heavy field added later cannot silently inflate every document.
 */
export function toSyncedTrack(track: Track): SyncedTrack {
  return {
    id: track.id,
    title: track.title,
    artist: track.artist,
    streamUrl: track.streamUrl,
    ...(track.size === undefined ? {} : { size: track.size }),
    ...(track.modifiedTime === undefined
      ? {}
      : { modifiedTime: track.modifiedTime }),
    ...(track.originalName === undefined
      ? {}
      : { originalName: track.originalName }),
    ...(track.resourceKey === undefined
      ? {}
      : { resourceKey: track.resourceKey }),
    ...(track.parentId === undefined ? {} : { parentId: track.parentId }),
    ...(track.parentName === undefined ? {} : { parentName: track.parentName }),
    ...(track.source === undefined ? {} : { source: track.source }),
    ...(track.durationSecs === undefined
      ? {}
      : { durationSecs: track.durationSecs }),
  };
}

/**
 * Validate an untrusted track object, or `null` when it is unusable.
 *
 * `title`/`artist` may be empty (Drive rows exist without tags) but must be
 * strings; `id` is the identity, so it must be non-empty. `streamUrl` must be
 * a string but may be empty: Drive listing/search tracks are persisted with
 * `""` and resolve their URL from `id` at playback (Telegram likewise streams
 * via its id). Unknown keys are ignored (they are rebuilt, never copied).
 */
export function parseSyncedTrack(raw: unknown): SyncedTrack | null {
  if (!isRecord(raw)) return null;
  const { id, title, artist, streamUrl } = raw;
  if (!isNonEmptyString(id)) return null;
  if (isHhpandaSyntheticId(id)) return null;
  if (typeof title !== "string" || typeof artist !== "string") return null;
  if (typeof streamUrl !== "string") return null;
  const sourceRaw = optionalString(raw["source"]);
  if (sourceRaw === null) return null;
  if (
    sourceRaw !== undefined &&
    sourceRaw !== "google" &&
    sourceRaw !== "telegram" &&
    sourceRaw !== "shared"
  ) {
    return null;
  }

  const size = optionalFinite(raw["size"]);
  const modifiedTime = optionalString(raw["modifiedTime"]);
  const originalName = optionalString(raw["originalName"]);
  const resourceKey = optionalString(raw["resourceKey"]);
  const parentId = optionalString(raw["parentId"]);
  const parentName = optionalString(raw["parentName"]);
  const durationSecs = optionalFinite(raw["durationSecs"]);
  if (
    size === null ||
    modifiedTime === null ||
    originalName === null ||
    resourceKey === null ||
    parentId === null ||
    parentName === null ||
    durationSecs === null
  ) {
    return null;
  }
  if (size !== undefined && size < 0) return null;
  if (durationSecs !== undefined && durationSecs < 0) return null;

  return {
    id,
    title,
    artist,
    streamUrl,
    ...(size === undefined ? {} : { size }),
    ...(modifiedTime === undefined ? {} : { modifiedTime }),
    ...(originalName === undefined ? {} : { originalName }),
    ...(resourceKey === undefined ? {} : { resourceKey }),
    ...(parentId === undefined ? {} : { parentId }),
    ...(parentName === undefined ? {} : { parentName }),
    ...(sourceRaw === undefined ? {} : { source: sourceRaw }),
    ...(durationSecs === undefined ? {} : { durationSecs }),
  };
}

// ─── Document shapes ────────────────────────────────────────────────────────

/** One synced setting. `updatedAt` is an ISO-8601 UTC string. */
export interface SettingEntry {
  value: unknown;
  updatedAt: string;
}

export interface SettingsDoc {
  v: 1;
  updatedAt: string;
  settings: Record<string, SettingEntry>;
}

export interface RecentTrackDocRow {
  id: string;
  watchUpdatedAt: number;
  createdAt: number;
  watchPosition?: number;
  watchDuration?: number;
  track: SyncedTrack;
}

export interface PlayCountDocRow {
  id: string;
  count: number;
  track: SyncedTrack;
}

export interface FolderVisitDocRow {
  id: string;
  name: string;
  count: number;
  lastVisited: number;
}

export interface HistoryWatchDoc {
  v: 1;
  updatedAt: string;
  recentTracks: RecentTrackDocRow[];
  playCounts: PlayCountDocRow[];
  folderVisits: FolderVisitDocRow[];
}

export interface FavoriteDocRow {
  id: string;
  updatedAt: number;
  createdAt: number;
  deleted?: boolean;
  track: SyncedTrack;
}

/** A pinned item id; the item's metadata lives in `files`, so only the id travels. */
export interface PinDocRow {
  id: string;
  updatedAt: number;
  createdAt: number;
  deleted?: boolean;
}

/** No `coverImage` on purpose: see the header (40 KB of data URL per playlist). */
export interface PlaylistDocRow {
  id: string;
  updatedAt: number;
  createdAt: number;
  name: string;
  tracks: SyncedTrack[];
  pinned?: boolean;
  deleted?: boolean;
}

export interface HistoryCollectionsDoc {
  v: 1;
  updatedAt: string;
  favorites: FavoriteDocRow[];
  playlists: PlaylistDocRow[];
  pins: PinDocRow[];
}

export function emptySettingsDoc(nowIso: string): SettingsDoc {
  return { v: SETTINGS_DOC_VERSION, updatedAt: nowIso, settings: {} };
}

export function emptyWatchDoc(nowIso: string): HistoryWatchDoc {
  return {
    v: HISTORY_DOC_VERSION,
    updatedAt: nowIso,
    recentTracks: [],
    playCounts: [],
    folderVisits: [],
  };
}

export function emptyCollectionsDoc(nowIso: string): HistoryCollectionsDoc {
  return {
    v: HISTORY_DOC_VERSION,
    updatedAt: nowIso,
    favorites: [],
    playlists: [],
    pins: [],
  };
}
