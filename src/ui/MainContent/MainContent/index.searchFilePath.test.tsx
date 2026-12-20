// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MainContent } from "./index";
import { useDriveStore } from "../../../store/driveStore";
import type { DriveItem } from "../../../types";

const mocks = vi.hoisted(() => ({
  rows: new Map<string, { name: string; parentId: string }>(),
  get: vi.fn(),
  getTrackMetadata: vi.fn(),
}));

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
  useTranslation: () => ({
    t: (key: string) => {
      if (key === "drive.root_folders") return "Root Folders";
      if (key === "drive.my_drive") return "My Drive";
      return key;
    },
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => null,
}));

vi.mock("../../../db/db", () => ({
  db: { files: { toArray: vi.fn(), get: mocks.get } },
}));

vi.mock("../../../utils/metadata", () => ({
  getTrackMetadata: mocks.getTrackMetadata,
}));

vi.mock("../../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
  clearPrefetchedStreams: vi.fn(),
}));

vi.mock("../../../utils/normalizeText", () => ({
  normalizeText: (s: string): string => s.toLowerCase(),
}));

const { useDriveExplorerMock } = vi.hoisted(() => ({
  useDriveExplorerMock: vi.fn(),
}));

vi.mock("../../../hooks/useDriveExplorer", () => ({
  useDriveExplorer: useDriveExplorerMock,
}));

vi.mock("../../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: () => null,
  MOVE_PICKER_OPEN_ATTR: "data-move-picker-open",
}));

function folder(id: string, parentId?: string): DriveItem {
  return {
    id,
    title: id,
    isFolder: true,
    ...(parentId !== undefined ? { parentId } : {}),
  };
}

function file(id: string, parentId?: string): DriveItem {
  return {
    id,
    title: id,
    isFolder: false,
    ...(parentId !== undefined ? { parentId } : {}),
    trackInfo: {
      id,
      title: id,
      artist: "",
      streamUrl: "",
      size: 1000,
      originalName: `${id}.mp3`,
    },
  };
}

function makeExplorerState(items: DriveItem[]) {
  return {
    searchQuery: "song",
    setSearchQuery: vi.fn(),
    searchMode: "global" as const,
    setSearchMode: vi.fn(),
    searchSort: { field: "relevance", dir: "desc" } as const,
    setSearchSort: vi.fn(),
    hasSearchQuery: true,
    searchStatus: "success",
    searchLoading: false,
    currentPage: 1,
    setCurrentPage: vi.fn(),
    totalPages: 1,
    currentItems: items,
    filteredItems: items,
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

function rowContaining(text: string): HTMLElement {
  const row = screen
    .getAllByRole("row")
    .find((candidate) => within(candidate).queryByText(text) !== null);
  if (!row) throw new Error(`row containing "${text}" not found`);
  return row;
}

describe("MainContent search file path", () => {
  beforeEach(() => {
    localStorage.clear();
    mocks.rows.clear();
    mocks.get.mockReset();
    mocks.get.mockImplementation(([, id]: [string, string]) =>
      Promise.resolve(mocks.rows.get(id) ?? null),
    );
    mocks.getTrackMetadata.mockReset();
    mocks.getTrackMetadata.mockResolvedValue({
      title: "Fetched Title",
      artist: "Artist A",
      duration: 125,
      durationEstimated: false,
      size: 1000,
      pictureData: null,
      pictureFormat: undefined,
    });
    mocks.rows.set("p1", { name: "Action", parentId: "root-movie" });
    mocks.rows.set("folder-deep", {
      name: "难忘的Teresa Teng",
      parentId: "p1",
    });
    useDriveStore.setState({
      rootFolders: [
        { id: "root-movie", name: "Movie", source: "google" },
        { id: "root-music", name: "Music", source: "google" },
      ],
      appRootFolder: "root-movie",
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    useDriveStore.setState({ rootFolders: [], appRootFolder: null });
  });

  it("shows the resolved path after metadata on flat file rows while folder tree and ranking stay intact", async () => {
    const ranked: DriveItem[] = [
      folder("p1", "root-movie"),
      file("f1", "folder-deep"),
      folder("flat-folder", "missing"),
      folder("c1", "p1"),
      file("f2", "root-music"),
      file("f3", "missing-parent"),
    ];
    useDriveExplorerMock.mockReturnValue(makeExplorerState(ranked));

    render(<MainContent {...baseProps} />);

    // Ranking/grouping is untouched: folder p1 carries its child c1, files
    // stay at their top-level ranked positions.
    const rows = screen.getAllByRole("row");
    expect(rows).toHaveLength(6);
    const titlesInOrder = rows.map((row) => {
      const title = within(row).getByRole("heading", { level: 3 });
      return title.textContent;
    });
    expect(titlesInOrder).toEqual([
      "p1",
      "c1",
      "f1.mp3",
      "flat-folder",
      "f2.mp3",
      "f3.mp3",
    ]);

    const f1Row = rowContaining("f1.mp3");
    const f1Path = await waitFor(() => {
      const path = within(f1Row).getByTestId("song-card-file-path");
      expect(path.textContent).toBe(
        "Root Folders / Movie / Action / 难忘的Teresa Teng",
      );
      return path;
    });
    expect(f1Path.getAttribute("title")).toBe(
      "Root Folders / Movie / Action / 难忘的Teresa Teng",
    );
    const f1Subtitle = within(f1Row).getByTestId("song-card-subtitle");
    await waitFor(() => {
      expect(
        within(f1Subtitle).getByTestId("song-card-metadata").textContent,
      ).toBe("Artist A • 2:05");
    });
    expect(f1Subtitle.children[0]).toBe(
      within(f1Subtitle).getByTestId("song-card-metadata"),
    );
    expect(f1Subtitle.children[1]).toBe(f1Path);

    const f2Row = rowContaining("f2.mp3");
    await waitFor(() => {
      expect(within(f2Row).getByTestId("song-card-file-path").textContent).toBe(
        "Root Folders / Music",
      );
    });

    const f3Row = rowContaining("f3.mp3");
    await waitFor(() => {
      expect(within(f3Row).getByTestId("song-card-subtitle")).not.toBeNull();
    });
    expect(within(f3Row).queryByTestId("song-card-file-path")).toBeNull();

    // Folder rows keep their "Folders" subtitle and no path.
    const c1Row = rowContaining("c1");
    expect(within(c1Row).queryByTestId("song-card-file-path")).toBeNull();

    // Folder tree still indents only folders; files stay flat.
    const c1Cell = c1Row.querySelector<HTMLElement>('[role="gridcell"]');
    const f1Cell = f1Row.querySelector<HTMLElement>('[role="gridcell"]');
    expect(c1Row.getAttribute("data-tree-depth")).toBe("1");
    expect(c1Cell?.style.paddingLeft).toBe("24px");
    expect(f1Row.getAttribute("data-tree-depth")).toBeNull();
    expect(f1Cell?.style.paddingLeft).toBe("");
    expect(
      rowContaining("f1.mp3").querySelectorAll("[data-tree-guide]").length,
    ).toBe(0);
  });
});
