import type { ReactNode, RefObject } from "react";

import type { useDriveExplorer } from "../../../hooks/useDriveExplorer";
import type { SearchMode } from "../../../hooks/useDriveSearch";
import type { useBulkDownload } from "../../../hooks/useBulkDownload";
import type { HhpandaListingRefreshState } from "../../../hooks/useHhpandaListingRefresh";
import type { StpListingRefreshState } from "../../../hooks/useSieutamphimListingRefresh";
import type { Source3ListingRefreshState } from "../../../hooks/useSource3ListingRefresh";
import type { SportsListingRefreshState } from "../../../hooks/useSportsListingRefresh";
import { TopNavigationBar } from "./TopNavigationBar";
import { SelectionToolbar } from "./SelectionToolbar";
import { FileListHeader } from "./FileListHeader";
import { SportsListHeader } from "./SportsListHeader";
import { useSportsRootTab } from "../../../utils/sportsRootTab";

/**
 * The sticky header chrome: navigation bar, selection toolbar and the
 * Trash-style sortable column header.
 *
 * Presentation only — no state, no effects, no store/hook calls. `explorer`
 * (the `useDriveExplorer` result) and `bulkDownload` (the `useBulkDownload`
 * result) arrive as props and are owned by `MainContent`; the closures below
 * that only read those two objects stay here verbatim.
 */
interface MainHeaderChromeProps {
  explorer: ReturnType<typeof useDriveExplorer>;
  bulkDownload: ReturnType<typeof useBulkDownload>;
  onBack: () => void;
  hasHistory: boolean;
  folderHistory: { id: string; name: string }[];
  currentFolderName: string;
  onBreadcrumbClick: (id: string, name: string, index: number) => void;
  onSelectSearchMode: (mode: SearchMode) => void;
  sortOption: string;
  onSortChange: ((option: string) => void) | undefined;
  token: string | null;
  onNewFolderClick: () => void;
  isInitialMount: RefObject<boolean>;
  searchInputRef: RefObject<HTMLInputElement | null>;
  onSearchEnter?: (() => boolean) | undefined;
  onBulkMoveClick: () => void;
  onBulkDeleteClick: () => void;
  onBulkDownloadClick: () => void;
  onBulkAddToQueueClick?: (() => void) | undefined;
  onBulkCopyClick?: (() => void) | undefined;
  onBulkCopyToTelegramClick?: (() => void) | undefined;
  canAddChildren: boolean;
  canBulkMove: boolean;
  canBulkDelete: boolean;
  canBulkDownload: boolean;
  showBulkAddToQueue?: boolean;
  showBulkCopyToGoogle?: boolean;
  showBulkCopyToTelegram?: boolean;
  headerSortOption: string;
  headerOnSortChange: ((option: string) => void) | undefined;
  isSearchActive: boolean;
  hhpandaRefresh?: HhpandaListingRefreshState | undefined;
  stpRefresh?: StpListingRefreshState | undefined;
  source3Refresh?: Source3ListingRefreshState | undefined;
  sportsRefresh?: SportsListingRefreshState | undefined;
  sportsRootActive?: boolean | undefined;
  sportsMatchActive?: boolean | undefined;
  sourceFilterBar?: ReactNode;
  searchSettingsOpen?: boolean | undefined;
  onSearchSettingsOpenChange?: ((open: boolean) => void) | undefined;
}

