import { useState, useCallback, useRef, useEffect } from "react";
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

import "../App.css";

import { saveSidebarOpenState } from "../utils/sidebarState";

import { usePipController } from "../hooks/usePipController";
import { useAppPlayerBindings } from "../hooks/useAppPlayerBindings";
import { useNowPlayingShortcuts } from "../ui/NowPlaying/hooks/useNowPlayingShortcuts";
import { usePlayerCommands } from "../player/usePlayerCommands";
import { hydrateOverrides } from "../player/commands/shortcuts/activeOverrides";
import { useFullscreenChrome } from "../player/useFullscreenChrome";
import { useAutoHideCursor } from "../player/useAutoHideCursor";
import {
  applyWindowFullscreen,
  syncWindowFullscreenState,
} from "../player/windowFullscreen";
import { useVideoContextMenu } from "../player/useVideoContextMenu";
import { useVideoMenu } from "../player/useVideoMenu";
import { VideoMenu } from "../ui/components/MoreMenu/VideoMenu";
import { onPlayerUi } from "../player/playerUiBus";
import type { PlayerCommandContext } from "../player/commands";
import { MediaInfoDialog } from "../ui/NowPlaying/components/MediaInfoDialog";
import { SkipSegmentsDialog } from "../ui/components/SkipSegmentsDialog";
import { UploadDropZone } from "../ui/components/UploadDropZone";
import { SyncRestorePrompt } from "../ui/SyncRestorePrompt";
import { AudioController } from "../lib/AudioController";
import { ensureVideoHostAcquired } from "../lib/videoHost";
import { showErrorToast, showSuccessToast } from "../utils/simpleToast";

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

  // Media Information dialog (D2b): owned here because the player-ui bus
  // (PLAYER_MEDIA_INFO command) and the menu both open it.
  const [isMediaInfoOpen, setIsMediaInfoOpen] = useState(false);
  const handleCloseMediaInfo = useCallback(() => {
    setIsMediaInfoOpen(false);
  }, []);

  // The bridge layer between App and the player/queue/menu surfaces: the five
  // ref-delegate wrappers (F1 — the PlayerBar memo comparator ignores handler
  // props, so they must keep a STABLE identity and always delegate to the
  // freshest handler through a ref), the overlay/fullscreen/queue transitions
  // and the tab-aware handlePlayTrack. App keeps owning the three UI state
  // values and passes the setters in.
  const {
    stableHandleTogglePlay,
    stableHandleNextTrack,
    stableHandlePrevTrack,
    stableHandleTogglePlayMode,
    stableHandleSelectTrack,
    onExpandNowPlaying,
    stableHandleCloseNowPlaying,
    stableHandleToggleFullscreen,
    stableHandleExitFullscreen,
    stableHandleToggleQueue,
    stableHandleCloseQueue,
    handlePlayTrack,
  } = useAppPlayerBindings({
    handleTogglePlay,
    handleNextTrack,
    handlePrevTrack,
    handleTogglePlayMode,
    playerPlayTrack,
    activeTab,
    setIsNowPlayingOpen,
    setIsPlayerFullscreen,
    setIsQueueOpen,
  });

  // The whole PiP hand-off protocol (state publishing, enter/return/close
  // transactions, liveness poller, `pip-action` bridge) lives in one hook so
  // the enter/return transaction cannot be split. App owns the values it
  // needs to feed in and the two overlay/fullscreen setters it hands over.
  const { isPipActive, enterPip, togglePip } = usePipController({
    currentTrack,
    isPlaying,
    isDownloading,
    isVideoActive,
    hasError,
    loadNonce,
    onTogglePlay: stableHandleTogglePlay,
    onNextTrack: stableHandleNextTrack,
    onPrevTrack: stableHandlePrevTrack,
    setIsNowPlayingOpen,
    setIsPlayerFullscreen,
  });
  // Slice 1 (B/C): the ONE owner of the fullscreen player-bar visibility
  // policy (one state, one 1000ms timer). It lives here because App owns both
  // `isPlayerFullscreen` and the player command context, so the keyboard path,
  // the bar buttons and the pointer path all feed the same instance — no
  // second timer or state anywhere else.
  const { chromeVisible, revealChrome, setMenuOpen, chromeHoverHandlers } =
    useFullscreenChrome({
      isFullscreen: isPlayerFullscreen,
    });

  // Cursor auto-hide lives in its own hook (see useAutoHideCursor) so the
  // fullscreen chrome policy and its tests stay untouched. The reveal is
  // bridged through a ref because the hook is instantiated later (it depends
  // on videoMenu), while the player command context needs a stable callback.
  const revealCursorRef = useRef<() => void>(() => {});
  const combinedActivity = useCallback(() => {
    revealChrome();
    revealCursorRef.current();
  }, [revealChrome]);

  // The Media Information dialog suspends the fullscreen auto-hide through the
  // SAME seam as the video menu: open = reveal + suspend, close = FRESH 1000 ms
  // countdown. It is derived from the one dialog open-state, so there is no
  // second timer, no second owner, and no playback/fullscreen state touched.
  useEffect(() => {
    setMenuOpen(isMediaInfoOpen);
  }, [isMediaInfoOpen, setMenuOpen]);

  // Real (OS) fullscreen, React -> window. Skipped on the very first commit so
  // a launch into a normal window does not fire a pointless IPC, and skipped
  // whenever the value is unchanged. Engine/playback are untouched: this only
  // asks the window manager to change decoration.
  const lastAppliedFullscreenRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (lastAppliedFullscreenRef.current === isPlayerFullscreen) return;
    lastAppliedFullscreenRef.current = isPlayerFullscreen;
    void applyWindowFullscreen(isPlayerFullscreen);
  }, [isPlayerFullscreen]);

  // Real fullscreen, window -> React. The user can leave fullscreen without
  // React (Esc, F11, the OS window chrome, the taskbar), and Tauri v2 exposes
  // no fullscreen-changed event, so the state is re-read from the window on
  // the events a real transition produces. The disposer ends every listener,
  // and the flag change re-runs the React -> window effect above only when the
  // value actually differs (the ref guard), so this can never ping-pong.
  useEffect(() => {
    let disposed = false;
    let dispose: (() => void) | null = null;
    void syncWindowFullscreenState((fullscreen) => {
      if (disposed) return;
      setIsPlayerFullscreen((prev) =>
        prev === fullscreen ? prev : fullscreen,
      );
    }).then((d) => {
      if (disposed) d();
      else dispose = d;
    });
    return () => {
      disposed = true;
      dispose?.();
      dispose = null;
    };
  }, []);
  useNowPlayingShortcuts({
    isOpen: isNowPlayingOpen,
    onClose: stableHandleCloseNowPlaying,
    isFullscreen: isPlayerFullscreen,
    onExitFullscreen: stableHandleExitFullscreen,
  });

  // Single global player keydown registry (transport, seek, volume, video
  // controls). Escape stays with useNowPlayingShortcuts above — the registry
  // deliberately ignores it. The callbacks are the exact ones the PlayerBar /
  // NowPlaying controls already use, so keyboard and buttons cannot drift.
  // The SAME context object feeds the D2b video context menu: one wiring, two
  // consumers, so a command can never mean different things per surface.
  const playerCommandContext: PlayerCommandContext = {
    audio: AudioController.getInstance(),
    isFullscreen: isPlayerFullscreen,
    toggleFullscreen: stableHandleToggleFullscreen,
    toggleQueue: stableHandleToggleQueue,
    isQueueOpen,
    selectTrack: stableHandleSelectTrack,
    togglePlay: stableHandleTogglePlay,
    next: stableHandleNextTrack,
    previous: stableHandlePrevTrack,
    togglePlayMode: stableHandleTogglePlayMode,
    setPlayMode: handleSetPlayMode,
    // Slice 1 (C): one activity seam for every surface. runPlayerCommand
    // notifies it once per executed command, so a shortcut still fires exactly
    // once and only reveals as a side effect — no second keydown listener and
    // no redefined shortcut.
    onActivity: combinedActivity,
    enterPip,
    togglePip: () => {
      // Ctrl+P: one chord, two directions. `enterPip`/`returnFromPip` each
      // guard their own state, so the branch reads the same mirror those
      // guards use (the rendered state can lag a pending async transition).
      togglePip();
    },
  };
  usePlayerCommands(playerCommandContext);

  // Right-click on the LEGACY HWND video host (event from video_host.rs) still
  // opens the native context menu. Under the in-process libmpv renderer that
  // host is never created (video_host_acquire short-circuits), so the event
  // cannot fire there — this is the legacy path, kept untouched. The current
  // renderer's right-click is the React handler in NowPlayingView.
  useVideoContextMenu({ ctx: playerCommandContext, isVideoActive });

  // Slice 2: the DrPlay video menu. ONE hook owns BOTH entry points (the bar's
  // More button and right-click on the video area), so the entries, the icons,
  // the submenus and the dispatch path cannot drift between them. Its open
  // state drives the chrome suspension that Slice 1 wired to the native-menu
  // promise: `setMenuOpen` reveals + suspends on open and restarts a FRESH
  // 1000ms countdown on close. Both callbacks below are stable, so the
  // memoized NowPlayingView is not invalidated on every App render.
  const videoMenu = useVideoMenu({
    ctx: playerCommandContext,
    isFullscreen: isPlayerFullscreen,
    onMenuOpenChange: setMenuOpen,
  });
  const { open: openVideoMenu } = videoMenu;

  // Cursor auto-hide: only while the NowPlaying overlay shows a video. Suspended
  // while the video menu or Media Info dialog is open. The hook owns the timer,
  // listeners and native cursor visibility; App just feeds it the gates.
  const autoHideCursor = useAutoHideCursor({
    enabled: isNowPlayingOpen && isVideoActive,
    suspended: videoMenu.isOpen || isMediaInfoOpen,
  });
  useEffect(() => {
    revealCursorRef.current = autoHideCursor.revealCursor;
  }, [autoHideCursor.revealCursor]);
  const stableOpenVideoMenuAtPoint = useCallback(
    (x: number, y: number) => {
      openVideoMenu("full", { kind: "point", x, y });
    },
    [openVideoMenu],
  );

  // Player-ui bus: commands that need a React effect instead of an mpv call.
  // Subscribed once (App is the only owner of the dialog/toast surfaces).
  useEffect(() => {
    return onPlayerUi((event) => {
      if (event.kind === "media-info") {
        setIsMediaInfoOpen(true);
        return;
      }
      if (event.kind === "toast") {
        if (event.payload.variant === "success") {
          showSuccessToast(event.payload.message);
        } else {
          showErrorToast(event.payload.message);
        }
      }
    });
  }, []);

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
