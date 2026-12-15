import { useEffect } from "react";
import type { RefObject } from "react";
import type { SearchMode } from "../../hooks/useDriveSearch";
import { isTextEntryTarget } from "../../utils/selectionShortcuts";
import { nextSearchMode } from "../MainContent/searchMode";

// Ctrl/Cmd+F focus/clear for a folder-picker search box (main-toolbar parity):
// when the box is already focused the chord clears + blurs it; otherwise it
// focuses the box. Lives in its own hook so the legacy root picker search and
// the Move 3-mode search share ONE implementation.
//
// The optional searchMode/setSearchMode pair opts the host into the main
// search's Ctrl/Cmd+D cycle (global → recursive → folder → global). The legacy
// root picker omits them and keeps its previous keyboard behavior untouched.
export function useFolderSearchShortcut({
  searchInputRef,
  setSearchQuery,
  searchMode,
  setSearchMode,
}: {
  searchInputRef: RefObject<HTMLInputElement | null>;
  setSearchQuery: (value: string) => void;
  searchMode?: SearchMode | undefined;
  setSearchMode?: ((mode: SearchMode) => void) | undefined;
}): void {
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "f") {
        e.preventDefault();
        if (document.activeElement === searchInputRef.current) {
          searchInputRef.current?.blur();
          setSearchQuery("");
        } else {
          searchInputRef.current?.focus();
        }
      }
      // Same chord contract as the main search: Ctrl/Cmd+D without Alt/Shift,
      // case-insensitive key, auto-repeat ignored BEFORE preventDefault so a
      // held chord keeps its browser default. The search input is allowed even
      // though it is a text entry; every other text-entry target owns the
      // chord. preventDefault stops the browser bookmark dialog; the event
      // keeps bubbling so other window-level listeners are unaffected.
      if (
        searchMode !== undefined &&
        setSearchMode !== undefined &&
        (e.ctrlKey || e.metaKey) &&
        !e.altKey &&
        !e.shiftKey &&
        e.key.toLowerCase() === "d"
      ) {
        if (e.repeat) return;
        const active = document.activeElement;
        if (isTextEntryTarget(active) && active !== searchInputRef.current) {
          return;
        }
        e.preventDefault();
        setSearchMode(nextSearchMode(searchMode));
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [searchInputRef, setSearchQuery, searchMode, setSearchMode]);
}
