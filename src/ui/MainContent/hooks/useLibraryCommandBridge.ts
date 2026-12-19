import { useEffect, useRef } from "react";
import type { RefObject } from "react";
import {
  subscribeLibraryCommands,
  type LibraryCommand,
} from "../../../utils/libraryCommands";
import type { VirtualizedSongListHandle } from "../components/VirtualizedSongList";
import {
  hasBlockingOverlay,
  type BlockingOverlayFlags,
} from "./keyboardOverlayGuard";

/** The slice of the explorer this bridge reads (structural, so the hook's
 * return value can be passed as-is without importing its type). */
interface LibraryListing {
  isSelectionMode: boolean;
  currentPage: number;
  totalPages: number;
  setCurrentPage: (page: number) => void;
}

interface UseLibraryCommandBridgeParams extends BlockingOverlayFlags {
  explorer: LibraryListing;
  token: string | null;
  isVirtualRoot: boolean;
  /** DEV-only pagination override; the UI pages through the same value. */
  debugTotalPages: number | null;
  listRef: RefObject<VirtualizedSongListHandle | null>;
  /** Shared-root capability gate: canAddChildren must be true to create. */
  canCreateFolder: boolean;
  onNewFolder: () => void;
}

interface BridgeState extends UseLibraryCommandBridgeParams {
  /** Debug override applied — the page count the pagination controls show. */
  totalPages: number;
}

/**
 * The ONE snapshot shape the subscription reads: every param plus the resolved
 * page count (DEV override applied). Used for the ref's initial value AND for
 * every update, so the two can never drift.
 */
function snapshot(params: UseLibraryCommandBridgeParams): BridgeState {
  return {
    ...params,
    totalPages: params.debugTotalPages ?? params.explorer.totalPages,
  };
}

function applyLibraryCommand(command: LibraryCommand, state: BridgeState) {
  // Overlay guard FIRST, exactly like the keyboard hook: a chord must not act on
  // a list the user cannot see (a stacked modal, Now Playing, an open menu).
  if (hasBlockingOverlay(state)) return;

  if (command === "newFolder") {
    // Same predicate as the toolbar button (TopNavigationBar: `token &&
    // showNewFolderButton`, and that whole cluster hides in selection mode): no
    // account, the virtual root (no real parent to create in) or selection mode
    // means the button does not exist, so the chord must not act either.
    const canCreateFolder =
      state.token !== null &&
      !state.isVirtualRoot &&
      !state.explorer.isSelectionMode &&
      state.canCreateFolder;
    if (!canCreateFolder) return;
    state.onNewFolder();
    return;
  }

  // Pagination mirrors the buttons: no wrap-around (they are disabled at the
  // edges), same page setter, same scroll-to-top.
  if (state.totalPages <= 1) return;
  const next =
    command === "pageNext"
      ? state.explorer.currentPage + 1
      : state.explorer.currentPage - 1;
  if (next < 1 || next > state.totalPages) return;
  state.explorer.setCurrentPage(next);
  state.listRef.current?.scrollToIndex(0, { align: "start" });
}

/**
 * Subscribe the mounted listing to the library chords the command registry
 * publishes (`LIBRARY_NEW_FOLDER`, `LIBRARY_PAGE_PREV/NEXT`).
 *
 * WHY the guard lives here and not in `run`: the registry runs at the App seam
 * and knows nothing about this list — its page count, whether selection mode is
 * on, or which modal is stacked above it. `run` therefore only publishes; this
 * surface accepts, applies the same predicates its buttons use, and stays a
 * no-op when it cannot act. The registry has already dropped editable focus and
 * auto-repeat before anything reaches this point.
 *
 * Latest-ref pattern: the subscription attaches ONCE (a page change must not
 * tear down and re-add a window-adjacent listener) while each event reads the
 * state of the newest render.
 */
export function useLibraryCommandBridge(
  params: UseLibraryCommandBridgeParams,
): void {
  // ONE shape for the snapshot, built by ONE function: the ref's first value and
  // every later update go through `snapshot()`, so a new param can never be
  // wired into one of the two places and silently missing from the other.
  const latestRef = useRef<BridgeState>(snapshot(params));
  useEffect(() => {
    latestRef.current = snapshot(params);
  });

  useEffect(() => {
    return subscribeLibraryCommands((command) => {
      applyLibraryCommand(command, latestRef.current);
    });
  }, []);
}
