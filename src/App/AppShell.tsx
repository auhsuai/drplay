import { LoginGate } from "../ui/LoginGate";
import { FolderSelectionGate } from "../ui/FolderSelectionGate";
import { TrashGate } from "../ui/TrashGate";
import { NowPlayingOverlay } from "../ui/NowPlayingOverlay";
import { TabContentRouter } from "../ui/layouts/TabContentRouter";
import {
  AppShell as LayoutAppShell,
  isShellLocked,
} from "../ui/layouts/AppShell";
import { saveSidebarOpenState } from "../utils/sidebarState";
import { VideoMenu } from "../ui/components/MoreMenu/VideoMenu";
import { MediaInfoDialog } from "../ui/NowPlaying/components/MediaInfoDialog";
import { SkipSegmentsDialog } from "../ui/components/SkipSegmentsDialog";
import { HhpandaGateDialog } from "../ui/HhpandaGate/HhpandaGateDialog";
import { UploadDropZone } from "../ui/components/UploadDropZone";
import { SyncRestorePrompt } from "../ui/SyncRestorePrompt";
import type { TabKey } from "../types";
import type { useAppBootstrap } from "./useAppBootstrap";
import type { useAppPlayerSurface } from "./useAppPlayerSurface";
import { useBackgroundMetadataEnrichment } from "../hooks/useBackgroundMetadataEnrichment";
import { useSportsRecordingBridge } from "../hooks/useSportsRecordingBridge";
import { SportsRecordingPill } from "../ui/components/SportsRecordingPill";
import {
  SPORTS_PLAY_TRACK_EVENT,
  type SportsPlayTrackDetail,
} from "../utils/sportsPlayTrack";
import { useEffect } from "react";

export interface AppShellProps {
  app: ReturnType<typeof useAppBootstrap>;
  player: ReturnType<typeof useAppPlayerSurface>;
  onTabChange: (tab: TabKey) => void;
}

export function AppShell({ app, player, onTabChange }: AppShellProps) {
  const {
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
    currentFolderId,
    currentFolderName,
    folderHistory,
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
    clearHighlightedFile,
    restoreLocateOrigin,
    theme,
    setTheme,
    currentTrack,
    isPlaying,
    isDownloading,
    playMode,
    loadNonce,
    showFolderSelection,
    setShowFolderSelection,
    isSidebarOpen,
    setIsSidebarOpen,
    isNowPlayingOpen,
    isPlayerFullscreen,
    isQueueOpen,
    minimizeToTray,
    setMinimizeToTray,
    showTrashScreen,
    setShowTrashScreen,
    setConfigReloadNonce,
    activeTab,
  } = app;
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
  } = player;

  // Phase 8: low-priority background header enrichment for library files that
  // are missing/stale metadata. Mounted at app level so it is independent of
  // the active tab; it never blocks playback or visible-card fetches.
  // Phase 8: low-priority background header enrichment for library files that
  // are missing/stale metadata. Mounted at app level so it is independent of
  // the active tab; it never blocks playback or visible-card fetches.
  useBackgroundMetadataEnrichment({
    token: accessToken,
    enabled: isLoggedIn && isAuthHydrated,
  });
  useSportsRecordingBridge();

  // Global "Watch now" bridge: toast actions outside the Sports root still play
  // the finished local recording through the normal player/Recent path.
  useEffect(() => {
    const onPlayTrack = (event: Event) => {
      const detail = (event as CustomEvent<SportsPlayTrackDetail | null>)
        .detail;
      if (detail !== null) {
        handlePlayTrack(detail.track);
      }
    };
    window.addEventListener(SPORTS_PLAY_TRACK_EVENT, onPlayTrack);
    return () => {
      window.removeEventListener(SPORTS_PLAY_TRACK_EVENT, onPlayTrack);
    };
  }, [handlePlayTrack]);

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

      {/* S4d curtain: wrapper is the clip target (App.css clips it to the strip
          above the sliding Now Playing panel). Not on LayoutAppShell directly:
          that grid owns `transition-all duration-700` for shell lock/scale.
          Sibling NowPlayingOverlay below stays outside the clip. */}
      <div className="drplay-curtain-shell flex flex-col flex-1 min-h-0">
        <LayoutAppShell
          isLoggedIn={isLoggedIn}
          appRootFolder={appRootFolder}
          showFolderSelection={showFolderSelection}
          activeTab={activeTab}
          onTabChange={onTabChange}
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
              onSwitchTab={onTabChange}
              isLoading={isLoadingTracks}
              onBack={handleBack}
              hasHistory={folderHistory.length > 0}
              folderHistory={folderHistory}
              currentFolderName={currentFolderName}
              currentFolderId={currentFolderId}
              onBreadcrumbClick={handleBreadcrumbClick}
              highlightedFileId={highlightedFileId}
              clearHighlightedFile={clearHighlightedFile}
              onRestoreLocateOrigin={restoreLocateOrigin}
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
              onCommitRoots={commitRootFolders}
            />
          }
        />
      </div>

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

      {/* Hidden HHPanda gate (Super+Shift+K): key entry + confirm disable. */}
      <HhpandaGateDialog />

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

      <SportsRecordingPill />
    </div>
  );
}
