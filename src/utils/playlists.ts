import { db } from "../db/db";
import type { Track } from "../types";
import { showErrorToast } from "./simpleToast";
import { captureError } from "./errorLog";
import { getActiveAccountId } from "./activeAccount";
import { isSyncEnabled } from "./sync/syncSettings";
import { trackIdentityKey } from "./trackIdentity";
import i18n from "../i18n";

export interface Playlist {
  id: string;
  userEmail: string;
  name: string;
  createdAt: number;
  tracks: Track[];
  coverImage?: string | undefined;
  // Pinned playlists sort first in the sidebar (display-only flag). Absent on
  // rows written before the flag existed — absent means unpinned.
  pinned?: boolean | undefined;
  /**
   * Last local write (epoch ms) — the stamp the sync merge compares. Absent on
   * rows written before the sync feature; `utils/sync/syncRows` falls back to
   * `createdAt` for those.
   */
  updatedAt?: number | undefined;
}

const PLAYLIST_MODULE = "playlists";

// Derive a short, safe classification from an error's name/message ONLY.
// We never log the error object or its stack — those can leak file ids, user
// data, or (in theory) auth material into logs. Local persistence (IndexedDB)
// errors — semantic twin of classifyFavoriteError (favorites.ts), NOT Drive's
// classifyDriveError (HTTP).
function classifyPlaylistError(err: unknown): {
  name: string;
  message: string;
} {
  const name = err instanceof Error ? err.name : "unknown";
  const message =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "unknown-error";
  return { name, message };
}

// The Playlist interface claims tracks is always present, but rows written
// before the field existed lack it at runtime — this helper surfaces the true
// shape so the ?? normalizer below is checked (and lint-visible).
function getPlaylistTracks(p: Playlist): Track[] | undefined {
  return p.tracks;
}

/**
 * The next sync stamp: strictly LATER than the previous one.
 *
 * `Date.now()` alone can repeat inside one millisecond, and the merge is a
 * last-write-wins comparison — two writes sharing a stamp would make the winner
 * depend on map iteration order. Same rule (and the same reason) as
 * `recordPlay`'s monotonic `createdAt`.
 */
function nextUpdatedAt(previous: number | undefined): number {
  const now = Date.now();
  if (previous === undefined) return now;
  return now > previous ? now : previous + 1;
}

async function loadPlaylists(): Promise<Playlist[]> {
  const email = getActiveAccountId();
  const rows = await db.playlists.where("userEmail").equals(email).toArray();
  return (
    rows
      // Sync tombstones stay in the table so the deletion can travel, but they
      // are not playlists any more.
      .filter((row) => row.deleted !== true)
      .map((row) => ({
        id: row.id,
        userEmail: row.userEmail,
        name: row.name,
        createdAt: row.createdAt,
        tracks: getPlaylistTracks(row) ?? [],
        coverImage: row.coverImage,
        pinned: row.pinned,
        updatedAt: row.updatedAt,
      }))
  );
}

export async function getPlaylists(): Promise<Playlist[]> {
  try {
    return await loadPlaylists();
  } catch (e: unknown) {
    const { name, message } = classifyPlaylistError(e);
    await captureError({
      level: "error",
      source: PLAYLIST_MODULE,
      message: `get-failed: ${name}: ${message}`,
    });
    return [];
  }
}

export async function createPlaylist(name: string): Promise<Playlist | null> {
  try {
    const email = getActiveAccountId();
    const now = Date.now();
    const newPlaylist: Playlist = {
      id: crypto.randomUUID(),
      userEmail: email,
      name,
      createdAt: now,
      tracks: [],
      // Sync stamp (LWW clock): a brand-new playlist is its own last write.
      updatedAt: now,
    };
    await db.playlists.put(newPlaylist);
    window.dispatchEvent(new CustomEvent("playlists-updated"));
    return newPlaylist;
  } catch (e: unknown) {
    const { name, message } = classifyPlaylistError(e);
    await captureError({
      level: "error",
      source: PLAYLIST_MODULE,
      message: `create-failed: ${name}: ${message}`,
    });
    showErrorToast(i18n.t("sidebar.create_playlist_error"));
    return null;
  }
}

