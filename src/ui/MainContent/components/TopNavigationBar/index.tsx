import React from "react";
import { FolderPlus } from "lucide-react";
import { useTranslation } from "react-i18next";
import type { SearchMode } from "../../../../hooks/useDriveSearch";
import { UploadButton } from "../../../components/UploadButton";
import { filterLanguageFromI18n } from "../../../../search/filterQuery";
import { useLibraryFilterValues } from "../../../../hooks/useLibraryFilterValues";
import { useFilterSearchInput } from "../useFilterSearchInput";
import { useTempSearchMode } from "./useTempSearchMode";
import { BreadcrumbBar } from "./BreadcrumbBar";
import { SearchField } from "./SearchField";

interface TopNavigationBarProps {
  isSelectionMode: boolean;
  selectedCount: number;
  onClearSelection: () => void;
  onBack: () => void;
  hasHistory: boolean;
  folderHistory: { id: string; name: string }[];
  currentFolderName: string;
  onBreadcrumbClick: (id: string, name: string, index: number) => void;
  searchQuery: string;
  onSearchChange: (query: string) => void;
  // Omnibox keyboard activation: called on Enter while the search input is
  // focused; returns true when a go-to row consumed the key.
  onSearchEnter?: (() => boolean) | undefined;
  // Search mode selector (S2): absent/undefined keeps the plain decorative
  // Search icon (other call sites and tests unaffected).
  searchMode?: SearchMode | undefined;
  onSelectSearchMode?: (mode: SearchMode) => void;
  // Sorting is owned by the FileListHeader column row now; these two stay in
  // the interface because MainContent/TabContentRouter still thread the same
  // sortOption + onSortChange chain (the header consumes them directly).
  sortOption: string;
  onSortChange?: ((option: string) => void) | undefined;
  token: string | null;
  onNewFolderClick: () => void;
  // false hides the New Folder action (virtual root: no real parent folder).
  showNewFolderButton?: boolean;
  // Retained for call-site compatibility (previously drove the removed
  // SortDropdown's first-frame arrow animation; no consumer inside this
  // component anymore — do not remove without updating MainContent).
  isInitialMount: React.RefObject<boolean>;
  searchInputRef: React.RefObject<HTMLInputElement | null>;
  // Optional header-leading slot rendered immediately left of the Search box
  // (virtual-root source filter icons).
  sourceFilterBar?: React.ReactNode;
  // Optional controlled search-settings disclosure state so the empty-source
  // hint in MainContentBody can open the same panel the gear opens.
  searchSettingsOpen?: boolean | undefined;
  onSearchSettingsOpenChange?: ((open: boolean) => void) | undefined;
}

export function TopNavigationBar({
  isSelectionMode,
  selectedCount,
  onClearSelection,
  onBack,
  hasHistory,
  folderHistory,
  currentFolderName,
  onBreadcrumbClick,
  searchQuery,
  onSearchChange,
  onSearchEnter,
  searchMode,
  onSelectSearchMode,
  token,
  onNewFolderClick,
  showNewFolderButton = true,
  searchInputRef,
  sourceFilterBar,
  searchSettingsOpen,
  onSearchSettingsOpenChange,
}: TopNavigationBarProps) {
  const translation = useTranslation();
  const { t } = translation;
  const filterLanguage = filterLanguageFromI18n(translation);
  const filterFieldRef = React.useRef<HTMLDivElement>(null);
  const filterMirrorRef = React.useRef<HTMLDivElement>(null);
  const [uncontrolledSettingsOpen, setUncontrolledSettingsOpen] =
    React.useState(false);
  const isSettingsOpen = searchSettingsOpen ?? uncontrolledSettingsOpen;
  const setSettingsOpen = React.useCallback(
    (open: boolean) => {
      if (onSearchSettingsOpenChange !== undefined) {
        onSearchSettingsOpenChange(open);
      } else {
        setUncontrolledSettingsOpen(open);
      }
    },
    [onSearchSettingsOpenChange],
  );
  // One shared DB snapshot for the main box, advanced panel input and display
  // filter input (loaded async once; local suggestions filter it in memory).
  const availableValues = useLibraryFilterValues(
    isSettingsOpen || searchQuery.includes(":"),
  );
  const filterInput = useFilterSearchInput({
    searchQuery,
    onSearchChange,
    searchInputRef,
    fieldRef: filterFieldRef,
    mirrorRef: filterMirrorRef,
    language: filterLanguage,
    t,
    onSearchEnter,
    availableValues,
  });
  const settingsTriggerRef = React.useRef<HTMLButtonElement>(null);
  const closeSettings = React.useCallback(() => {
    setSettingsOpen(false);
  }, [setSettingsOpen]);
  const tempMode = useTempSearchMode(searchMode);

  return (
    // Visual-only -2px nudge (relative + -top-0.5, not a negative margin):
    // the toolbar paints 2px higher while normal flow is untouched, so the
    // FileListHeader row below keeps its exact position and mt-2 spacing.
    <div className="relative -top-0.5 flex items-center justify-between gap-4">
      <BreadcrumbBar
        isSelectionMode={isSelectionMode}
        selectedCount={selectedCount}
        onClearSelection={onClearSelection}
        onBack={onBack}
        hasHistory={hasHistory}
        folderHistory={folderHistory}
        currentFolderName={currentFolderName}
        onBreadcrumbClick={onBreadcrumbClick}
      />

      {!isSelectionMode && (
        <div className="flex items-center gap-3 shrink-0">
          {sourceFilterBar}
          {/* Search Input */}
          <SearchField
            filterFieldRef={filterFieldRef}
            filterMirrorRef={filterMirrorRef}
            searchInputRef={searchInputRef}
            filterInput={filterInput}
            filterLanguage={filterLanguage}
            searchQuery={searchQuery}
            searchMode={searchMode}
            onSelectSearchMode={onSelectSearchMode}
            isSettingsOpen={isSettingsOpen}
            onToggleSettings={() => {
              if (!isSettingsOpen) filterInput.dismissSuggestions();
              setSettingsOpen(!isSettingsOpen);
            }}
            settingsTriggerRef={settingsTriggerRef}
            tempMode={tempMode}
            availableValues={availableValues}
            closeSettings={closeSettings}
          />

          {/* Sorting lives in the FileListHeader column row now — the old
              SortDropdown was removed app-wide (My Drive and the Recent full
              views both sort through their FileListHeader instances). */}
          {/* Action cluster, right to left by frequency: New Folder, then the
              icon-only Upload. Both share ONE visibility rule (`token &&
              showNewFolderButton`): in the virtual root there is no real
              parent folder, so neither "create a folder here" nor "upload into
              this folder" has a target — hiding one and showing the other
              would advertise a dead action. The existing `gap-3` on the
              cluster is the spacing between them; no layout change is needed. */}
          {token && showNewFolderButton && (
            <button
              onClick={onNewFolderClick}
              aria-label={t("drive.new_folder")}
              className="flex items-center gap-2 px-3 py-1.5 text-sm font-medium text-white bg-brand-primary hover:bg-brand-hover rounded-lg transition-colors shadow-sm active:scale-95"
            >
              <FolderPlus className="w-4 h-4" />
              <span className="hidden sm:inline">{t("drive.new_folder")}</span>
            </button>
          )}
          {token && showNewFolderButton && <UploadButton />}
        </div>
      )}
    </div>
  );
}
