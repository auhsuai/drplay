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
import { cleanup, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  __resetSkipSegmentsStoreForTest,
  useSkipSegmentsStore,
} from "../store/skipSegmentsStore";
import type { ClassifiedChapter } from "../utils/chapters/types";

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
 * Chapters across the PiP boundary (the last gap in the chapter feature).
 *
 * `PipSeekBar` already paints chapter bands and names them in its hover
 * read-out, but the PiP document is a separate webview whose copy of the skip
 * store is permanently empty â€” so the ONLY way those bands can appear is the
 * `pip-state` payload. These tests pin the publisher half: what crosses, how
 * often an array identity is allocated, and what happens when a pathological
 * file carries more chapters than the wire should.
 */
describe("publishPipState â€” chapters", () => {
  const CHAPTER_LIMIT = 500;

  /** One classified chapter, in the shape the store holds. */
  function chapter(
    overrides: Partial<ClassifiedChapter> = {},
  ): ClassifiedChapter {
    return {
      title: "Chapter",
      start: 0,
      end: 10,
      duration: 120,
      kind: "intro",
      score: 8,
      reason: "exact:en:intro",
      ...overrides,
    };
  }

  beforeEach(() => {
    mocks.emitTo.mockClear();
    mocks.listenHandlers.clear();
    mocks.commandContext.value = null;
    mocks.player.value = {
      isDownloading: false,
      isPlaying: true,
      currentTrack: fakeVideo("video-1"),
    };
    mocks.audio.getBufferedImpl = () => bufferedRanges([]);
    // The real store is used here (`usePlayer` is the only mocked player seam),
    // so each test starts from a clean per-track slate.
    __resetSkipSegmentsStoreForTest();
  });

  afterEach(() => {
    cleanup();
    __resetSkipSegmentsStoreForTest();
  });

  it("publishes every chapter as PLAIN {start,end,kind,title} â€” main content included", async () => {
    useSkipSegmentsStore.getState().setResolved("video-1", []);
    useSkipSegmentsStore.getState().setChapters("video-1", [
      chapter({ title: "Opening", start: 0, end: 90, kind: "intro" }),
      // `kind: null` is main content: it paints no band, but the hover read-out
      // still has to name the position (see the PipWindowView tooltip tests).
      chapter({ title: "Parte A", start: 90, end: 600, kind: null }),
    ]);

    await activatePip();

    const payload = lastStatePayload();
    expect(payload.chapters).toEqual([
      { start: 0, end: 90, kind: "intro", title: "Opening" },
      { start: 90, end: 600, kind: null, title: "Parte A" },
    ]);
    // Classification evidence (`score`/`reason`) and the track `duration` are
    // main-window facts: the PiP document has no classifier to re-run and no
    // track to compare against, so they must not ride the wire.
    for (const entry of payload.chapters ?? []) {
      expect(Object.keys(entry).sort()).toEqual([
        "end",
        "kind",
        "start",
        "title",
      ]);
    }
  });

  it("publishes chapters: [] when the file has none", async () => {
    useSkipSegmentsStore.getState().setResolved("video-1", []);

    await activatePip();

    expect(lastStatePayload().chapters).toEqual([]);
  });

  it("reuses the SAME array identity while the store list is unchanged", async () => {
    useSkipSegmentsStore.getState().setResolved("video-1", []);
    useSkipSegmentsStore
      .getState()
      .setChapters("video-1", [
        chapter({ title: "Opening", start: 0, end: 90, kind: "intro" }),
      ]);

    await activatePip();
    const first = lastStatePayload().chapters;
    expect(first).toHaveLength(1);
    const publishesBefore = statePayloads().length;
    // ...and a BURST of further publishes must not allocate a new array: the
    // payload itself is a fresh object every tick, so the array is the only
    // thing the PiP view can compare to skip work.
    await waitFor(() => {
      expect(statePayloads().length).toBeGreaterThan(publishesBefore + 1);
    });
    const second = lastStatePayload().chapters;

    expect(second).toBe(first);
  });

  it("rebuilds the array when the store publishes a new chapter list", async () => {
    useSkipSegmentsStore.getState().setResolved("video-1", []);
    useSkipSegmentsStore
      .getState()
      .setChapters("video-1", [
        chapter({ title: "Opening", start: 0, end: 90, kind: "intro" }),
      ]);

    await activatePip();
    const first = lastStatePayload().chapters;

    // A late read landing mid-track writes a NEW list: the identity must move,
    // otherwise the rail would keep painting the old bands forever.
    useSkipSegmentsStore
      .getState()
      .setChapters("video-1", [
        chapter({ title: "Opening", start: 0, end: 90, kind: "intro" }),
        chapter({ title: "Sponsor", start: 300, end: 330, kind: "sponsor" }),
      ]);
    await waitFor(() => {
      expect(lastStatePayload().chapters).toHaveLength(2);
    });

    expect(lastStatePayload().chapters).not.toBe(first);
  });

  it("keeps the OPENING when a file has more chapters than the wire allows", async () => {
    useSkipSegmentsStore.getState().setResolved("video-1", []);
    // `start: index` makes the retained prefix identifiable: chapter N starts
    // at N seconds, so a kept PREFIX must end at CHAPTER_LIMIT - 1.
    useSkipSegmentsStore.getState().setChapters(
      "video-1",
      Array.from({ length: CHAPTER_LIMIT + 25 }, (_, index) =>
        chapter({
          title: `Chapter ${String(index)}`,
          start: index,
          end: index + 1,
          kind: index % 2 === 0 ? "intro" : null,
        }),
      ),
    );

    await activatePip();

    const published = lastStatePayload().chapters ?? [];
    expect(published).toHaveLength(CHAPTER_LIMIT);
    // Truncated from the END, never from the head: the opening of the file
    // (where intros/previously-on segments live) is the part a viewer must
    // never lose, and the tooltip still works for the published range.
    expect(published[0]?.start).toBe(0);
    expect(published[published.length - 1]?.start).toBe(CHAPTER_LIMIT - 1);
  });
});
