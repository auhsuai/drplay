import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { Track } from "../../types";
import {
  removeTrackFromPlaylist,
  removeTracksFromPlaylist,
} from "../../utils/playlists";
import { captureError } from "../../utils/errorLog";
import { showErrorToast } from "../../utils/simpleToast";
import { applySelectionClick } from "../../utils/selectionRange";
import type { SelectionClickModifiers } from "../../utils/selectionRange";
import { trackIdentityKey } from "../../utils/trackIdentity";
import { PLAYLIST_VIEW_MODULE } from "./usePlaylistData";

interface UsePlaylistSelectionOptions {
  playlistId: string;
  tracks: Track[];
  // Clears arrange mode; injected so this hook never has to know about the
  // arrange hook (and the hook order stays linear).
  resetArrange: () => void;
}

interface UsePlaylistSelectionResult {
  selectionMode: boolean;
  selected: Set<string>;
  allSelected: boolean;
  enterSelection: (trackId?: string) => void;
  exitSelection: () => void;
  toggleSelected: (trackId: string) => void;
  toggleSelectAll: () => void;
  /** Idempotent Ctrl/Cmd+A select-all for the current playlist list. */
  selectAll: () => void;
  /** One entry point for a click that carries Ctrl/Shift (Explorer gestures). */
  handleSelectionClick: (
    trackId: string,
    modifiers: SelectionClickModifiers,
  ) => boolean;
  handleBulkRemove: () => Promise<void>;
  removeTrackById: (trackId: string) => Promise<void>;
}

