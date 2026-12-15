import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { Track } from "../../types";
import { removeTracksFromQueue } from "../../store/queueOps";
import { usePlayerStore } from "../../store/playerStore";
import { sameTrack, trackKey } from "../../hooks/player/utils";
import { applySelectionClick } from "../../utils/selectionRange";
import type { SelectionClickModifiers } from "../../utils/selectionRange";
import type { QueueViewItem } from "./queueView";

export interface QueueSelection {
  selectionMode: boolean;
  selected: Set<string>;
  allSelected: boolean;
  toggleSelected: (key: string) => void;
  handleSelectionClick: (
    key: string,
    modifiers: SelectionClickModifiers,
  ) => boolean;
  toggleSelectionMode: () => void;
  exitSelection: () => void;
  toggleSelectAll: () => void;
  /** Idempotent Ctrl/Cmd+A select-all for the current view. */
  selectAll: () => void;
  removeSelected: () => void;
}

/**
 * Multi-select state for the queue panel. Selected ids are queueItemId-based
 * (falling back to the Drive id) so one exact queue entry is addressed even
 * when the same file appears twice. The playing track is never selectable.
 *
 * Select-all is WYSIWYG: it covers exactly the rows the panel currently
 * renders (`viewItems`, after search filtering and folder collapse), so a
 * bulk remove can never take out a queue entry the user could not see
 * checked. Selection itself still persists across view changes — toggling
 * only adds/removes the visible keys, hidden selections are left alone.
 */
