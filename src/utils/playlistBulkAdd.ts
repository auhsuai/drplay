import type { Track } from "../types";

/**
 * Adds tracks to one playlist sequentially. Loads the Dexie/i18n-backed
 * playlists module lazily so listing views can import this helper without
 * pulling i18n into their module graph.
 */
export async function addTracksToPlaylist(
  playlistId: string,
  tracks: readonly Track[],
): Promise<void> {
  const { addTrackToPlaylist } = await import("./playlists");
  for (const track of tracks) {
    await addTrackToPlaylist(playlistId, track);
  }
}
