import { useEffect, useRef, useState } from "react";
import type { Dispatch, RefObject, SetStateAction } from "react";
import type { DriveItem } from "../../../types";
import type { VirtualizedSongListHandle } from "../components/VirtualizedSongList";
import { ITEMS_PER_PAGE } from "../../../hooks/useDriveExplorer";
import { FLASH_DURATION_MS } from "./useHighlightFlash";

// How long the locate waits for its target row to appear in filteredItems.
// Long enough for a slow first web listing fetch; slice 4.4 will surface a
// toast when this expires — the hook already exposes onLocateTimeout.
export const LOCATE_ROW_WAIT_TIMEOUT_MS = 30_000;
// Short stability beat: background refresh re-emits filteredItems (possibly
// re-ordered) while a locate waits. Scroll + flash only fire after the list
// has been still this long, and every re-emit restarts the beat.
export const LOCATE_LIST_SETTLE_MS = 150;
// Highlight state lifetime, counted from the moment the row actually lands
// (not from navigation).
export const HIGHLIGHT_DURATION_MS = 5000;

type TimerHandle = ReturnType<typeof setTimeout>;

function clearTimer(ref: { current: TimerHandle | null }): void {
  if (ref.current !== null) {
    clearTimeout(ref.current);
    ref.current = null;
  }
}

export interface LocateFlashTarget {
  id: string;
  ts: number;
}

