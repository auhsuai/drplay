// @vitest-environment jsdom
import type { CapturedListen, FakeAudio } from "./pipStateTestUtils";
import {
  RETARGET_TO_PIP,
  activatePip,
  bufferedRanges,
  mocks,
} from "./pipStateTestUtils";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./index";
import {
  MENU_IDS,
  runMenuEntry,
  type VideoMenuSnapshot,
} from "../player/menuModel";
import type { PlayerCommandContext } from "../player/commands";

const toastMock = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));
vi.mock("../utils/simpleToast", () => toastMock);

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

describe("Ctrl+P togglePip (player command context)", () => {
  beforeEach(() => {
    mocks.emitTo.mockClear();
    mocks.openPip.mockClear();
    mocks.requestOwner.mockClear();
    mocks.closePip.mockClear();
    mocks.invoke.mockClear();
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

  it("opens PiP when not active", async () => {
    render(<App />);
    await waitFor(() => {
      expect(mocks.commandContext.value).not.toBeNull();
    });
    const context = mocks.commandContext.value;
    if (context === null) throw new Error("expected player command context");
    expect(typeof context["togglePip"]).toBe("function");

    await act(async () => {
      (context["togglePip"] as () => void)();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(mocks.openPip).toHaveBeenCalledTimes(1);
    });
    expect(mocks.closePip).not.toHaveBeenCalled();
  });

  it("returns from PiP when already active (guarded by isPipActiveRef)", async () => {
    await activatePip();
    const context = mocks.commandContext.value;
    if (context === null) throw new Error("expected player command context");

    await act(async () => {
      (context["togglePip"] as () => void)();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(mocks.closePip).toHaveBeenCalledTimes(1);
    });
    // The same chord must not open a second PiP window.
    expect(mocks.openPip).toHaveBeenCalledTimes(1);
  });
});

describe("enterPip spawns the engine before retargeting", () => {
  /**
   * Helper: the invocation order for one Tauri command, or `undefined` when it
   * was never invoked. Ordering across awaits can only be asserted on
   * `invocationCallOrder` (a monotonic global counter), not on call indices.
   */
  function orderOf(command: string): number | undefined {
    const index = mocks.invoke.mock.calls.findIndex(
      (call) => call[0] === command,
    );
    if (index < 0) return undefined;
    return mocks.invoke.mock.invocationCallOrder[index];
  }

  beforeEach(() => {
    mocks.emitTo.mockClear();
    mocks.openPip.mockClear();
    mocks.requestOwner.mockClear();
    mocks.closePip.mockClear();
    // mockReset (not mockClear) so a per-test mockImplementation â€” including a
    // rejecting one â€” can never leak into the next test; the reset restores the
    // shared default, which resolves the hand-offs to `"retargeted"`.
    mocks.resetInvoke();
    mocks.listenHandlers.clear();
    mocks.commandContext.value = null;
    mocks.handleTogglePlay.mockClear();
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

  async function callEnterPip(): Promise<void> {
    render(<App />);
    await waitFor(() => {
      expect(mocks.commandContext.value).not.toBeNull();
    });
    const context = mocks.commandContext.value;
    if (context === null) throw new Error("expected player command context");
    await act(async () => {
      (context["enterPip"] as () => void)();
      await Promise.resolve();
    });
  }

  it("calls mpv_spawn before the retarget (the surface must exist first)", async () => {
    // A fresh session has no engine, so ACTIVE_SURFACE is empty and
    // video_surface_retarget fails with "no active render surface to retarget".
    // Spawning first is what makes entering PiP work without ever playing.
    await callEnterPip();

    const spawnOrder = orderOf("mpv_spawn");
    const retargetOrder = orderOf(RETARGET_TO_PIP);
    if (spawnOrder === undefined) {
      throw new Error(
        "expected enterPip to spawn the engine before retargeting",
      );
    }
    expect(retargetOrder).toBeDefined();
    expect(spawnOrder).toBeLessThan(retargetOrder as number);
  });

  it("does not spawn before the PiP window is ready", async () => {
    await callEnterPip();

    const spawnOrder = orderOf("mpv_spawn");
    const openOrder = mocks.openPip.mock.invocationCallOrder[0];
    if (spawnOrder === undefined || openOrder === undefined) {
      throw new Error("expected both the open and the spawn to have run");
    }
    // Spawning is an engine boot, so it must not start before there is a
    // window to hand the surface to â€” the order is open, spawn, retarget.
    expect(spawnOrder).toBeGreaterThan(openOrder);
  });

  it("still completes when mpv_spawn rejects (spawn failure is not fatal)", async () => {
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "mpv_spawn") {
        return Promise.reject(new Error("engine boot refused"));
      }
      return mocks.defaultInvoke(command);
    });

    // Must not throw out of enterPip.
    await callEnterPip();

    // The hand-off continues: the retarget still runs and no rollback close is
    // attempted, so the user keeps the window rather than losing both.
    await waitFor(() => {
      expect(mocks.openPip).toHaveBeenCalledTimes(1);
    });
    expect(orderOf(RETARGET_TO_PIP)).toBeDefined();
    expect(mocks.closePip).not.toHaveBeenCalled();
  });
});

/**
 * PiP is a video PRESENTATION, so entering it paused would hand over a surface
 * with no frames â€” the black/looks-broken window users reported on a fresh
 * app. `enterPip` therefore resumes through the same `handleTogglePlay` the
 * Play button uses (full intent/queue bookkeeping, not a raw engine call).
 *
 * WHEN it resumes matters as much as WHETHER: the resume must land only after
 * the window is open, the surface retargeted and ownership acknowledged.
 * Playing any earlier paints the first frames into the MAIN window and then
 * moves them to PiP â€” visible as a jump. The direction is decided by
 * `isPlaying`; when already playing nothing extra may fire, otherwise every
 * PiP entry would restart the download/intent lane.
 */
describe("enterPip resumes a paused video before handing over", () => {
  beforeEach(() => {
    mocks.emitTo.mockClear();
    mocks.openPip.mockClear();
    mocks.requestOwner.mockClear();
    mocks.closePip.mockClear();
    mocks.invoke.mockClear();
    mocks.listenHandlers.clear();
    mocks.commandContext.value = null;
    mocks.handleTogglePlay.mockClear();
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

  async function callEnterPip(): Promise<void> {
    render(<App />);
    await waitFor(() => {
      expect(mocks.commandContext.value).not.toBeNull();
    });
    const context = mocks.commandContext.value;
    if (context === null) throw new Error("expected player command context");
    await act(async () => {
      (context["enterPip"] as () => void)();
      await Promise.resolve();
    });
  }

  it("starts playback when the video was never started or is paused", async () => {
    mocks.player.value.isPlaying = false;

    await callEnterPip();

    expect(mocks.handleTogglePlay).toHaveBeenCalledTimes(1);
    // The resume must not stop the hand-off: PiP still opens.
    await waitFor(() => {
      expect(mocks.openPip).toHaveBeenCalledTimes(1);
    });
  });

  it("resumes only AFTER the floating window is fully up", async () => {
    mocks.player.value.isPlaying = false;

    await callEnterPip();
    await waitFor(() => {
      expect(mocks.handleTogglePlay).toHaveBeenCalledTimes(1);
    });

    // The ORDER is the whole point of the fix: starting playback before the
    // retarget paints the first frames in the MAIN window and then rips them
    // across to PiP, which the user sees as a jump/flicker. Ordering is
    // asserted on invocationCallOrder (a monotonic global counter) because the
    // calls themselves are spread across awaits.
    const playOrder = mocks.handleTogglePlay.mock.invocationCallOrder[0];
    const openOrder = mocks.openPip.mock.invocationCallOrder[0];
    // requestPipOwner is retried at most once; the LAST call is the one that
    // had to succeed before the window counts as up.
    const ownerOrders = mocks.requestOwner.mock.invocationCallOrder;
    const ownerOrder = ownerOrders[ownerOrders.length - 1];
    if (
      playOrder === undefined ||
      openOrder === undefined ||
      ownerOrder === undefined
    ) {
      throw new Error("expected all three PiP entry steps to have run");
    }

    expect(playOrder).toBeGreaterThan(openOrder);
    expect(playOrder).toBeGreaterThan(ownerOrder);
  });

  it("does not resume when entering PiP failed (no window to play into)", async () => {
    mocks.player.value.isPlaying = false;
    mocks.openPip.mockRejectedValueOnce(new Error("pip window refused"));

    await callEnterPip();

    // The resume lives after the window is up, so a failed open must leave
    // playback untouched â€” the user stays exactly where they were.
    expect(mocks.handleTogglePlay).not.toHaveBeenCalled();
  });

  it("does not touch playback when the video is already playing", async () => {
    mocks.player.value.isPlaying = true;

    await callEnterPip();

    expect(mocks.handleTogglePlay).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(mocks.openPip).toHaveBeenCalledTimes(1);
    });
  });
});

describe("PiP engine gate (legacy engine disabled)", () => {
  function mockEngineStatus(engine: "libmpv" | "legacy" | "unavailable"): void {
    mocks.invoke.mockImplementation((command: string) => {
      if (command === "get_mpv_fallback_status") {
        return Promise.resolve({
          stage: "notInstalled",
          engine,
          pinnedVersion: "test",
        });
      }
      return mocks.defaultInvoke(command);
    });
  }

  function commandsCalled(): string[] {
    return (
      mocks.invoke.mock.calls as unknown as Array<[string, unknown?]>
    ).map((call) => call[0]);
  }

  beforeEach(() => {
    mocks.emitTo.mockClear();
    mocks.openPip.mockClear();
    mocks.requestOwner.mockClear();
    mocks.closePip.mockClear();
    mocks.resetInvoke();
    mocks.listenHandlers.clear();
    mocks.commandContext.value = null;
    toastMock.showErrorToast.mockClear();
    toastMock.showSuccessToast.mockClear();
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

  async function renderAndGetContext(): Promise<Record<string, unknown>> {
    render(<App />);
    await waitFor(() => {
      expect(mocks.commandContext.value).not.toBeNull();
    });
    const context = mocks.commandContext.value;
    if (context === null) throw new Error("expected player command context");
    return context;
  }

  it("legacy enterPip toasts and never opens the window or retargets", async () => {
    mockEngineStatus("legacy");
    const context = await renderAndGetContext();

    await act(async () => {
      (context["enterPip"] as () => void)();
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(toastMock.showErrorToast).toHaveBeenCalledWith(
        "Picture-in-Picture isn't available with the legacy playback engine.",
      );
    });
    expect(mocks.openPip).not.toHaveBeenCalled();
    expect(mocks.requestOwner).not.toHaveBeenCalled();
    expect(mocks.emitTo).not.toHaveBeenCalled();
    expect(commandsCalled()).not.toContain(RETARGET_TO_PIP);
    expect(commandsCalled()).not.toContain("mpv_spawn");
  });

  it("legacy Ctrl+P togglePip is blocked as well", async () => {
    mockEngineStatus("legacy");
    const context = await renderAndGetContext();

    await act(async () => {
      (context["togglePip"] as () => void)();
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(toastMock.showErrorToast).toHaveBeenCalledWith(
        "Picture-in-Picture isn't available with the legacy playback engine.",
      );
    });
    expect(mocks.openPip).not.toHaveBeenCalled();
    expect(commandsCalled()).not.toContain(RETARGET_TO_PIP);
  });

  it("legacy menu entry menu:pip is guard-blocked before any PiP window work", async () => {
    mockEngineStatus("legacy");
    const context = await renderAndGetContext();

    await act(async () => {
      await runMenuEntry(
        MENU_IDS.pip,
        context as unknown as PlayerCommandContext,
        {} as VideoMenuSnapshot,
      );
      await Promise.resolve();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(toastMock.showErrorToast).toHaveBeenCalledWith(
        "Picture-in-Picture isn't available with the legacy playback engine.",
      );
    });
    expect(mocks.openPip).not.toHaveBeenCalled();
    expect(commandsCalled()).not.toContain(RETARGET_TO_PIP);
  });

  it("libmpv engine keeps the normal open path unchanged", async () => {
    mockEngineStatus("libmpv");
    const context = await renderAndGetContext();

    await act(async () => {
      (context["enterPip"] as () => void)();
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(mocks.openPip).toHaveBeenCalledTimes(1);
    });
    expect(commandsCalled()).toContain(RETARGET_TO_PIP);
    expect(toastMock.showErrorToast).not.toHaveBeenCalled();
  });
});
