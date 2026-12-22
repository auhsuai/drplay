// @vitest-environment jsdom
import type { CapturedListen, FakeAudio } from "./pipStateTestUtils";
import {
  activatePip,
  bufferedRanges,
  mocks,
  statePayloads,
} from "./pipStateTestUtils";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./index";
import { PIP_EVENTS } from "../lib/pipWindow";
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

describe("pip-action retry (Slice 1/3)", () => {
  beforeEach(() => {
    mocks.emitTo.mockClear();
    mocks.retryCurrentTrack.mockClear();
    mocks.listenHandlers.clear();
    mocks.commandContext.value = null;
    mocks.player.value = {
      isDownloading: false,
      // Default = playing, so the pre-existing tests never take enterPip's
      // resume branch (they assert the payload/actions, not playback start).
      isPlaying: true,
      currentTrack: {
        id: "video-1",
        title: "Video",
        artist: "Artist",
        streamUrl: "stream",
        originalName: "movie.mkv",
      },
    };
    mocks.audio.getBufferedImpl = () => bufferedRanges([]);
  });

  afterEach(() => {
    cleanup();
  });

  it("runs the shared retryCurrentTrack and republishes state afterwards", async () => {
    await activatePip();

    const handler = mocks.listenHandlers.get(PIP_EVENTS.action);
    if (handler === undefined) throw new Error("expected a pip-action handler");

    const publishesBefore = statePayloads().length;
    await act(async () => {
      handler({ payload: { action: "retry" } });
      await Promise.resolve();
    });

    expect(mocks.retryCurrentTrack).toHaveBeenCalledTimes(1);
    // retry changes `hasError`, so the handler must NOT sit in the
    // seek/return no-republish branch.
    await waitFor(() => {
      expect(statePayloads().length).toBeGreaterThan(publishesBefore);
    });
  });
});

/**
 * Close is NOT Return. Return brings the user back to the app: it restores and
 * focuses the main window and opens Now Playing, and playback follows them
 * there. Close gives the surface back, PAUSES, and disappears, leaving the main
 * window exactly as the user left it (not shown, not focused, not unminimized,
 * Now Playing not forced open). These tests pin that difference, because "both
 * close the PiP window" makes it very easy to collapse them back into one
 * action later.
 */