export async function deletePlaylist(id: string): Promise<void> {
  try {
    const existing = await db.playlists.get(id);
    // Only the active account's playlist may be deleted/tombstoned.
    if (existing === undefined || existing.userEmail !== getActiveAccountId()) {
      return;
    }
    // With sync ON the row becomes a TOMBSTONE (kept, hidden from every read) so
    // the deletion can be advertised and merged; with sync OFF (the default) it
    // is really deleted, exactly as before.
    if (isSyncEnabled()) {
      await db.playlists.put({
        ...existing,
        deleted: true,
        updatedAt: nextUpdatedAt(existing.updatedAt),
      });
      window.dispatchEvent(new CustomEvent("playlists-updated"));
      return;
    }
    await db.playlists.delete(id);
    window.dispatchEvent(new CustomEvent("playlists-updated"));
  } catch (e: unknown) {
    const { name, message } = classifyPlaylistError(e);
    await captureError({
      level: "error",
      source: PLAYLIST_MODULE,
      message: `delete-failed: ${name}: ${message}`,
    });
    showErrorToast(i18n.t("playlist.delete_error"));
  }
}

export async function updatePlaylist(
  id: string,
  updates: Partial<Playlist>,
): Promise<Playlist | null> {
  try {
    return await db.transaction("rw", db.playlists, async () => {
      const existing = await db.playlists.get(id);
      if (!existing || existing.userEmail !== getActiveAccountId()) return null;
      // A tombstone is a DELETED playlist: an update (e.g. a stale UI writing
      // back) must never resurrect it. The remote delete would otherwise be
      // undone by this machine on the next merge.
      if (existing.deleted === true) return null;
      const updated: Playlist = {
        ...existing,
        ...updates,
        id,
        userEmail: existing.userEmail,
        // Stamped AFTER the spread so a caller-supplied `updatedAt` cannot pin
        // the row to an older/newer time than this write.
        updatedAt: nextUpdatedAt(existing.updatedAt),
      };
      // Legacy rows written before `tracks` existed lack it at runtime (see
      // getPlaylistTracks) — normalize here so the put below heals the stored
      // row and the post-commit clone can never dereference undefined.
      updated.tracks = [...(getPlaylistTracks(updated) ?? [])];
      await db.playlists.put(updated);
      window.dispatchEvent(new CustomEvent("playlists-updated"));
      // Return a clone — objects touched inside a transaction zone must not
      // be used after commit (IndexedDB structured-clone restriction).
      return { ...updated, tracks: [...updated.tracks] };
    });
  } catch (e: unknown) {
    const { name, message } = classifyPlaylistError(e);
    await captureError({
      level: "error",
      source: PLAYLIST_MODULE,
      message: `update-failed: ${name}: ${message}`,
    });
    showErrorToast(i18n.t("playlist.update_error"));
    return null;
  }
}

export async function addTrackToPlaylist(
  playlistId: string,
  track: Track,
): Promise<boolean> {
  try {
    await db.transaction("rw", db.playlists, async () => {
      const playlist = await db.playlists.get(playlistId);
      if (
        playlist &&
        playlist.userEmail === getActiveAccountId() &&
        playlist.deleted !== true
      ) {
        const tracks = getPlaylistTracks(playlist) ?? [];
        const identity = trackIdentityKey(track);
        if (!tracks.some((t) => trackIdentityKey(t) === identity)) {
          tracks.push(track);
          // put replaces the whole row, so the legacy row is healed with
          // `tracks` on write.
          await db.playlists.put({
            ...playlist,
            tracks,
            updatedAt: nextUpdatedAt(playlist.updatedAt),
          });
          window.dispatchEvent(new CustomEvent("playlists-updated"));
        }
      }
    });
    return true;
  } catch (e: unknown) {
    const { name, message } = classifyPlaylistError(e);
    await captureError({
      level: "error",
      source: PLAYLIST_MODULE,
      message: `add-track-failed: ${name}: ${message}`,
    });
    showErrorToast(i18n.t("playlist.add_track_error"));
    return false;
  }
}

type TrackRemovalTarget = string | Pick<Track, "id" | "source">;

const LEGACY_SHARED_KEY_PREFIX = "shared:";

