// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import type { DriveItem } from "../../../types";
import type { TelegramRootScanState } from "../../../hooks/useTelegramRootScan";

// Slice 3.4: background refresh/search is exposed as aria-busy on the list
// grid and as a single debounced, politely-announced sr-only live region.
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

vi.mock("react-i18next", () => {
  const translate = (key: string) => key;
  return {
    useTranslation: () => ({ t: translate }),
    initReactI18next: { type: "3rdParty", init: () => {} },
  };
});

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

const { useDriveExplorerMock, refreshMock, telegramScanMock } = vi.hoisted(
  () => {
    type IdleRefresh = {
      active: boolean;
      loading: boolean;
      error: boolean;
      unopenable: boolean;
      openFailed: boolean;
      refreshing: boolean;
      retry: () => void;
      refreshNow: () => void;
    };
    const noop = () => {};
    const idleRefresh = (): IdleRefresh => ({
      active: false,
      loading: false,
      error: false,
      unopenable: false,
      openFailed: false,
      refreshing: false,
      retry: noop,
      refreshNow: noop,
    });
    return {
      useDriveExplorerMock: vi.fn(),
      refreshMock: {
        hhpanda: undefined as IdleRefresh | undefined,
        stp: undefined as IdleRefresh | undefined,
        source3: undefined as IdleRefresh | undefined,
        sports: undefined as IdleRefresh | undefined,
        idleRefresh,
      },
      telegramScanMock: {
        state: {
          isTelegramRoot: false,
          peerId: null as string | null,
          topicId: null as string | null,
          phase: null as TelegramRootScanState["phase"],
          indexedCount: 0,
          mode: undefined,
          waitSeconds: undefined,
          errorCode: undefined,
          retry: noop,
        } as TelegramRootScanState,
      },
    };
  },
);

vi.mock("../../../hooks/useDriveExplorer", () => ({
  useDriveExplorer: useDriveExplorerMock,
}));

vi.mock("../../../hooks/useTelegramRootScan", () => ({
  useTelegramRootScan: () => telegramScanMock.state,
}));

vi.mock("../../../hooks/useHhpandaListingRefresh", () => ({
  useHhpandaListingRefresh: () =>
    refreshMock.hhpanda ?? refreshMock.idleRefresh(),
}));

vi.mock("../../../hooks/useSieutamphimListingRefresh", () => ({
  useSieutamphimListingRefresh: () =>
    refreshMock.stp ?? refreshMock.idleRefresh(),
}));

vi.mock("../../../hooks/useSource3ListingRefresh", () => ({
  useSource3ListingRefresh: () =>
    refreshMock.source3 ?? refreshMock.idleRefresh(),
}));

