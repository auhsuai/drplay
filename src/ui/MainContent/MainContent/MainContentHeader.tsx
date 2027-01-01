import type { Dispatch, RefObject, SetStateAction } from "react";
import type { useDriveExplorer } from "../../../hooks/useDriveExplorer";
import type { useBulkDownload } from "../../../hooks/useBulkDownload";
import type { SearchSort } from "../../../hooks/useDriveSearch";
import type { HhpandaListingRefreshState } from "../../../hooks/useHhpandaListingRefresh";
import type { StpListingRefreshState } from "../../../hooks/useSieutamphimListingRefresh";
import type { Source3ListingRefreshState } from "../../../hooks/useSource3ListingRefresh";
import type { SportsListingRefreshState } from "../../../hooks/useSportsListingRefresh";
import type { RootSourceCategory } from "../../../utils/rootFolders";
import { MainHeaderChrome } from "../components/MainHeaderChrome";
import { RootSourceFilterBar } from "../components/RootSourceFilterBar";
import {
  searchSortToString,
  searchSortFromString,
} from "../utils/searchSortWire";

interface MainContentHeaderProps {
  explorer: ReturnType<typeof useDriveExplorer>;
  bulkDownload: ReturnType<typeof useBulkDownload>;
  onBack: () => void;
  hasHistory: boolean;
  folderHistory: { id: string; name: string }[];
  currentFolderName: string;
  onBreadcrumbClick: (id: string, name: string, index: number) => void;
  sortOption: string;
  onSortChange: ((option: string) => void) | undefined;
  token: string | null;
  canAddChildren: boolean;
  onNewFolderClick: () => void;
  isInitialMount: RefObject<boolean>;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onSearchEnter?: (() => boolean) | undefined;
  onBulkMoveClick: () => void;
  onBulkDeleteClick: () => void;
  onBulkDownloadClick: () => void;
  onBulkAddToQueueClick: () => void;
  onBulkCopyClick: () => void;
  onBulkCopyToTelegramClick?: (() => void) | undefined;
  showBulkCopyToTelegram?: boolean | undefined;
  canBulkMove: boolean;
  canBulkDelete: boolean;
  canBulkDownload: boolean;
  showBulkAddToQueue: boolean;
  showBulkCopyToGoogle: boolean;
  isVirtualRoot: boolean;
  hhpandaRefresh?: HhpandaListingRefreshState | undefined;
  stpRefresh?: StpListingRefreshState | undefined;
  source3Refresh?: Source3ListingRefreshState | undefined;
  sportsRefresh?: SportsListingRefreshState | undefined;
  sportsRootActive?: boolean | undefined;
  sportsMatchActive?: boolean | undefined;
  effectiveSourceFilter: RootSourceCategory[];
  availableCategories: RootSourceCategory[];
  categoryCounts: Record<RootSourceCategory, number>;
  setSourceFilter: Dispatch<SetStateAction<RootSourceCategory[]>>;
  searchSettingsOpen: boolean;
  onSearchSettingsOpenChange: (open: boolean) => void;
}

