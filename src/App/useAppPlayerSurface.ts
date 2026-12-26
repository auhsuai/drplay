import { useCallback, useEffect, useRef, useState } from "react";
import { usePipController } from "../hooks/usePipController";
import { useAppPlayerBindings } from "../hooks/useAppPlayerBindings";
import { useNowPlayingShortcuts } from "../ui/NowPlaying/hooks/useNowPlayingShortcuts";
import { usePlayerCommands } from "../player/usePlayerCommands";
import { useFullscreenChrome } from "../player/useFullscreenChrome";
import { useAutoHideCursor } from "../player/useAutoHideCursor";
import {
  applyWindowFullscreen,
  syncWindowFullscreenState,
  writePlayerFullscreenState,
} from "../player/windowFullscreen";
import { useVideoContextMenu } from "../player/useVideoContextMenu";
import { useVideoMenu } from "../player/useVideoMenu";
import { onPlayerUi } from "../player/playerUiBus";
import type { PlayerCommandContext } from "../player/commands";
import { AudioController } from "../lib/AudioController";
import { showErrorToast, showSuccessToast } from "../utils/simpleToast";
import type { useAppBootstrap } from "./useAppBootstrap";

type AppBootstrap = ReturnType<typeof useAppBootstrap>;

export type AppPlayerSurfaceInput = Pick<
  AppBootstrap,
  | "activeTab"
  | "currentTrack"
  | "isPlaying"
  | "isDownloading"
  | "isVideoActive"
  | "hasError"
  | "loadNonce"
  | "handleTogglePlay"
  | "handleNextTrack"
  | "handlePrevTrack"
  | "handleTogglePlayMode"
  | "playerPlayTrack"
  | "handleSetPlayMode"
  | "isNowPlayingOpen"
  | "setIsNowPlayingOpen"
  | "isPlayerFullscreen"
  | "setIsPlayerFullscreen"
  | "isQueueOpen"
  | "setIsQueueOpen"
>;

export function useAppPlayerSurface(input: AppPlayerSurfaceInput) {
  // Media Information dialog (D2b): owned here because the player-ui bus
  // (PLAYER_MEDIA_INFO command) and the menu both open it.
  const [isMediaInfoOpen, setIsMediaInfoOpen] = useState(false);
  const handleCloseMediaInfo = useCallback(() => {
    setIsMediaInfoOpen(false);
  }, []);

  const {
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
  } = input;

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
      paused: !isPlaying,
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

  // Fullscreen survives a WebView reload only if we seed the per-page state
  // (sessionStorage) and wait for the window's real `isFullscreen()` before
  // applying React -> window. Otherwise the fresh React default `false` races
  // the still-fullscreen Tauri window and exits/flickers it on reload.
  useEffect(() => {
    writePlayerFullscreenState(isPlayerFullscreen);
  }, [isPlayerFullscreen]);

  // Real (OS) fullscreen, React -> window. `lastAppliedFullscreenRef` tracks
  // the last window truth/request; null until the initial `isFullscreen()`
  // read resolves, so the first commit never applies a stale default.
  const lastAppliedFullscreenRef = useRef<boolean | null>(null);
  useEffect(() => {
    if (
      lastAppliedFullscreenRef.current === null ||
      lastAppliedFullscreenRef.current === isPlayerFullscreen
    ) {
      return;
    }
    lastAppliedFullscreenRef.current = isPlayerFullscreen;
    void applyWindowFullscreen(isPlayerFullscreen);
  }, [isPlayerFullscreen]);

  // Real fullscreen, window -> React. The user can leave fullscreen without
  // React (Esc, F11, the OS window chrome, the taskbar), and Tauri v2 exposes
  // no fullscreen-changed event, so the state is re-read from the window on
  // the events a real transition produces. The disposer ends every listener,
  // and mirroring the window truth into the ref prevents a ping-pong with the
  // React -> window effect above.
  useEffect(() => {
    let disposed = false;
    let dispose: (() => void) | null = null;
    void syncWindowFullscreenState((fullscreen) => {
      if (disposed) return;
      lastAppliedFullscreenRef.current = fullscreen;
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
  }, [setIsPlayerFullscreen]);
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
  // while the video menu or Media Info dialog is open, and while playback is
  // paused. The hook owns the timer, listeners and native cursor visibility;
  // App just feeds it the gates.
  const autoHideCursor = useAutoHideCursor({
    enabled: isNowPlayingOpen && isVideoActive,
    suspended: videoMenu.isOpen || isMediaInfoOpen,
    paused: !isPlaying,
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

  return {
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
    stableHandleExitFullscreen,
    stableHandleToggleQueue,
    stableHandleCloseQueue,
    handlePlayTrack,
    isPipActive,
    chromeVisible,
    revealChrome,
    chromeHoverHandlers,
    videoMenu,
    stableOpenVideoMenuAtPoint,
  };
}
