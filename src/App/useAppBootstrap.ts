import { useCallback, useEffect, useRef, useState } from "react";
import { captureError } from "../utils/errorLog";
import { clearAllMetadataCache } from "../utils/metadata";
import { TABS } from "../utils/driveConstants";
import { useShallow } from "zustand/react/shallow";
import { DEBUG_EVENTS, onDebugEvent } from "../ui/debug/debugEvents";

import { db } from "../db/db";
import { clearSessionState } from "../utils/sessionCleanup";
import {
  deriveActiveUserProfile,
  isTelegramAccountId,
} from "../utils/accountIds";
import { loadSidebarOpenState } from "../utils/sidebarState";

import { useAuth } from "../hooks/useAuth";
import { usePlayer } from "../hooks/usePlayer";
import { useDrive } from "../hooks/useDrive";
import { useTheme } from "../hooks/useTheme";

import { useServiceWorker } from "../hooks/useServiceWorker";
import { useAppGlobalEvents } from "../hooks/useAppGlobalEvents";
import { useTelegramPremiumNotice } from "../hooks/useTelegramPremiumNotice";
import { useSkipSegmentsSync } from "../hooks/useSkipSegmentsSync";
import { useAccountSync } from "../hooks/useAccountSync";
import { useDriveStore } from "../store/driveStore";
import { usePlayerStore } from "../store/playerStore";
import { readPlayerFullscreenState } from "../player/windowFullscreen";
import { useLocateFile } from "../hooks/useLocateFile";
import {
  clearLocateReturnContext,
  consumeLocateReturnContext,
  requestLocateTabScrollRestore,
  type LocateReturnContext,
} from "../utils/locateReturn";
import { classifyMediaKind, MEDIA_KIND_VIDEO } from "../utils/mediaKind";

import type { TabKey } from "../types";

import {
  DB_NAV_STATE_KEY,
  LS_CURRENT_FOLDER_ID,
  LS_CURRENT_FOLDER_NAME,
  LS_FOLDER_HISTORY,
  LS_ROOT_FOLDER,
  loadMinimizeToTrayState,
} from "../appUiState";
import {
  ROOT_FOLDERS_KEY,
  ROOT_FOLDERS_UPDATED_KEY,
  safeLocalStorageRemove,
} from "../utils/storageKeys";

export function useAppBootstrap() {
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
    clearLocateReturnContext();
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
  const { highlightedFileId, clearHighlightedFile } = useLocateFile(
    accessToken,
    currentFolderId,
    setCurrentFolderId,
    setCurrentFolderName,
    setFolderHistory,
    setActiveTab,
    setIsLoadingTracks,
    activeTab,
  );

  // First Esc/Backspace after a locate: consume the saved origin once and
  // apply the tab + folder/history back (My Drive view state is restored by
  // MainContent from the returned context).
  const restoreLocateOrigin = useCallback((): LocateReturnContext | null => {
    const context = consumeLocateReturnContext();
    if (context === null) return null;
    clearHighlightedFile();
    setCurrentFolderId(context.currentFolderId);
    setCurrentFolderName(context.currentFolderName);
    setFolderHistory(context.folderHistory);
    setSortOption(context.sortOption);
    if (context.sourceScrollTop !== null) {
      requestLocateTabScrollRestore(context.activeTab, context.sourceScrollTop);
    }
    setActiveTab(context.activeTab);
    return context;
  }, [
    clearHighlightedFile,
    setActiveTab,
    setCurrentFolderId,
    setCurrentFolderName,
    setFolderHistory,
    setSortOption,
  ]);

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
  const [isPlayerFullscreen, setIsPlayerFullscreen] = useState(
    readPlayerFullscreenState,
  );
  const [isQueueOpen, setIsQueueOpen] = useState(false);
  const [minimizeToTray, setMinimizeToTray] = useState(loadMinimizeToTrayState);

  return {
    activeTab,
    setActiveTab,
    theme,
    setTheme,
    showTrashScreen,
    setShowTrashScreen,
    configReloadNonce,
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
    clearHighlightedFile,
    restoreLocateOrigin,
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
  };
}
