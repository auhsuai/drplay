import React from "react";
import { FolderSelectionScreen } from "../../FolderSelection/FolderSelectionScreen";
import { BulkDeleteConfirmModal } from "../components/BulkDeleteConfirmModal";
import { NewFolderModal } from "../components/NewFolderModal";
import { DownloadToast } from "../../components/MoreMenu/DownloadToast";
import { DriveToTelegramDialog } from "../../components/DriveToTelegramDialog";
import { MainContentSurfaces } from "../components/MainContentSurfaces";
import { MainContentHeader } from "./MainContentHeader";
import { MainContentBody } from "./MainContentBody";
import { useHhpandaListingRefresh } from "../../../hooks/useHhpandaListingRefresh";
import { useSieutamphimListingRefresh } from "../../../hooks/useSieutamphimListingRefresh";
import { useSource3ListingRefresh } from "../../../hooks/useSource3ListingRefresh";
import { useSportsListingRefresh } from "../../../hooks/useSportsListingRefresh";
import { useHhpandaGateEnabled } from "../../../hooks/useHhpandaGateEnabled";
import {
  parseSportsMatchFolderId,
  SPORTS_ROOT_ID,
} from "../../../utils/sportsRoot";
import {
  useMainContentState,
  type MainContentProps,
} from "./useMainContentState";

