import { Folder, Globe } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SearchMode } from "../../hooks/useDriveSearch";
import { SEARCH_MODES } from "../MainContent/searchMode";
import { OptionDropdown } from "./OptionDropdown";

// Recursive search mode icon (Phase B): inline Tabler "folders" SVG, pinned
// verbatim by the Phase A spec (B5) — keep path/viewBox/stroke attrs exactly
// as pinned; size is driven by the className (w-4 h-4), not the width/height
// attributes (they stay 24 per the Tabler original).
export function SearchFoldersIcon({ className }: { className: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      width="24"
      height="24"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className={className}
      aria-hidden="true"
    >
      <path stroke="none" d="M0 0h24v24H0z" fill="none" />
      <path d="M9 3h3l2 2h5a2 2 0 0 1 2 2v7a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-9a2 2 0 0 1 2 -2" />
      <path d="M17 16v2a2 2 0 0 1 -2 2h-10a2 2 0 0 1 -2 -2v-9a2 2 0 0 1 2 -2h2" />
    </svg>
  );
}

// i18n key per mode. `satisfies Record<SearchMode, ...>` keeps the literals
// (i18next's typed `t` needs them) AND stays exhaustive: shipping a new mode
// without a label becomes a compile error.
export const SEARCH_MODE_LABEL_KEY = {
  global: "search.mode_global",
  recursive: "search.mode_recursive",
  folder: "search.mode_folder",
} as const satisfies Record<SearchMode, string>;

// Mode icon. Recursive keeps the pinned Tabler folders artwork (Phase A spec
// B5); global is lucide Globe; folder-only is the single lucide Folder, so
// "folder" reads as ONE folder vs the stacked folders of the recursive scope.
export function SearchModeIcon({
  mode,
  className = "w-4 h-4 text-gray-400",
}: {
  mode: SearchMode;
  className?: string;
}) {
  switch (mode) {
    case "global":
      return <Globe className={className} aria-hidden="true" />;
    case "recursive":
      return <SearchFoldersIcon className={className} />;
    case "folder":
      return <Folder className={className} aria-hidden="true" />;
  }
}

// Icon-only trigger that sits in the search input's left gutter at the old
// ~28px footprint (never pushes the input text); the open menu shows every
// mode's full i18n label with its icon and a check on the current row. Shared
// by the main toolbar search and the Move dialog search box so both expose the
// exact same control, rows and labels.
const MODE_ROOT_CLASSES = "z-10 absolute left-1 top-1/2 -translate-y-1/2";
const MODE_TRIGGER_CLASSES =
  "flex items-center justify-center w-7 h-7 rounded-full hover:bg-gray-100 dark:hover:bg-gray-800 transition-colors focus:outline-none focus:ring-2 focus:ring-brand-primary/40";
// Menu opens leftwards from the trigger (the search box sits at the right
// end of the toolbar, so the space is on that side) and is wide enough for
// the longest label (vi recursive ≈ 300px) without touching the defaults
// other OptionDropdown callers rely on.
const MODE_MENU_CLASSES =
  "absolute right-0 top-full mt-2 w-80 max-w-[calc(100vw-2rem)] bg-white dark:bg-[#2a2b2f] rounded-xl shadow-xl p-1 z-50 flex flex-col transform origin-top-right transition-all animate-in fade-in zoom-in-95 duration-200";

export interface SearchModeDropdownProps {
  searchMode: SearchMode;
  onSelectSearchMode: (mode: SearchMode) => void;
  /**
   * Optional open-state notification (forwarded from OptionDropdown). Hosts
   * with their own Escape/Backspace handlers (Move picker) use it to stand
   * down while the menu owns the key. Additive: main toolbar callers omit it.
   */
  onOpenChange?: ((isOpen: boolean) => void) | undefined;
  rootClassName?: string;
  triggerClassName?: string;
  menuClassName?: string;
  showTriggerLabel?: boolean;
}

export function SearchModeDropdown({
  searchMode,
  onSelectSearchMode,
  onOpenChange,
  rootClassName = MODE_ROOT_CLASSES,
  triggerClassName = MODE_TRIGGER_CLASSES,
  menuClassName = MODE_MENU_CLASSES,
  showTriggerLabel = false,
}: SearchModeDropdownProps) {
  const { t } = useTranslation();

  return (
    <OptionDropdown
      ariaLabel={t(SEARCH_MODE_LABEL_KEY[searchMode])}
      value={searchMode}
      options={SEARCH_MODES.map((mode) => ({
        value: mode,
        label: t(SEARCH_MODE_LABEL_KEY[mode]),
        leading: <SearchModeIcon mode={mode} />,
      }))}
      onChange={(value) => {
        // Narrow the dropdown's string back to the mode union (the options ARE
        // the union, so this only guards against an impossible stale value).
        const mode = SEARCH_MODES.find((candidate) => candidate === value);
        if (mode === undefined) return;
        onSelectSearchMode(mode);
      }}
      onOpenChange={onOpenChange}
      rootClassName={rootClassName}
      triggerClassName={triggerClassName}
      menuClassName={menuClassName}
      showTriggerLabel={showTriggerLabel}
    />
  );
}
