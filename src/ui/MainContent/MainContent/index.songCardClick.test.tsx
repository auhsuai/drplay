// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import en from "../../../locales/en/translation.json";
import { MainContent } from "./index";
import type { DriveItem, Track } from "../../../types";
import { useDriveStore } from "../../../store/driveStore";
import type { OmniboxOutcome } from "../../../omnibox/resolveOmnibox";

// Regression coverage: standard SongCard click-to-play/open must keep working
// in folder listings and search results (also while the omnibox go-to row is
// pinned above the list). 1d345f68 added OmniboxResultRow without touching
// SongCard/VirtualizedSongList handlers; these tests pin that contract.

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: vi.fn(
    ({
      count,
      getItemKey,
    }: {
      count: number;
      getItemKey?: (index: number) => string | number;
    }) => ({
      getVirtualItems: () =>
        Array.from({ length: count }, (_, index) => ({
          index,
          key: getItemKey ? getItemKey(index) : index,
          size: 92,
          start: index * 92,
        })),
      getTotalSize: () => count * 92,
      measureElement: vi.fn(),
      scrollToIndex: vi.fn(),
      containerRef: { current: document.createElement("div") },
      isScrolling: false,
      scrollOffset: null,
      takeSnapshot: () => [],
    }),
  ),
}));

vi.mock("react-i18next", () => {
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({ t: (key: string) => resolveKey(key) ?? key }),
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => undefined,
}));

vi.mock("../../../db/db", () => ({
  db: {
    files: { toArray: vi.fn(), get: vi.fn() },
    pins: { where: vi.fn() },
  },
}));

vi.mock("../../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: vi.fn(),
  clearPrefetchedStreams: vi.fn(),
}));

vi.mock("../../../utils/normalizeText", () => ({
  normalizeText: (s: string) => s.toLowerCase(),
}));

vi.mock("../../../hooks/useDriveOnDemandFetch", () => ({
  useDriveOnDemandFetch: vi.fn(),
}));

vi.mock("../../../hooks/useSearchFilePaths", () => ({
  useSearchFilePaths: () => new Map<string, string>(),
}));

vi.mock("../hooks/useSongCardMetadata", () => ({
  useSongCardMetadata: () => ({
    meta: {
      title: "",
      artist: null,
      duration: 0,
      durationEstimated: false,
      loaded: false,
    },
    coverUrl: null,
    clearCover: vi.fn(),
    retry: vi.fn(),
  }),
}));

const resolverMock = vi.hoisted(() => ({ resolve: vi.fn() }));
vi.mock("../../../omnibox/resolveOmnibox", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../omnibox/resolveOmnibox")>();
  return {
    ...actual,
    resolveOmniboxCandidate: resolverMock.resolve,
  };
});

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

const ROOT_ID = "root";

const fileItem: DriveItem = {
  id: "file-1",
  title: "Track A",
  isFolder: false,
  parentId: ROOT_ID,
  trackInfo: {
    id: "file-1",
    title: "Track A",
    artist: "",
    streamUrl: "",
    size: 1000,
    originalName: "Track A.mp3",
  },
};

const folderItem: DriveItem = {
  id: "folder-1",
  title: "Album Folder",
  isFolder: true,
  parentId: ROOT_ID,
};

