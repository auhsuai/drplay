import { useState, useCallback, useRef, useEffect } from "react";
import { invoke } from "@tauri-apps/api/core";
import { LoginGate } from "./ui/LoginGate";
import { FolderSelectionGate } from "./ui/FolderSelectionGate";
import { TrashGate } from "./ui/TrashGate";
import { NowPlayingOverlay } from "./ui/NowPlayingOverlay";
import { captureError } from "./utils/errorLog";
import { clearAllMetadataCache } from "./utils/metadata";
import {
  ROOT_FOLDER_ID,
  MY_DRIVE_TAB,
  TABS,
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "./utils/driveConstants";
import { useShallow } from "zustand/react/shallow";
import { TabContentRouter } from "./ui/layouts/TabContentRouter";
import { AppShell, isShellLocked } from "./ui/layouts/AppShell";
import { DEBUG_EVENTS, onDebugEvent } from "./ui/debug/debugEvents";

import "./App.css";

import { db } from "./db/db";
import { clearSessionState } from "./utils/sessionCleanup";
import {
  deriveActiveUserProfile,
  isTelegramAccountId,
} from "./utils/accountIds";
import {
  loadSidebarOpenState,
  saveSidebarOpenState,
} from "./utils/sidebarState";

import { useAuth } from "./hooks/useAuth";
import { usePlayer } from "./hooks/usePlayer";
import { useDrive } from "./hooks/useDrive";
import { useTheme } from "./hooks/useTheme";

import { useServiceWorker } from "./hooks/useServiceWorker";
import { useAppGlobalEvents } from "./hooks/useAppGlobalEvents";
import { useTelegramPremiumNotice } from "./hooks/useTelegramPremiumNotice";
import { useSkipSegmentsSync } from "./hooks/useSkipSegmentsSync";
import { useAccountSync } from "./hooks/useAccountSync";
import { useDriveStore } from "./store/driveStore";
import { usePlayerStore } from "./store/playerStore";
import { useLocateFile } from "./hooks/useLocateFile";
import { usePipController } from "./hooks/usePipController";
import { useAppPlayerBindings } from "./hooks/useAppPlayerBindings";
import { useNowPlayingShortcuts } from "./ui/NowPlaying/hooks/useNowPlayingShortcuts";
import { usePlayerCommands } from "./player/usePlayerCommands";
import { hydrateOverrides } from "./player/commands/shortcuts/activeOverrides";
import { useFullscreenChrome } from "./player/useFullscreenChrome";
import { useAutoHideCursor } from "./player/useAutoHideCursor";
import {
  applyWindowFullscreen,
  syncWindowFullscreenState,
} from "./player/windowFullscreen";
import { useVideoContextMenu } from "./player/useVideoContextMenu";
import { useVideoMenu } from "./player/useVideoMenu";
import { VideoMenu } from "./ui/components/MoreMenu/VideoMenu";
import { onPlayerUi } from "./player/playerUiBus";
import type { PlayerCommandContext } from "./player/commands";
import { MediaInfoDialog } from "./ui/NowPlaying/components/MediaInfoDialog";
import { SkipSegmentsDialog } from "./ui/components/SkipSegmentsDialog";
import { UploadDropZone } from "./ui/components/UploadDropZone";
import { SyncRestorePrompt } from "./ui/SyncRestorePrompt";
import { AudioController } from "./lib/AudioController";
import { ensureVideoHostAcquired } from "./lib/videoHost";
import { classifyMediaKind, MEDIA_KIND_VIDEO } from "./utils/mediaKind";
import { showErrorToast, showSuccessToast } from "./utils/simpleToast";

import type { TabKey } from "./types";

import {
  DB_NAV_STATE_KEY,
  LS_CURRENT_FOLDER_ID,
  LS_CURRENT_FOLDER_NAME,
  LS_FOLDER_HISTORY,
  LS_ROOT_FOLDER,
  loadMinimizeToTrayState,
  saveMinimizeToTrayState,
} from "./appUiState";
import {
  ROOT_FOLDERS_KEY,
  ROOT_FOLDERS_UPDATED_KEY,
  safeLocalStorageRemove,
} from "./utils/storageKeys";

export { loadMinimizeToTrayState };

function App() {
  const [activeTab, setActiveTab] = useState<TabKey>(TABS.home);
  const { theme, setTheme } = useTheme();
  const [showTrashScreen, setShowTrashScreen] = useState(false);
  // Bumped by the folder gate's "couldn't load" Retry: useDrive threads it into
  // the init effect's dependency array so the retry re-runs the SAME init path
  // instead of a bespoke reload.
  const [configReloadNonce, setConfigReloadNonce] = useState(0);

  // setAppRootFolder is produced by useDrive() BELOW, while the logout cleanup
  // callback above runs at logout time. A ref bridges the TDZ (the callback
  // must not touch a `const` declared later in the component body).
  const setAppRootFolderRef = useRef<(folderId: string | null) => void>(
    () => {},
  );

  const {
    isLoggedIn,
    isAuthHydrated,
    accessToken,
    userProfile,
    googleConnected,
    googleProfile,
    telegramConnected,
    telegramProfile,
    activeAccountId,
    connectGoogleAccount,
    connectTelegramSuccess,
    disconnectGoogle,
    disconnectTelegram,
    switchActiveAccount,
    handleLoginSuccess,
    handleLogout,
  } = useAuth(() => {
    // Each key goes through the SSOT helper independently: a blocked storage
    // (SecurityError) on one key must not skip the cleanup of the other three
    // (partial cleanup would leak the previous account's folder state).
    // Only LEGACY unscoped keys are removed here: account-scoped root/nav/sort
    // keys (root::<accountId> etc.) are preserved so switching back to a
    // previously used account still finds its own library config.
    safeLocalStorageRemove(LS_ROOT_FOLDER, "logout-cleanup", "App");
    safeLocalStorageRemove(ROOT_FOLDERS_KEY, "logout-cleanup", "App");
    safeLocalStorageRemove(ROOT_FOLDERS_UPDATED_KEY, "logout-cleanup", "App");
    safeLocalStorageRemove(LS_CURRENT_FOLDER_ID, "logout-cleanup", "App");
    safeLocalStorageRemove(LS_CURRENT_FOLDER_NAME, "logout-cleanup", "App");
    safeLocalStorageRemove(LS_FOLDER_HISTORY, "logout-cleanup", "App");
    // Legacy unscoped nav row only; scoped drplay_nav_state::<accountId> rows
    // belong to their accounts and are preserved.
    db.syncState.delete(DB_NAV_STATE_KEY).catch(
      (e: unknown) =>
        void captureError({
          source: "App",
          message: `logout-cleanup-failed: ${e instanceof Error ? e.message : String(e)}`,
          kind: "logout-cleanup-failed",
        }),
    );
    clearSessionState();
    setAppRootFolderRef.current(null);
    useDriveStore.getState().setRootFolders([]);
  });

  // Google Drive gates only apply when a Google token exists and the active
  // account is not Telegram (Telegram-only/active Telegram must stay usable
  // without opening the Drive folder picker).
  const googleDriveEnabled =
    accessToken !== null && !isTelegramAccountId(activeAccountId);

  // Sidebar bottom profile follows the active library account, not the
  // primary (first-connected) display profile.
  const activeUserProfile = deriveActiveUserProfile({
    activeAccountId,
    googleConnected,
    googleProfile,
    telegramConnected,
    telegramProfile,
    fallbackProfile: userProfile,
  });

  // Sidebar sign-out acts on the active account only, reusing the per-source
  // disconnect handlers from Settings (single-source Google falls back to full
  // logout inside disconnectGoogle).
  const handleSignOutActiveAccount = useCallback(() => {
    if (isTelegramAccountId(activeAccountId)) {
      void disconnectTelegram();
      return;
    }
    if (googleConnected) {
      void disconnectGoogle();
      return;
    }
    if (telegramConnected) {
      void disconnectTelegram();
      return;
    }
    void handleLogout();
  }, [
    activeAccountId,
    googleConnected,
    telegramConnected,
    disconnectGoogle,
    disconnectTelegram,
    handleLogout,
  ]);

  // In-memory metadata caches are keyed by bare fileId; drop them on active
  // account switch so another account cannot read the previous account's mem
  // entries before the persisted (account-scoped) rows answer.
  useEffect(() => {
    clearAllMetadataCache();
  }, [activeAccountId]);

  // Initialize service worker; pass the access token so the SW learns it on
  // login/refresh/logout (it keeps its own in-memory copy, see useServiceWorker).
  useServiceWorker(accessToken);

  // Keep the skip-segment document inside the shared `drplay_config.json` in
  // sync with Drive. Mounted once, here, so it lives for the whole signed-in
  // session: the local store stays authoritative and this only makes the
  // changes of one device reach the others.
  useSkipSegmentsSync(accessToken);

  // Account sync (settings / history / collections across devices). Mounted for
  // the whole signed-in session: the hook owns the schedule (auto = timers and
  // listeners, manual = buttons only) and no-ops entirely while the feature is
  // switched off or the user is signed out.
  useAccountSync(accessToken);

  // Global window events (Focus, blur, contextmenu, auth-logout). handleLogout
  // is async; errors are handled internally by useAuth (each step is wrapped),
  // so this stays fire-and-forget via the stable wrapper below.
  const onGlobalLogout = useCallback(() => {
    void handleLogout();
  }, [handleLogout]);
  useAppGlobalEvents(onGlobalLogout);
  useTelegramPremiumNotice();

  const {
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
  } = useDrive(isLoggedIn, accessToken, configReloadNonce);

  const { setIsLoadingTracks, isLoadingTracks } = useDriveStore(
    useShallow((s) => ({
      setIsLoadingTracks: s.setIsLoadingTracks,
      isLoadingTracks: s.isLoadingTracks,
    })),
  );
  // DEV-only debug trigger (Ctrl+Shift+D panel → "Loading / MainContent"):
  // forces the My Drive skeleton through the same store flag useDrive flips
  // during a real folder fetch (App is the store owner; MainContent merely
  // receives the derived prop). Placed AFTER the useDriveStore destructure
  // above — the effect body must not touch a `const` declared later (TDZ).
  // Other SKELETON targets (trash/folders/home) are handled inside their own
  // views. onDebugEvent no-ops in production builds; the listener never runs
  // there.
  useEffect(() => {
    return onDebugEvent(DEBUG_EVENTS.SKELETON, (detail) => {
      if (detail.target === "main-content") {
        setIsLoadingTracks(true);
      }
    });
  }, [setIsLoadingTracks]);
  // Locate File Logic
  const { highlightedFileId } = useLocateFile(
    accessToken,
    currentFolderId,
    setCurrentFolderId,
    setCurrentFolderName,
    setFolderHistory,
    setActiveTab,
    setIsLoadingTracks,
  );

  const {
    currentTrack,
    isPlaying,
    isDownloading,
    playMode,
    handlePlayTrack: playerPlayTrack,
    handleNextTrack,
    handlePrevTrack,
    handleTogglePlay,
    pausePlaybackIfPlaying,
    handleTogglePlayMode,
    handleSetPlayMode,
    loadNonce,
  } = usePlayer(accessToken);

  // Entering Audio Editor (workspace or dashboard share this activeTab) stops
  // any main player playback through the player's canonical pause path. It is
  // a transition-only trigger: leaving editor or staying on it never resumes
  // or re-pauses, and the helper itself is a no-op when already paused.
  const previousActiveTabRef = useRef<TabKey>(activeTab);
  useEffect(() => {
    const previousTab = previousActiveTabRef.current;
    previousActiveTabRef.current = activeTab;
    if (previousTab !== TABS.audioEditor && activeTab === TABS.audioEditor) {
      pausePlaybackIfPlaying();
    }
  }, [activeTab, pausePlaybackIfPlaying]);

  const isVideoActive =
    currentTrack !== null &&
    classifyMediaKind(currentTrack.originalName ?? currentTrack.title) ===
      MEDIA_KIND_VIDEO;

  const errorInfo = usePlayerStore((state) => state.errorInfo);
  const hasError = errorInfo !== null;

  const [showFolderSelection, setShowFolderSelection] = useState(false);
  // Lazy initializer (read once on mount, no default-flash): stored state is
  // kept across launches; first launch (no key) defaults to OPEN, the opposite
  // of the old hardcoded collapsed default. 'false' is the only collapsing
  // value; anything else (missing/corrupt) opens — see sidebarState.
  const [isSidebarOpen, setIsSidebarOpen] = useState(loadSidebarOpenState);
  const [isNowPlayingOpen, setIsNowPlayingOpen] = useState(false);
  // Player fullscreen (TASK 1). A REFINEMENT of the overlay, not a second
  // surface: it is owned here so the Escape handler can peel exactly one
  // layer (fullscreen -> overlay -> nothing), and it never reaches Rust or
  // mpv — the native host stays inside the app window either way.
  // Player fullscreen (TASK 1). A REFINEMENT of the overlay, not a second
  // surface: it is owned here so the Escape handler can peel exactly one
  // layer (fullscreen -> overlay -> nothing), and it never reaches Rust or
  // mpv — the native host stays inside the app window either way.
  //
  // Slice 1: this flag now also drives the REAL window fullscreen
  // (applyWindowFullscreen below), so "fullscreen" means the OS window is
  // fullscreen, not just a bigger video area in the same window.
  const [isPlayerFullscreen, setIsPlayerFullscreen] = useState(false);
  const [isQueueOpen, setIsQueueOpen] = useState(false);
  const [minimizeToTray, setMinimizeToTray] = useState(loadMinimizeToTrayState);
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
      // Re-clicking the active My Drive tab lands on the configured root view
      // (multi-root -> virtual list; single-root -> app root, legacy). A tab
      // SWITCH keeps the currently open folder, like before.
      if (activeTab === tab && tab === TABS.myDrive) {
        const isMultiRoot = rootFolders.length > 1;
        setCurrentFolderId(
          isMultiRoot ? VIRTUAL_ROOT_ID : appRootFolder || ROOT_FOLDER_ID,
        );
        setCurrentFolderName(isMultiRoot ? VIRTUAL_ROOT_NAME : MY_DRIVE_TAB);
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
