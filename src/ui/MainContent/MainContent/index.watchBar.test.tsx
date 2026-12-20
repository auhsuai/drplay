// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, waitFor } from "@testing-library/react";
import { MainContent } from "./index";
import type { DriveItem } from "../../../types";
import { setWatchBarLocationVisible } from "../../../utils/displaySettings";

// My Drive wiring: MainContent builds the per-row entries, the shared hook does
// ONE bulk IDB read for the whole listing, and the per-id percentage reaches
// SongCard's existing watchProgress prop. Virtualizer/explorer are mocked with
// the same harness as MainContent.searchSort.test.tsx so this slice only
// exercises the bar plumbing.
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(({ count }: { count: number }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, i) => ({
        index: i,
        key: i,
        size: 92,
        start: i * 92,
      })),
    getTotalSize: () => count * 92,
    measureElement: vi.fn(),
    scrollToIndex: vi.fn(),
    containerRef: { current: document.createElement("div") },
  })),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => null,
}));

vi.mock("../../../db/db", () => ({
  db: { files: { toArray: vi.fn() } },
}));

vi.mock("../../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
  clearPrefetchedStreams: vi.fn(),
}));

vi.mock("../../../utils/normalizeText", () => ({
  normalizeText: (s: string) => s.toLowerCase(),
}));

const mocks = vi.hoisted(() => ({
  useDriveExplorer: vi.fn(),
  getWatchPositions: vi.fn(),
}));

vi.mock("../../../hooks/useDriveExplorer", () => ({
  useDriveExplorer: mocks.useDriveExplorer,
}));

vi.mock("../../../utils/history", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../utils/history")>();
  return {
    ...actual,
    getWatchPositions: mocks.getWatchPositions,
  };
});

// Surfaces the bar input per row; the real card's paint is covered by its own
// tests (and is deliberately not touched by this slice).
vi.mock("../components/SongCard", () => ({
  SongCard: ({
    item,
    watchProgress,
  }: {
    item: DriveItem;
    watchProgress?: number | undefined;
  }) => (
    <div
      data-testid="song-card"
      data-item-id={item.id}
      data-watch-progress={String(watchProgress)}
    />
  ),
}));

vi.mock("../../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: () => null,
  MOVE_PICKER_OPEN_ATTR: "data-move-picker-open",
}));

const ITEMS: DriveItem[] = [
  {
    id: "audio-1",
    title: "Song",
    isFolder: false,
    trackInfo: {
      id: "audio-1",
      title: "Song",
      artist: "",
      streamUrl: "",
      originalName: "song.mp3",
    },
  },
  {
    id: "video-1",
    title: "Movie",
    isFolder: false,
    trackInfo: {
      id: "video-1",
      title: "Movie",
      artist: "",
      streamUrl: "",
      originalName: "movie.mp4",
    },
  },
];

function makeExplorerState(overrides: Record<string, unknown> = {}) {
  return {
    searchQuery: "",
    setSearchQuery: vi.fn(),
    searchMode: "global" as "global" | "recursive" | "folder",
    setSearchMode: vi.fn(),
    searchSort: { field: "relevance", dir: "desc" },
    setSearchSort: vi.fn(),
    currentPage: 1,
    setCurrentPage: vi.fn(),
    totalPages: 1,
    currentItems: ITEMS,
    filteredItems: ITEMS,
    isSelectionMode: false,
    setIsSelectionMode: vi.fn(),
    selectedIds: new Set<string>(),
    setSelectedIds: vi.fn(),
    isCreatingFolder: false,
    isBulkOperating: false,
    handleCreateFolder: vi.fn(),
    handleBulkDelete: vi.fn(),
    handleBulkMove: vi.fn(),
    isVirtualRoot: false,
    ...overrides,
  };
}

const baseProps = {
  activeTab: "My Drive" as const,
  onPlay: vi.fn(),
  isLoading: false,
  onOpenFolder: vi.fn(),
  onBack: vi.fn(),
  hasHistory: false,
  folderHistory: [] as { id: string; name: string }[],
  currentFolderName: "Root",
  onBreadcrumbClick: vi.fn(),
  token: "tok",
  currentFolderId: "root",
  onRefresh: vi.fn(),
  currentTrack: null,
  sortOption: "name",
  onSortChange: vi.fn(),
};

function barOf(container: HTMLElement, id: string): string | null | undefined {
  const card = container.querySelector<HTMLElement>(`[data-item-id="${id}"]`);
  return card?.getAttribute("data-watch-progress");
}

beforeEach(() => {
  localStorage.clear();
  mocks.useDriveExplorer.mockReturnValue(makeExplorerState());
  mocks.getWatchPositions.mockResolvedValue(
    new Map([
      ["audio-1", { watchPosition: 30, watchDuration: 120 }],
      ["video-1", { watchPosition: 60, watchDuration: 120 }],
    ]),
  );
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  vi.clearAllMocks();
});

describe("MainContent watch bar (My Drive)", () => {
  it("gives each row its own percentage by default", async () => {
    const { container } = render(<MainContent {...baseProps} />);

    await waitFor(() => {
      expect(barOf(container, "audio-1")).toBe("25");
    });
    expect(barOf(container, "video-1")).toBe("50");
    // ONE bulk read for the whole listing, not one per row.
    expect(mocks.getWatchPositions).toHaveBeenCalledTimes(1);
    expect(mocks.getWatchPositions.mock.calls[0]?.[0]).toEqual([
      "audio-1",
      "video-1",
    ]);
  });

  it("passes no bar at all when the My Drive location is off", async () => {
    localStorage.setItem("drplay_watch_bar_my_drive", "false");
    const { container } = render(<MainContent {...baseProps} />);

    await waitFor(() => {
      expect(mocks.getWatchPositions).toHaveBeenCalled();
    });
    expect(barOf(container, "audio-1")).toBe("undefined");
    expect(barOf(container, "video-1")).toBe("undefined");
  });

  it("audio off drops only the audio row", async () => {
    localStorage.setItem("drplay_watch_bar_audio", "false");
    const { container } = render(<MainContent {...baseProps} />);

    await waitFor(() => {
      expect(barOf(container, "video-1")).toBe("50");
    });
    expect(barOf(container, "audio-1")).toBe("undefined");
  });

  it("reacts to the My Drive toggle flipped while mounted", async () => {
    const { container } = render(<MainContent {...baseProps} />);

    await waitFor(() => {
      expect(barOf(container, "audio-1")).toBe("25");
    });

    act(() => {
      setWatchBarLocationVisible("myDrive", false);
    });

    await waitFor(() => {
      expect(barOf(container, "audio-1")).toBe("undefined");
    });
  });
});
