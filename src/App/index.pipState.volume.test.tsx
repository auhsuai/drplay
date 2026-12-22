// @vitest-environment jsdom
import type { CapturedListen, FakeAudio } from "./pipStateTestUtils";
import { activatePip, bufferedRanges, mocks } from "./pipStateTestUtils";
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PIP_EVENTS } from "../lib/pipWindow";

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
 * The PiP volume rail is a SECOND view of the one engine value. PlayerBar and
 * NowPlaying own local volume state and only re-read it on a `volume-changed`
 * announcement from the player-ui bus, so a PiP-driven write that stays silent
 * leaves those sliders showing the old level (visible drift, and a wrong icon).
 * Keyboard chords already announce; these tests pin that the PiP path does too,
 * and that the announcement carries the state that actually LANDED (the
 * setVolume branch may auto-unmute first) rather than the raw payload.
 */
describe("pip-action volume announcements", () => {
  beforeEach(() => {
    mocks.emitTo.mockClear();
    mocks.emitPlayerUi.mockClear();
    mocks.audio.setVolume.mockClear();
    mocks.audio.toggleMute.mockClear();
    // Each test starts from the engine defaults ("half volume, unmuted") so a
    // mute left behind by the previous test cannot change what is asserted.
    mocks.audio.engine.volume = 0.5;
    mocks.audio.engine.muted = false;
    mocks.listenHandlers.clear();
    mocks.commandContext.value = null;
    mocks.player.value = {
      isDownloading: false,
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

  async function sendAction(payload: Record<string, unknown>): Promise<void> {
    await activatePip();
    const handler = mocks.listenHandlers.get(PIP_EVENTS.action);
    if (handler === undefined) throw new Error("expected a pip-action handler");
    await act(async () => {
      handler({ payload });
      await Promise.resolve();
    });
  }

  it("announces the volume a PiP setVolume wrote, so the main sliders follow", async () => {
    await sendAction({ action: "setVolume", payload: 0.42 });

    expect(mocks.audio.setVolume).toHaveBeenCalledWith(0.42);
    // 0.42 read back from the (clamped) engine, not the raw payload.
    expect(mocks.emitPlayerUi).toHaveBeenCalledWith("volume-changed", {
      volume: 0.42,
      muted: false,
    });
  });

  it("announces the engine's landed mute state after a PiP toggleMute", async () => {
    await sendAction({ action: "toggleMute" });

    // The fake engine flips and returns the flag, so the landed state is known:
    // unmuted -> muted.
    expect(mocks.audio.toggleMute).toHaveBeenCalledTimes(1);
    expect(mocks.audio.engine.muted).toBe(true);
    expect(mocks.emitPlayerUi).toHaveBeenCalledWith("volume-changed", {
      volume: 0.5,
      muted: true,
    });
  });

  it("announces muted:false when setVolume auto-unmutes a muted engine", async () => {
    mocks.audio.engine.muted = true;

    await sendAction({ action: "setVolume", payload: 0.5 });

    // A non-zero level while muted unmutes first: the payload was 0.5 and the
    // mute flag flips inside this same branch, which is why the announcement
    // must re-read the engine instead of trusting the request.
    expect(mocks.audio.toggleMute).toHaveBeenCalledTimes(1);
    expect(mocks.emitPlayerUi).toHaveBeenCalledWith("volume-changed", {
      volume: 0.5,
      muted: false,
    });
  });
});
