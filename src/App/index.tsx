import { useCallback, useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { LoginGate } from "../ui/LoginGate";
import { FolderSelectionGate } from "../ui/FolderSelectionGate";
import { TrashGate } from "../ui/TrashGate";
import { NowPlayingOverlay } from "../ui/NowPlayingOverlay";
import { captureError } from "../utils/errorLog";
import { TabContentRouter } from "../ui/layouts/TabContentRouter";
import { AppShell, isShellLocked } from "../ui/layouts/AppShell";
import { resolveMyDriveRelanding } from "./appTabNavigation";
import { useAppBootstrap } from "./useAppBootstrap";
import { useAppPlayerSurface } from "./useAppPlayerSurface";

import "../App.css";

import { saveSidebarOpenState } from "../utils/sidebarState";

import { hydrateOverrides } from "../player/commands/shortcuts/activeOverrides";
import { VideoMenu } from "../ui/components/MoreMenu/VideoMenu";
import { MediaInfoDialog } from "../ui/NowPlaying/components/MediaInfoDialog";
import { SkipSegmentsDialog } from "../ui/components/SkipSegmentsDialog";
import { UploadDropZone } from "../ui/components/UploadDropZone";
import { SyncRestorePrompt } from "../ui/SyncRestorePrompt";
import { ensureVideoHostAcquired } from "../lib/videoHost";

import type { TabKey } from "../types";

import {
  loadMinimizeToTrayState,
  saveMinimizeToTrayState,
} from "../appUiState";

export { loadMinimizeToTrayState };

function App() {
  const {
    activeTab,
    setActiveTab,
    theme,
    setTheme,
    showTrashScreen,
    setShowTrashScreen,
    setConfigReloadNonce,
    setAppRootFolderRef,
    isLoggedIn,
    isAuthHydrated,
    accessToken,
    userProfile,
    connectGoogleAccount,
    connectTelegramSuccess,
    disconnectGoogle,
    disconnectTelegram,
    switchActiveAccount,
    handleLoginSuccess,
    googleDriveEnabled,
    activeUserProfile,
    handleSignOutActiveAccount,
    appRootFolder,
    rootFolders,
    isHydrated,
    setAppRootFolder,
    currentFolderId,
    setCurrentFolderId,
    currentFolderName,
    setCurrentFolderName,
    folderHistory,
    setFolderHistory,
    sortOption,
    setSortOption,
    handleOpenFolder,
    handleBack,
    handleBreadcrumbClick,
    commitRootFolders,
    configError,
    configSync,
    retryConfigSync,
    isLoadingTracks,
    highlightedFileId,
    currentTrack,
    isPlaying,
    isDownloading,
    playMode,
    playerPlayTrack,
    handleNextTrack,
    handlePrevTrack,
    handleTogglePlay,
    handleTogglePlayMode,
    handleSetPlayMode,
    loadNonce,
    isVideoActive,
    hasError,
    showFolderSelection,
    setShowFolderSelection,
    isSidebarOpen,
    setIsSidebarOpen,
    isNowPlayingOpen,
    setIsNowPlayingOpen,
    isPlayerFullscreen,
    setIsPlayerFullscreen,
    isQueueOpen,
    setIsQueueOpen,
    minimizeToTray,
    setMinimizeToTray,
  } = useAppBootstrap();

  const {
    isMediaInfoOpen,
    handleCloseMediaInfo,
    stableHandleTogglePlay,
    stableHandleNextTrack,
    stableHandlePrevTrack,
    stableHandleTogglePlayMode,
    stableHandleSelectTrack,
    onExpandNowPlaying,
    stableHandleCloseNowPlaying,
    stableHandleToggleFullscreen,
    stableHandleToggleQueue,
    stableHandleCloseQueue,
    handlePlayTrack,
    isPipActive,
    chromeVisible,
    revealChrome,
    chromeHoverHandlers,
    videoMenu,
    stableOpenVideoMenuAtPoint,
  } = useAppPlayerSurface({
    activeTab,
    currentTrack,
    isPlaying,
    isDownloading,
    isVideoActive,
    hasError,
    loadNonce,
    handleTogglePlay,
    handleNextTrack,
    handlePrevTrack,
    handleTogglePlayMode,
    playerPlayTrack,
    handleSetPlayMode,
    isNowPlayingOpen,
    setIsNowPlayingOpen,
    isPlayerFullscreen,
    setIsPlayerFullscreen,
    isQueueOpen,
    setIsQueueOpen,
  });

  useEffect(() => {
    setAppRootFolderRef.current = setAppRootFolder;
  }, [setAppRootFolder]);

  // Ordering contract (Slice 2): mpv reads `--wid` only at spawn, so the
  // native video host must exist before the FIRST `mpv_spawn`. Acquiring on
  // the app-startup path — not lazily on first video play — is what makes that
  // true: the host exists even in a session that never plays video, and the
  // engine's own await in startEngine is then a memoized no-op. Fire-and-forget
  // because a missing host degrades to mpv's own window, never to a failed boot.
  useEffect(() => {
    void ensureVideoHostAcquired();
    // One-shot hydrate of the stored chord overrides: the keydown resolver is a
    // plain module function that reads the snapshot synchronously, so it must be
    // populated before the first chord arrives, not on first Settings visit.
    // Idempotent and StrictMode-safe (a flag is set before the read), therefore
    // safe to call unconditionally on mount.
    hydrateOverrides();
  }, []);

  useEffect(() => {
    saveMinimizeToTrayState(minimizeToTray);
    invoke("update_minimize_to_tray", { minimize: minimizeToTray }).catch(
      (e: unknown) =>
        void captureError({
          source: "App",
          message: `minimize-to-tray-failed: ${e instanceof Error ? e.message : String(e)}`,
          kind: "minimize-to-tray-failed",
        }),
    );
  }, [minimizeToTray]);

  const handleTabChange = useCallback(
    (tab: TabKey) => {
      const landing = resolveMyDriveRelanding({
        activeTab,
        nextTab: tab,
        rootFolders,
        appRootFolder,
      });
      if (landing) {
        setCurrentFolderId(landing.folderId);
        setCurrentFolderName(landing.folderName);
        setFolderHistory([]);
      }
      setActiveTab(tab);
    },
    [
      activeTab,
      appRootFolder,
      rootFolders,
      setCurrentFolderId,
      setCurrentFolderName,
      setFolderHistory,
    ],
  );

  return (
    // drplay-host-clear (S4): while the video host is visible this root's
    // background must not paint over the host rect — App.css drops it then.
    <div className="drplay-host-clear relative flex flex-col h-screen overflow-hidden bg-white dark:bg-[#121212] transition-colors duration-300">
      {/* Login Overlay */}
      <LoginGate
        isLoggedIn={isLoggedIn}
        isAuthHydrated={isAuthHydrated}
        onLogin={(tokens) => {
          handleLoginSuccess({
            access_token: tokens.access_token,
            refresh_token: tokens.refresh_token,
            expires_in: tokens.expires_in,
          });
        }}
        onTelegramLogin={connectTelegramSuccess}
      />

      {/* Folder Selection Overlay */}
      <FolderSelectionGate
        isLoggedIn={isLoggedIn}
        driveEnabled={googleDriveEnabled}
        isHydrated={isHydrated}
        appRootFolder={appRootFolder}
        showFolderSelection={showFolderSelection}
        token={accessToken}
        rootFolders={rootFolders}
        onCommitRoots={commitRootFolders}
        configError={configError}
        onRetryConfig={() => {
          setConfigReloadNonce((n) => n + 1);
        }}
        onDone={() => {
          setShowFolderSelection(false);
        }}
        onCancel={
          appRootFolder
            ? () => {
                setShowFolderSelection(false);
              }
            : undefined
        }
      />

      <TrashGate
        showTrashScreen={showTrashScreen}
        token={accessToken}
        onClose={() => {
          setShowTrashScreen(false);
        }}
      />

      <AppShell
        isLoggedIn={isLoggedIn}
        appRootFolder={appRootFolder}
        showFolderSelection={showFolderSelection}
        activeTab={activeTab}
        onTabChange={handleTabChange}
        userProfile={activeUserProfile}
        onLogout={handleSignOutActiveAccount}
        isSidebarOpen={isSidebarOpen}
        onToggleSidebar={() => {
          const nextOpen = !isSidebarOpen;
          setIsSidebarOpen(nextOpen);
          saveSidebarOpenState(nextOpen);
        }}
        token={accessToken}
        isNowPlayingOpen={isNowPlayingOpen}
        currentTrack={currentTrack}
        loadNonce={loadNonce}
        isPlaying={isPlaying}
        onTogglePlay={stableHandleTogglePlay}
        onNextTrack={stableHandleNextTrack}
        onPrevTrack={stableHandlePrevTrack}
        isDownloading={isDownloading}
        playMode={playMode}
        onTogglePlayMode={stableHandleTogglePlayMode}
        onSelectTrack={stableHandleSelectTrack}
        onExpandNowPlaying={onExpandNowPlaying}
        isQueueOpen={isQueueOpen}
        onToggleQueue={stableHandleToggleQueue}
        onCloseQueue={stableHandleCloseQueue}
        tabContent={
          <TabContentRouter
            activeTab={activeTab}
            isLoggedIn={isLoggedIn}
            userProfile={userProfile}
            token={accessToken}
            currentTrack={currentTrack}
            isPlaying={isPlaying}
            onPlayTrack={handlePlayTrack}
            onOpenFolder={handleOpenFolder}
            onSwitchTab={handleTabChange}
            isLoading={isLoadingTracks}
            onBack={handleBack}
            hasHistory={folderHistory.length > 0}
            folderHistory={folderHistory}
            currentFolderName={currentFolderName}
            currentFolderId={currentFolderId}
            onBreadcrumbClick={handleBreadcrumbClick}
            highlightedFileId={highlightedFileId}
            sortOption={sortOption}
            setSortOption={setSortOption}
            theme={theme}
            setTheme={setTheme}
            minimizeToTray={minimizeToTray}
            setMinimizeToTray={setMinimizeToTray}
            setShowFolderSelection={setShowFolderSelection}
            setShowTrashScreen={setShowTrashScreen}
            configSync={configSync}
            onRetryConfigSync={async () => {
              await retryConfigSync();
            }}
            onConnectGoogle={connectGoogleAccount}
            onConnectTelegramSuccess={connectTelegramSuccess}
            onDisconnectGoogle={disconnectGoogle}
            onDisconnectTelegram={disconnectTelegram}
            onSwitchActiveAccount={switchActiveAccount}
            isNowPlayingOpen={isNowPlayingOpen}
          />
        }
      />

      {/* Now Playing Full Screen Overlay */}
      <NowPlayingOverlay
        isOpen={isNowPlayingOpen}
        currentTrack={currentTrack}
        isPlaying={isPlaying}
        onTogglePlay={stableHandleTogglePlay}
        onNextTrack={stableHandleNextTrack}
        onPrevTrack={stableHandlePrevTrack}
        playMode={playMode}
        onTogglePlayMode={stableHandleTogglePlayMode}
        onBack={stableHandleCloseNowPlaying}
        token={accessToken}
        isShellLocked={isShellLocked(
          isLoggedIn,
          appRootFolder,
          showFolderSelection,
        )}
        isFullscreen={isPlayerFullscreen}
        onToggleFullscreen={stableHandleToggleFullscreen}
        onOpenPlayerMenu={videoMenu.open}
        onOpenVideoMenuAt={stableOpenVideoMenuAtPoint}
        chromeVisible={chromeVisible}
        onRevealChrome={revealChrome}
        chromeHoverHandlers={chromeHoverHandlers}
        isPipActive={isPipActive}
      />

      {/* Slice 2: the one video menu, portaled to <body> like every DrPlay
          menu. Rendered here (App owns the state) but positioned against the
          anchor the caller measured, so it is the SAME component whether the
          bar button or a right-click opened it. */}
      <VideoMenu
        isOpen={videoMenu.isOpen}
        entries={videoMenu.entries}
        anchorPoint={videoMenu.anchorPoint}
        buttonRect={videoMenu.buttonRect}
        trigger={videoMenu.trigger}
        onSelect={videoMenu.select}
        onClose={videoMenu.close}
      />

      {/* Media Information dialog (D2b). It is a React overlay painted ABOVE
          the still-rendering video — the DComp video composites BELOW the
          webview, so the host no longer hides for it. The dialog's translucent
          backdrop dims the video. Its open-state also suspends the floating
          bar's auto-hide through the menu seam (effect above). Keyed by
          open-state so every open starts from a fresh (loading) component — no
          stale-data frame. */}
      <MediaInfoDialog
        key={isMediaInfoOpen ? "media-info-open" : "media-info-closed"}
        open={isMediaInfoOpen}
        onClose={handleCloseMediaInfo}
      />

      {/* Skip-segments editor. It has no props: it subscribes to the SAME
          player-UI bus App uses and owns its open state, so the three menu
          entry points only emit `skip-segments` with a scope and nothing has to
          be threaded through MoreMenu. Rendered unconditionally (it returns
          null while closed), which keeps its bus subscription alive for the
          whole session instead of being re-created per open. */}
      <SkipSegmentsDialog />

      {/* OS drag-and-drop upload. Mounted at app level, not inside MainContent:
          a drop must keep working on every tab (Liked Songs, a playlist), and
          MainContent is unmounted by TabContentRouter when the user leaves My
          Drive. Renders only the overlay while a drag is in flight. */}
      <UploadDropZone token={accessToken} />

      {/* Post-reinstall restore prompt. Mounted at app level (like the drop zone)
          but visible ONLY on the main screen: it must not compete with the root
          folder picker, the trash screen or a signed-out shell. The component
          renders null while it has nothing to offer, so this costs nothing for
          an account with no cloud document or one that already answered. */}
      <SyncRestorePrompt
        token={accessToken}
        visible={
          isLoggedIn &&
          isAuthHydrated &&
          appRootFolder !== null &&
          !showFolderSelection &&
          !showTrashScreen
        }
      />
    </div>
  );
}

export default App;
