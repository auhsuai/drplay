// @vitest-environment jsdom
import { useCallback, useRef, useState } from "react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  cleanup,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import { MainContent } from "./index";
import { MOVE_PICKER_OPEN_ATTR } from "../../FolderSelection/FolderSelectionScreen";
import type { DriveItem, Track } from "../../../types";
import type { TabKey } from "../../../utils/driveConstants";
import { useDriveStore } from "../../../store/driveStore";
import {
  consumeLocateReturnContext,
  peekLocateReturnContext,
  resetLocateReturnState,
  setLocateReturnContext,
  type LocateReturnContext,
} from "../../../utils/locateReturn";

const { scrollToOffsetSpy } = vi.hoisted(() => ({
  scrollToOffsetSpy: vi.fn(),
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
    scrollToOffset: scrollToOffsetSpy,
    containerRef: { current: document.createElement("div") },
  })),
}));

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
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
  ITEMS_PER_PAGE: 5,
}));

vi.mock("../components/SongCard", () => ({
  SongCard: ({
    item,
    onPlay,
  }: {
    item: DriveItem;
    onPlay: (track: Track) => void;
  }) => (
    <button
      data-testid={`song-card-${item.id}`}
      onClick={() => {
        if (item.trackInfo) onPlay(item.trackInfo);
      }}
    />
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

function baseProps(over: Record<string, unknown> = {}) {
  return {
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
    ...over,
  };
}

function makeContext(
  over: Partial<LocateReturnContext> = {},
): LocateReturnContext {
  return {
    activeTab: "My Drive",
    currentFolderId: "source-folder",
    currentFolderName: "Source",
    folderHistory: [{ id: "root", name: "My Drive" }],
    sortOption: "name_natural",
    sourceScrollTop: null,
    myDrive: null,
    ...over,
  };
}

function pressKey(key: string, init: Record<string, unknown> = {}) {
  fireEvent.keyDown(window, { key, ...init });
}

function FolderRestoreHarness({
  onRestore,
}: {
  onRestore: (c: LocateReturnContext | null) => void;
}) {
  const [folderId, setFolderId] = useState("dest");
  const restore = useCallback((): LocateReturnContext | null => {
    const context = consumeLocateReturnContext();
    onRestore(context);
    if (context === null) return null;
    setFolderId(context.currentFolderId);
    return context;
  }, [onRestore]);
  return (
    <MainContent
      {...baseProps({
        currentFolderId: folderId,
        onRestoreLocateOrigin: restore,
      })}
    />
  );
}

function RecentHarness({
  onRestore,
}: {
  onRestore: (c: LocateReturnContext | null) => void;
}) {
  const [activeTab, setActiveTab] = useState<TabKey>("My Drive");
  const homeScrollRef = useRef<HTMLDivElement>(null);
  const restore = useCallback((): LocateReturnContext | null => {
    const context = consumeLocateReturnContext();
    onRestore(context);
    if (context === null) return null;
    const state = useDriveStore.getState();
    state.setCurrentFolderId(context.currentFolderId);
    state.setCurrentFolderName(context.currentFolderName);
    state.setFolderHistory(context.folderHistory);
    state.setSortOption(context.sortOption);
    setActiveTab(context.activeTab);
    return context;
  }, [onRestore]);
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
          {...baseProps({
            onRestoreLocateOrigin: restore,
            currentFolderId: "destination",
          })}
        />
      ) : null}
    </div>
  );
}

describe("MainContent locate return context (slice 4.3)", () => {
  beforeEach(() => {
    resetLocateReturnState();
    scrollToOffsetSpy.mockClear();
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(3)));
    useDriveStore.setState({
      currentFolderId: "source-folder",
      currentFolderName: "Source",
      folderHistory: [{ id: "root", name: "My Drive" }],
      sortOption: "name_natural",
    });
  });

  afterEach(() => {
    cleanup();
    resetLocateReturnState();
    document.body.removeAttribute(MOVE_PICKER_OPEN_ATTR);
    for (const el of Array.from(
      document.body.querySelectorAll('[role="menu"], [role="dialog"]'),
    )) {
      el.remove();
    }
    if (document.activeElement instanceof HTMLElement) {
      document.activeElement.blur();
    }
  });

  it("locate from recent -> Backspace returns to Home, folder/history and keeps home scroll", () => {
    setLocateReturnContext(
      makeContext({ activeTab: "Home", currentFolderId: "source-folder" }),
    );
    const onRestore = vi.fn();
    render(<RecentHarness onRestore={onRestore} />);
    const homeScroll = screen.getByTestId("home-scroll");
    homeScroll.scrollTop = 321;

    pressKey("Backspace");

    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("active-tab").textContent).toBe("Home");
    expect(homeScroll.scrollTop).toBe(321);
    expect(useDriveStore.getState().currentFolderId).toBe("source-folder");
    expect(useDriveStore.getState().folderHistory).toEqual([
      { id: "root", name: "My Drive" },
    ]);
    expect(peekLocateReturnContext()).toBeNull();
  });

  it("locate -> Esc returns to the saved tab/context and consumes once", () => {
    setLocateReturnContext(
      makeContext({ activeTab: "Home", currentFolderId: "source-folder" }),
    );
    const onRestore = vi.fn();
    render(<RecentHarness onRestore={onRestore} />);

    pressKey("Escape");

    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId("active-tab").textContent).toBe("Home");
    expect(peekLocateReturnContext()).toBeNull();
  });

  it("second Backspace after consuming runs normal navigate-back", () => {
    setLocateReturnContext(makeContext());
    const onBack = vi.fn();
    render(
      <MainContent
        {...baseProps({
          onBack,
          hasHistory: true,
          folderHistory: [{ id: "parent", name: "Parent" }],
          onRestoreLocateOrigin: consumeLocateReturnContext,
        })}
      />,
    );

    pressKey("Backspace");
    expect(onBack).not.toHaveBeenCalled();
    expect(peekLocateReturnContext()).toBeNull();

    pressKey("Backspace");
    expect(onBack).toHaveBeenCalledTimes(1);
  });

  it("second Esc after consuming runs normal Esc (exits selection mode)", () => {
    setLocateReturnContext(makeContext());
    const restore = vi.fn(() => consumeLocateReturnContext());
    const explorer = makeExplorerState(makeItems(3));
    useDriveExplorerMock.mockReturnValue(explorer);
    const { rerender } = render(
      <MainContent
        {...baseProps({
          hasHistory: true,
          onRestoreLocateOrigin: restore,
        })}
      />,
    );

    pressKey("Escape");
    expect(restore).toHaveBeenCalledTimes(1);
    expect(peekLocateReturnContext()).toBeNull();

    const selectingExplorer = {
      ...explorer,
      isSelectionMode: true,
      selectedIds: new Set(["id0"]),
    };
    useDriveExplorerMock.mockReturnValue(selectingExplorer);
    rerender(
      <MainContent
        {...baseProps({
          hasHistory: true,
          onRestoreLocateOrigin: restore,
        })}
      />,
    );
    pressKey("Escape");

    expect(selectingExplorer.setSelectedIds).toHaveBeenCalledWith(new Set());
    expect(selectingExplorer.setIsSelectionMode).toHaveBeenCalledWith(false);
  });

  it("typing in the search input keeps Backspace/Esc and does not steal the key", () => {
    setLocateReturnContext(makeContext());
    const explorer = makeExplorerState(makeItems(3));
    explorer.searchQuery = "hello";
    useDriveExplorerMock.mockReturnValue(explorer);
    const onBack = vi.fn();
    const restore = vi.fn(() => consumeLocateReturnContext());
    render(
      <MainContent
        {...baseProps({
          onBack,
          hasHistory: true,
          folderHistory: [{ id: "parent", name: "Parent" }],
          onRestoreLocateOrigin: restore,
        })}
      />,
    );
    const searchInput = screen.getByPlaceholderText("omnibox.placeholder");
    searchInput.focus();
    expect(document.activeElement).toBe(searchInput);

    pressKey("Backspace");
    expect(onBack).not.toHaveBeenCalled();
    expect(searchInput).toHaveValue("hello");
    expect(restore).not.toHaveBeenCalled();
    expect(peekLocateReturnContext()).not.toBeNull();

    pressKey("Escape");
    expect(document.activeElement).not.toBe(searchInput);
    expect(explorer.setSearchQuery).toHaveBeenCalledWith("");
    expect(restore).not.toHaveBeenCalled();
    expect(peekLocateReturnContext()).not.toBeNull();
  });

  it("yields to an open context menu", () => {
    setLocateReturnContext(makeContext());
    const menu = document.createElement("div");
    menu.setAttribute("role", "menu");
    document.body.appendChild(menu);
    const onBack = vi.fn();
    const restore = vi.fn(() => consumeLocateReturnContext());
    render(
      <MainContent
        {...baseProps({
          onBack,
          hasHistory: true,
          folderHistory: [{ id: "parent", name: "Parent" }],
          onRestoreLocateOrigin: restore,
        })}
      />,
    );

    pressKey("Backspace");
    pressKey("Escape");

    expect(onBack).not.toHaveBeenCalled();
    expect(restore).not.toHaveBeenCalled();
    expect(peekLocateReturnContext()).not.toBeNull();
  });

  it("yields to an open dialog", () => {
    setLocateReturnContext(makeContext());
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    document.body.appendChild(dialog);
    const restore = vi.fn(() => consumeLocateReturnContext());
    render(
      <MainContent
        {...baseProps({
          hasHistory: false,
          onRestoreLocateOrigin: restore,
        })}
      />,
    );

    pressKey("Escape");
    pressKey("Backspace");

    expect(restore).not.toHaveBeenCalled();
    expect(peekLocateReturnContext()).not.toBeNull();
  });

  it("yields while selection mode is on and lets normal Escape/Backspace run", () => {
    setLocateReturnContext(makeContext());
    const explorer = makeExplorerState(makeItems(3));
    explorer.isSelectionMode = true;
    explorer.selectedIds = new Set(["id0"]);
    useDriveExplorerMock.mockReturnValue(explorer);
    const onBack = vi.fn();
    const restore = vi.fn(() => consumeLocateReturnContext());
    render(
      <MainContent
        {...baseProps({
          onBack,
          hasHistory: true,
          folderHistory: [{ id: "parent", name: "Parent" }],
          onRestoreLocateOrigin: restore,
        })}
      />,
    );

    pressKey("Backspace");
    expect(onBack).toHaveBeenCalledTimes(1);
    expect(restore).not.toHaveBeenCalled();
    expect(peekLocateReturnContext()).not.toBeNull();

    pressKey("Escape");
    expect(explorer.setSelectedIds).toHaveBeenCalledWith(new Set());
    expect(explorer.setIsSelectionMode).toHaveBeenCalledWith(false);
    expect(restore).not.toHaveBeenCalled();
    expect(peekLocateReturnContext()).not.toBeNull();
  });

  it.each([
    { ctrlKey: true },
    { metaKey: true },
    { altKey: true },
    { shiftKey: true },
  ])("yields to modifier %o and does not restore", (mod) => {
    setLocateReturnContext(makeContext());
    const onBack = vi.fn();
    const restore = vi.fn(() => consumeLocateReturnContext());
    render(
      <MainContent
        {...baseProps({
          onBack,
          hasHistory: true,
          folderHistory: [{ id: "parent", name: "Parent" }],
          onRestoreLocateOrigin: restore,
        })}
      />,
    );

    pressKey("Backspace", mod);
    pressKey("Escape", mod);

    expect(restore).not.toHaveBeenCalled();
    expect(peekLocateReturnContext()).not.toBeNull();
    if ("shiftKey" in mod) {
      // Shift was not a Backspace guard before this slice; normal behavior stays.
      expect(onBack).toHaveBeenCalledTimes(1);
    } else {
      expect(onBack).not.toHaveBeenCalled();
    }
  });

  it("restores the My Drive snapshot's scroll offset and focused row", async () => {
    const snapshot = {
      restoreId: 7,
      folderId: "root",
      page: 1,
      searchQuery: "",
      sortOption: "name_natural",
      selectedIds: ["id0"],
      isSelectionMode: false,
      selectionAnchorId: "id0",
      focusedItemId: "id1",
      scrollOffset: 450,
    };
    setLocateReturnContext(
      makeContext({
        activeTab: "My Drive",
        currentFolderId: "root",
        currentFolderName: "Root",
        myDrive: snapshot,
      }),
    );
    const explorer = makeExplorerState(makeItems(3));
    useDriveExplorerMock.mockReturnValue(explorer);
    const restore = vi.fn(() => consumeLocateReturnContext());
    render(
      <MainContent
        {...baseProps({
          currentFolderId: "root",
          onRestoreLocateOrigin: restore,
        })}
      />,
    );

    pressKey("Backspace");

    await waitFor(() => {
      expect(scrollToOffsetSpy).toHaveBeenCalledWith(450, { align: "start" });
    });
    expect(
      useDriveExplorerMock.mock.calls.some(
        (call) => (call[6] as { restoreId?: number } | null)?.restoreId === 7,
      ),
    ).toBe(true);
    expect(document.activeElement?.getAttribute("role")).toBe("grid");
    expect(peekLocateReturnContext()).toBeNull();
  });

  it("returning to the source folder restores scroll without the folder-change scroll-to-top fighting it", async () => {
    const scrollToSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      writable: true,
      value: scrollToSpy,
    });
    try {
      const snapshot = {
        restoreId: 9,
        folderId: "root",
        page: 1,
        searchQuery: "",
        sortOption: "name_natural",
        selectedIds: [],
        isSelectionMode: false,
        selectionAnchorId: null,
        focusedItemId: null,
        scrollOffset: 450,
      };
      setLocateReturnContext(
        makeContext({
          activeTab: "My Drive",
          currentFolderId: "root",
          currentFolderName: "Root",
          myDrive: snapshot,
        }),
      );
      render(<FolderRestoreHarness onRestore={vi.fn()} />);

      pressKey("Escape");

      await waitFor(() => {
        expect(scrollToOffsetSpy).toHaveBeenCalledWith(450, {
          align: "start",
        });
      });
      expect(scrollToSpy).not.toHaveBeenCalled();
    } finally {
      delete (HTMLElement.prototype as unknown as { scrollTo?: unknown })
        .scrollTo;
    }
  });

  it("manual open file clears the pending context; next Backspace is normal", () => {
    setLocateReturnContext(makeContext());
    const onPlay = vi.fn();
    const onBack = vi.fn();
    const restore = vi.fn(() => consumeLocateReturnContext());
    render(
      <MainContent
        {...baseProps({
          onPlay,
          onBack,
          hasHistory: true,
          folderHistory: [{ id: "parent", name: "Parent" }],
          onRestoreLocateOrigin: restore,
        })}
      />,
    );

    fireEvent.click(screen.getByTestId("song-card-id0"));

    expect(onPlay).toHaveBeenCalledTimes(1);
    expect(peekLocateReturnContext()).toBeNull();

    pressKey("Backspace");
    expect(restore).not.toHaveBeenCalled();
    expect(onBack).toHaveBeenCalledTimes(1);
  });
});
