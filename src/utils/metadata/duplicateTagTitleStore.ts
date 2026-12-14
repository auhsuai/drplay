import { usePlayerStore } from "../../store/playerStore";
import { metadataCache } from "./cache";
import { isDuplicateTagTitle } from "./duplicateTagTitle";

/**
 * Playback-side adapter for the "copied tag" heuristic: reads the queue
 * snapshot and the in-RAM metadata cache, then delegates the decision to the
 * pure `isDuplicateTagTitle` (single source of truth shared by every player
 * surface, so the bar and the now-playing view cannot disagree).
 *
 * Synchronous BY DESIGN: it only touches state already in memory
 * (`usePlayerStore.getState()` + `metadataCache`). No IDB read, no network, no
 * await — this runs on the playback path right after a metadata read resolves.
 *
 * Duplicate detection is a legitimate drop, never an error: callers must keep
 * the filename-derived title silently (no log).
 */
export function isDuplicateTagTitleForCurrentTrack(
  fileId: string,
  parentId: string | undefined,
  title: string,
): boolean {
  const { originalQueue, playbackQueue } = usePlayerStore.getState();
  // originalQueue is the user's real queue; playbackQueue is its shuffled
  // working copy and only matters when no original queue exists (session
  // restore / direct play).
  const siblings = originalQueue.length > 0 ? originalQueue : playbackQueue;
  return isDuplicateTagTitle({
    fileId,
    parentId,
    title,
    siblings,
    getEntry: (id) => metadataCache.get(id),
  });
}
