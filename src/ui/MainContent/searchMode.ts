import type { SearchMode } from "../../hooks/useDriveSearch";

/**
 * The UI's ONE source of truth for search mode order (S2/S3).
 *
 * It drives both the dropdown rows ("global → recursive → folder", spec order)
 * and the Ctrl+D cycle (same order, wrapping back to global). Keeping the
 * order in a single module is what guarantees the two controls can never
 * disagree about "the next mode".
 */
export const SEARCH_MODES: readonly SearchMode[] = [
  "global",
  "recursive",
  "folder",
];

/**
 * Next mode in the rotation. Exhaustive switch on purpose (not a ternary):
 * adding a member to `SearchMode` becomes a compile error here instead of a
 * silent two-way toggle that skips the new mode.
 */
export function nextSearchMode(mode: SearchMode): SearchMode {
  switch (mode) {
    case "global":
      return "recursive";
    case "recursive":
      return "folder";
    case "folder":
      return "global";
  }
}
