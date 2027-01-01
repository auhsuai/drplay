// @vitest-environment jsdom
import { useCallback, useRef, useState } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { MainContent } from "./index";
import { useLocateFile } from "../../../hooks/useLocateFile";
import { useDriveStore } from "../../../store/driveStore";
import type { DriveItem } from "../../../types";
import type { TabKey } from "../../../utils/driveConstants";
import type { DriveFile } from "../../../db/db";
import {
  consumeLocateReturnContext,
  peekLocateReturnContext,
  resetLocateReturnState,
  type LocateReturnContext,
} from "../../../utils/locateReturn";
import {
  apiResp,
  flushAsyncWork,
} from "../../../hooks/useLocateFile.testUtils";

const filesGetMock = vi.hoisted(() => vi.fn());
const fetchWithAuthMock = vi.hoisted(() => vi.fn());

vi.mock("../../../utils/apiClient", () => ({
  fetchWithAuth: fetchWithAuthMock,
}));

vi.mock("../../../db/db", () => ({
  db: {
    files: { get: filesGetMock },
    telegramTracks: { get: vi.fn() },
    telegramTopics: { get: vi.fn() },
  },
}));

vi.mock("../../../utils/errorLog", () => ({
  captureError: vi.fn(),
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
    scrollToOffset: vi.fn(),
    containerRef: { current: document.createElement("div") },
  })),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("dexie-react-hooks", () => ({
  useLiveQuery: () => null,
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
  ITEMS_PER_PAGE: 5,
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

function makeExplorerState(items: DriveItem[]) {
  return {
    searchQuery: "",
    setSearchQuery: vi.fn(),
    searchMode: "global" as "global" | "recursive" | "folder",
    setSearchMode: vi.fn(),
    currentPage: 1,
    setCurrentPage: vi.fn(),
    totalPages: 1,
    currentItems: items,
    filteredItems: items,
    isSelectionMode: false,
    setIsSelectionMode: vi.fn(),
    selectedIds: new Set<string>(),
    setSelectedIds: vi.fn(),
    selectionAnchorId: null as string | null,
    setSelectionAnchorId: vi.fn(),
    isCreatingFolder: false,
    isBulkOperating: false,
    handleCreateFolder: vi.fn(),
    handleBulkDelete: vi.fn(),
    handleBulkMove: vi.fn(),
  };
}

function FlowHarness() {
  const currentFolderId = useDriveStore((state) => state.currentFolderId);
  const currentFolderName = useDriveStore((state) => state.currentFolderName);
  const folderHistory = useDriveStore((state) => state.folderHistory);
  const [activeTab, setActiveTab] = useState<TabKey>("Home");
  const homeScrollRef = useRef<HTMLDivElement>(null);
  const setCurrentFolderId = useDriveStore((state) => state.setCurrentFolderId);
  const setCurrentFolderName = useDriveStore(
    (state) => state.setCurrentFolderName,
  );
  const setFolderHistory = useDriveStore((state) => state.setFolderHistory);
  const setIsLoadingTracks = useDriveStore((state) => state.setIsLoadingTracks);
  const { highlightedFileId, clearHighlightedFile } = useLocateFile(
    "tok",
    currentFolderId,
    setCurrentFolderId,
    setCurrentFolderName,
    setFolderHistory,
    setActiveTab,
    setIsLoadingTracks,
    activeTab,
  );
  const restore = useCallback((): LocateReturnContext | null => {
    const context = consumeLocateReturnContext();
    if (context === null) return null;
    clearHighlightedFile();
    const state = useDriveStore.getState();
    state.setCurrentFolderId(context.currentFolderId);
    state.setCurrentFolderName(context.currentFolderName);
    state.setFolderHistory(context.folderHistory);
    state.setSortOption(context.sortOption);
    setActiveTab(context.activeTab);
    return context;
  }, [clearHighlightedFile]);
  const onPlay = useCallback(() => {}, []);
  return (
    <div>
      <div data-testid="active-tab">{activeTab}</div>
      <div
        ref={homeScrollRef}
        data-testid="home-scroll"
        style={{ overflowY: "auto", height: 100 }}
      />
      {activeTab === "My Drive" ? (
        <MainContent
          activeTab="My Drive"
          onPlay={onPlay}
          isLoading={false}
          onOpenFolder={vi.fn()}
          onBack={vi.fn()}
          hasHistory={folderHistory.length > 0}
          folderHistory={folderHistory}
          currentFolderName={currentFolderName}
          onBreadcrumbClick={vi.fn()}
          token="tok"
          currentFolderId={currentFolderId}
          highlightedFileId={highlightedFileId}
          clearHighlightedFile={clearHighlightedFile}
          onRestoreLocateOrigin={restore}
          onRefresh={vi.fn()}
          currentTrack={null}
        />
      ) : null}
    </div>
  );
}

describe("locate from recent -> Backspace returns to the recent view (slice 4.3)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    resetLocateReturnState();
    localStorage.clear();
    useDriveStore.setState({
      rootFolders: [],
      currentFolderId: "source-folder",
      currentFolderName: "Source",
      folderHistory: [{ id: "root", name: "My Drive" }],
      sortOption: "name_natural",
      myDriveScroll: null,
      isLoadingTracks: false,
    });
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(3)));
    filesGetMock.mockImplementation((key: unknown) => {
      const id = Array.isArray(key)
        ? (key[key.length - 1] as string)
        : (key as string);
      const rows: Record<string, Partial<DriveFile>> = {
        "dest-folder": {
          id: "dest-folder",
          name: "Dest",
          parentId: "root",
        },
      };
      return Promise.resolve(rows[id]);
    });
    fetchWithAuthMock.mockResolvedValue(apiResp({ parents: ["dest-folder"] }));
  });

  afterEach(() => {
    cleanup();
    resetLocateReturnState();
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });

  it("locate navigates to My Drive, then Backspace restores Home, folder/history and scroll", async () => {
    render(<FlowHarness />);
    const homeScroll = screen.getByTestId("home-scroll");
    homeScroll.scrollTop = 222;
    expect(screen.getByTestId("active-tab").textContent).toBe("Home");

    await act(async () => {
      window.dispatchEvent(
        new CustomEvent("locate-file", { detail: { fileId: "fa" } }),
      );
      await flushAsyncWork();
    });

    expect(screen.getByTestId("active-tab").textContent).toBe("My Drive");
    expect(useDriveStore.getState().currentFolderId).toBe("dest-folder");
    expect(peekLocateReturnContext()?.activeTab).toBe("Home");

    fireEvent.keyDown(window, { key: "Backspace" });

    expect(screen.getByTestId("active-tab").textContent).toBe("Home");
    expect(useDriveStore.getState().currentFolderId).toBe("source-folder");
    expect(useDriveStore.getState().currentFolderName).toBe("Source");
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: "root", name: "My Drive" },
    ]);
    expect(homeScroll.scrollTop).toBe(222);
    expect(peekLocateReturnContext()).toBeNull();
  });
});
