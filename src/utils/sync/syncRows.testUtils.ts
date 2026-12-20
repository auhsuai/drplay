import "fake-indexeddb/auto";
import type { Track } from "../../types";
import { db } from "../../db/db";

export const EMAIL = "a@example.com";

export const OTHER_EMAIL = "b@example.com";

export const NOW_ISO = "2026-12-13T00:00:00.000Z";

export const DAY_MS = 24 * 60 * 60 * 1000;

export const TRACK: Track = {
  id: "t1",
  title: "Song One",
  artist: "Artist A",
  streamUrl: "/drive-stream/t1",
  size: 1234,
  parentId: "folder-1",
  parentName: "Music",
  queueItemId: "queue-1",
  restoreTime: 12,
  restoreDuration: 300,
  folderGroupId: "group-1",
  folderGroupName: "Group",
};

export const TRACK2: Track = {
  id: "t2",
  title: "Song Two",
  artist: "Artist B",
  streamUrl: "/drive-stream/t2",
};

export async function clearAll(): Promise<void> {
  await db.favorites.clear();
  await db.playlists.clear();
  await db.recentTracks.clear();
  await db.playCounts.clear();
  await db.folderVisits.clear();
  await db.pins.clear();
}
