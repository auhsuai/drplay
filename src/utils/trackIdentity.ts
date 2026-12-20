import type { Track } from "../types";
import type { RootSource } from "./rootFolders";

/**
 * Stable identity for persistence/dedupe/removal across sources.
 * Drive files (google, shared, legacy without source) share the raw Drive file
 * id; Telegram tracks get a source prefix so a colliding raw id (peer:message
 * vs Drive file id) can never overwrite or remove them.
 */
export function trackIdentityKey(track: Pick<Track, "id" | "source">): string {
  if (track.source === "telegram") return `telegram:${track.id}`;
  return track.id;
}

export function trackSource(track: Pick<Track, "source">): RootSource {
  return track.source ?? "google";
}

export function isTelegramSource(track: Pick<Track, "source">): boolean {
  return track.source === "telegram";
}
