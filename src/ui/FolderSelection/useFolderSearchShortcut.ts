import { useEffect } from "react";
import type { RefObject } from "react";

// Ctrl/Cmd+F focus/clear for a folder-picker search box (main-toolbar parity):
// when the box is already focused the chord clears + blurs it; otherwise it
// focuses the box. Lives in its own hook so the legacy root picker search and
// the Move 3-mode search share ONE implementation.
export function useFolderSearchShortcut({
  searchInputRef,
  setSearchQuery,
}: {
  searchInputRef: RefObject<HTMLInputElement | null>;
  setSearchQuery: (value: string) => void;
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
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [searchInputRef, setSearchQuery]);
}
