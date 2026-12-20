// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DriveItem } from "../../../types";
import { MainContent } from "./index";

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
    <div data-testid="song-card" data-item-id={item.id} />
  ),
}));

vi.mock("../../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: () => null,
  MOVE_PICKER_OPEN_ATTR: "data-move-picker-open",
}));

function makeItem(id: string, title: string): DriveItem {
  return {
    id,
    title,
    isFolder: false,
    trackInfo: {
      id,
      title,
      artist: "",
      streamUrl: "",
      size: 1000,
      originalName: `${title}.mp3`,
    },
  };
}

function makeExplorerState(overrides: Record<string, unknown> = {}) {
  const items = (overrides.filteredItems as DriveItem[] | undefined) ?? [];
  return {
    searchQuery: "",
    setSearchQuery: vi.fn(),
    searchMode: "global" as "global" | "recursive" | "folder",
    setSearchMode: vi.fn(),
    searchSort: { field: "relevance", dir: "desc" } as {
      field: "relevance" | "name" | "modifiedTime" | "size";
      dir: "asc" | "desc";
    },
    setSearchSort: vi.fn(),
    hasSearchQuery: false,
    searchStatus: "idle",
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

function installMotion(reduced: boolean) {
  const queue = new Map<number, FrameRequestCallback>();
  let nextId = 1;
  const raf = vi.fn((cb: FrameRequestCallback) => {
    const id = nextId++;
    queue.set(id, cb);
    return id;
  });
  vi.stubGlobal("requestAnimationFrame", raf);
  vi.stubGlobal(
    "cancelAnimationFrame",
    vi.fn((id: number) => {
      queue.delete(id);
    }),
  );
  vi.stubGlobal(
    "matchMedia",
    vi.fn((query: string) => ({
      matches: reduced && query.includes("prefers-reduced-motion"),
      media: query,
      onchange: null,
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      addListener: vi.fn(),
      removeListener: vi.fn(),
      dispatchEvent: vi.fn(),
    })),
  );
  return {
    raf,
    pending: () => queue.size,
    step(timestamp: number) {
      const batch = [...queue.entries()];
      queue.clear();
      for (const [, cb] of batch) cb(timestamp);
    },
  };
}

function transitionRoot(): HTMLElement {
  return screen.getByTestId("main-content-transition");
}

function contentLayer(): HTMLElement {
  return transitionRoot().querySelector(
    '[data-transition-content="true"]',
  ) as HTMLElement;
}

function idsOfCards(): Array<string | null> {
  return screen
    .queryAllByTestId("song-card")
    .map((el) => el.getAttribute("data-item-id"));
}

describe("MainContent search results shared transition", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("replays the shared fade/slide when search results appear, prefixed by a stable pending state (no per-keystroke replay)", () => {
    const raf = installMotion(false);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        filteredItems: [makeItem("folder-a", "Folder A")],
      }),
    );
    const { rerender } = render(<MainContent {...baseProps} />);
    const main = screen.getByTestId("main-scroll");
    const content = contentLayer();
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(idsOfCards()).toEqual(["folder-a"]);

    // First query character: pending search view appears (still one spinner).
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "s",
        hasSearchQuery: true,
        searchStatus: "pending",
        searchLoading: true,
        filteredItems: [],
      }),
    );
    rerender(<MainContent {...baseProps} onRefresh={vi.fn()} />);
    expect(transitionRoot().dataset.transitionPhase).toBe("entering");
    expect(document.querySelectorAll(".animate-spin")).toHaveLength(1);
    act(() => {
      raf.step(0);
      raf.step(300);
    });
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");

    // More keystrokes while the same pending view is visible do not replay.
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "so",
        hasSearchQuery: true,
        searchStatus: "pending",
        searchLoading: true,
        filteredItems: [],
      }),
    );
    rerender(<MainContent {...baseProps} onRefresh={vi.fn()} />);
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(raf.pending()).toBe(0);
    expect(document.querySelectorAll(".animate-spin")).toHaveLength(1);

    // Results arrive: the unified list replaces the spinner with one enter.
    const hits = [makeItem("hit-1", "Song One"), makeItem("hit-2", "Song Two")];
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "song",
        hasSearchQuery: true,
        searchStatus: "success",
        searchLoading: false,
        filteredItems: hits,
      }),
    );
    rerender(<MainContent {...baseProps} onRefresh={vi.fn()} />);

    expect(transitionRoot().dataset.transitionPhase).toBe("entering");
    expect(contentLayer()).toBe(content);
    expect(screen.getByTestId("main-scroll")).toBe(main);
    expect(idsOfCards()).toEqual(["hit-1", "hit-2"]);
    expect(document.querySelectorAll(".animate-spin")).toHaveLength(0);
    expect(screen.queryAllByTestId("skeleton-row")).toHaveLength(0);
    expect(contentLayer().style.opacity).toBe("0");
    expect(contentLayer().style.transform).toBe("translate3d(0, -12px, 0)");
    expect(raf.pending()).toBe(1);

    act(() => {
      raf.step(0);
      raf.step(150);
    });
    expect(Number(contentLayer().style.opacity)).toBeCloseTo(0.5, 2);
    act(() => {
      raf.step(300);
    });
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(raf.pending()).toBe(0);
    expect(contentLayer()).toBe(content);
    expect(screen.getByTestId("main-scroll")).toBe(main);
  });

  it("replays when a new query replaces the result list and keeps one spinner while local hits show", () => {
    const raf = installMotion(false);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "song",
        hasSearchQuery: true,
        searchStatus: "success",
        searchLoading: true,
        filteredItems: [makeItem("hit-1", "Song One")],
      }),
    );
    const { rerender } = render(<MainContent {...baseProps} />);
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(idsOfCards()).toEqual(["hit-1"]);
    expect(document.querySelectorAll(".animate-spin")).toHaveLength(1);

    // New query with a directly replaced list.
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "album",
        hasSearchQuery: true,
        searchStatus: "success",
        searchLoading: true,
        filteredItems: [
          makeItem("hit-9", "Album Nine"),
          makeItem("hit-10", "Album Ten"),
        ],
      }),
    );
    rerender(<MainContent {...baseProps} onRefresh={vi.fn()} />);

    expect(transitionRoot().dataset.transitionPhase).toBe("entering");
    expect(idsOfCards()).toEqual(["hit-9", "hit-10"]);
    // Unified list + single spinner rule preserved during the transition.
    expect(document.querySelectorAll(".animate-spin")).toHaveLength(1);
    expect(screen.getByText("drive.searching")).toBeTruthy();
    expect(contentLayer().style.opacity).toBe("0");
    expect(raf.pending()).toBe(1);
    act(() => {
      raf.step(0);
      raf.step(300);
    });
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");

    // Unrelated rerender (same query/results identity) never replays.
    const rafCallsBefore = raf.raf.mock.calls.length;
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "album",
        hasSearchQuery: true,
        searchStatus: "success",
        searchLoading: false,
        filteredItems: [
          makeItem("hit-9", "Album Nine"),
          makeItem("hit-10", "Album Ten"),
        ],
        selectedIds: new Set(["hit-9"]),
      }),
    );
    rerender(<MainContent {...baseProps} onRefresh={vi.fn()} />);
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(raf.raf.mock.calls.length).toBe(rafCallsBefore);
  });

  it("replays when the same query's result list is replaced (remote hits merge in) without replaying on identical ids", () => {
    const raf = installMotion(false);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "song",
        hasSearchQuery: true,
        searchStatus: "success",
        searchLoading: true,
        filteredItems: [makeItem("hit-1", "Song One")],
      }),
    );
    const { rerender } = render(<MainContent {...baseProps} />);
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");

    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "song",
        hasSearchQuery: true,
        searchStatus: "success",
        searchLoading: false,
        filteredItems: [
          makeItem("hit-1", "Song One"),
          makeItem("hit-2", "Song Two"),
        ],
      }),
    );
    rerender(<MainContent {...baseProps} onRefresh={vi.fn()} />);
    expect(transitionRoot().dataset.transitionPhase).toBe("entering");
    expect(idsOfCards()).toEqual(["hit-1", "hit-2"]);
    act(() => {
      raf.step(0);
      raf.step(300);
    });
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");

    const rafCallsBefore = raf.raf.mock.calls.length;
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "song",
        hasSearchQuery: true,
        searchStatus: "success",
        searchLoading: false,
        filteredItems: [
          makeItem("hit-1", "Song One"),
          makeItem("hit-2", "Song Two"),
        ],
      }),
    );
    rerender(<MainContent {...baseProps} onRefresh={vi.fn()} />);
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(raf.raf.mock.calls.length).toBe(rafCallsBefore);
  });

  it("replays when clearing the search returns to the folder view and preserves scroll", () => {
    const raf = installMotion(false);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "song",
        hasSearchQuery: true,
        searchStatus: "success",
        searchLoading: false,
        filteredItems: [makeItem("hit-1", "Song One")],
      }),
    );
    const { rerender } = render(<MainContent {...baseProps} />);
    const main = screen.getByTestId("main-scroll");
    main.scrollTop = 87;
    const content = contentLayer();
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");

    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "",
        hasSearchQuery: false,
        searchStatus: "idle",
        searchLoading: false,
        filteredItems: [
          makeItem("folder-a", "Folder A"),
          makeItem("folder-b", "Folder B"),
        ],
      }),
    );
    rerender(<MainContent {...baseProps} onRefresh={vi.fn()} />);

    expect(transitionRoot().dataset.transitionPhase).toBe("entering");
    expect(idsOfCards()).toEqual(["folder-a", "folder-b"]);
    expect(document.querySelectorAll(".animate-spin")).toHaveLength(0);
    expect(contentLayer()).toBe(content);
    expect(screen.getByTestId("main-scroll")).toBe(main);
    expect(main.scrollTop).toBe(87);
    expect(contentLayer().style.opacity).toBe("0");
    expect(raf.pending()).toBe(1);
    act(() => {
      raf.step(0);
      raf.step(150);
    });
    expect(Number(contentLayer().style.opacity)).toBeCloseTo(0.5, 2);
    act(() => {
      raf.step(300);
    });
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(raf.pending()).toBe(0);
  });

  it("snaps instantly under prefers-reduced-motion for results appear and clearing search", () => {
    const raf = installMotion(true);
    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({ filteredItems: [makeItem("folder-a", "Folder A")] }),
    );
    const { rerender } = render(<MainContent {...baseProps} />);

    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "song",
        hasSearchQuery: true,
        searchStatus: "success",
        searchLoading: false,
        filteredItems: [makeItem("hit-1", "Song One")],
      }),
    );
    rerender(<MainContent {...baseProps} onRefresh={vi.fn()} />);
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(idsOfCards()).toEqual(["hit-1"]);
    expect(raf.raf).not.toHaveBeenCalled();
    expect(contentLayer().style.opacity).toBe("");

    useDriveExplorerMock.mockReturnValue(
      makeExplorerState({
        searchQuery: "",
        hasSearchQuery: false,
        searchStatus: "idle",
        searchLoading: false,
        filteredItems: [makeItem("folder-a", "Folder A")],
      }),
    );
    rerender(<MainContent {...baseProps} onRefresh={vi.fn()} />);
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(idsOfCards()).toEqual(["folder-a"]);
    expect(raf.raf).not.toHaveBeenCalled();
    expect(contentLayer().style.opacity).toBe("");
  });
});