vi.mock("../../../hooks/useSportsListingRefresh", () => ({
  useSportsListingRefresh: () =>
    refreshMock.sports ?? refreshMock.idleRefresh(),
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

import { MainContent } from "./index";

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

function makeItems(n: number): DriveItem[] {
  return Array.from({ length: n }, (_, i) =>
    makeItem(`id${String(i)}`, `Song ${String(i)}`),
  );
}

function makeExplorerState(overrides: Record<string, unknown> = {}) {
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
    searchStatus: "idle",
    searchLoading: false,
    hasSearchQuery: false,
    isListingPending: false,
    ...overrides,
  };
}

// Fresh props on every call so React.memo on MainContent does not skip the
// rerender when only mocked hook state changed.
function makeProps(overrides: Record<string, unknown> = {}) {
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
    sortOption: "name",
    onSortChange: vi.fn(),
    ...overrides,
  };
}

type RefreshOverride = {
  active?: boolean;
  loading?: boolean;
  error?: boolean;
  unopenable?: boolean;
  openFailed?: boolean;
  refreshing?: boolean;
};

function makeRefresh(overrides: RefreshOverride = {}) {
  return { ...refreshMock.idleRefresh(), ...overrides };
}

function liveRegion(): HTMLElement {
  return screen.getByTestId("main-content-live-status");
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

describe("MainContent list a11y: aria-busy + debounced live region", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.clearAllMocks();
    refreshMock.hhpanda = undefined;
    refreshMock.stp = undefined;
    refreshMock.source3 = undefined;
    refreshMock.sports = undefined;
    telegramScanMock.state = {
      isTelegramRoot: false,
      peerId: null,
      topicId: null,
      phase: null,
      indexedCount: 0,
      mode: undefined,
      waitSeconds: undefined,
      errorCode: undefined,
      retry: () => {},
    };
  });

  it("sets aria-busy on the list grid while a listing refresh runs and clears it when done", () => {
    vi.useFakeTimers();
    useDriveExplorerMock.mockReturnValue(makeExplorerState());
    refreshMock.hhpanda = makeRefresh({ active: true, refreshing: true });

    const view = render(<MainContent {...makeProps()} />);
    const live = liveRegion();
    expect(live.getAttribute("aria-live")).toBe("polite");
    expect(live.className).toContain("sr-only");

    expect(screen.getByRole("grid").getAttribute("aria-busy")).toBe("true");
    // Starting a refresh never announces anything.
    advance(2000);
    expect(live.textContent).toBe("");

    refreshMock.hhpanda = makeRefresh({ active: true });
    view.rerender(<MainContent {...makeProps()} />);
    expect(screen.getByRole("grid").getAttribute("aria-busy")).toBeNull();
    expect(live.textContent).toBe("");
    advance(400);
    expect(live.textContent).toBe("");
    advance(500);
    expect(live.textContent).toBe("common.updated");
  });

  it("re-announces an identical updated outcome after a later refresh", () => {
    vi.useFakeTimers();
    useDriveExplorerMock.mockReturnValue(makeExplorerState());
    refreshMock.hhpanda = makeRefresh({ active: true, refreshing: true });

    const view = render(<MainContent {...makeProps()} />);
    refreshMock.hhpanda = makeRefresh({ active: true });
    view.rerender(<MainContent {...makeProps()} />);
    advance(800);
    expect(liveRegion().textContent).toBe("common.updated");

    refreshMock.hhpanda = makeRefresh({ active: true, refreshing: true });
    view.rerender(<MainContent {...makeProps()} />);
    refreshMock.hhpanda = makeRefresh({ active: true });
    view.rerender(<MainContent {...makeProps()} />);
    advance(800);
    expect(liveRegion().textContent).toBe("");
    advance(50);
    expect(liveRegion().textContent).toBe("common.updated");
  });

  it("announces the existing error key after debounce when a refresh fails", () => {
    vi.useFakeTimers();
    useDriveExplorerMock.mockReturnValue(makeExplorerState());
    refreshMock.stp = makeRefresh({ active: true, loading: true });

    const view = render(<MainContent {...makeProps()} />);
    expect(screen.getByRole("grid").getAttribute("aria-busy")).toBe("true");
    expect(liveRegion().textContent).toBe("");

    refreshMock.stp = makeRefresh({ active: true, error: true });
    view.rerender(<MainContent {...makeProps()} />);
    expect(screen.getByRole("grid").getAttribute("aria-busy")).toBeNull();
    expect(liveRegion().textContent).toBe("");
    advance(400);
    expect(liveRegion().textContent).toBe("");
    advance(500);
    expect(liveRegion().textContent).toBe("stp.load_failed");
  });

  it("sets aria-busy while a background search runs and announces when it settles", () => {
    vi.useFakeTimers();
    const items = makeItems(3);
    const loadingExplorer = makeExplorerState({
      searchQuery: "song",
      hasSearchQuery: true,
      searchLoading: true,
      searchStatus: "pending",
      currentItems: items,
      filteredItems: items,
    });
    useDriveExplorerMock.mockReturnValue(loadingExplorer);

    const view = render(<MainContent {...makeProps()} />);
    expect(screen.getByRole("grid").getAttribute("aria-busy")).toBe("true");
    advance(2000);
    expect(liveRegion().textContent).toBe("");

    useDriveExplorerMock.mockReturnValue({
      ...loadingExplorer,
      searchLoading: false,
      searchStatus: "success",
    });
    view.rerender(<MainContent {...makeProps()} />);
    expect(screen.getByRole("grid").getAttribute("aria-busy")).toBeNull();
    advance(400);
    expect(liveRegion().textContent).toBe("");
    advance(500);
    expect(liveRegion().textContent).toBe("common.updated");
  });

  it("sets aria-busy while a silent Telegram channel index runs in the background", () => {
    vi.useFakeTimers();
    useDriveExplorerMock.mockReturnValue(makeExplorerState());
    telegramScanMock.state = {
      isTelegramRoot: true,
      peerId: "-1009",
      topicId: null,
      phase: "scanning",
      indexedCount: 3,
      mode: "initial",
      waitSeconds: undefined,
      errorCode: undefined,
      retry: () => {},
    };

    const view = render(<MainContent {...makeProps()} />);
    expect(screen.queryByTestId("telegram-scan-status")).toBeNull();
    expect(screen.getByRole("grid").getAttribute("aria-busy")).toBe("true");

    telegramScanMock.state = {
      ...telegramScanMock.state,
      phase: "done",
      indexedCount: 3,
    };
    view.rerender(<MainContent {...makeProps()} />);
    expect(screen.getByRole("grid").getAttribute("aria-busy")).toBeNull();
    advance(900);
    expect(liveRegion().textContent).toBe("common.updated");
  });

  it("cancels a pending announcement when another refresh starts", () => {
    vi.useFakeTimers();
    useDriveExplorerMock.mockReturnValue(makeExplorerState());
    refreshMock.hhpanda = makeRefresh({
      active: true,
      refreshing: true,
    });

    const view = render(<MainContent {...makeProps()} />);
    refreshMock.hhpanda = makeRefresh({ active: true });
    view.rerender(<MainContent {...makeProps()} />);
    advance(400);
    expect(liveRegion().textContent).toBe("");

    refreshMock.hhpanda = makeRefresh({ active: true, refreshing: true });
    view.rerender(<MainContent {...makeProps()} />);
    advance(2000);
    expect(liveRegion().textContent).toBe("");

    refreshMock.hhpanda = makeRefresh({ active: true });
    view.rerender(<MainContent {...makeProps()} />);
    advance(900);
    expect(liveRegion().textContent).toBe("common.updated");
  });

  it("clears the pending debounce timer on unmount", () => {
    vi.useFakeTimers();
    useDriveExplorerMock.mockReturnValue(makeExplorerState());
    refreshMock.hhpanda = makeRefresh({ active: true, refreshing: true });

    const view = render(<MainContent {...makeProps()} />);
    refreshMock.hhpanda = makeRefresh({ active: true });
    view.rerender(<MainContent {...makeProps()} />);
    const clearSpy = vi.spyOn(globalThis, "clearTimeout");
    view.unmount();
    expect(clearSpy).toHaveBeenCalled();
    clearSpy.mockRestore();
    advance(2000);
  });
});
