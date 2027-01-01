import type { Dispatch, RefObject, SetStateAction } from "react";
import { useEventListener } from "../../../hooks/useEventListener";
import type { SearchMode } from "../../../hooks/useDriveSearch";
import {
  isSelectAllShortcut,
  isTextEntryTarget,
} from "../../../utils/selectionShortcuts";
import { nextSearchMode } from "../searchMode";
import { peekLocateReturnContext } from "../../../utils/locateReturn";
import { hasBlockingOverlay } from "./keyboardOverlayGuard";

// The docked queue pane owns its own keyboard while focus is inside it, so
// My Drive must not steal Ctrl+A from a queue row.
const QUEUE_PANEL_SELECTOR = '[data-testid="queue-panel"]';

// Editable check shared by Escape/Backspace/Ctrl+D. `isContentEditable` is the
// browser-native signal; the attribute is the equivalent fallback for engines
// that do not implement the property (jsdom), so a rich-text target is never
// mistaken for the page background.
const isEditableTarget = (active: Element | null): boolean =>
  active instanceof HTMLElement &&
  (active.tagName === "INPUT" ||
    active.tagName === "TEXTAREA" ||
    active.isContentEditable ||
    active.getAttribute("contenteditable") === "true");

export function useMainContentKeyboard({
  searchInputRef,
  setSearchQuery,
  searchMode,
  setSearchMode,
  isSelectionMode,
  setSelectedIds,
  setIsSelectionMode,
  setSelectionAnchorId,
  onSelectAll,
  showNewFolderModal,
  showBulkMoveScreen,
  showBulkDeleteConfirm,
  isNowPlayingOpen,
  hasHistory,
  onBack,
  onSearchEnter,
  onRestoreLocateOrigin,
}: {
  searchInputRef: RefObject<HTMLInputElement | null>;
  setSearchQuery: Dispatch<SetStateAction<string>>;
  /** Omnibox Enter while the search input owns the keyboard (returns true when handled). */
  onSearchEnter?: (() => boolean) | undefined;
  /** First Esc/Backspace after a locate restores the pre-locate context. */
  onRestoreLocateOrigin?: (() => boolean) | undefined;
  searchMode: SearchMode;
  setSearchMode: (mode: SearchMode) => void;
  isSelectionMode: boolean;
  setSelectedIds: Dispatch<SetStateAction<Set<string>>>;
  setIsSelectionMode: Dispatch<SetStateAction<boolean>>;
  /**
   * Selection anchor owned by useDriveExplorer. Escape leaves selection mode,
   * so the anchor must go with the ids — otherwise a later Shift+click would
   * extend from an id the user already left behind. Optional so harnesses that
   * predate the anchor keep working.
   */
  setSelectionAnchorId?: Dispatch<SetStateAction<string | null>> | undefined;
  /**
   * Idempotent select-all owned by useDriveExplorer (whole current listing or
   * search hit set). Optional so harnesses/mocks that predate Ctrl+A keep
   * working; the chord is still consumed when it is absent.
   */
  onSelectAll?: (() => void) | undefined;
  showNewFolderModal: boolean;
  showBulkMoveScreen: boolean;
  showBulkDeleteConfirm: boolean;
  isNowPlayingOpen: boolean;
  hasHistory: boolean;
  onBack: () => void;
}): void {
  // Keyboard shortcuts
  const handleKeyDown = (e: KeyboardEvent) => {
    // Overlay guard: any dialog/screen stacked above this view owns the
    // keyboard (APG modal pattern — the background is inert). Escape must not
    // exit selection behind a modal, Ctrl+F must not pull focus to the
    // background search input, and Backspace must not navigate behind the
    // overlay. The predicate is shared with the library-command bridge so the
    // two paths can never disagree: modal flags, the NowPlaying overlay, the
    // folder-move picker (its state lives in per-row MoreMenu and is invisible
    // here, so it flags the body) and any portalled context menu.
    if (
      hasBlockingOverlay({
        showNewFolderModal,
        showBulkMoveScreen,
        showBulkDeleteConfirm,
        isNowPlayingOpen,
      })
    )
      return;
    // Slice 4.3: the first Esc/Backspace after a successful locate returns to
    // the saved context once. Stand down for editable focus, selection mode,
    // modifiers and open dialogs so the ordinary keyboard behavior runs.
    if (
      (e.key === "Escape" || e.key === "Backspace") &&
      onRestoreLocateOrigin !== undefined &&
      !e.repeat &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.shiftKey &&
      !isSelectionMode &&
      !isEditableTarget(document.activeElement) &&
      document.querySelector('[role="dialog"], [role="alertdialog"]') ===
        null &&
      peekLocateReturnContext() !== null
    ) {
      if (onRestoreLocateOrigin()) {
        e.preventDefault();
        return;
      }
    }
    if (
      e.key === "Enter" &&
      onSearchEnter !== undefined &&
      !e.defaultPrevented &&
      !e.isComposing &&
      !e.repeat &&
      (e.target === searchInputRef.current ||
        document.activeElement === searchInputRef.current)
    ) {
      if (onSearchEnter()) {
        e.preventDefault();
      }
      return;
    }
    // Ctrl/Cmd+A selects every item of the current My Drive result set (the
    // listing or the active search hits — useDriveExplorer owns the data, no
    // DOM/row lookup here). Text-entry targets (search input, foreign inputs,
    // textarea, contenteditable) keep the browser's select-all text; a
    // focused checkbox/radio/button is NOT a text entry and must still select
    // the list. Focus inside the docked queue pane stands down completely.
    // Empty lists / the virtual root still consume the chord (the explorer
    // callback then no-ops), matching the Trash/Playlist convention.
    if (isSelectAllShortcut(e)) {
      const active = document.activeElement;
      if (isTextEntryTarget(active)) return;
      if (active?.closest(QUEUE_PANEL_SELECTOR)) return;
      e.preventDefault();
      e.stopPropagation();
      onSelectAll?.();
      return;
    }
    // key is normalized to lower case: with CapsLock or Shift held the
    // browser reports "F" for the F key (MDN KeyboardEvent.key).
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault();
      if (document.activeElement === searchInputRef.current) {
        searchInputRef.current?.blur();
        setSearchQuery("");
      } else {
        searchInputRef.current?.focus();
      }
    }
    // Ctrl+D (Cmd+D on macOS) CYCLES the search scope global → recursive →
    // folder → global, mirroring the toolbar mode dropdown. Editable guard: the
    // primary use case is switching scope while the caret is still in the
    // SEARCH input, so that one input is allowed; every OTHER
    // input/textarea/contenteditable owns the chord (its own editing/browser
    // shortcut), so the handler stands down there.
    // Auto-repeat is ignored (returning BEFORE preventDefault so a held chord
    // keeps its browser default and never flips the scope in a loop). Alt/
    // Shift are excluded so OS/browser chords and the DEV Ctrl+Shift+D debug
    // panel stay untouched.
    // While the mode menu is OPEN it owns Escape only; Ctrl+D still rotates
    // (harmless — the menu is a disclosure of the same state and re-renders
    // with the new current row). Overlays/menus that block the whole handler
    // are caught by hasBlockingOverlay above.
    if (
      (e.ctrlKey || e.metaKey) &&
      !e.altKey &&
      !e.shiftKey &&
      e.key.toLowerCase() === "d"
    ) {
      if (e.repeat) return;
      const active = document.activeElement;
      if (isEditableTarget(active) && active !== searchInputRef.current) {
        return;
      }
      // Selection mode is scoped to one result set. Switching the scope there
      // would leave selectedIds pointing at items the next result set no
      // longer shows, and a follow-up bulk delete/move would address invisible
      // ids. Swallow the chord (no browser bookmark dialog) but do not move.
      if (isSelectionMode) {
        e.preventDefault();
        return;
      }
      e.preventDefault();
      setSearchMode(nextSearchMode(searchMode));
      return;
    }
    if (
      e.key === "Escape" &&
      document.activeElement === searchInputRef.current
    ) {
      searchInputRef.current?.blur();
      setSearchQuery("");
      return;
    }
    // Escape outside editable fields exits selection mode (staged: a press
    // inside the search input only clears the search above, the next press
    // exits selection). The editable guard keeps this handler from
    // double-firing alongside modal/page-edit inputs that own their own Esc.
    if (e.key === "Escape" && isSelectionMode) {
      const focusedEditable = isEditableTarget(document.activeElement);
      if (!focusedEditable) {
        setSelectedIds(new Set());
        setIsSelectionMode(false);
        setSelectionAnchorId?.(null);
      }
    }
    // Backspace navigates back one folder (slice B). It never clears search,
    // exits selection, or closes modals — that is Esc's job (above). Guard
    // order: the overlay guard at the top of this handler already stood down
    // for stacked overlays; then editable focus (Backspace deletes text
    // there), then modifier chords. No stopImmediatePropagation: each layer
    // stands down on its own guard instead of depending on listener
    // registration order.
    if (e.key === "Backspace") {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (isEditableTarget(document.activeElement)) return;
      if (!hasHistory) return;
      onBack();
    }
  };
  useEventListener("keydown", handleKeyDown, [
    setSearchQuery,
    searchMode,
    setSearchMode,
    isSelectionMode,
    setSelectedIds,
    setIsSelectionMode,
    setSelectionAnchorId,
    onSelectAll,
    onSearchEnter,
    onRestoreLocateOrigin,
    onBack,
    hasHistory,
    showNewFolderModal,
    showBulkMoveScreen,
    showBulkDeleteConfirm,
    isNowPlayingOpen,
  ]);
}
