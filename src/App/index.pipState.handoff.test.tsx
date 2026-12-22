// @vitest-environment jsdom
import type { CapturedListen, FakeAudio } from "./pipStateTestUtils";
import {
  RETARGET_TO_MAIN,
  activatePip,
  bufferedRanges,
  fakeVideo,
  mocks,
} from "./pipStateTestUtils";
import { act, cleanup, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PIP_EVENTS } from "../lib/pipWindow";
import {
  getVideoHostOwner,
  getVideoPresentationStatus,
  setVideoHostOwner,
  setVideoPresentationStatus,
} from "../lib/videoHost";
import { usePlayerStore } from "../store/playerStore";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invoke,
  // Real src/i18n.ts calls isTauri() during load (tray labels); no Tauri
  // bridge exists in jsdom.
  isTauri: () => false,
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => mocks.mainWindow,
}));

vi.mock("@tauri-apps/api/event", () => ({
  listen: vi.fn((event: string, handler: CapturedListen) => {
    mocks.listenHandlers.set(event, handler);
    return Promise.resolve(() => undefined);
  }),
  emitTo: mocks.emitTo,
  emit: vi.fn(() => Promise.resolve()),
}));

// Keep the REAL protocol constants/shape; only the window lifecycle (which
// would construct a real WebviewWindow in jsdom) is replaced.
vi.mock("../lib/pipWindow", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../lib/pipWindow")>();
  return {
    ...actual,
    openPipWindowAndWaitReady: mocks.openPip,
    requestPipOwner: mocks.requestOwner,
    closePipWindow: mocks.closePip,
    isPipWindowOpen: mocks.isPipWindowOpen,
    releasePipWindow: vi.fn(() => Promise.resolve(true)),
  };
});

vi.mock("../lib/AudioController", () => ({
  AudioController: {
    getInstance: () =>
      ({
        getCurrentTime: () => 12.5,
        getDuration: () => 120,
        getCurrentTrackId: () => "video-1",
        getVolume: () => mocks.audio.engine.volume,
        isMuted: () => mocks.audio.engine.muted,
        getBuffered: () => mocks.audio.getBufferedImpl(),
        on: () => () => undefined,
        seek: mocks.audio.seek,
        setVolume: mocks.audio.setVolume,
        toggleMute: mocks.audio.toggleMute,
        pause: mocks.audio.pause,
        playTrack: () => Promise.resolve(),
      }) satisfies FakeAudio,
  },
}));

// App subscribes to the bus for dialogs/toasts and (after this fix) publishes
// volume changes to it, so the mock keeps both halves: the spy the PiP tests
// assert on and an inert `onPlayerUi` that App can call without crashing.
vi.mock("../player/playerUiBus", () => ({
  emitPlayerUi: mocks.emitPlayerUi,
  onPlayerUi: () => () => undefined,
}));

vi.mock("../utils/playerError", () => ({
  retryCurrentTrack: mocks.retryCurrentTrack,
  resetAdvanceGuard: vi.fn(),
}));

vi.mock("../player/usePlayerCommands", () => ({
  usePlayerCommands: (context: Record<string, unknown>) => {
    mocks.commandContext.value = context;
  },
}));

