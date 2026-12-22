// @vitest-environment jsdom
import type { CapturedListen, FakeAudio } from "./pipStateTestUtils";
import {
  activatePip,
  bufferedRanges,
  fakeVideo,
  lastStatePayload,
  mocks,
  statePayloads,
} from "./pipStateTestUtils";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./index";
import { PIP_EVENTS, type PipStatePayload } from "../lib/pipWindow";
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
        getDuration: () => mocks.audio.duration,
        getCurrentTrackId: () => mocks.audio.trackId,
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

describe("publishPipState â€” buffered + isDownloading (Slice 1/3)", () => {
  beforeEach(() => {
    mocks.emitTo.mockClear();
    mocks.retryCurrentTrack.mockClear();
    mocks.openPip.mockClear();
    mocks.requestOwner.mockClear();
    mocks.listenHandlers.clear();
    mocks.commandContext.value = null;
    mocks.audio.duration = 120;
    mocks.audio.trackId = "video-1";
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

  it("publishes buffered as a PLAIN {start,end}[] copied from the engine TimeRanges", async () => {
    mocks.player.value.isDownloading = true;
    mocks.audio.getBufferedImpl = () =>
      bufferedRanges([
        [5, 12],
        [40, 55],
      ]);

    await activatePip();

    const payload = lastStatePayload();
    expect(Array.isArray(payload.buffered)).toBe(true);
    expect(payload.buffered).toEqual([
      { start: 5, end: 12 },
      { start: 40, end: 55 },
    ]);
    // A TimeRanges object would carry start()/end() closures â€” the IPC
    // boundary cannot clone those, so the payload must be pure data: an array
    // of objects with only numeric fields.
    const runtime = payload.buffered as unknown as Record<string, unknown>;
    expect(Array.isArray(payload.buffered)).toBe(true);
    expect(runtime["start"]).toBeUndefined();
    expect(runtime["end"]).toBeUndefined();
    for (const entry of payload.buffered) {
      expect(Object.keys(entry).sort()).toEqual(["end", "start"]);
    }
    expect(payload.isDownloading).toBe(true);
    // The pre-existing fields keep their values.
    expect(payload.currentTime).toBe(12.5);
    expect(payload.duration).toBe(120);
    expect(payload.hasTrack).toBe(true);
    expect(payload.isVideo).toBe(true);
  });

  it("keeps publishing with buffered: [] when getBuffered() throws", async () => {
    mocks.audio.getBufferedImpl = () => {
      throw new Error("engine released mid-publish");
    };

    await activatePip();

    const payload = lastStatePayload();
    expect(payload.buffered).toEqual([]);
    expect(payload.currentTime).toBe(12.5);
    expect(payload.hasTrack).toBe(true);
  });

  it("drops ranges that cannot be drawn (end <= start, NaN)", async () => {
    mocks.audio.getBufferedImpl = () =>
      bufferedRanges([
        [10, 10],
        [20, Number.NaN],
        [0, 30],
        [50, 40],
      ]);

    await activatePip();

    expect(lastStatePayload().buffered).toEqual([{ start: 0, end: 30 }]);
  });

  it("holds the restoreDuration anchor for a small engine duration delta", async () => {
    mocks.player.value.currentTrack = {
      ...fakeVideo("video-1"),
      restoreDuration: 180,
    };
    mocks.audio.trackId = "video-1";
    mocks.audio.duration = 178.5;

    await activatePip();

    // First publish already uses the anchor, never the 178.5 estimate.
    expect(statePayloads()[0]?.duration).toBe(180);
  });

  it("does not leak another track's engine duration into the PiP payload", async () => {
    mocks.player.value.currentTrack = {
      ...fakeVideo("video-1"),
      restoreDuration: 180,
    };
    mocks.audio.trackId = "old-track";
    mocks.audio.duration = 300;

    await activatePip();

    expect(statePayloads()[0]?.duration).toBe(180);
  });

  it("mirrors isDownloading=false from the player store", async () => {
    mocks.player.value.isDownloading = false;

    await activatePip();

    expect(lastStatePayload().isDownloading).toBe(false);
  });
});

/**
 * The PiP window keys its aspect re-apply on the media identity, so the
 * publisher has to carry the STABLE id. Title+duration cannot tell two
 * different items apart when they happen to match (same movie, two cuts).
 */
describe("publishPipState â€” trackId", () => {
  const TRACK_ID_EVENT = PIP_EVENTS.state;

  beforeEach(() => {
    mocks.emitTo.mockClear();
    mocks.retryCurrentTrack.mockClear();
    mocks.openPip.mockClear();
    mocks.requestOwner.mockClear();
    mocks.closePip.mockClear();
    mocks.listenHandlers.clear();
    mocks.commandContext.value = null;
    mocks.audio.duration = 120;
    mocks.audio.trackId = "video-1";
    usePlayerStore.setState({ isPlaying: true });
    mocks.resetInvoke();
    mocks.player.value = {
      isDownloading: false,
      isPlaying: true,
      currentTrack: fakeVideo("video-1"),
    };
    mocks.audio.getBufferedImpl = () => bufferedRanges([]);
  });

  afterEach(() => {
    cleanup();
    usePlayerStore.setState({ isPlaying: false });
  });

  function payloads(): PipStatePayload[] {
    return mocks.emitTo.mock.calls
      .filter((call) => call[0] === "pip" && call[1] === TRACK_ID_EVENT)
      .map((call) => call[2] as PipStatePayload);
  }

  it("forwards the current track id", async () => {
    await activatePip();
    await waitFor(() => {
      expect(lastStatePayload().trackId).toBe("video-1");
    });
  });

  it("carries the NEW id after the current track changes", async () => {
    const view = render(<App />);
    await waitFor(() => {
      expect(mocks.commandContext.value).not.toBeNull();
    });
    const context = mocks.commandContext.value;
    if (context === null) throw new Error("expected player command context");
    await act(async () => {
      (context["enterPip"] as () => void)();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(payloads().length).toBeGreaterThan(0);
    });

    mocks.player.value.currentTrack = fakeVideo("video-2");
    act(() => {
      view.rerender(<App />);
    });

    // The hook republishes because `publishPipState`'s identity changes with
    // `currentTrack`; real timers, so `waitFor` is the right gate.
    await waitFor(() => {
      expect(lastStatePayload().trackId).toBe("video-2");
    });
  });

  it("publishes trackId: null when no track is selected", async () => {
    const view = render(<App />);
    await waitFor(() => {
      expect(mocks.commandContext.value).not.toBeNull();
    });
    const context = mocks.commandContext.value;
    if (context === null) throw new Error("expected player command context");
    await act(async () => {
      (context["enterPip"] as () => void)();
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(lastStatePayload().trackId).toBe("video-1");
    });

    mocks.player.value.currentTrack = null;
    // The mock is only an input to `usePlayer`, so the OLD track keeps being
    // published until App actually re-renders with the new value. Firing the
    // listener without this rerender would assert against a stale payload.
    act(() => {
      view.rerender(<App />);
    });

    await waitFor(() => {
      const nullPayload = payloads().find((entry) => entry.trackId === null);
      expect(nullPayload).toBeDefined();
      expect(nullPayload?.hasTrack).toBe(false);
    });
  });
});
