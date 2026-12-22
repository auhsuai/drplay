// @vitest-environment jsdom
import type { CapturedListen, FakeAudio } from "./pipStateTestUtils";
import {
  activatePip,
  bufferedRanges,
  lastStatePayload,
  mocks,
} from "./pipStateTestUtils";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import App from "./index";
import { PIP_EVENTS } from "../lib/pipWindow";
import {
  __resetSkipSegmentsStoreForTest,
  useSkipSegmentsStore,
} from "../store/skipSegmentsStore";
import type { ActiveSkipSegment } from "../utils/skipSegments/types";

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
 * Skip segments across the PiP boundary (P7).
 *
 * The PiP window cannot read the skip store (separate webview, no `usePlayer`),
 * so `publishPipState` must FLATTEN the store into the payload, and the two new
 * actions must run the ONE pair of writers that owns skip state. This block uses
 * the real store (only `useAudio`/`usePlayer` are mocked here) so the assertions
 * describe what the PiP window would actually receive.
 */
describe("publishPipState + skip actions (P7)", () => {
  const SEGMENT_LIMIT = 100;

  function segment(index: number): ActiveSkipSegment {
    return {
      id: `seg-${String(index)}`,
      scope: { kind: "file", trackId: "video-1" },
      start: index * 2,
      end: index * 2 + 1,
      category: "sponsor",
      enabled: true,
      createdAt: 0,
      updatedAt: 0,
      source: "file",
    };
  }

  beforeEach(() => {
    mocks.emitTo.mockClear();
    mocks.retryCurrentTrack.mockClear();
    mocks.audio.seek.mockClear();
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
    __resetSkipSegmentsStoreForTest();
  });

  afterEach(() => {
    cleanup();
    __resetSkipSegmentsStoreForTest();
  });

  it("publishes segments as PLAIN {id,start,end,category} objects", async () => {
    useSkipSegmentsStore.getState().setResolved("video-1", [segment(1)]);

    await activatePip();

    const payload = lastStatePayload();
    expect(payload.skipSegments).toEqual([
      { id: "seg-1", start: 2, end: 3, category: "sponsor" },
    ]); // The wire must not carry storage bookkeeping: `scope` holds a discriminated
    // union the PiP document has no way to interpret, and the timestamps exist
    // only for sync.
    for (const entry of payload.skipSegments ?? []) {
      expect(Object.keys(entry).sort()).toEqual([
        "category",
        "end",
        "id",
        "start",
      ]);
    }
    expect(payload.skipPrompt).toBeNull();
    // No `first-audio` for this load: the PiP rail must not offer a pressable
    // skip over a track that has not produced audio yet.
    expect(payload.canSkip).toBe(false);
  });

  it("publishes the prompt from the store", async () => {
    const resolved = segment(1);
    useSkipSegmentsStore.getState().setResolved("video-1", [resolved]);
    useSkipSegmentsStore.getState().setPrompt(resolved);

    await activatePip();

    const payload = lastStatePayload();
    expect(payload.skipPrompt).toEqual({
      id: "seg-1",
      start: 2,
      end: 3,
      category: "sponsor",
      label: undefined,
    });
  });

  /**
   * Chapter candidates reach the store's `segments` list (the ONE list the player
   * acts on), but they must NOT reach the PiP rail as bands.
   *
   * The PiP rail paints a chapter from its OWN `chapters` array â€” the only list
   * that knows the title and which chapters never paint â€” and once a segment is
   * flattened for the wire it is indistinguishable from a hand-drawn range. So
   * publishing candidates here would draw every metadata band twice.
   */
  it("does NOT publish chapter candidates as skip segments (the PiP rail draws them from chapters)", async () => {
    useSkipSegmentsStore.getState().setResolved("video-1", [
      segment(1),
      {
        ...segment(2),
        id: "chapter:video-1:0:intro",
        source: "chapter",
      },
    ]);

    await activatePip();

    const payload = lastStatePayload();
    expect(payload.skipSegments).toEqual([
      { id: "seg-1", start: 2, end: 3, category: "sponsor" },
    ]);
  });

  /**
   * ... but the PROMPT is not a band: whichever candidate is offered must reach
   * the PiP pill, chapter or not. Skipping it is the same action, and the id we
   * minted already round-trips to `dismissSkip`.
   */
  it("publishes a CHAPTER candidate as the prompt", async () => {
    const chapterCandidate: ActiveSkipSegment = {
      ...segment(2),
      id: "chapter:video-1:0:intro",
      start: 0,
      end: 26,
      category: "intro",
      source: "chapter",
    };
    useSkipSegmentsStore.getState().setResolved("video-1", [chapterCandidate]);
    useSkipSegmentsStore.getState().setPrompt(chapterCandidate);

    await activatePip();

    const payload = lastStatePayload();
    expect(payload.skipSegments).toEqual([]);
    expect(payload.skipPrompt).toEqual({
      id: "chapter:video-1:0:intro",
      start: 0,
      end: 26,
      category: "intro",
      label: undefined,
    });
  });

  it("publishes canSkip only after the engine reports real audio", async () => {
    useSkipSegmentsStore.getState().setResolved("video-1", [segment(1)]);

    await activatePip();
    expect(lastStatePayload().canSkip).toBe(false);

    // `first-audio` proof arrives for this load, then a publish picks it up.
    useSkipSegmentsStore.getState().markRealPlayback();
    await act(async () => {
      useSkipSegmentsStore.getState().setPrompt(segment(1));
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(lastStatePayload().canSkip).toBe(true);
    });
  });

  it("caps the published list so a pathological library cannot bloat every publish", async () => {
    useSkipSegmentsStore.getState().setResolved(
      "video-1",
      Array.from({ length: SEGMENT_LIMIT + 25 }, (_, index) => segment(index)),
    );

    await activatePip();

    // 125 stored, 100 on the wire. The warn-once is not asserted here: this
    // harness runs the REAL errorLog module (it is not mocked in this file), so
    // there is no spy to read it from. The cap is the part that matters for the
    // wire; the reporting path is exercised by this test (it runs) and covered
    // by the truncation branch's own logging.
    expect(lastStatePayload().skipSegments).toHaveLength(SEGMENT_LIMIT);
  });

  it("runs skipPromptNow and republishes with the prompt cleared", async () => {
    const resolved = segment(5);
    useSkipSegmentsStore.getState().setResolved("video-1", [resolved]);
    useSkipSegmentsStore.getState().setPrompt(resolved);

    await activatePip();
    const before = lastStatePayload();
    expect(before.skipPrompt).not.toBeNull();

    const handler = mocks.listenHandlers.get(PIP_EVENTS.action);
    if (handler === undefined) throw new Error("expected a pip-action handler");
    await act(async () => {
      handler({ payload: { action: "skipSegment" } });
      await Promise.resolve();
    });

    // The ONE writer of skip state ran: engine seek to the segment END
    // (segment(5) spans [10, 11); jumping to its start would not skip it).
    expect(mocks.audio.seek).toHaveBeenCalledWith(11);
    await waitFor(() => {
      const payload = lastStatePayload();
      expect(payload.skipPrompt).toBeNull();
    });
  });

  it("ignores both skip actions while PiP is not active", async () => {
    const resolved = segment(5);
    useSkipSegmentsStore.getState().setResolved("video-1", [resolved]);
    useSkipSegmentsStore.getState().setPrompt(resolved);

    render(<App />);
    await waitFor(() => {
      expect(mocks.commandContext.value).not.toBeNull();
    });
    const handler = mocks.listenHandlers.get(PIP_EVENTS.action);
    if (handler === undefined) throw new Error("expected a pip-action handler");

    await act(async () => {
      handler({ payload: { action: "skipSegment" } });
      handler({ payload: { action: "dismissSkip" } });
      await Promise.resolve();
    });

    // A stale PiP window must not move the playhead.
    expect(mocks.audio.seek).not.toHaveBeenCalled();
    expect(useSkipSegmentsStore.getState().activePrompt).toBe(resolved);
  });
});
