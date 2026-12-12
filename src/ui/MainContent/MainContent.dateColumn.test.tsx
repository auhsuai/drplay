// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { MainContent } from "./MainContent";
import type { DriveItem } from "../../types";
import { setDateColumnVisible } from "../../utils/displaySettings";

// The My Drive Date column is a per-view display preference (Settings →
// Library display). Hiding it must not touch any other column, must not
// affect the other two recent views, and must apply to an already-mounted
// view without a restart. The Date SORT control survives the hidden column
// (it moves into the header's trailing actions track).
const MY_DRIVE_KEY = "drplay_show_date_my_drive";
const RECENT_FILES_KEY = "drplay_show_date_recent_files";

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

// Surfaces the showDateColumn prop the view hands each row.
vi.mock("./components/SongCard", () => ({
  SongCard: ({
    item,
    showDateColumn,
  }: {
    item: DriveItem;
    showDateColumn?: boolean;
  }) => (
    <div
      data-testid="song-card"
      data-item-id={item.id}
      data-show-date-column={
        showDateColumn === undefined ? "undefined" : String(showDateColumn)
      }
    />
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

const cardProps = (): (string | null)[] =>
  screen
    .getAllByTestId("song-card")
    .map((el) => el.getAttribute("data-show-date-column"));

describe("MainContent date column visibility (per-view preference)", () => {
  beforeEach(() => {
    localStorage.clear();
    baseProps.onSortChange = vi.fn();
    useDriveExplorerMock.mockReturnValue(makeExplorerState());
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    localStorage.clear();
  });

  it("default: Date column renders and rows get showDateColumn=true", () => {
    render(<MainContent {...baseProps} />);

    expect(
      screen.getByRole("columnheader", { name: "drive.col_date_modified" }),
    ).toBeTruthy();
    expect(cardProps()).toEqual(["true", "true", "true"]);
    // While the column shows, its own header button is the date control.
    expect(
      screen.queryByRole("button", { name: "drive.sort_by_date" }),
    ).toBeNull();
  });

  it("myDrive=false: Date header gone, sort-by-date button present, rows get false, Name/Size stay", () => {
    localStorage.setItem(MY_DRIVE_KEY, "false");
    render(<MainContent {...baseProps} />);

    expect(
      screen.queryByRole("columnheader", { name: "drive.col_date_modified" }),
    ).toBeNull();
    expect(
      screen.getByRole("button", { name: "drive.sort_by_date" }),
    ).toBeTruthy();
    expect(cardProps()).toEqual(["false", "false", "false"]);
    // The other two columns are untouched.
    expect(
      screen.getByRole("columnheader", { name: "drive.col_name" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("columnheader", { name: "drive.col_size" }),
    ).toBeTruthy();
  });

  it("another position's key (recentFiles=false) leaves the My Drive column alone", () => {
    localStorage.setItem(RECENT_FILES_KEY, "false");
    render(<MainContent {...baseProps} />);

    expect(
      screen.getByRole("columnheader", { name: "drive.col_date_modified" }),
    ).toBeTruthy();
    expect(cardProps()).toEqual(["true", "true", "true"]);
  });

  it("reactive: toggling myDrive on a mounted view hides the column in place", () => {
    render(<MainContent {...baseProps} />);
    expect(
      screen.getByRole("columnheader", { name: "drive.col_date_modified" }),
    ).toBeTruthy();

    act(() => {
      setDateColumnVisible("myDrive", false);
    });

    expect(
      screen.queryByRole("columnheader", { name: "drive.col_date_modified" }),
    ).toBeNull();
    expect(cardProps()).toEqual(["false", "false", "false"]);

    act(() => {
      setDateColumnVisible("myDrive", true);
    });
    expect(
      screen.getByRole("columnheader", { name: "drive.col_date_modified" }),
    ).toBeTruthy();
  });
});