vi.mock("react-i18next", () => ({
  // Stub the plugin used by src/i18n.ts at module load (reached transitively
  // via MoreMenu â†’ PinMenuItem â†’ utils/pins â†’ syncSettings â†’ i18n).
  initReactI18next: { type: "3rdParty", init: () => undefined },
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));

vi.mock("../hooks/useAuth", () => ({
  useAuth: () => ({
    isLoggedIn: true,
    isAuthHydrated: true,
    accessToken: "tok",
    userProfile: { name: "Test User", email: "t@example.com", picture: "" },
    handleLoginSuccess: vi.fn(),
    handleLogout: vi.fn(),
  }),
}));

vi.mock("../hooks/useDrive", () => ({
  useDrive: () => ({
    appRootFolder: "root",
    rootFolders: [{ id: "root", name: "Root" }],
    isHydrated: true,
    setAppRootFolder: vi.fn(),
    currentFolderId: "root",
    setCurrentFolderId: vi.fn(),
    currentFolderName: "My Drive",
    setCurrentFolderName: vi.fn(),
    folderHistory: [],
    setFolderHistory: vi.fn(),
    sortOption: "name",
    setSortOption: vi.fn(),
    handleOpenFolder: vi.fn(),
    handleBack: vi.fn(),
    handleBreadcrumbClick: vi.fn(),
    commitRootFolders: vi.fn(() => Promise.resolve(true)),
    handleSelectRootFolder: vi.fn(),
  }),
}));

vi.mock("../hooks/usePlayer", () => ({
  usePlayer: () => ({
    currentTrack: mocks.player.value.currentTrack,
    isPlaying: mocks.player.value.isPlaying,
    isDownloading: mocks.player.value.isDownloading,
    playMode: "normal",
    handlePlayTrack: vi.fn(),
    handleNextTrack: vi.fn(),
    handlePrevTrack: vi.fn(),
    handleTogglePlay: mocks.handleTogglePlay,
    pausePlaybackIfPlaying: vi.fn(),
    handleTogglePlayMode: vi.fn(),
    loadNonce: 0,
  }),
}));

vi.mock("../hooks/useTheme", () => ({
  useTheme: () => ({ theme: "dark", setTheme: vi.fn() }),
}));
vi.mock("../hooks/useServiceWorker", () => ({ useServiceWorker: vi.fn() }));
vi.mock("../hooks/useAppGlobalEvents", () => ({
  useAppGlobalEvents: vi.fn(),
}));
vi.mock("../hooks/useLocateFile", () => ({
  useLocateFile: () => ({ highlightedFileId: null }),
}));
vi.mock("../store/driveStore", () => ({
  useDriveStore: Object.assign(
    () => ({ setIsLoadingTracks: vi.fn(), isLoadingTracks: false }),
    { getState: () => ({ setRootFolders: vi.fn() }) },
  ),
}));

vi.mock("../ui/Sidebar/Sidebar", () => ({ Sidebar: () => null }));
vi.mock("../ui/NowPlaying/NowPlayingView", () => ({
  NowPlayingView: () => null,
}));
vi.mock("../ui/NowPlayingOverlay", () => ({ NowPlayingOverlay: () => null }));
vi.mock("../ui/PlayerBar/PlayerBar", () => ({ PlayerBar: () => null }));
vi.mock("../ui/PlayerBar/QueuePanel", () => ({ QueuePanel: () => null }));
vi.mock("../ui/components/MoreMenu/VideoMenu", () => ({
  VideoMenu: () => null,
}));
vi.mock("../ui/layouts/TabContentRouter", () => ({
  TabContentRouter: () => null,
}));
vi.mock("../ui/components/MediaInfoDialog", () => ({
  MediaInfoDialog: () => null,
}));

/**
 * The native hand-off is not best-effort any more. Both Close and Return used
 * to commit their end state (pause, owner â†’ main, destroy the PiP window) even
 * when the retarget had FAILED, which stranded the surface in a window that no
 * longer existed: the user lost the picture and had nothing left to click.
 *
 * These tests pin the contract of the three resolved outcomes plus a rejection,
 * and â€” most importantly â€” that a failed hand-off keeps a recovery surface AND
 * releases the transition guard so the user can simply try again.
 */
describe("PiP surface hand-off outcomes", () => {
  /** What the mock answers for the to-main command. Mutable per attempt. */
  let toMainOutcome: "retargeted" | "rolled_back" | "detached" | Error =
    "retargeted";

  function useHandoffMock(): void {
    mocks.invoke.mockImplementation((command: string) => {
      if (command === RETARGET_TO_MAIN) {
        return toMainOutcome instanceof Error
          ? Promise.reject(toMainOutcome)
          : Promise.resolve<unknown>(toMainOutcome);
      }
      return mocks.defaultInvoke(command);
    });
  }

  beforeEach(() => {
    mocks.emitTo.mockClear();
    mocks.retryCurrentTrack.mockClear();
    mocks.openPip.mockClear();
    mocks.requestOwner.mockClear();
    mocks.closePip.mockClear();
    mocks.mainWindow.show.mockClear();
    mocks.mainWindow.unminimize.mockClear();
    mocks.mainWindow.setFocus.mockClear();
    mocks.audio.pause.mockClear();
    mocks.handleTogglePlay.mockClear();
    mocks.listenHandlers.clear();
    mocks.isPipWindowOpen.mockReset();
    mocks.isPipWindowOpen.mockResolvedValue(true);
    mocks.commandContext.value = null;
    // Module-level mirrors are process-global process state â€” start each case
    // from the same place enterPip leaves them.
    setVideoHostOwner("main");
    setVideoPresentationStatus("healthy");
    usePlayerStore.setState({ isPlaying: true });
    toMainOutcome = "retargeted";
    mocks.resetInvoke();
    useHandoffMock();
    mocks.player.value = {
      isDownloading: false,
      isPlaying: true,
      currentTrack: fakeVideo(),
    };
    mocks.audio.getBufferedImpl = () => bufferedRanges([]);
  });

  afterEach(() => {
    cleanup();
    usePlayerStore.setState({ isPlaying: false });
  });

  async function fireAction(action: string): Promise<void> {
    const handler = mocks.listenHandlers.get(PIP_EVENTS.action);
    if (handler === undefined) throw new Error("expected a pip-action handler");
    await act(async () => {
      handler({ payload: { action } });
      await Promise.resolve();
    });
  }

  function retargetOrder(): number | undefined {
    const index = mocks.invoke.mock.calls.findIndex(
      (call) => call[0] === RETARGET_TO_MAIN,
    );
    if (index < 0) return undefined;
    return mocks.invoke.mock.invocationCallOrder[index];
  }

  it("A: a successful close retargets BEFORE pausing, then commits main", async () => {
    toMainOutcome = "retargeted";
    await activatePip();

    await fireAction("closePip");
    await waitFor(() => {
      expect(mocks.closePip).toHaveBeenCalledTimes(1);
    });

    const handoffOrder = retargetOrder();
    const pauseOrder = mocks.audio.pause.mock.invocationCallOrder[0];
    if (handoffOrder === undefined || pauseOrder === undefined) {
      throw new Error("expected both the hand-off and the pause to have run");
    }
    // The whole fix in one assertion: nothing is committed, stopped or torn
    // down before the native side confirmed the switch.
    expect(handoffOrder).toBeLessThan(pauseOrder);
    expect(mocks.audio.pause).toHaveBeenCalledTimes(1);
    expect(usePlayerStore.getState().isPlaying).toBe(false);
    expect(getVideoHostOwner()).toBe("main");
    expect(getVideoPresentationStatus()).toBe("healthy");
    // Close still leaves the main window exactly where the user left it.
    expect(mocks.mainWindow.show).not.toHaveBeenCalled();
    expect(mocks.mainWindow.unminimize).not.toHaveBeenCalled();
    expect(mocks.mainWindow.setFocus).not.toHaveBeenCalled();
  });

  it("B: rolled back keeps the PiP window, playback and a healthy pipeline", async () => {
    toMainOutcome = "rolled_back";
    await activatePip();

    await fireAction("closePip");
    // Give the whole (failed) transaction a chance to run to completion.
    await waitFor(() => {
      expect(mocks.emitTo).toHaveBeenCalledWith("pip", "pip-surface-refresh");
    });

    expect(mocks.audio.pause).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().isPlaying).toBe(true);
    expect(mocks.closePip).not.toHaveBeenCalled();
    // The native side recreated the previous (PiP) target: still ours.
    expect(getVideoHostOwner()).toBe("pip");
    expect(getVideoPresentationStatus()).toBe("healthy");

    // Guard released: the retry reaches the hand-off again and succeeds.
    toMainOutcome = "retargeted";
    await fireAction("closePip");
    await waitFor(() => {
      expect(mocks.closePip).toHaveBeenCalledTimes(1);
    });
    expect(getVideoHostOwner()).toBe("main");
    expect(mocks.audio.pause).toHaveBeenCalledTimes(1);
  });

  it("C: detached keeps the last confirmed owner and a retry recreates the hand-off", async () => {
    toMainOutcome = "detached";
    await activatePip();

    await fireAction("closePip");
    await waitFor(() => {
      expect(getVideoPresentationStatus()).toBe("detached");
    });

    expect(getVideoHostOwner()).toBe("pip");
    expect(mocks.closePip).not.toHaveBeenCalled();
    expect(mocks.audio.pause).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().isPlaying).toBe(true);

    toMainOutcome = "retargeted";
    await fireAction("closePip");
    await waitFor(() => {
      expect(mocks.closePip).toHaveBeenCalledTimes(1);
    });
    expect(getVideoHostOwner()).toBe("main");
    expect(getVideoPresentationStatus()).toBe("healthy");
    expect(mocks.audio.pause).toHaveBeenCalledTimes(1);
  });

  it("D: a REJECTED retarget is unresolved, and the next close retries", async () => {
    toMainOutcome = new Error("retarget timed out after 5s");
    await activatePip();

    await fireAction("closePip");
    await waitFor(() => {
      expect(getVideoPresentationStatus()).toBe("unresolved");
    });

    // A rejection says nothing about who owns the surface, so nothing may be
    // declared: no owner change, no teardown, no pause.
    expect(getVideoHostOwner()).toBe("pip");
    expect(mocks.closePip).not.toHaveBeenCalled();
    expect(mocks.audio.pause).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().isPlaying).toBe(true);

    toMainOutcome = "retargeted";
    await fireAction("closePip");
    await waitFor(() => {
      expect(mocks.closePip).toHaveBeenCalledTimes(1);
    });
    expect(getVideoHostOwner()).toBe("main");
  });

  it("E: a failed return leaves the app in the background and retries cleanly", async () => {
    toMainOutcome = new Error("render thread stopped");
    await activatePip();

    await fireAction("return");
    await waitFor(() => {
      expect(getVideoPresentationStatus()).toBe("unresolved");
    });

    // Bringing forward a window with no picture would be worse than staying.
    expect(mocks.mainWindow.show).not.toHaveBeenCalled();
    expect(mocks.mainWindow.unminimize).not.toHaveBeenCalled();
    expect(mocks.mainWindow.setFocus).not.toHaveBeenCalled();
    expect(mocks.closePip).not.toHaveBeenCalled();
    expect(mocks.audio.pause).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().isPlaying).toBe(true);
    expect(getVideoHostOwner()).toBe("pip");

    toMainOutcome = "retargeted";
    await fireAction("return");
    await waitFor(() => {
      expect(mocks.closePip).toHaveBeenCalledTimes(1);
    });
    expect(getVideoHostOwner()).toBe("main");
    expect(getVideoPresentationStatus()).toBe("healthy");
    expect(mocks.mainWindow.show).toHaveBeenCalledTimes(1);
    expect(mocks.mainWindow.unminimize).toHaveBeenCalledTimes(1);
    expect(mocks.mainWindow.setFocus).toHaveBeenCalledTimes(1);
    // Return never pauses: the picture follows the user into the app.
    expect(mocks.audio.pause).not.toHaveBeenCalled();
  });

  /**
   * External close (the PiP window vanished: crash, Alt+F4 with a dead main,
   * task manager). The liveness poller runs the recovery, which is the ONE
   * hand-off whose `rolled_back` must NOT be reported as healthy: the native
   * side recreated the PREVIOUS target, and that target is the PiP window that
   * just disappeared â€” a surface presenting into a destroyed HWND works for
   * nobody, exactly like `detached`. Reporting `healthy` there would claim a
   * picture the user does not have.
   *
   * Driven through the real poller (`PIP_WINDOW_POLL_MS` = 1000ms) rather than
   * a copy of the logic: only `isPipWindowOpen` is flipped to false.
   */
  it("external close: rolled_back reports as unresolved and never pauses", async () => {
    toMainOutcome = "rolled_back";
    await activatePip();

    // The window is GONE from this point on; every poll tick sees it.
    mocks.isPipWindowOpen.mockResolvedValue(false);

    await waitFor(
      () => {
        expect(getVideoPresentationStatus()).toBe("unresolved");
      },
      { timeout: 3_000 },
    );

    // Recovery already runs with the window destroyed: nothing to pause, and
    // nothing to close (the close path is for a window that still exists).
    expect(mocks.closePip).not.toHaveBeenCalled();
    expect(mocks.audio.pause).not.toHaveBeenCalled();
    // The user is brought back to the app so the missing picture is visible
    // there, and the owner is main (the recovery's existing behaviour).
    expect(getVideoHostOwner()).toBe("main");
    expect(mocks.mainWindow.show).toHaveBeenCalled();
  });
});
