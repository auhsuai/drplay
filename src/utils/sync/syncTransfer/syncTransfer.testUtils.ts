import "fake-indexeddb/auto";
import type { Track } from "../../../types";
import { db } from "../../../db/db";
import { SYNC_EXPORT_KIND, buildSyncExport, parseImportFile } from "./index";
import type { ImportParseResult, ImportedFile } from "./index";
import { ACCESS_TOKEN_KEY, REFRESH_TOKEN_KEY, REFRESH_TOKEN_NEWER_KEY, TOKEN_TIME_KEY, UPLOAD_CONFLICT_MODE_KEY, UPLOAD_STREAMS_KEY, USER_EMAIL_KEY } from "../../storageKeys";
import { LS_SIDEBAR_OPEN } from "../../sidebarState";

export const NOW_ISO = "2026-12-13T10:00:00.000Z";

export const NOW_MS = Date.parse(NOW_ISO);

export const EMAIL = "a@example.com";

export const DAY_MS = 24 * 60 * 60 * 1000;

export const TOKEN_STORAGE_KEYS = [
  ACCESS_TOKEN_KEY,
  REFRESH_TOKEN_KEY,
  TOKEN_TIME_KEY,
  REFRESH_TOKEN_NEWER_KEY,
];

export const MACHINE_STORAGE_KEYS = [
  LS_SIDEBAR_OPEN,
  UPLOAD_STREAMS_KEY,
  UPLOAD_CONFLICT_MODE_KEY,
  USER_EMAIL_KEY,
];

export const TRACK: Track = {
  id: "t1",
  title: "Song One",
  artist: "Artist A",
  streamUrl: "/drive-stream/t1",
  size: 1234,
};

export function seedAll(keys: readonly string[], prefix: string): void {
  for (const key of keys) localStorage.setItem(key, `${prefix}:${key}`);
}

export type JsonObject = Record<string, unknown>;

export function asRecord(value: unknown): JsonObject {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("expected a plain JSON object");
  }
  return value as JsonObject;
}

export function mustFile(result: ImportParseResult): ImportedFile {
  if (!result.ok) throw new Error(`expected a parsed file: ${result.reason}`);
  return result.file;
}

export async function validSyncFile(): Promise<JsonObject> {
  const doc = await buildSyncExport(NOW_ISO, EMAIL);
  return JSON.parse(JSON.stringify(doc)) as JsonObject;
}

export function importFileWith(documents: {
  settings: JsonObject;
  watch: JsonObject;
  collections: JsonObject;
}): ImportedFile {
  return mustFile(
    parseImportFile(
      JSON.stringify({
        app: "drplay",
        kind: SYNC_EXPORT_KIND,
        v: 1,
        exportedAt: NOW_ISO,
        documents: {
          settings: documents.settings,
          "history-watch": documents.watch,
          "history-collections": documents.collections,
        },
      }),
      NOW_ISO,
    ),
  );
}

export function syncedTrack(id: string): JsonObject {
  return {
    id,
    title: `Song ${id}`,
    artist: "Artist",
    streamUrl: `/drive-stream/${id}`,
  };
}

export function settingsEnvelope(settings: JsonObject): JsonObject {
  return { v: 1, updatedAt: NOW_ISO, settings };
}

export function watchEnvelope(rows: JsonObject): JsonObject {
  return {
    v: 1,
    updatedAt: NOW_ISO,
    recentTracks: [],
    playCounts: [],
    folderVisits: [],
    ...rows,
  };
}

export function collectionsEnvelope(rows: JsonObject): JsonObject {
  return {
    v: 1,
    updatedAt: NOW_ISO,
    favorites: [],
    playlists: [],
    ...rows,
  };
}

export function recentDocRow(id: string, watchUpdatedAt: number): JsonObject {
  return {
    id,
    watchUpdatedAt,
    createdAt: watchUpdatedAt,
    track: syncedTrack(id),
  };
}

export function playCountDocRow(id: string, count: number): JsonObject {
  return { id, count, track: syncedTrack(id) };
}

export function favoriteDocRow(
  id: string,
  updatedAt: number,
  extra: JsonObject = {},
): JsonObject {
  return {
    id,
    updatedAt,
    createdAt: 50,
    track: syncedTrack(id),
    ...extra,
  };
}

export function playlistDocRow(
  id: string,
  updatedAt: number,
  extra: JsonObject = {},
): JsonObject {
  return {
    id,
    updatedAt,
    createdAt: 100,
    name: `Playlist ${id}`,
    tracks: [],
    ...extra,
  };
}

export function pinDocRow(
  id: string,
  updatedAt: number,
  extra: JsonObject = {},
): JsonObject {
  return { id, updatedAt, createdAt: 50, ...extra };
}

export async function seedRecent(id: string, watchUpdatedAt: number): Promise<void> {
  await db.recentTracks.put({
    id,
    userEmail: EMAIL,
    createdAt: watchUpdatedAt,
    track: { ...TRACK, id },
    watchUpdatedAt,
  });
}

export async function seedFavorite(
  id: string,
  updatedAt: number,
  title: string,
): Promise<void> {
  await db.favorites.put({
    ...TRACK,
    id,
    title,
    userEmail: EMAIL,
    createdAt: 50,
    updatedAt,
  });
}

export async function clearDb(): Promise<void> {
  await db.recentTracks.clear();
  await db.playCounts.clear();
  await db.folderVisits.clear();
  await db.favorites.clear();
  await db.playlists.clear();
  await db.pins.clear();
}

export function omitKey(source: JsonObject, key: string): JsonObject {
  const copy: JsonObject = {};
  for (const [entryKey, value] of Object.entries(source)) {
    if (entryKey === key) continue;
    copy[entryKey] = value;
  }
  return copy;
}