function makeExplorerState(overrides: Record<string, unknown> = {}) {
  const items = [fileItem, folderItem];
  return {
    searchQuery: "",
    setSearchQuery: vi.fn(),
    searchMode: "global",
    setSearchMode: vi.fn(),
    searchSort: { field: "relevance", dir: "desc" },
    setSearchSort: vi.fn(),
    hasSearchQuery: false,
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

function makeProps() {
  return {
    activeTab: "My Drive" as const,
    onPlay: vi.fn<(track: Track, contextQueue?: Track[]) => void>(),
    isLoading: false,
    onOpenFolder:
      vi.fn<(id: string, name: string, parentId?: string) => void>(),
    onBack: vi.fn(),
    hasHistory: false,
    folderHistory: [] as { id: string; name: string }[],
    currentFolderName: "Root",
    onBreadcrumbClick: vi.fn(),
    token: null,
    currentFolderId: ROOT_ID,
    onRefresh: vi.fn(),
    currentTrack: null,
    sortOption: "name",
    onSortChange: vi.fn(),
    onCommitRoots: vi.fn(() => Promise.resolve(true)),
  };
}

function cardFor(text: string): Element {
  const card = screen.getByText(text).closest('[role="button"]');
  if (card === null) throw new Error(`missing card for ${text}`);
  return card;
}

beforeEach(() => {
  resolverMock.resolve.mockReset();
  useDriveExplorerMock.mockReset();
  useDriveStore.setState({ rootFolders: [] });
});

afterEach(() => {
  cleanup();
  useDriveStore.setState({ rootFolders: [] });
});

describe("MainContent standard SongCard click behavior", () => {
  it("folder listing: file click plays, folder click opens", () => {
    useDriveExplorerMock.mockReturnValue(makeExplorerState());
    const props = makeProps();
    render(<MainContent {...props} />);

    fireEvent.click(cardFor("Track A.mp3"));
    expect(props.onPlay).toHaveBeenCalledTimes(1);
    expect(props.onPlay.mock.calls[0]?.[0]).toMatchObject({ id: "file-1" });

    fireEvent.click(cardFor("Album Folder"));
    expect(props.onOpenFolder).toHaveBeenCalledTimes(1);
    expect(props.onOpenFolder).toHaveBeenCalledWith(
      "folder-1",
      "Album Folder",
      ROOT_ID,
    );
    expect(props.onPlay).toHaveBeenCalledTimes(1);
  });

  it("search results: file click plays, folder click opens", () => {
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "track",
        hasSearchQuery: true,
        searchStatus: "success",
      }),
    );
    const props = makeProps();
    render(<MainContent {...props} />);

    fireEvent.click(cardFor("Track A.mp3"));
    expect(props.onPlay).toHaveBeenCalledTimes(1);
    expect(props.onPlay.mock.calls[0]?.[0]).toMatchObject({ id: "file-1" });

    fireEvent.click(cardFor("Album Folder"));
    expect(props.onOpenFolder).toHaveBeenCalledTimes(1);
    expect(props.onOpenFolder).toHaveBeenCalledWith(
      "folder-1",
      "Album Folder",
      ROOT_ID,
    );
    expect(props.onPlay).toHaveBeenCalledTimes(1);
  });

  it("pinned omnibox row above search results does not break SongCard click-to-play", async () => {
    const omniboxFile = {
      kind: "drive-file" as const,
      id: "file-12345678901234567890123456",
      name: "Direct Song.mp3",
      mimeType: "audio/mpeg",
      parentId: ROOT_ID,
      inRoot: true,
      shared: false,
      rootId: ROOT_ID,
      rootSource: "google" as const,
    };
    resolverMock.resolve.mockResolvedValue({
      kind: "resolved",
      target: omniboxFile,
    } satisfies OmniboxOutcome);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery:
          "https://drive.google.com/file/d/file-12345678901234567890123456/view",
        hasSearchQuery: true,
      }),
    );
    const props = makeProps();
    const locateSpy = vi.fn();
    window.addEventListener("locate-file", locateSpy);
    try {
      render(<MainContent {...props} />);
      const omniboxRow = await screen.findByTestId("omnibox-result-row");

      // Standard SongCard still plays; the omnibox row never plays.
      fireEvent.click(cardFor("Track A.mp3"));
      expect(props.onPlay).toHaveBeenCalledTimes(1);
      expect(props.onPlay.mock.calls[0]?.[0]).toMatchObject({ id: "file-1" });
      expect(locateSpy).not.toHaveBeenCalled();

      fireEvent.click(
        omniboxRow.querySelector('[role="button"]') as HTMLElement,
      );
      expect(locateSpy).toHaveBeenCalledTimes(1);
      expect(
        (locateSpy.mock.calls[0]?.[0] as CustomEvent).detail,
      ).toMatchObject({
        fileId: omniboxFile.id,
        parentId: ROOT_ID,
      });
      expect(props.onPlay).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("locate-file", locateSpy);
    }
  });
});