export function MainContentHeader({
  explorer,
  bulkDownload,
  onBack,
  hasHistory,
  folderHistory,
  currentFolderName,
  onBreadcrumbClick,
  sortOption,
  onSortChange,
  token,
  canAddChildren,
  onNewFolderClick,
  isInitialMount,
  searchInputRef,
  onSearchEnter,
  onBulkMoveClick,
  onBulkDeleteClick,
  onBulkDownloadClick,
  onBulkAddToQueueClick,
  onBulkCopyClick,
  onBulkCopyToTelegramClick,
  showBulkCopyToTelegram = false,
  canBulkMove,
  canBulkDelete,
  canBulkDownload,
  showBulkAddToQueue,
  showBulkCopyToGoogle,
  isVirtualRoot,
  hhpandaRefresh,
  stpRefresh,
  source3Refresh,
  sportsRefresh,
  sportsRootActive = false,
  sportsMatchActive = false,
  effectiveSourceFilter,
  availableCategories,
  categoryCounts,
  setSourceFilter,
  searchSettingsOpen,
  onSearchSettingsOpenChange,
}: MainContentHeaderProps) {
  // Search sort wiring (Phase B2): while a search is active the header's
  // sortOption/onSortChange route through the SEARCH sort model, never the
  // listing sortOption (B2-3 isolation). FileListHeader's native toggle
  // semantics carry over unchanged (Name→asc, Date/Size→desc, active column
  // flips the " desc" suffix). Default stays relevance (Phase A default),
  // which the header tolerates as an unknown base (all aria-sort "none").
  // The runtime searchSort guard exists for mocked explorers in tests that
  // predate the Phase A members (typed always-present, sometimes absent at
  // runtime — defensive, same spirit as the onSortChange guard).
  const searchSort = explorer.searchSort as SearchSort | undefined;
  const isSearchActive =
    explorer.searchQuery.trim() !== "" && searchSort !== undefined;
  const headerSortOption = isSearchActive
    ? searchSortToString(searchSort)
    : sortOption;
  const headerOnSortChange = isSearchActive
    ? (option: string) => {
        explorer.setSearchSort(searchSortFromString(option));
      }
    : onSortChange;

  return (
    <MainHeaderChrome
      explorer={explorer}
      bulkDownload={bulkDownload}
      onBack={onBack}
      hasHistory={hasHistory}
      folderHistory={folderHistory}
      currentFolderName={currentFolderName}
      onBreadcrumbClick={onBreadcrumbClick}
      onSelectSearchMode={explorer.setSearchMode}
      sortOption={sortOption}
      onSortChange={onSortChange}
      token={token}
      onNewFolderClick={() => {
        if (!canAddChildren) return;
        onNewFolderClick();
      }}
      isInitialMount={isInitialMount}
      searchInputRef={searchInputRef}
      onSearchEnter={onSearchEnter}
      onBulkMoveClick={onBulkMoveClick}
      onBulkDeleteClick={onBulkDeleteClick}
      onBulkDownloadClick={onBulkDownloadClick}
      onBulkAddToQueueClick={onBulkAddToQueueClick}
      onBulkCopyClick={onBulkCopyClick}
      onBulkCopyToTelegramClick={onBulkCopyToTelegramClick}
      showBulkCopyToTelegram={showBulkCopyToTelegram}
      canAddChildren={canAddChildren}
      canBulkMove={canBulkMove}
      canBulkDelete={canBulkDelete}
      canBulkDownload={canBulkDownload}
      showBulkAddToQueue={showBulkAddToQueue}
      showBulkCopyToGoogle={showBulkCopyToGoogle}
      headerSortOption={headerSortOption}
      headerOnSortChange={headerOnSortChange}
      isSearchActive={isSearchActive}
      hhpandaRefresh={isSearchActive ? undefined : hhpandaRefresh}
      stpRefresh={isSearchActive ? undefined : stpRefresh}
      source3Refresh={isSearchActive ? undefined : source3Refresh}
      sportsRefresh={isSearchActive ? undefined : sportsRefresh}
      sportsRootActive={isSearchActive ? false : sportsRootActive}
      sportsMatchActive={isSearchActive ? false : sportsMatchActive}
      searchSettingsOpen={searchSettingsOpen}
      onSearchSettingsOpenChange={onSearchSettingsOpenChange}
      sourceFilterBar={
        isVirtualRoot ? (
          <RootSourceFilterBar
            selectedCategories={effectiveSourceFilter}
            availableCategories={availableCategories}
            categoryCounts={categoryCounts}
            onToggleCategory={(category, additive) => {
              setSourceFilter(() => {
                const prev = effectiveSourceFilter;
                if (!additive) {
                  return prev.length === 1 && prev[0] === category
                    ? []
                    : [category];
                }
                if (prev.includes(category)) {
                  // Last-one guard: keep the last selected source instead
                  // of allowing an empty selection.
                  if (prev.length === 1) return prev;
                  return prev.filter((item) => item !== category);
                }
                return [...prev, category];
              });
            }}
          />
        ) : null
      }
    />
  );
}
