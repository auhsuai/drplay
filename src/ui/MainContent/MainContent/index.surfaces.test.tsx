// @vitest-environment jsdom
// The floating surfaces (upload bubble + panel, download bubble + panel) are
// `absolute`, so they anchor to their nearest positioned ancestor. While they
// were children of the scrolling <main> they anchored to the SCROLL CONTAINER
// and rode the content away as the user scrolled. They must instead live in a
// non-scrolling column that wraps the list.
//
// Setup is the existing MainContent suite's (virtualRoot), not a new one: the
// point here is the DOM shape, so the same stubs are enough.
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { MainContent } from "./index";
import type { DriveItem } from "../../../types";
import { VIRTUAL_ROOT_ID } from "../../../utils/driveConstants";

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

const { useDriveExplorerMock } = vi.hoisted(() => ({
  useDriveExplorerMock: vi.fn(),
}));

vi.mock("../../../hooks/useDriveExplorer", () => ({
  useDriveExplorer: useDriveExplorerMock,
}));

vi.mock("../components/SongCard", () => ({
  SongCard: ({ item }: { item: DriveItem }) => (
    <button type="button" data-testid="song-card" data-item-id={item.id} />
  ),
}));

vi.mock("../../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: () => <div data-testid="folder-screen-stub" />,
}));

function makeItems(): DriveItem[] {
  return [
    {
      id: "root-A",
      title: "Root A",
      isFolder: true,
      parentId: VIRTUAL_ROOT_ID,
    },
  ];
}

function makeExplorerState(items: DriveItem[]) {
  return {
    searchQuery: "",
    setSearchQuery: vi.fn(),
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
};

function renderList(): void {
  useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems()));
  render(<MainContent {...baseProps} />);
}

describe("MainContent floating surfaces", () => {
  afterEach(() => {
    cleanup();
  });

  it("keeps the scroller and the floating surfaces in separate boxes", () => {
    renderList();

    const column = screen.getByTestId("content-column");
    const scroller = screen.getByTestId("main-scroll");
    const surfaces = screen.getByTestId("floating-surfaces");

    // The list scrolls; the column it sits in does not.
    expect(scroller.className).toContain("overflow-y-auto");
    expect(column.className).not.toContain("overflow-y-auto");
    // `absolute` children anchor to the nearest positioned ancestor: the
    // column must be `relative`, and the surfaces must be its children.
    expect(column.className).toContain("relative");
    expect(surfaces.parentElement).toBe(column);
    // The drop outline is portalled into this same non-scrolling box, which is
    // why it is marked: scrolling the list cannot shift it.
    expect(column.hasAttribute("data-drop-host")).toBe(true);
    // The whole point: nothing that floats lives inside the scroll container.
    expect(scroller.contains(surfaces)).toBe(false);
  });
});