export function useQueueSelection(
  playbackQueue: Track[],
  currentTrack: Track | null,
  viewItems: QueueViewItem[],
): QueueSelection {
  const [selectionMode, setSelectionMode] = useState(false);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  // Last plain / Ctrl clicked queue key: the fixed end of every Shift range.
  // Lives next to `selected` so both reset together.
  const [selectionAnchorId, setSelectionAnchorId] = useState<string | null>(
    null,
  );

  // Selection prune: when the queue OR the playing track changes under the
  // panel, drop selected ids that no longer exist and drop the entry that
  // just became current (auto-advance while selection mode is open: its
  // checkbox is hidden, so it must not linger in the count as a dead key).
  // Leave selection mode once no selectable (non-current) row remains —
  // adjusted during render so no setState runs inside an effect.
  const [lastQueue, setLastQueue] = useState(playbackQueue);
  const [lastCurrent, setLastCurrent] = useState(currentTrack);
  if (lastQueue !== playbackQueue || lastCurrent !== currentTrack) {
    setLastQueue(playbackQueue);
    setLastCurrent(currentTrack);
    const validIds = new Set(playbackQueue.map(trackKey));
    // The anchor is a queue key too: a removed entry can never start a range
    // (the range helper would degrade anyway; this keeps the state honest).
    if (selectionAnchorId !== null && !validIds.has(selectionAnchorId)) {
      setSelectionAnchorId(null);
    }
    if (selectionMode) {
      const currentIds =
        currentTrack === null
          ? new Set<string>()
          : new Set(
              playbackQueue
                .filter((track) => sameTrack(track, currentTrack))
                .map(trackKey),
            );
      const nextSelected = new Set(
        [...selected].filter((id) => validIds.has(id) && !currentIds.has(id)),
      );
      const hasSelectableRow = playbackQueue.some(
        (track) => currentTrack === null || !sameTrack(track, currentTrack),
      );
      if (!hasSelectableRow) {
        setSelectionMode(false);
        setSelected(new Set());
        setSelectionAnchorId(null);
      } else if (nextSelected.size !== selected.size) {
        setSelected(nextSelected);
      }
    }
  }

  // Select-all scope = the track rows the panel currently renders (folder
  // rows hide their members, the search filter hides non-matches).
  const selectableItems = useMemo(() => {
    const tracks: Track[] = [];
    for (const item of viewItems) {
      if (item.kind !== "track") continue;
      if (currentTrack !== null && sameTrack(item.track, currentTrack)) {
        continue;
      }
      tracks.push(item.track);
    }
    return tracks;
  }, [viewItems, currentTrack]);

  // Display order for every Shift range: the visible selectable rows. The
  // playing row is not selectable, so it is absent here and a range that
  // spans it simply cannot include it.
  const orderedKeys = useMemo(
    () => selectableItems.map(trackKey),
    [selectableItems],
  );

  const allSelected =
    selectableItems.length > 0 &&
    selectableItems.every((track) => selected.has(trackKey(track)));

  // Latest-value mirror for the click handler (stable identity, current
  // state). Layout effect so a click can never observe the previous commit —
  // see vercel-react-best-practices → advanced-event-handler-refs.
  const selectionSnapshotRef = useRef({
    selected,
    anchorId: selectionAnchorId,
    isSelectionMode: selectionMode,
    orderedKeys,
  });
  useLayoutEffect(() => {
    selectionSnapshotRef.current = {
      selected,
      anchorId: selectionAnchorId,
      isSelectionMode: selectionMode,
      orderedKeys,
    };
  });

  const handleSelectionClick = useCallback(
    (key: string, modifiers: SelectionClickModifiers): boolean => {
      const snapshot = selectionSnapshotRef.current;
      const hasModifier =
        modifiers.ctrlKey === true ||
        modifiers.metaKey === true ||
        modifiers.shiftKey === true;
      // A plain click outside selection mode is the play/select gesture.
      if (!snapshot.isSelectionMode && !hasModifier) return false;

      const result = applySelectionClick({
        orderedIds: snapshot.orderedKeys,
        selected: snapshot.selected,
        anchorId: snapshot.isSelectionMode ? snapshot.anchorId : null,
        clickedId: key,
        modifiers,
      });
      if (result.action === "noop") return false;

      setSelected(result.selected);
      setSelectionAnchorId(result.anchorId);
      setSelectionMode(true);
      return true;
    },
    [],
  );

  // Checkbox / keyboard entry: flips one row and anchors on it, so the very
  // next Shift+click extends from there.
  const toggleSelected = useCallback((key: string) => {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
    setSelectionAnchorId(key);
  }, []);

  const exitSelection = () => {
    setSelectionMode(false);
    setSelected(new Set());
    setSelectionAnchorId(null);
  };

  const toggleSelectionMode = () => {
    if (selectionMode) exitSelection();
    else setSelectionMode(true);
  };

  const toggleSelectAll = () => {
    const snapshot = selectionSnapshotRef.current;
    if (allSelected) {
      setSelected((prev) => {
        const next = new Set(prev);
        for (const key of orderedKeys) next.delete(key);
        return next;
      });
      setSelectionAnchorId(null);
      return;
    }
    setSelected((prev) => {
      const next = new Set(prev);
      for (const key of orderedKeys) next.add(key);
      return next;
    });
    setSelectionAnchorId(snapshot.orderedKeys[0] ?? null);
  };

  // Ctrl/Cmd+A: idempotent select-all of the current view. Unlike the
  // toolbar toggle it never clears an already-complete selection, keeps
  // hidden selections outside the current scope (same WYSIWYG boundary as
  // toggleSelectAll), enters selection mode when there is something to
  // select, and anchors the first display row for the next Shift range.
  // Empty scope is a no-op: no selection mode, no anchor change.
  const selectAll = useCallback(() => {
    const snapshot = selectionSnapshotRef.current;
    const keys = snapshot.orderedKeys;
    if (keys.length === 0) return;
    setSelected((prev) => {
      let missing = false;
      for (const key of keys) {
        if (!prev.has(key)) {
          missing = true;
          break;
        }
      }
      if (!missing) return prev;
      const next = new Set(prev);
      for (const key of keys) next.add(key);
      return next;
    });
    setSelectionMode(true);
    setSelectionAnchorId(keys[0] ?? null);
  }, []);

  const removeSelected = () => {
    if (selected.size === 0) return;
    removeTracksFromQueue([...selected]);
    setSelected(new Set());
    setSelectionAnchorId(null);
    // Read fresh state: a removed id may have been the last selectable row,
    // in which case selection mode has nothing left to operate on.
    const fresh = usePlayerStore.getState();
    const hasSelectableRow = fresh.playbackQueue.some(
      (track) =>
        fresh.currentTrack === null || !sameTrack(track, fresh.currentTrack),
    );
    if (!hasSelectableRow) setSelectionMode(false);
  };

  return {
    selectionMode,
    selected,
    allSelected,
    toggleSelected,
    handleSelectionClick,
    toggleSelectionMode,
    exitSelection,
    toggleSelectAll,
    selectAll,
    removeSelected,
  };
}
