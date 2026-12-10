import { MOVE_PICKER_OPEN_ATTR } from "../../FolderSelection/FolderSelectionScreen";

/**
 * State flags for the overlays a listing can be stacked under.
 *
 * `isNowPlayingOpen` and the bulk screens are props/state of `MainContent`; the
 * move picker and portalled menus are DOM-only (their state lives in per-row
 * `MoreMenu`), so the predicate reads those two directly.
 */
export interface BlockingOverlayFlags {
  showNewFolderModal: boolean;
  showBulkMoveScreen: boolean;
  showBulkDeleteConfirm: boolean;
  isNowPlayingOpen: boolean;
}

/**
 * True when a dialog/screen is stacked above the listing and owns the keyboard
 * (APG modal pattern — the background is inert).
 *
 * One predicate for every path that can act on the list, so they can never
 * disagree: the keyboard hook (Escape must not exit selection behind a modal,
 * Ctrl+F must not pull focus to the background search input, Backspace must not
 * navigate behind the overlay) and the registry-driven library commands
 * (Ctrl+Shift+N must not stack a second modal; Ctrl+Arrow must not page a list
 * the user cannot see).
 */
export function hasBlockingOverlay(flags: BlockingOverlayFlags): boolean {
  return (
    flags.showNewFolderModal ||
    flags.showBulkMoveScreen ||
    flags.showBulkDeleteConfirm ||
    flags.isNowPlayingOpen ||
    document.body.hasAttribute(MOVE_PICKER_OPEN_ATTR) ||
    document.querySelector('[role="menu"]') !== null
  );
}
