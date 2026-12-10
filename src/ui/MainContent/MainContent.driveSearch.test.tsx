// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MainContent } from "./MainContent";
import type { DriveItem } from "../../types";

// S6: the result list must say WHICH source answered — "already searching Drive
// on top of the synced library", "includes Drive matches", "couldn't search
// Drive" — and must admit losses (hidden / incomplete) instead of presenting a
// partial set as everything. Explorer is mocked (same harness as
// MainContent.searchStatus.test.tsx) and `t` returns the key so assertions read
// as i18n keys.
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

vi.mock("../../db/db", () => ({
  db: { files: { toArray: vi.fn() } },
}));

vi.mock("../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
  clearPrefetchedStreams: vi.fn(),
}));

vi.mock("../../utils/normalizeText", () => ({
  normalizeText: (s: string) => s.toLowerCase(),
}));

const { useDriveExplorerMock } = vi.hoisted(() => ({
  useDriveExplorerMock: vi.fn(),
}));

vi.mock("../../hooks/useDriveExplorer", () => ({
  useDriveExplorer: useDriveExplorerMock,
}));

vi.mock("./components/SongCard", () => ({
  SongCard: ({ item }: { item: DriveItem }) => (
    <div data-testid="song-card" data-item-id={item.id} />
  ),
}));

vi.mock("../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: () => null,
  MOVE_PICKER_OPEN_ATTR: "data-move-picker-open",
}));

function makeItems(n: number): DriveItem[] {
  return Array.from({ length: n }, (_, i) => ({
    id: `id${String(i)}`,
    title: `Song ${String(i)}`,
    isFolder: false,
    trackInfo: {
      id: `id${String(i)}`,
      title: `Song ${String(i)}`,
      artist: "",
      streamUrl: "",
      size: 1000,
      originalName: `song${String(i)}.mp3`,
    },
  }));
}

// Mirrors the real useDriveExplorer return shape. The S-03..S-05 and S6 members
// are deliberately NOT in the base object: the backward-compat test reuses this
// exact shape to prove the component tolerates explorers that predate them.
function makeExplorerState(overrides: Record<string, unknown> = {}) {
  return {
    searchQuery: "",
    setSearchQuery: vi.fn(),
    searchMode: "global" as "global" | "recursive",
    setSearchMode: vi.fn(),
    searchSort: { field: "relevance", dir: "desc" } as {
      field: "relevance" | "name" | "modifiedTime" | "size";
      dir: "asc" | "desc";
    },
    setSearchSort: vi.fn(),
    currentPage: 1,
    setCurrentPage: vi.fn(),
    totalPages: 1,
    currentItems: makeItems(3),
    filteredItems: makeItems(3),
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

// An active search whose settled local half is empty: exactly the frame where
// the Drive band matters (the list itself renders "no results").
function searchingExplorer(overrides: Record<string, unknown> = {}) {
  return makeExplorerState({
    searchQuery: "song",
    searchStatus: "success",
    hasSearchQuery: true,
    currentItems: [],
    filteredItems: [],
    ...overrides,
  });
}

describe("MainContent Drive search source band (S6)", () => {
  beforeEach(() => {
    baseProps.onSortChange = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("pending Drive search shows the searching-Drive line", () => {
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({ driveSearchStatus: "pending" }),
    );
    render(<MainContent {...baseProps} />);

    expect(screen.getByText("drive.searching_drive")).toBeTruthy();
    expect(screen.queryByText("drive.search_drive_included")).toBeNull();
    expect(screen.queryByText("drive.search_drive_error")).toBeNull();
  });

  it("success with Drive matches included says so and never claims it is still searching", () => {
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({ driveSearchStatus: "success", driveSearchCount: 2 }),
    );
    render(<MainContent {...baseProps} />);

    expect(screen.getByText("drive.search_drive_included")).toBeTruthy();
    expect(screen.queryByText("drive.searching_drive")).toBeNull();
    expect(screen.queryByText("drive.search_drive_error")).toBeNull();
  });

  it("a failed Drive search is informational (not an error state for the local results)", () => {
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({ driveSearchStatus: "error" }),
    );
    render(<MainContent {...baseProps} />);

    expect(screen.getByText("drive.search_drive_error")).toBeTruthy();
    expect(screen.queryByText("drive.searching_drive")).toBeNull();
    expect(screen.queryByText("drive.search_drive_included")).toBeNull();
  });

  it("idle Drive search renders no source line", () => {
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({ driveSearchStatus: "idle" }),
    );
    render(<MainContent {...baseProps} />);

    expect(screen.queryByText("drive.searching_drive")).toBeNull();
    expect(screen.queryByText("drive.search_drive_included")).toBeNull();
    expect(screen.queryByText("drive.search_drive_error")).toBeNull();
  });

  it("success with zero Drive matches renders no source line", () => {
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({ driveSearchStatus: "success", driveSearchCount: 0 }),
    );
    render(<MainContent {...baseProps} />);

    expect(screen.queryByText("drive.searching_drive")).toBeNull();
    expect(screen.queryByText("drive.search_drive_included")).toBeNull();
    expect(screen.queryByText("drive.search_drive_error")).toBeNull();
  });

  it("hidden Drive matches are disclosed as a secondary line", () => {
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({
        driveSearchStatus: "success",
        driveSearchCount: 1,
        driveSearchHidden: 3,
      }),
    );
    render(<MainContent {...baseProps} />);

    expect(screen.getByText("drive.search_drive_included")).toBeTruthy();
    expect(screen.getByText("drive.search_drive_hidden")).toBeTruthy();
  });

  it("an incomplete Drive page is disclosed as a secondary line", () => {
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({
        driveSearchStatus: "success",
        driveSearchCount: 1,
        driveSearchIncomplete: true,
      }),
    );
    render(<MainContent {...baseProps} />);

    expect(screen.getByText("drive.search_drive_incomplete")).toBeTruthy();
  });

  it("no query means no source band, even when the Drive half is pending", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "",
        hasSearchQuery: false,
        driveSearchStatus: "pending",
        driveSearchCount: 2,
        driveSearchHidden: 3,
        driveSearchIncomplete: true,
      }),
    );
    render(<MainContent {...baseProps} />);

    expect(screen.queryByText("drive.searching_drive")).toBeNull();
    expect(screen.queryByText("drive.search_drive_included")).toBeNull();
    expect(screen.queryByText("drive.search_drive_error")).toBeNull();
    expect(screen.queryByText("drive.search_drive_hidden")).toBeNull();
    expect(screen.queryByText("drive.search_drive_incomplete")).toBeNull();
  });

  it("backward compat: an explorer without the S6 fields renders unchanged", () => {
    // makeExplorerState() with no overrides is the pre-S6 mock shape.
    useDriveExplorerMock.mockReturnValue(
      searchingExplorer({ searchQuery: "song" }),
    );

    expect(() => render(<MainContent {...baseProps} />)).not.toThrow();
    expect(screen.getByText("drive.no_search_results")).toBeTruthy();
    expect(screen.queryByText("drive.searching_drive")).toBeNull();
    expect(screen.queryByText("drive.search_drive_included")).toBeNull();
  });
});