export function useHighlightScroll({
  mainRef,
  virtualizedListRef,
  currentFolderId,
  highlightedFileId,
  filteredItems,
  currentPage,
  setCurrentPage,
  setSelectedIds,
  clearHighlightedFile,
  onLocateTimeout,
  locateRestore,
}: {
  mainRef: RefObject<HTMLElement | null>;
  virtualizedListRef: RefObject<VirtualizedSongListHandle | null>;
  currentFolderId: string;
  highlightedFileId?:
    { id: string; ts: number; folderId: string } | null | undefined;
  filteredItems: DriveItem[];
  currentPage: number;
  setCurrentPage: Dispatch<SetStateAction<number>>;
  setSelectedIds?: Dispatch<SetStateAction<Set<string>>> | undefined;
  clearHighlightedFile?: (() => void) | undefined;
  onLocateTimeout?: ((target: LocateFlashTarget) => void) | undefined;
  /** A locate-return restore owns the viewport for this folder change. */
  locateRestore?: { folderId: string; restoreId: number } | null | undefined;
}): LocateFlashTarget | null {
  // Consume-once latch for locate scrolling: the ts of the last locate we
  // actually landed on. Data churn (search refreshes, Dexie writes) keeps
  // re-creating filteredItems while the SAME highlight is active — the effect
  // re-runs on every new identity but must not re-yank the viewport:
  // one locate = one scroll.
  const landedTsRef = useRef<number | null>(null);
  const timedOutTsRef = useRef<number | null>(null);
  const trackedTsRef = useRef<number | null>(null);
  const waitTimeoutRef = useRef<TimerHandle | null>(null);
  const flashTimeoutRef = useRef<TimerHandle | null>(null);
  const highlightTimeoutRef = useRef<TimerHandle | null>(null);
  const pendingPageKeyRef = useRef<string | null>(null);
  const [flashTarget, setFlashTarget] = useState<LocateFlashTarget | null>(
    null,
  );

  // Scroll to top on folder change — unless a LIVE locate highlight belongs
  // to the destination folder itself (the highlight effect will land on the
  // row anyway). The highlight carries the folderId it was produced for, so a
  // highlight from another folder no longer suppresses this scroll when the
  // user navigates manually within the window (audit B3: the old check was
  // folder-blind and skipped scroll-to-top unfairly).
  const prevFolderRef = useRef(currentFolderId);
  const restoredFolderRef = useRef<number | null>(null);
  useEffect(() => {
    if (mainRef.current) {
      const isFolderChange = currentFolderId !== prevFolderRef.current;
      if (isFolderChange) {
        // Re-entering a folder inside the highlight window restarts the
        // locate for it: drop the consume-once latch so a still-live
        // highlight whose row lives in the destination scrolls again instead
        // of leaving the viewport stuck at the previous folder's offset.
        landedTsRef.current = null;
      }
      const isLiveHighlightForDestination =
        highlightedFileId != null &&
        highlightedFileId.folderId === currentFolderId;
      const isLocateRestoreFolder =
        locateRestore != null &&
        locateRestore.folderId === currentFolderId &&
        restoredFolderRef.current !== locateRestore.restoreId;
      if (isLocateRestoreFolder) {
        restoredFolderRef.current = locateRestore.restoreId;
      }
      if (
        isFolderChange &&
        !isLiveHighlightForDestination &&
        !isLocateRestoreFolder
      ) {
        mainRef.current.scrollTo({ top: 0, behavior: "smooth" });
      }
      prevFolderRef.current = currentFolderId;
    }
  }, [currentFolderId, highlightedFileId, mainRef, locateRestore]);

  // Locate lifecycle per highlight ts:
  //   1. arm the 30s row-wait timeout as soon as the locate is observed;
  //   2. wait until the row exists in filteredItems AND the list has been
  //      stable for LOCATE_LIST_SETTLE_MS (churn restarts the settle timer);
  //   3. if the row lives on another page, switch page only — the committed
  //      page rerun lands it with one smooth scrollToIndex (no hard jump);
  //   4. once landed: smooth scroll + focus/active row + selection outside
  //      selection mode + 1s flash + 5s highlight clear.
  useEffect(() => {
    if (!highlightedFileId) {
      clearTimer(waitTimeoutRef);
      trackedTsRef.current = null;
      return;
    }
    const ts = highlightedFileId.ts;
    if (trackedTsRef.current !== ts) {
      trackedTsRef.current = ts;
      clearTimer(waitTimeoutRef);
      clearTimer(flashTimeoutRef);
      clearTimer(highlightTimeoutRef);
      pendingPageKeyRef.current = null;
      timedOutTsRef.current = null;
      setFlashTarget(null);
      const target: LocateFlashTarget = { id: highlightedFileId.id, ts };
      waitTimeoutRef.current = setTimeout(() => {
        waitTimeoutRef.current = null;
        if (landedTsRef.current === ts || timedOutTsRef.current === ts) return;
        timedOutTsRef.current = ts;
        clearHighlightedFile?.();
        onLocateTimeout?.(target);
      }, LOCATE_ROW_WAIT_TIMEOUT_MS);
    }
    if (landedTsRef.current === ts || timedOutTsRef.current === ts) {
      return;
    }
    if (highlightedFileId.folderId !== currentFolderId) return;
    const index = filteredItems.findIndex(
      (item) => item.id === highlightedFileId.id,
    );
    if (index === -1) return;

    const targetPage = Math.floor(index / ITEMS_PER_PAGE) + 1;
    const pageKey = `${String(ts)}:${String(targetPage)}`;
    const settleTimer = setTimeout(() => {
      if (landedTsRef.current === ts || timedOutTsRef.current === ts) return;
      if (targetPage !== currentPage) {
        if (pendingPageKeyRef.current === pageKey) return;
        pendingPageKeyRef.current = pageKey;
        setCurrentPage(targetPage);
        return;
      }
      const list = virtualizedListRef.current;
      if (!list) return;
      const rowIndex = index % ITEMS_PER_PAGE;
      landedTsRef.current = ts;
      pendingPageKeyRef.current = null;
      clearTimer(waitTimeoutRef);
      list.scrollToIndex(rowIndex, { align: "center", behavior: "smooth" });
      list.focusRow(rowIndex);
      setSelectedIds?.(new Set([highlightedFileId.id]));
      setFlashTarget({ id: highlightedFileId.id, ts });
      clearTimer(flashTimeoutRef);
      flashTimeoutRef.current = setTimeout(() => {
        flashTimeoutRef.current = null;
        setFlashTarget(null);
      }, FLASH_DURATION_MS);
      clearTimer(highlightTimeoutRef);
      highlightTimeoutRef.current = setTimeout(() => {
        highlightTimeoutRef.current = null;
        clearHighlightedFile?.();
      }, HIGHLIGHT_DURATION_MS);
    }, LOCATE_LIST_SETTLE_MS);
    return () => {
      clearTimeout(settleTimer);
    };
    // Enumerated explorer members only (the explorer object is fresh each
    // render): everything read above is listed here.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    highlightedFileId,
    currentFolderId,
    currentPage,
    filteredItems,
    setCurrentPage,
    setSelectedIds,
    clearHighlightedFile,
    onLocateTimeout,
  ]);

  useEffect(() => {
    return () => {
      clearTimer(waitTimeoutRef);
      clearTimer(flashTimeoutRef);
      clearTimer(highlightTimeoutRef);
    };
  }, []);

  return flashTarget;
}