export function usePlaylistSelection({
  playlistId,
  tracks,
  resetArrange,
}: UsePlaylistSelectionOptions): UsePlaylistSelectionResult {
  const { t } = useTranslation();
  const [selectionMode, setSelectionMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // The id the last plain / Ctrl click (or any other path that selects a row)
  // landed on. It is the FIXED end of every Shift range and it lives next to
  // `selected` so a reset can never leave one behind.
  const [selectionAnchorId, setSelectionAnchorId] = useState<string | null>(
    null,
  );

  // Display order for every Shift range: the rows as the list renders them
  // (the playlist order). Ranges span the whole list, not only the visible
  // window, so a range keeps working with the virtualized rows.
  const orderedIds = useMemo(
    () => tracks.map((track) => trackIdentityKey(track)),
    [tracks],
  );
  const orderedKey = orderedIds.join("\u0000");
  // A live display-filter change can hide an already selected row; prune the
  // selection during render so hidden items are never counted or removed.
  const [lastOrderedKey, setLastOrderedKey] = useState(orderedKey);
  if (lastOrderedKey !== orderedKey) {
    setLastOrderedKey(orderedKey);
    const visible = new Set(orderedIds);
    setSelected((prev) => {
      if (prev.size === 0) return prev;
      let changed = false;
      for (const id of prev) {
        if (!visible.has(id)) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = new Set<string>();
      for (const id of prev) {
        if (visible.has(id)) next.add(id);
      }
      return next;
    });
    setSelectionAnchorId((prev) =>
      prev !== null && !visible.has(prev) ? null : prev,
    );
  }

  // Latest-value mirror for the click handler. The handler stays identity
  // stable (callback props of the memo-friendly list) and still reads the
  // CURRENT selection: see vercel-react-best-practices →
  // advanced-event-handler-refs.
  //
  // LAYOUT effect, not a passive one: a passive effect runs after paint, so a
  // row could be clickable while this snapshot still described the previous
  // commit (that stale window made a first Ctrl+click resolve against an empty
  // list and fall back to "play" in My Drive).
  const selectionSnapshotRef = useRef({
    selected,
    anchorId: selectionAnchorId,
    isSelectionMode: selectionMode,
    orderedIds,
  });
  useLayoutEffect(() => {
    selectionSnapshotRef.current = {
      selected,
      anchorId: selectionAnchorId,
      isSelectionMode: selectionMode,
      orderedIds,
    };
  });

  const handleSelectionClick = useCallback(
    (trackId: string, modifiers: SelectionClickModifiers): boolean => {
      const snapshot = selectionSnapshotRef.current;
      const hasModifier =
        modifiers.ctrlKey === true ||
        modifiers.metaKey === true ||
        modifiers.shiftKey === true;
      // A plain click outside selection mode is the play gesture.
      if (!snapshot.isSelectionMode && !hasModifier) return false;

      // Outside selection mode a stale anchor must not turn the first
      // Shift+click into a range: pass null so it degrades to one row.
      const result = applySelectionClick({
        orderedIds: snapshot.orderedIds,
        selected: snapshot.selected,
        anchorId: snapshot.isSelectionMode ? snapshot.anchorId : null,
        clickedId: trackId,
        modifiers,
      });
      // Not part of the displayed list (row removed between render and click):
      // let the caller fall back to its normal behaviour.
      if (result.action === "noop") return false;

      setSelected(result.selected);
      setSelectionAnchorId(result.anchorId);
      // Ctrl/Shift entering the mode is an explicit multi-select gesture; a
      // plain click inside it keeps it on (an empty selection does not exit —
      // Escape / the toolbar X own that).
      setSelectionMode(true);
      return true;
    },
    [],
  );

  // The playlist utils never reject (they log + toast internally), but keep
  // the second line of defense so a programming error can never surface as an
  // unhandled rejection from a click handler. Returns null on failure.
  const runRemoval = async <T>(
    removal: () => Promise<T>,
    failureLog: string,
  ): Promise<T | null> => {
    try {
      return await removal();
    } catch (err) {
      void captureError({
        level: "error",
        source: PLAYLIST_VIEW_MODULE,
        message: `${failureLog}: ${err instanceof Error ? err.message : String(err)}`,
      });
      showErrorToast(t("playlist.remove_error"));
      return null;
    }
  };

  const removeTrackById = async (trackId: string): Promise<void> => {
    await runRemoval(
      () => removeTrackFromPlaylist(playlistId, trackId),
      "remove-track-failed",
    );
  };

  // Row menu passes the clicked track (enter with that row selected); the
  // header Select button enters with an empty selection (0 selected state).
  // Entering WITH a row also anchors on it: a Shift+click straight after the
  // menu path must extend from that row, not degrade to a single selection.
  const enterSelection = (trackId?: string) => {
    setSelectionMode(true);
    setSelected(trackId === undefined ? new Set() : new Set([trackId]));
    setSelectionAnchorId(trackId ?? null);
  };

  const exitSelection = () => {
    setSelectionMode(false);
    resetArrange();
    setSelected(new Set());
    setSelectionAnchorId(null);
  };

  // Checkbox / keyboard toggle (Ctrl-like): flips one row and moves the anchor
  // to it, exactly like a Ctrl+click would.
  const toggleSelected = useCallback((trackId: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(trackId)) next.delete(trackId);
      else next.add(trackId);
      return next;
    });
    setSelectionAnchorId(trackId);
  }, []);

  const allSelected =
    tracks.length > 0 &&
    tracks.every((track) => selected.has(trackIdentityKey(track)));

  const toggleSelectAll = () => {
    const snapshot = selectionSnapshotRef.current;
    if (allSelected) {
      setSelected(new Set());
      setSelectionAnchorId(null);
      return;
    }
    setSelected((prev) => {
      const next = new Set(prev);
      for (const track of tracks) next.add(trackIdentityKey(track));
      return next;
    });
    // Select-all anchors the first displayed row so a following Shift+click
    // extends from the top of the list.
    setSelectionAnchorId(snapshot.orderedIds[0] ?? null);
  };

  // Ctrl/Cmd+A: idempotent select-all of the whole playlist order (the list
  // is virtualized, so the ids come from the data, never the rendered row DOM).
  // Unlike the toolbar toggle it never clears an already-complete selection,
  // keeps the same Set reference when every id is already selected, enters
  // selection mode when there is something to select, and anchors the first
  // displayed row for the next Shift range. Empty playlist is a no-op: no
  // selection mode, no anchor change.
  const selectAll = useCallback(() => {
    const snapshot = selectionSnapshotRef.current;
    const ids = snapshot.orderedIds;
    if (ids.length === 0) return;
    setSelected((prev) => {
      let missing = false;
      for (const id of ids) {
        if (!prev.has(id)) {
          missing = true;
          break;
        }
      }
      if (!missing) return prev;
      const next = new Set(prev);
      for (const id of ids) next.add(id);
      return next;
    });
    setSelectionMode(true);
    setSelectionAnchorId(ids[0] ?? null);
  }, []);

  const handleBulkRemove = async () => {
    if (selected.size === 0) return;
    const ids = [...selected];
    // Snapshot before the await: the playlist may reload while the write is
    // in flight, and the exit decision belongs to the click's own list.
    const removedAll = tracks.every((track) =>
      selected.has(trackIdentityKey(track)),
    );
    const ok = await runRemoval(
      () => removeTracksFromPlaylist(playlistId, ids),
      "remove-tracks-failed",
    );
    // Failure keeps the selection (and selection mode) so the user can retry;
    // the data layer already surfaced the error toast.
    if (ok !== true) return;
    if (removedAll) exitSelection();
    else {
      setSelected(new Set());
      setSelectionAnchorId(null);
    }
  };

  return {
    selectionMode,
    selected,
    allSelected,
    enterSelection,
    exitSelection,
    toggleSelected,
    toggleSelectAll,
    selectAll,
    handleSelectionClick,
    handleBulkRemove,
    removeTrackById,
  };
}