// Resolve removal targets source-aware: exact identity keys remove only that
// source; a legacy bare id that matches no exact identity falls back to raw
// id (so removing a Telegram-only row by its raw id still works, while a
// Drive raw id never removes a colliding Telegram row).
function removalKeys(
  tracks: readonly Track[],
  targets: readonly TrackRemovalTarget[],
): Set<string> {
  const identities = new Set(tracks.map((track) => trackIdentityKey(track)));
  const drop = new Set<string>();
  for (const target of targets) {
    const key = typeof target === "string" ? target : trackIdentityKey(target);
    if (identities.has(key)) {
      drop.add(key);
      continue;
    }
    if (key.startsWith(LEGACY_SHARED_KEY_PREFIX)) {
      const rawKey = key.slice(LEGACY_SHARED_KEY_PREFIX.length);
      if (identities.has(rawKey)) {
        drop.add(rawKey);
        continue;
      }
    }
    for (const track of tracks) {
      if (track.id === key) drop.add(trackIdentityKey(track));
    }
  }
  return drop;
}

export async function removeTrackFromPlaylist(
  playlistId: string,
  trackId: TrackRemovalTarget,
): Promise<void> {
  try {
    await db.transaction("rw", db.playlists, async () => {
      const playlist = await db.playlists.get(playlistId);
      if (
        playlist &&
        playlist.userEmail === getActiveAccountId() &&
        playlist.deleted !== true
      ) {
        const existingTracks = getPlaylistTracks(playlist) ?? [];
        const drop = removalKeys(existingTracks, [trackId]);
        const tracks = existingTracks.filter(
          (t) => !drop.has(trackIdentityKey(t)),
        );
        // put replaces the whole row, so the legacy row is healed with
        // `tracks` on write.
        await db.playlists.put({
          ...playlist,
          tracks,
          updatedAt: nextUpdatedAt(playlist.updatedAt),
        });
        window.dispatchEvent(new CustomEvent("playlists-updated"));
      }
    });
  } catch (e: unknown) {
    const { name, message } = classifyPlaylistError(e);
    await captureError({
      level: "error",
      source: PLAYLIST_MODULE,
      message: `remove-track-failed: ${name}: ${message}`,
    });
    showErrorToast(i18n.t("playlist.remove_track_error"));
  }
}

export async function removeTracksFromPlaylist(
  playlistId: string,
  trackIds: readonly TrackRemovalTarget[],
): Promise<boolean> {
  // Empty batch is a no-op: no transaction, no "playlists-updated" event.
  if (trackIds.length === 0) return true;
  try {
    await db.transaction("rw", db.playlists, async () => {
      const playlist = await db.playlists.get(playlistId);
      if (
        playlist &&
        playlist.userEmail === getActiveAccountId() &&
        playlist.deleted !== true
      ) {
        const existingTracks = getPlaylistTracks(playlist) ?? [];
        const drop = removalKeys(existingTracks, trackIds);
        const tracks = existingTracks.filter(
          (t) => !drop.has(trackIdentityKey(t)),
        );
        // put replaces the whole row, so the legacy row is healed with
        // `tracks` on write.
        await db.playlists.put({
          ...playlist,
          tracks,
          updatedAt: nextUpdatedAt(playlist.updatedAt),
        });
        // Single event for the whole batch: listeners reload the list once.
        window.dispatchEvent(new CustomEvent("playlists-updated"));
      }
    });
    return true;
  } catch (e: unknown) {
    const { name, message } = classifyPlaylistError(e);
    await captureError({
      level: "error",
      source: PLAYLIST_MODULE,
      message: `remove-tracks-failed: ${name}: ${message}`,
    });
    showErrorToast(i18n.t("playlist.remove_track_error"));
    // The caller needs to know the write failed to keep the selection for a
    // retry (the toast above is the user-facing surfacing).
    return false;
  }
}

export async function getPlaylistById(id: string): Promise<Playlist | null> {
  try {
    const row = await db.playlists.get(id);
    // A tombstone is a deleted playlist: read it as absent. Another account's
    // playlist is unreachable from the active account.
    if (
      !row ||
      row.deleted === true ||
      row.userEmail !== getActiveAccountId()
    ) {
      return null;
    }
    return {
      id: row.id,
      userEmail: row.userEmail,
      name: row.name,
      createdAt: row.createdAt,
      tracks: getPlaylistTracks(row) ?? [],
      coverImage: row.coverImage,
      pinned: row.pinned,
      updatedAt: row.updatedAt,
    };
  } catch (e: unknown) {
    const { name, message } = classifyPlaylistError(e);
    await captureError({
      level: "error",
      source: PLAYLIST_MODULE,
      message: `get-by-id-failed: ${name}: ${message}`,
    });
    return null;
  }
}
