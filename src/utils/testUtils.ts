import "fake-indexeddb/auto";
import { db } from "../db/db";
import type { Track } from "../types";
import { metadataRowPrefix } from "./metadata/cacheKeys";
import { getCurrentUserEmail } from "./storageKeys";

export const TRACK: Track = {
  id: "t1",
  title: "Song One",
  artist: "Artist A",
  streamUrl: "x",
};

export const TRACK2: Track = {
  id: "t2",
  title: "Song Two",
  artist: "Artist B",
  streamUrl: "y",
};

export function setUser(email: string | null) {
  if (email) localStorage.setItem("drplay_current_user_email", email);
  else localStorage.removeItem("drplay_current_user_email");
}

export function metaPrefix(): string {
  return metadataRowPrefix(getCurrentUserEmail());
}

export function metaKey(id: string): string {
  return `${metaPrefix()}${id}`;
}

export async function clearAll() {
  await db.recentTracks.clear();
  await db.playCounts.clear();
  await db.folderVisits.clear();
  await db.metadataCache.clear();
}