export function MainHeaderChrome({
  explorer,
  bulkDownload,
  onBack,
  hasHistory,
  folderHistory,
  currentFolderName,
  onBreadcrumbClick,
  onSelectSearchMode,
  sortOption,
  onSortChange,
  token,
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
  canAddChildren,
  canBulkMove,
  canBulkDelete,
  canBulkDownload,
  showBulkAddToQueue = false,
  showBulkCopyToGoogle = false,
  showBulkCopyToTelegram = false,
  headerSortOption,
  headerOnSortChange,
  isSearchActive,
  hhpandaRefresh,
  stpRefresh,
  source3Refresh,
  sportsRefresh,
  sportsRootActive = false,
  sportsMatchActive = false,
  sourceFilterBar,
  searchSettingsOpen,
  onSearchSettingsOpenChange,
}: MainHeaderChromeProps) {
  const sportsRootTab = useSportsRootTab();
  return (
    <div
      data-testid="main-header-chrome"
      data-view-header
      className="sticky top-0 pl-8 pr-4 pt-8 pb-4 shrink-0 z-20 bg-white/95 dark:bg-[#121212]/95 shadow-[0_4px_20px_rgba(0,0,0,0.02)] dark:shadow-[0_4px_20px_rgba(0,0,0,0.1)] transition-opacity duration-200"
    >
      <TopNavigationBar
        isSelectionMode={explorer.isSelectionMode}
        selectedCount={explorer.selectedIds.size}
        onClearSelection={explorer.exitSelection}
        onBack={onBack}
        hasHistory={hasHistory}
        folderHistory={folderHistory}
        currentFolderName={currentFolderName}
        onBreadcrumbClick={onBreadcrumbClick}
        searchQuery={explorer.searchQuery}
        onSearchChange={explorer.setSearchQuery}
        searchMode={explorer.searchMode}
        onSelectSearchMode={onSelectSearchMode}
        sortOption={sortOption}
        onSortChange={onSortChange}
        token={token}
        onNewFolderClick={onNewFolderClick}
        showNewFolderButton={!explorer.isVirtualRoot && canAddChildren}
        isInitialMount={isInitialMount}
        searchInputRef={searchInputRef}
        onSearchEnter={onSearchEnter}
        sourceFilterBar={sourceFilterBar}
        searchSettingsOpen={searchSettingsOpen}
        onSearchSettingsOpenChange={onSearchSettingsOpenChange}
      />

      <SelectionToolbar
        isSelectionMode={explorer.isSelectionMode}
        selectedCount={explorer.selectedIds.size}
        totalCount={explorer.filteredItems.length}
        isBulkOperating={explorer.isBulkOperating}
        onToggleSelectAll={explorer.handleToggleSelectAll}
        onBulkMoveClick={onBulkMoveClick}
        onBulkDeleteClick={onBulkDeleteClick}
        onBulkDownloadClick={onBulkDownloadClick}
        onBulkDownloadCancel={() => {
          void bulkDownload.cancelBulkDownload();
        }}
        isBulkDownloading={bulkDownload.isBulkDownloading}
        showMove={canBulkMove}
        showDelete={canBulkDelete}
        showDownload={canBulkDownload}
        showAddToQueue={showBulkAddToQueue}
        onBulkAddToQueueClick={onBulkAddToQueueClick}
        showCopyToGoogle={showBulkCopyToGoogle}
        onBulkCopyClick={onBulkCopyClick}
        showCopyToTelegram={showBulkCopyToTelegram}
        onBulkCopyToTelegramClick={onBulkCopyToTelegramClick}
      />

      {/* Trash-style sortable column header, living INSIDE the sticky
        chrome so it inherits stickiness with zero offset math (a second
        sticky band would double the sticky offset for rows). Guards,
        each mirroring an existing precedent:
        - isVirtualRoot (ONLY while no search is active): root rows are all
          folders with no date/size (precedent: showNewFolderButton). A
          search returns real files at any location, so the guard lifts and
          the header also sorts the RESULTS there through searchSort
          (global/recursive/0-results alike).
        - isSelectionMode: selection checkboxes lead every row and would
          misalign the columns, so the header hides (it is the only sort
          control in this view now — the toolbar dropdown was removed).
        - onSortChange: render only when a callback is wired (defensive,
          mirrors the prop's optionality). The list-branch guards (not
          loading skeleton, not empty) come from the render site below.
        Phase B: the old `searchQuery.trim() === ""` guard is GONE —
        during a search the header stays visible and sorts the RESULTS
        through explorer.searchSort (relevance default → all aria-sort
        "none" via the tolerant unknown-base path). The listing
        sortOption is untouched by search sorting (B2-3).
        Changing the sort clears selection and resets the page — the
        existing useDriveExplorer contract. */}
      {!explorer.isSelectionMode &&
        headerOnSortChange !== undefined &&
        !sportsMatchActive &&
        (isSearchActive || !explorer.isVirtualRoot) && (
          <>
            {/* Toolbar divider. Edges are pinned to the toolbar's own
              elements, not to the chrome padding: the Back icon starts
              6px inside its p-1.5 button, so ml-[6px] lands the divider's
              left edge exactly on the icon; the New Folder button is the
              toolbar's last child (justify-between) and its right edge is
              the chrome's pr-4, so mr-0 is exact. Change this if the
              toolbar's leading/trailing furniture changes. */}
            <div
              aria-hidden="true"
              className="mt-2 ml-[6px] h-px shrink-0 bg-gray-200 dark:bg-[#2A2A2A]"
            />
            {sportsRootActive && !isSearchActive ? (
              sportsRootTab === "recordings" ? null : (
                <SportsListHeader refresh={sportsRefresh} />
              )
            ) : (
              <FileListHeader
                sortOption={headerSortOption}
                onSortChange={headerOnSortChange}
                hhpandaRefresh={isSearchActive ? undefined : hhpandaRefresh}
                stpRefresh={isSearchActive ? undefined : stpRefresh}
                source3Refresh={isSearchActive ? undefined : source3Refresh}
              />
            )}
          </>
        )}
    </div>
  );
}