describe("pip-action closePip (background close)", () => {
  beforeEach(() => {
    mocks.emitTo.mockClear();
    mocks.retryCurrentTrack.mockClear();
    mocks.openPip.mockClear();
    mocks.requestOwner.mockClear();
    mocks.closePip.mockClear();
    mocks.invoke.mockClear();
    mocks.mainWindow.show.mockClear();
    mocks.mainWindow.unminimize.mockClear();
    mocks.mainWindow.setFocus.mockClear();
    mocks.listenHandlers.clear();
    mocks.commandContext.value = null;
    mocks.audio.pause.mockClear();
    // The real store is used here (only `usePlayer` is mocked), so the Close
    // guard's view of "is it playing" is this flag. Each test starts playing.
    usePlayerStore.setState({ isPlaying: true });
    mocks.player.value = {
      isDownloading: false,
      // Default = playing, so the pre-existing tests never take enterPip's
      // resume branch (they assert the payload/actions, not playback start).
      isPlaying: true,
      currentTrack: {
        id: "video-1",
        title: "Video",
        artist: "Artist",
        streamUrl: "stream",
        originalName: "movie.mkv",
      },
    };
    mocks.audio.getBufferedImpl = () => bufferedRanges([]);
  });

  afterEach(() => {
    cleanup();
    // The real store is global; leaving it playing would leak the Close
    // guard's input into whichever describe runs next.
    usePlayerStore.setState({ isPlaying: false });
  });

  it("retargets the surface to main and closes the window WITHOUT restoring it", async () => {
    await activatePip();
    const handler = mocks.listenHandlers.get(PIP_EVENTS.action);
    if (handler === undefined) throw new Error("expected a pip-action handler");

    await act(async () => {
      handler({ payload: { action: "closePip" } });
      await Promise.resolve();
    });

    expect(mocks.invoke).toHaveBeenCalledWith(
      "video_surface_retarget_to_main_cmd",
    );
    await waitFor(() => {
      expect(mocks.closePip).toHaveBeenCalledTimes(1);
    });
    // The whole point of a separate Close: the main window is left alone.
    expect(mocks.mainWindow.show).not.toHaveBeenCalled();
    expect(mocks.mainWindow.unminimize).not.toHaveBeenCalled();
    expect(mocks.mainWindow.setFocus).not.toHaveBeenCalled();
  });

  it("does not republish pip-state (no republish group, like seek/return)", async () => {
    await activatePip();
    const handler = mocks.listenHandlers.get(PIP_EVENTS.action);
    if (handler === undefined) throw new Error("expected a pip-action handler");

    const publishesBefore = statePayloads().length;
    await act(async () => {
      handler({ payload: { action: "closePip" } });
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(mocks.closePip).toHaveBeenCalledTimes(1);
    });

    // Give the deferred republish (setTimeout 0) a chance to run before
    // asserting its absence.
    await act(async () => {
      await new Promise((resolve) => window.setTimeout(resolve, 0));
    });
    expect(statePayloads().length).toBe(publishesBefore);
  });

  it("is a no-op when PiP is not active", async () => {
    render(<App />);
    await waitFor(() => {
      expect(mocks.commandContext.value).not.toBeNull();
    });
    const handler = mocks.listenHandlers.get(PIP_EVENTS.action);
    if (handler === undefined) throw new Error("expected a pip-action handler");

    await act(async () => {
      handler({ payload: { action: "closePip" } });
      await Promise.resolve();
    });

    expect(mocks.invoke).not.toHaveBeenCalledWith(
      "video_surface_retarget_to_main_cmd",
    );
    expect(mocks.closePip).not.toHaveBeenCalled();
  });

  it("pauses playback when closing a playing video", async () => {
    usePlayerStore.setState({ isPlaying: true });
    await activatePip();
    const handler = mocks.listenHandlers.get(PIP_EVENTS.action);
    if (handler === undefined) throw new Error("expected a pip-action handler");

    await act(async () => {
      handler({ payload: { action: "closePip" } });
      await Promise.resolve();
    });

    // Both halves of "the video will not keep playing": the engine stops, and
    // the store flag the whole app reads agrees. A store-only flip would leave
    // mpv audible with a Play icon everywhere.
    expect(mocks.audio.pause).toHaveBeenCalledTimes(1);
    expect(usePlayerStore.getState().isPlaying).toBe(false);
    await waitFor(() => {
      expect(mocks.closePip).toHaveBeenCalledTimes(1);
    });
  });

  it("does not issue a pause (nor start playback) when closing a paused video", async () => {
    usePlayerStore.setState({ isPlaying: false });
    mocks.player.value.isPlaying = false;
    await activatePip();
    // enterPip resumes a paused video through `handleTogglePlay`, so clear the
    // entry-side call before asserting on what Close itself does.
    mocks.handleTogglePlay.mockClear();
    mocks.audio.pause.mockClear();
    const handler = mocks.listenHandlers.get(PIP_EVENTS.action);
    if (handler === undefined) throw new Error("expected a pip-action handler");

    await act(async () => {
      handler({ payload: { action: "closePip" } });
      await Promise.resolve();
    });

    // Closing an already-paused video must be a no-op for playback. This is
    // the regression a bare `handleTogglePlay()` would introduce: a toggle
    // would START the video the user just dismissed.
    expect(mocks.audio.pause).not.toHaveBeenCalled();
    expect(mocks.handleTogglePlay).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().isPlaying).toBe(false);
    await waitFor(() => {
      expect(mocks.closePip).toHaveBeenCalledTimes(1);
    });
  });

  it("keeps playing when the user returns instead of closing", async () => {
    usePlayerStore.setState({ isPlaying: true });
    await activatePip();
    const handler = mocks.listenHandlers.get(PIP_EVENTS.action);
    if (handler === undefined) throw new Error("expected a pip-action handler");

    await act(async () => {
      handler({ payload: { action: "return" } });
      await Promise.resolve();
    });

    // Return is "bring me back to the app", not "stop watching": the picture
    // and the sound follow the user, so no pause may be issued here.
    expect(mocks.audio.pause).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().isPlaying).toBe(true);
    await waitFor(() => {
      expect(mocks.closePip).toHaveBeenCalledTimes(1);
    });
  });
});