export const MainContent = React.memo(function MainContent(
  props: MainContentProps,
) {
  const {
    activeTab,
    onPlay,
    isLoading,
    onOpenFolder,
    onBack,
    hasHistory,
    folderHistory,
    currentFolderName,
    currentFolderId,
    onBreadcrumbClick,
    token,
    highlightedFileId,
    onRefresh,
    onRemoveItem,
    currentTrack,
    isPlaying = false,
    sortOption = "name_natural",
    onSortChange,
  } = props;
  const {
    t,
    isInitialMount,
    mainRef,
    searchInputRef,
    virtualizedListRef,
    locateFlashTarget,
    handleActiveItemChange,
    showNewFolderModal,
    showBulkMoveScreen,
    showBulkCopyScreen,
    showBulkDeleteConfirm,
    debugTotalPages,
    skeletonRows,
    googleConnected,
    telegramConnected,
    googleAvailable,
    explorer,
    telegramScan,
    listingError,
    isVirtualRoot,
    hasSearchQuery,
    isTelegramForumListing,
    permissions,
    canBulkMoveSelection,
    canBulkDeleteSelection,
    canBulkDownloadSelection,
    availableCategories,
    categoryCounts,
    effectiveSourceFilter,
    setSourceFilter,
    bulkDownload,
    handleBulkMoveClick,
    handleBulkDeleteClick,
    handleBulkDownloadClick,
    handleBulkAddToQueue,
    handleBulkAddToPlaylist,
    handleBulkCopyClick,
    handleBulkCopyFolder,
    showBulkTelegramCopyDialog,
    handleBulkCopyToTelegramClick,
    handleBulkCopyToTelegramTarget,
    handleBulkCopyToTelegramCancel,
    handleBulkMoveCancel,
    handleBulkMoveSelectFolder,
    handleBulkCopyCancel,
    handleBulkDeleteClose,
    handleBulkDeleteConfirm,
    handleNewFolderClick,
    handleNewFolderClose,
    handleNewFolderCreate,
    isDownloadPanelOpen,
    setIsDownloadPanelOpen,
    panelSelected,
    setPanelSelected,
    closeDownloadPanel,
    handlePanelDownload,
    showTelegramBulkQueue,
    showTelegramBulkCopy,
    showDriveToTelegramBulkCopy,
    isListingPending,
    omnibox,
    handleSearchEnter,
    handleOmniboxActivate,
    handleOmniboxAddToRoot,
    hhpandaSearch,
    handleHhpandaShowSelect,
    stpSearch,
    handleStpShowSelect,
    source3Search,
    handleSource3ShowSelect,
  } = useMainContentState(props);

  // One shared refresh state drives both the header button and the body
  // status line, so manual refresh feedback stays in sync across the two.
  const hhpandaRefresh = useHhpandaListingRefresh(
    hasSearchQuery ? "" : currentFolderId,
  );
  const stpRefresh = useSieutamphimListingRefresh(
    hasSearchQuery ? "" : currentFolderId,
  );
  const source3Refresh = useSource3ListingRefresh(
    hasSearchQuery ? "" : currentFolderId,
  );
  const sportsRefresh = useSportsListingRefresh(
    hasSearchQuery ? "" : currentFolderId,
  );
  const hhpandaGateEnabled = useHhpandaGateEnabled();
  const sportsRootActive =
    hhpandaGateEnabled && !hasSearchQuery && currentFolderId === SPORTS_ROOT_ID;
  const sportsMatchActive =
    hhpandaGateEnabled &&
    !hasSearchQuery &&
    parseSportsMatchFolderId(currentFolderId) !== null;
  // Shared search-settings disclosure: the header gear and the empty-source
  // hint both open this one panel.
  const [searchSettingsOpen, setSearchSettingsOpen] = React.useState(false);
  const openSearchSettings = React.useCallback(() => {
    setSearchSettingsOpen(true);
  }, []);

  return (
    // Non-scrolling column around the list. The floating surfaces are
    // `absolute`, so they anchor to this `relative` box: inside <main> they
    // anchored to the SCROLL CONTAINER and rode the content off screen as the
    // user scrolled the list.
    <div
      data-testid="content-column"
      // The non-scrolling frame around the list: `[data-drop-host]` anchors the
      // drop outline (see UploadDropZone). Its edges are the sidebar, the window
      // and the player bar, and they do not move when the list scrolls.
      data-drop-host
      className="relative flex-1 min-h-0 flex flex-col"
    >
      <main
        data-testid="main-scroll"
        ref={mainRef}
        className="flex-1 min-h-0 bg-white dark:bg-[#121212] overflow-y-auto overscroll-none relative transition-colors duration-300"
      >
        {showBulkMoveScreen && token && (
          <FolderSelectionScreen
            token={token}
            onCancel={handleBulkMoveCancel}
            onSelectFolder={handleBulkMoveSelectFolder}
            title={t("folder_selection.bulk_move_title")}
            searchModesEnabled
          />
        )}

        {showBulkCopyScreen && googleAvailable && token && (
          <FolderSelectionScreen
            token={token}
            onCancel={handleBulkCopyCancel}
            onSelectFolder={handleBulkCopyFolder}
            startAtDriveRoot
            title={t("menu.copy_to")}
            subtitle={t("menu.copy_to_desc")}
            searchModesEnabled
          />
        )}

        {showBulkTelegramCopyDialog && (
          <DriveToTelegramDialog
            onSelect={(target) => {
              void handleBulkCopyToTelegramTarget(target);
            }}
            onCancel={handleBulkCopyToTelegramCancel}
          />
        )}

        <MainContentHeader
          explorer={explorer}
          bulkDownload={bulkDownload}
          onBack={onBack}
          hasHistory={hasHistory}
          folderHistory={folderHistory}
          currentFolderName={currentFolderName}
          onBreadcrumbClick={onBreadcrumbClick}
          sortOption={sortOption}
          onSortChange={onSortChange}
          token={token}
          canAddChildren={permissions.canAddChildren}
          onNewFolderClick={handleNewFolderClick}
          isInitialMount={isInitialMount}
          searchInputRef={searchInputRef}
          onSearchEnter={handleSearchEnter}
          onBulkMoveClick={handleBulkMoveClick}
          onBulkDeleteClick={handleBulkDeleteClick}
          onBulkDownloadClick={handleBulkDownloadClick}
          onBulkAddToQueueClick={handleBulkAddToQueue}
          onBulkCopyClick={handleBulkCopyClick}
          canBulkMove={canBulkMoveSelection}
          canBulkDelete={canBulkDeleteSelection}
          canBulkDownload={canBulkDownloadSelection}
          showBulkAddToQueue={showTelegramBulkQueue}
          showBulkCopyToGoogle={showTelegramBulkCopy}
          showBulkCopyToTelegram={showDriveToTelegramBulkCopy}
          onBulkCopyToTelegramClick={handleBulkCopyToTelegramClick}
          isVirtualRoot={isVirtualRoot}
          hhpandaRefresh={hasSearchQuery ? undefined : hhpandaRefresh}
          stpRefresh={hasSearchQuery ? undefined : stpRefresh}
          source3Refresh={hasSearchQuery ? undefined : source3Refresh}
          sportsRefresh={hasSearchQuery ? undefined : sportsRefresh}
          sportsRootActive={sportsRootActive}
          sportsMatchActive={sportsMatchActive}
          effectiveSourceFilter={effectiveSourceFilter}
          availableCategories={availableCategories}
          categoryCounts={categoryCounts}
          setSourceFilter={setSourceFilter}
          searchSettingsOpen={searchSettingsOpen}
          onSearchSettingsOpenChange={setSearchSettingsOpen}
        />

        <MainContentBody
          activeTab={activeTab}
          explorer={explorer}
          telegramScan={telegramScan}
          hasSearchQuery={hasSearchQuery}
          isLoading={isLoading}
          isListingPending={isListingPending}
          listingError={listingError}
          skeletonRows={skeletonRows}
          isVirtualRoot={isVirtualRoot}
          isTelegramForumListing={isTelegramForumListing}
          effectiveSourceFilter={effectiveSourceFilter}
          googleConnected={googleConnected}
          telegramConnected={telegramConnected}
          token={token}
          currentFolderId={currentFolderId}
          currentFolderName={currentFolderName}
          folderHistory={folderHistory}
          highlightedFileId={highlightedFileId}
          flashTarget={locateFlashTarget}
          currentTrack={currentTrack}
          isPlaying={isPlaying}
          sortOption={sortOption}
          debugTotalPages={debugTotalPages}
          sharedContext={permissions.isSharedContext}
          mainRef={mainRef}
          virtualizedListRef={virtualizedListRef}
          onActiveItemChange={handleActiveItemChange}
          omnibox={omnibox}
          onOmniboxActivate={handleOmniboxActivate}
          onOmniboxAddToRoot={handleOmniboxAddToRoot}
          hhpandaSearch={hhpandaSearch}
          onHhpandaShowSelect={handleHhpandaShowSelect}
          stpSearch={stpSearch}
          onStpShowSelect={handleStpShowSelect}
          source3Search={source3Search}
          onSource3ShowSelect={handleSource3ShowSelect}
          hhpandaRefresh={hhpandaRefresh}
          stpRefresh={stpRefresh}
          source3Refresh={source3Refresh}
          sportsRefresh={sportsRefresh}
          onPlay={onPlay}
          onOpenFolder={onOpenFolder}
          onRefresh={onRefresh}
          onRemoveItem={onRemoveItem}
          onBulkMoveClick={handleBulkMoveClick}
          onBulkDeleteClick={handleBulkDeleteClick}
          onBulkDownloadClick={handleBulkDownloadClick}
          onBulkAddToQueueClick={handleBulkAddToQueue}
          onBulkAddToPlaylist={handleBulkAddToPlaylist}
          onBulkCopyClick={handleBulkCopyClick}
          onBulkCopyToTelegramClick={handleBulkCopyToTelegramClick}
          onOpenSearchSettings={openSearchSettings}
        />

        <BulkDeleteConfirmModal
          isOpen={showBulkDeleteConfirm}
          onClose={handleBulkDeleteClose}
          onConfirm={handleBulkDeleteConfirm}
          isOperating={explorer.isBulkOperating}
          selectedCount={explorer.selectedIds.size}
        />

        {/* Bulk-download feedback reuses the single-file DownloadToast: one
          line (progress, then the final counts), auto-dismissed after 5 s.
          The kind picks the icon: progress/cancelled are neutral, a fatal
          or partial finish is the red "!", a clean finish the check. */}
        {bulkDownload.bulkMessage && (
          <DownloadToast
            message={bulkDownload.bulkMessage}
            kind={bulkDownload.bulkMessageKind}
          />
        )}

        <NewFolderModal
          isOpen={showNewFolderModal}
          onClose={handleNewFolderClose}
          onCreate={handleNewFolderCreate}
          isCreating={explorer.isCreatingFolder}
        />
      </main>

      <MainContentSurfaces
        isDownloadPanelOpen={isDownloadPanelOpen}
        setIsDownloadPanelOpen={setIsDownloadPanelOpen}
        isBulkDownloading={bulkDownload.isBulkDownloading}
        bulkProgress={bulkDownload.bulkProgress}
        panelSelected={panelSelected}
        setPanelSelected={setPanelSelected}
        previewPlan={bulkDownload.previewPlan}
        isPreviewing={bulkDownload.isPreviewing}
        previewError={bulkDownload.previewError}
        bulkFileStates={bulkDownload.bulkFileStates}
        closeDownloadPanel={closeDownloadPanel}
        handlePanelDownload={handlePanelDownload}
        cancelBulkDownload={bulkDownload.cancelBulkDownload}
        cancelBulkFile={bulkDownload.cancelBulkFile}
        canUpload={permissions.canAddChildren}
        t={t}
      />
    </div>
  );
});
