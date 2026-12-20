import type { Track } from "../types";
import type { RootSource } from "./rootFolders";

/**
 * Stable identity for persistence/dedupe/removal across sources.
 * Legacy tracks without `source` and Google tracks share the raw id (so old
 * data keeps matching); shared and Telegram tracks get a source prefix so a
 * colliding raw Drive id can never overwrite or remove them.
 */
export function trackIdentityKey(track: Pick<Track, "id" | "source">): string {
  if (track.source === "telegram") return `telegram:${track.id}`;
  if (track.source === "shared") return `shared:${track.id}`;
  return track.id;
}

export function trackSource(track: Pick<Track, "source">): RootSource {
  return track.source ?? "google";
}

export function isTelegramSource(track: Pick<Track, "source">): boolean {
  return track.source === "telegram";
}
