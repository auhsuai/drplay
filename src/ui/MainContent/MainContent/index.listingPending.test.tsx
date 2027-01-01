// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { MainContent } from "./index";
import type { DriveItem } from "../../../types";
import {
  VIRTUAL_ROOT_ID,
  VIRTUAL_ROOT_NAME,
} from "../../../utils/driveConstants";
import { useDriveStore } from "../../../store/driveStore";

// Regression: entering My Drive intermittently painted
// "No playable files in this folder." over a folder that has files.
//
// Two independent signals were collapsed into one:
//  1. `useDriveListing` mapped "the Dexie mirror has not answered yet"
//     (dbFiles === undefined) and "the folder is genuinely empty" (rows === [])
//     to the SAME `items = []`.
//  2. The empty-state branch in MainContent is gated by `isLoading`, which is
//     the zustand field driveStore.isLoadingTracks. That flag's lifetime is the
//     fetch effect, not the component, so after a tab switch it is still
//     `false` from the previous mount while the fresh `useLiveQuery` has not
//     produced a value yet.
//
// The contract this suite locks:
//  - listing pending (no liveQuery value yet)  -> skeleton, never the empty copy
//  - listing settled AND empty                 -> the empty copy (unchanged)
//  - listing error                             -> retry UI (unchanged)
//  - virtual root with no roots                -> empty copy, never skeleton
//  - an active search keeps its own copy       -> no skeleton, no empty copy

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
    scrollToOffset: vi.fn(),
    containerRef: { current: document.createElement("div") },
    scrollOffset: null,
    takeSnapshot: () => [],
  })),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => null,
}));

vi.mock("../../../db/db", () => ({
  db: { files: { toArray: vi.fn(), where: vi.fn() } },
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
  ITEMS_PER_PAGE: 50,
}));

vi.mock("../components/SongCard", () => ({
  SongCard: ({ item }: { item: DriveItem }) => (
    <div data-testid="song-card" data-item-id={item.id} />
  ),
}));

vi.mock("../../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: () => <div data-testid="folder-screen-stub" />,
}));

type ExplorerOverrides = {
  items?: DriveItem[];
  isListingPending?: boolean;
  searchQuery?: string;
  searchStatus?: "idle" | "pending" | "success" | "error";
  searchLoading?: boolean;
  isVirtualRoot?: boolean;
};

function makeExplorerState(over: ExplorerOverrides = {}) {
  const items = over.items ?? [];
  const searchQuery = over.searchQuery ?? "";
  return {
    searchQuery,
    setSearchQuery: vi.fn(),
    searchStatus: over.searchStatus ?? "idle",
    // One flag for the hybrid search spinner (local pending OR remote pending).
    searchLoading: over.searchLoading ?? false,
    hasSearchQuery: searchQuery.trim() !== "",
    searchTotalMatches: undefined,
    searchTruncated: false,
    searchMode: "global",
    setSearchMode: vi.fn(),
    searchSort: { field: "relevance", dir: "desc" },
    setSearchSort: vi.fn(),
    currentPage: 1,
    setCurrentPage: vi.fn(),
    totalPages: 1,
    currentItems: items,
    filteredItems: items,
    isListingPending: over.isListingPending ?? false,
    isSelectionMode: false,
    setIsSelectionMode: vi.fn(),
    selectedIds: new Set<string>(),
    setSelectedIds: vi.fn(),
    isCreatingFolder: false,
    isBulkOperating: false,
    handleCreateFolder: vi.fn(),
    handleBulkDelete: vi.fn(),
    handleBulkMove: vi.fn(),
    isVirtualRoot: over.isVirtualRoot ?? false,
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

function renderWith(over: ExplorerOverrides, props: object = {}) {
  useDriveExplorerMock.mockReturnValue(makeExplorerState(over));
  return render(<MainContent {...baseProps} {...props} />);
}

describe("MainContent listing-pending vs genuinely-empty", () => {
  afterEach(() => {
    cleanup();
    useDriveStore.setState({ listingError: false });
    useDriveExplorerMock.mockReset();
  });

  it("does NOT claim the folder is empty while the mirror has not answered yet", async () => {
    renderWith({ items: [], isListingPending: true });

    // The exact bug: this copy must never be reachable before the mirror
    // answered, whatever the stale isLoadingTracks flag says.
    expect(screen.queryByText("drive.no_audio")).toBeNull();
    await waitFor(() => {
      expect(screen.getByRole("status")).toBeTruthy();
    });
  });

  it("still shows the empty copy once the listing settled with zero rows", () => {
    renderWith({ items: [], isListingPending: false });

    expect(screen.getByText("drive.no_audio")).toBeTruthy();
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("still shows the retry UI for a failed listing (error outranks pending)", () => {
    useDriveStore.setState({ listingError: true });
    // A failed listing can leave the mirror without a fresh value; the error
    // copy must win over both the skeleton and the empty copy.
    renderWith({ items: [], isListingPending: false });

    expect(screen.getByText("drive.listing_error")).toBeTruthy();
    expect(screen.queryByText("drive.no_audio")).toBeNull();
  });

  it("never shows the skeleton for a virtual root that has no configured roots", () => {
    renderWith({ items: [], isListingPending: false, isVirtualRoot: true });

    expect(screen.getByText("drive.no_audio")).toBeTruthy();
  });

  it("keeps the search pending copy while a search is in flight", () => {
    renderWith({
      items: [],
      isListingPending: true,
      searchQuery: "abc",
      searchStatus: "pending",
      searchLoading: true,
    });

    expect(screen.getByText("drive.searching")).toBeTruthy();
    expect(screen.queryByText("drive.no_audio")).toBeNull();
  });

  it("keeps the no-results copy for a settled search with zero hits", () => {
    renderWith({
      items: [],
      isListingPending: false,
      searchQuery: "abc",
      searchStatus: "success",
    });

    expect(screen.getByText("drive.no_search_results")).toBeTruthy();
  });

  it("renders rows (not the skeleton) as soon as the listing arrives", () => {
    renderWith({
      items: [
        {
          id: "f1",
          title: "Song 1",
          isFolder: false,
          trackInfo: {
            id: "f1",
            title: "Song 1",
            artist: "",
            streamUrl: "",
            size: 10,
            originalName: "song1.mp3",
          },
        },
      ],
      isListingPending: false,
    });

    expect(screen.getAllByTestId("song-card")).toHaveLength(1);
    expect(screen.queryByText("drive.no_audio")).toBeNull();
  });

  it("uses the virtual-root name prop path without reading a listing", () => {
    renderWith(
      { items: [], isListingPending: false, isVirtualRoot: true },
      {
        currentFolderId: VIRTUAL_ROOT_ID,
        currentFolderName: VIRTUAL_ROOT_NAME,
      },
    );

    expect(screen.getByText("drive.no_audio")).toBeTruthy();
  });
});
