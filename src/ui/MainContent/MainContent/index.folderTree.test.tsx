// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, within } from "@testing-library/react";
import { MainContent } from "./index";
import type { DriveItem } from "../../../types";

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
  useTranslation: () => ({ t: (key: string) => key }),
  initReactI18next: { type: "3rdParty", init: () => {} },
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
  normalizeText: (s: string): string => s.toLowerCase(),
}));

const { useDriveExplorerMock } = vi.hoisted(() => ({
  useDriveExplorerMock: vi.fn(),
}));

vi.mock("../../../hooks/useDriveExplorer", () => ({
  useDriveExplorer: useDriveExplorerMock,
}));

vi.mock("../components/SongCard", () => ({
  SongCard: ({ item }: { item: DriveItem }) => (
    <div data-testid="song-card" data-item-id={item.id} />
  ),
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

function makeExplorerState(
  items: DriveItem[],
  overrides: Record<string, unknown> = {},
) {
  return {
    searchQuery: "abc",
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

function renderedIds(): string[] {
  return screen
    .queryAllByTestId("song-card")
    .map((card) => card.getAttribute("data-item-id") ?? "");
}

describe("MainContent search folder tree UI", () => {
  beforeEach(() => {
    baseProps.onSortChange = vi.fn();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("nests child folders under their parent while keeping top-level group rank and files flat", () => {
    const ranked: DriveItem[] = [
      folder("orphan", "missing"),
      folder("p1"),
      file("flat"),
      folder("p2"),
      folder("c1", "p1"),
      folder("c2", "p2"),
      folder("g1", "c1"),
    ];
    useDriveExplorerMock.mockReturnValue(makeExplorerState(ranked));

    render(<MainContent {...baseProps} />);

    expect(renderedIds()).toEqual([
      "orphan",
      "p1",
      "c1",
      "g1",
      "flat",
      "p2",
      "c2",
    ]);

    const rows = screen.getAllByRole("row");
    const rowById = new Map(
      rows.map((row) => [
        within(row).getByTestId("song-card").getAttribute("data-item-id"),
        row,
      ]),
    );

    const orphan = rowById.get("orphan");
    const p1 = rowById.get("p1");
    const c1 = rowById.get("c1");
    const g1 = rowById.get("g1");
    const flat = rowById.get("flat");
    const c2 = rowById.get("c2");
    expect(orphan && p1 && c1 && g1 && flat && c2).toBeTruthy();
    if (!orphan || !p1 || !c1 || !g1 || !flat || !c2) return;

    expect(orphan.getAttribute("data-tree-depth")).toBeNull();
    expect(p1.getAttribute("data-tree-depth")).toBeNull();
    expect(flat.getAttribute("data-tree-depth")).toBeNull();

    expect(c1.getAttribute("data-tree-depth")).toBe("1");
    expect(g1.getAttribute("data-tree-depth")).toBe("2");
    expect(c2.getAttribute("data-tree-depth")).toBe("1");

    const guidesOf = (row: HTMLElement): HTMLElement[] =>
      Array.from(row.querySelectorAll<HTMLElement>("[data-tree-guide]"));
    expect(guidesOf(orphan)).toHaveLength(0);
    expect(guidesOf(p1)).toHaveLength(0);
    expect(guidesOf(flat)).toHaveLength(0);
    expect(guidesOf(c1)).toHaveLength(1);
    expect(guidesOf(g1)).toHaveLength(2);
    expect(guidesOf(c2)).toHaveLength(1);
    for (const guide of [...guidesOf(c1), ...guidesOf(g1)]) {
      expect(guide.className).toContain("border-l-2");
      expect(guide.closest('[aria-hidden="true"]')).not.toBeNull();
    }

    const cell = (row: HTMLElement): HTMLElement => {
      const gridcell = row.querySelector<HTMLElement>('[role="gridcell"]');
      if (!gridcell) throw new Error("missing gridcell");
      return gridcell;
    };
    expect(cell(c1).style.paddingLeft).toBe("24px");
    expect(cell(g1).style.paddingLeft).toBe("48px");
    expect(cell(flat).style.paddingLeft).toBe("");
    expect(cell(orphan).style.paddingLeft).toBe("");
  });

  it("does not group folder results outside search mode", () => {
    const listing: DriveItem[] = [folder("child", "parent"), folder("parent")];
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState(listing, {
        searchQuery: "",
        hasSearchQuery: false,
        searchStatus: "idle",
      }),
    );

    render(<MainContent {...baseProps} />);

    expect(renderedIds()).toEqual(["child", "parent"]);
    for (const row of screen.getAllByRole("row")) {
      expect(row.getAttribute("data-tree-depth")).toBeNull();
      expect(row.querySelectorAll("[data-tree-guide]")).toHaveLength(0);
    }
  });
});
