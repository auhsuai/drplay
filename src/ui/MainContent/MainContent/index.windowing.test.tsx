// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  cleanup,
  act,
  fireEvent,
} from "@testing-library/react";
import { MainContent } from "./index";
import { HEADER_CHROME_HEIGHT_PX } from "../hooks/useSkeletonRows";
import type { DriveItem } from "../../../types";
import { DEBUG_EVENTS } from "../../debug/debugEvents";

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
  SongCard: vi.fn(({ item }: { item: DriveItem }) => (
    <div data-testid="song-card" data-item-id={item.id} />
  )),
}));

// FolderSelectionScreen is out of scope for this task (bulk move closes
// immediately); the stub simulates the real screen's "choose folder" action
// so MainContent's onSelectFolder wiring can be tested in isolation.
vi.mock("../../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: ({
    onSelectFolder,
    searchModesEnabled,
  }: {
    onSelectFolder: (folderId: string) => void;
    searchModesEnabled?: boolean;
  }) => (
    <div
      data-testid="folder-screen-stub"
      data-search-modes-enabled={String(searchModesEnabled === true)}
    >
      <button
        onClick={() => {
          onSelectFolder("dest-folder");
        }}
      >
        choose destination
      </button>
    </div>
  ),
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

// Mirrors the return shape of the real useDriveExplorer hook (src/hooks/useDriveExplorer.ts).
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

describe("MainContent paginated rendering", () => {
  beforeEach(() => {
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(3)));
  });

  afterEach(() => {
    cleanup();
  });

  it("renders all items when count is less than PAGE_SIZE", () => {
    render(<MainContent {...baseProps} />);
    const cards = screen.getAllByTestId("song-card");
    expect(cards.length).toBe(3);
  });

  it("should only render visible items using react-virtual", () => {
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(60)));
    render(<MainContent {...baseProps} />);
    expect(screen.getAllByTestId("song-card").length).toBe(60);
    expect(document.querySelector("main")).toBeTruthy();
  });
});

describe("MainContent file-list container", () => {
  beforeEach(() => {
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(3)));
  });

  afterEach(() => {
    cleanup();
  });

  it("marks the file-list container as the drop region ([data-drop-region])", () => {
    render(<MainContent {...baseProps} />);
    expect(document.querySelector("[data-drop-region]")).not.toBeNull();
  });
});

describe("MainContent loading state (skeleton rows replace centered spinner)", () => {
  beforeEach(() => {
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(3)));
  });

  afterEach(() => {
    cleanup();
  });

  it('renders a skeleton row list (count derived from viewport height) with role="status" instead of the LoaderCircle spinner while loading', () => {
    render(<MainContent {...baseProps} isLoading={true} />);
    const status = screen.getByRole("status");
    expect(status.getAttribute("aria-label")).toBe("loading");
    const expectedRows = Math.max(
      4,
      Math.ceil((window.innerHeight - HEADER_CHROME_HEIGHT_PX) / 72),
    );
    expect(screen.getAllByTestId("skeleton-row")).toHaveLength(expectedRows);
    // The old centered spinner (LoaderCircle with animate-spin) must be gone.
    expect(document.querySelector(".animate-spin")).toBeNull();
  });

  it("hides the skeleton and renders the real list once loading finishes", () => {
    render(<MainContent {...baseProps} isLoading={false} />);
    expect(screen.queryByTestId("skeleton-row")).toBeNull();
    expect(screen.queryByRole("status")).toBeNull();
    expect(screen.getAllByTestId("song-card").length).toBe(3);
  });

  it("keeps the empty state (no audio) when loading finished with no items", () => {
    useDriveExplorerMock.mockReturnValue(makeExplorerState([]));
    render(<MainContent {...baseProps} isLoading={false} />);
    expect(screen.queryByTestId("skeleton-row")).toBeNull();
    expect(screen.getByText("drive.no_audio")).toBeTruthy();
    expect(screen.queryByTestId("song-card")).toBeNull();
  });

  it("skeleton rows keep their natural 72px + 12px pitch (no min-height wrapper, no flex-1 stretch) and never show the empty state", () => {
    render(<MainContent {...baseProps} isLoading={true} />);
    const status = screen.getByRole("status", { name: "loading" });
    // Row height must be deterministic: nothing may depend on the WebView
    // resolving min-height:calc(100% - HEADER_CHROME_HEIGHT_PX) inside the
    // auto-height [data-drop-region] container.
    expect(status.style.minHeight).toBe("");
    const rows = screen.getAllByTestId("skeleton-row");
    expect(rows).toHaveLength(
      Math.max(
        4,
        Math.ceil((window.innerHeight - HEADER_CHROME_HEIGHT_PX) / 72),
      ),
    );
    for (const row of rows) {
      expect(row.className).not.toContain("flex-1");
    }
    // SkeletonRowList keeps its natural container: gap-3 (12px) mirrors the
    // real list's pb-3 wrapper, so the pitch stays 72px + 12px = SongCard rows.
    const row = rows[0];
    if (row === undefined) throw new Error("expected skeleton row");
    const container = row.parentElement;
    expect(container).not.toBeNull();
    if (container) {
      expect(container.className).not.toContain("h-full");
      expect(container.className).toContain("gap-3");
    }
    // While loading, the empty-state branch must never be reachable.
    expect(screen.queryByText("drive.no_audio")).toBeNull();
  });

  it("crossfades skeleton to the real list with no blank frame and preserves scrollTop/container", () => {
    const queue = new Map<number, FrameRequestCallback>();
    let nextId = 1;
    vi.stubGlobal(
      "requestAnimationFrame",
      vi.fn((cb: FrameRequestCallback) => {
        const id = nextId++;
        queue.set(id, cb);
        return id;
      }),
    );
    vi.stubGlobal(
      "cancelAnimationFrame",
      vi.fn((id: number) => {
        queue.delete(id);
      }),
    );
    vi.stubGlobal(
      "matchMedia",
      vi.fn((query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addEventListener: vi.fn(),
        removeEventListener: vi.fn(),
        addListener: vi.fn(),
        removeListener: vi.fn(),
        dispatchEvent: vi.fn(),
      })),
    );
    try {
      const { rerender } = render(
        <MainContent {...baseProps} isLoading={true} />,
      );
      const main = screen.getByTestId("main-scroll");
      main.scrollTop = 140;
      expect(screen.getAllByTestId("skeleton-row").length).toBeGreaterThan(0);

      rerender(<MainContent {...baseProps} isLoading={false} />);

      // Same scroll container, same scroll position, and BOTH layers exist
      // during the crossfade (never a frame with neither).
      expect(screen.getByTestId("main-scroll")).toBe(main);
      expect(main.scrollTop).toBe(140);
      expect(screen.getAllByTestId("song-card")).toHaveLength(3);
      const skeletonRows = screen.getAllByTestId("skeleton-row");
      expect(skeletonRows.length).toBeGreaterThan(0);
      const skeletonLayer = skeletonRows[0]?.closest(
        '[data-transition-skeleton="true"]',
      ) as HTMLElement;
      expect(skeletonLayer.className).toContain("absolute");
      expect(skeletonLayer.getAttribute("aria-hidden")).toBe("true");
      expect(
        document.querySelector('[data-transition-phase="transitioning"]'),
      ).not.toBeNull();

      act(() => {
        const step = (ts: number) => {
          const batch = [...queue.entries()];
          queue.clear();
          for (const [, cb] of batch) cb(ts);
        };
        step(0);
        step(150);
        const contentLayer = document.querySelector(
          '[data-transition-content="true"]',
        ) as HTMLElement;
        expect(Number(contentLayer.style.opacity)).toBeCloseTo(0.5, 2);
        step(300);
      });

      expect(screen.queryAllByTestId("skeleton-row")).toHaveLength(0);
      expect(screen.getAllByTestId("song-card")).toHaveLength(3);
      expect(screen.getByTestId("main-scroll")).toBe(main);
      expect(main.scrollTop).toBe(140);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("recomputes the skeleton row count on window resize (useSyncExternalStore subscription)", () => {
    const originalHeight = window.innerHeight;
    const setInnerHeight = (value: number): void => {
      Object.defineProperty(window, "innerHeight", {
        configurable: true,
        value,
      });
    };
    try {
      setInnerHeight(768);
      render(<MainContent {...baseProps} isLoading={true} />);
      expect(screen.getAllByTestId("skeleton-row")).toHaveLength(
        Math.max(4, Math.ceil((768 - HEADER_CHROME_HEIGHT_PX) / 72)),
      );

      act(() => {
        setInnerHeight(400);
        fireEvent.resize(window);
      });

      expect(screen.getAllByTestId("skeleton-row")).toHaveLength(
        Math.max(4, Math.ceil((400 - HEADER_CHROME_HEIGHT_PX) / 72)),
      );
    } finally {
      setInnerHeight(originalHeight);
    }
  });
});

describe("MainContent folder navigation transitions (shared audio-editor fade/slide)", () => {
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
      vi.fn((id: number) => queue.delete(id)),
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

  beforeEach(() => {
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(3)));
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      writable: true,
      value: vi.fn(),
    });
  });

  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(HTMLElement.prototype, "scrollTo");
  });

  function transitionRoot(): HTMLElement {
    return screen.getByTestId("main-content-transition");
  }

  function contentLayer(): HTMLElement {
    return document.querySelector(
      '[data-testid="main-content-transition"] [data-transition-content="true"]',
    ) as HTMLElement;
  }

  it("subfolder → root (no loading flag, e.g. cached or virtual root) replays the shared fade/slide without remounting the list or losing scroll", () => {
    const raf = installMotion(false);
    const { rerender } = render(
      <MainContent
        {...baseProps}
        currentFolderId="subfolder"
        folderHistory={[{ id: "root", name: "My Drive" }]}
        hasHistory
      />,
    );
    const main = screen.getByTestId("main-scroll");
    main.scrollTop = 123;
    const beforeCards = screen.getAllByTestId("song-card");
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");

    rerender(
      <MainContent
        {...baseProps}
        currentFolderId="root"
        folderHistory={[]}
        hasHistory={false}
      />,
    );

    expect(transitionRoot().dataset.transitionPhase).toBe("entering");
    expect(screen.getAllByTestId("song-card")).toHaveLength(3);
    expect(screen.queryByTestId("skeleton-row")).toBeNull();
    if (beforeCards[0] !== undefined) {
      expect(screen.getAllByTestId("song-card")[0]).toBe(beforeCards[0]);
    }
    expect(screen.getByTestId("main-scroll")).toBe(main);
    expect(main.scrollTop).toBe(123);
    const content = contentLayer();
    expect(content.style.opacity).toBe("0");
    expect(content.style.transform).toBe("translate3d(0, -12px, 0)");
    expect(raf.pending()).toBe(1);

    act(() => {
      raf.step(0);
      raf.step(150);
    });
    expect(Number(content.style.opacity)).toBeCloseTo(0.5, 2);
    expect(parseFloat(content.style.transform.split(",")[1] ?? "")).toBeCloseTo(
      -6,
      1,
    );

    act(() => {
      raf.step(300);
    });
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(raf.pending()).toBe(0);
    expect(screen.getAllByTestId("song-card")).toHaveLength(3);
    expect(screen.getByTestId("main-scroll")).toBe(main);
  });

  it("root → subfolder that loads crossfades skeleton→content once and does not double-animate after settling", () => {
    const raf = installMotion(false);
    const { rerender } = render(
      <MainContent {...baseProps} currentFolderId="root" isLoading={false} />,
    );

    rerender(
      <MainContent {...baseProps} currentFolderId="sub" isLoading={true} />,
    );
    expect(transitionRoot().dataset.transitionPhase).toBe("loading");
    expect(screen.getAllByTestId("skeleton-row").length).toBeGreaterThan(0);

    rerender(
      <MainContent {...baseProps} currentFolderId="sub" isLoading={false} />,
    );
    expect(transitionRoot().dataset.transitionPhase).toBe("transitioning");
    expect(screen.getAllByTestId("song-card")).toHaveLength(3);
    expect(screen.getAllByTestId("skeleton-row").length).toBeGreaterThan(0);

    act(() => {
      raf.step(0);
      raf.step(150);
      raf.step(300);
    });
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(screen.queryAllByTestId("skeleton-row")).toHaveLength(0);
    expect(raf.pending()).toBe(0);
  });

  it("root → subfolder cached (no loading flag) also plays the shared fade/slide", () => {
    const raf = installMotion(false);
    const { rerender } = render(
      <MainContent {...baseProps} currentFolderId="root" />,
    );
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");

    rerender(
      <MainContent
        {...baseProps}
        currentFolderId="sub"
        folderHistory={[{ id: "root", name: "My Drive" }]}
        hasHistory
      />,
    );

    expect(transitionRoot().dataset.transitionPhase).toBe("entering");
    expect(contentLayer().style.opacity).toBe("0");
    expect(raf.pending()).toBe(1);
    act(() => {
      raf.step(0);
      raf.step(300);
    });
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
  });

  it("breadcrumb jump to an ancestor plays the shared fade/slide", () => {
    const raf = installMotion(false);
    const { rerender } = render(
      <MainContent
        {...baseProps}
        currentFolderId="child-2"
        folderHistory={[
          { id: "root", name: "My Drive" },
          { id: "parent", name: "Parent" },
        ]}
        hasHistory
      />,
    );

    rerender(
      <MainContent
        {...baseProps}
        currentFolderId="parent"
        folderHistory={[{ id: "root", name: "My Drive" }]}
        hasHistory
      />,
    );

    expect(transitionRoot().dataset.transitionPhase).toBe("entering");
    expect(contentLayer().style.opacity).toBe("0");
    expect(raf.pending()).toBe(1);
    act(() => {
      raf.step(0);
      raf.step(300);
    });
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
  });

  it("folder navigation snaps instantly under prefers-reduced-motion without scheduling rAF", () => {
    const raf = installMotion(true);
    const { rerender } = render(
      <MainContent
        {...baseProps}
        currentFolderId="child-2"
        folderHistory={[
          { id: "root", name: "My Drive" },
          { id: "parent", name: "Parent" },
        ]}
        hasHistory
      />,
    );

    rerender(
      <MainContent
        {...baseProps}
        currentFolderId="parent"
        folderHistory={[{ id: "root", name: "My Drive" }]}
        hasHistory
      />,
    );

    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(raf.raf).not.toHaveBeenCalled();
    expect(screen.getAllByTestId("song-card")).toHaveLength(3);
    expect(contentLayer().style.opacity).toBe("");
  });

  it("unrelated rerender in the same folder does not replay the transition", () => {
    const raf = installMotion(false);
    const { rerender } = render(
      <MainContent {...baseProps} currentFolderId="root" />,
    );
    rerender(
      <MainContent {...baseProps} currentFolderId="root" currentTrack={null} />,
    );
    expect(transitionRoot().dataset.transitionPhase).toBe("ready");
    expect(raf.raf).not.toHaveBeenCalled();
  });
});

describe("MainContent debug triggers (DEV only)", () => {
  beforeEach(() => {
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(3)));
  });

  afterEach(() => {
    cleanup();
  });

  // Explorer mock whose setters actually mutate the state object, so a
  // dispatch that calls explorer.setIsSelectionMode(true) is visible to a
  // rerender (the real hook's useState setters trigger their own render —
  // the mock cannot, so the tests rerender explicitly).
  function makeControllableExplorer(items: DriveItem[]) {
    const explorer = makeExplorerState(items);
    explorer.setIsSelectionMode.mockImplementation((v: boolean) => {
      explorer.isSelectionMode = v;
    });
    return explorer;
  }

  it("BULK_DELETE dispatch opens the BulkDeleteConfirmModal", () => {
    render(<MainContent {...baseProps} />);
    expect(screen.queryByText("drive.bulk_delete_title")).toBeNull();

    act(() => {
      window.dispatchEvent(new CustomEvent(DEBUG_EVENTS.BULK_DELETE));
    });

    expect(screen.getByText("drive.bulk_delete_title")).not.toBeNull();
  });

  it("the debug-opened bulk delete modal still closes through its normal onClose", () => {
    render(<MainContent {...baseProps} />);
    act(() => {
      window.dispatchEvent(new CustomEvent(DEBUG_EVENTS.BULK_DELETE));
    });
    expect(screen.getByText("drive.bulk_delete_title")).not.toBeNull();

    fireEvent.click(screen.getByText("menu.cancel"));

    expect(screen.queryByText("drive.bulk_delete_title")).toBeNull();
  });

  it("SELECTION_MODE dispatch enters selection mode (toolbar appears)", () => {
    useDriveExplorerMock.mockReturnValue(
      makeControllableExplorer(makeItems(3)),
    );
    const { rerender } = render(<MainContent {...baseProps} />);
    expect(screen.queryByText("drive.select_all")).toBeNull();

    act(() => {
      window.dispatchEvent(new CustomEvent(DEBUG_EVENTS.SELECTION_MODE));
    });
    // MainContent is React.memo-wrapped, so a props-identical rerender is
    // skipped; the explorer mock's setter cannot trigger React on its own
    // (the real useState setter can). An unrelated prop change flushes the
    // mutated selection state into the DOM. The toolbar lives in the header
    // chrome, which renders regardless of isLoading.
    rerender(<MainContent {...baseProps} isLoading={true} />);

    expect(screen.getByText("drive.select_all")).not.toBeNull();
  });

  it("selection can still be exited through the existing clear-selection path", () => {
    const explorer = makeControllableExplorer(makeItems(3));
    useDriveExplorerMock.mockReturnValue(explorer);
    const { rerender } = render(<MainContent {...baseProps} />);
    act(() => {
      window.dispatchEvent(new CustomEvent(DEBUG_EVENTS.SELECTION_MODE));
    });
    rerender(<MainContent {...baseProps} isLoading={true} />);
    expect(screen.getByText("drive.select_all")).not.toBeNull();

    // The real clear path: TopNavigationBar onClearSelection calls
    // explorer.setIsSelectionMode(false) + setSelectedIds(new Set()).
    act(() => {
      explorer.setIsSelectionMode(false);
    });
    rerender(<MainContent {...baseProps} isLoading={false} />);

    expect(screen.queryByText("drive.select_all")).toBeNull();
  });

  it("PAGINATION dispatch forces the pagination controls to appear (debug totalPages override)", () => {
    const explorer = makeExplorerState(makeItems(3));
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);
    expect(screen.queryByText("pagination.next")).toBeNull();

    act(() => {
      window.dispatchEvent(new CustomEvent(DEBUG_EVENTS.PAGINATION));
    });

    expect(screen.getByText("pagination.next")).not.toBeNull();
    expect(screen.getByText("/ 2")).not.toBeNull();
  });

  it("clicking a page after the PAGINATION dispatch routes through the real onPageChange (no crash)", async () => {
    const explorer = makeExplorerState(makeItems(3));
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);
    act(() => {
      window.dispatchEvent(new CustomEvent(DEBUG_EVENTS.PAGINATION));
    });
    expect(screen.getByText("pagination.next")).not.toBeNull();

    await act(async () => {
      fireEvent.click(screen.getByText("pagination.next"));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    expect(explorer.setCurrentPage).toHaveBeenCalledTimes(1);
  });

  it("unmount -> dispatching BULK_DELETE / SELECTION_MODE / PAGINATION is a no-op (listeners cleaned up)", () => {
    const { unmount } = render(<MainContent {...baseProps} />);
    unmount();

    expect(() => {
      act(() => {
        window.dispatchEvent(new CustomEvent(DEBUG_EVENTS.BULK_DELETE));
        window.dispatchEvent(new CustomEvent(DEBUG_EVENTS.SELECTION_MODE));
        window.dispatchEvent(new CustomEvent(DEBUG_EVENTS.PAGINATION));
      });
    }).not.toThrow();
  });
});

describe("MainContent bulk dialogs close immediately on confirm (background action)", () => {
  beforeEach(() => {
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(3)));
  });

  afterEach(() => {
    cleanup();
  });

  it("bulk delete: Confirm closes the modal immediately while the delete action is still pending", () => {
    const explorer = makeExplorerState(makeItems(3));
    // Mirrors the real hook (useDriveBulkOps): onComplete fires synchronously
    // before the network loop starts; the action promise itself stays pending.
    explorer.handleBulkDelete.mockImplementation((onComplete: () => void) => {
      onComplete();
      return new Promise<never>(() => {});
    });
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);
    act(() => {
      window.dispatchEvent(new CustomEvent(DEBUG_EVENTS.BULK_DELETE));
    });
    expect(screen.getByText("drive.bulk_delete_title")).not.toBeNull();

    act(() => {
      fireEvent.click(screen.getByText("drive.delete"));
    });

    // The modal unmounts while the delete is still running in the background.
    expect(screen.queryByText("drive.bulk_delete_title")).toBeNull();
    expect(explorer.handleBulkDelete).toHaveBeenCalledTimes(1);
    expect(explorer.handleBulkDelete).toHaveBeenCalledWith(
      expect.any(Function),
    );
  });

  it("bulk move: picking a destination closes the folder screen immediately while the move is still pending", () => {
    const explorer = makeExplorerState(makeItems(3));
    explorer.isSelectionMode = true;
    explorer.selectedIds = new Set(["id0"]);
    explorer.handleBulkMove.mockImplementation(
      (_dest: string, onComplete: () => void) => {
        onComplete();
        return new Promise<never>(() => {});
      },
    );
    useDriveExplorerMock.mockReturnValue(explorer);
    render(<MainContent {...baseProps} />);
    fireEvent.click(screen.getByText("drive.bulk_move"));
    const stub = screen.getByTestId("folder-screen-stub");
    expect(stub).not.toBeNull();
    expect(stub.getAttribute("data-search-modes-enabled")).toBe("true");

    fireEvent.click(screen.getByText("choose destination"));

    // The screen unmounts while the move is still running in the background.
    expect(screen.queryByTestId("folder-screen-stub")).toBeNull();
    expect(explorer.handleBulkMove).toHaveBeenCalledTimes(1);
    expect(explorer.handleBulkMove).toHaveBeenCalledWith(
      "dest-folder",
      expect.any(Function),
    );
  });
});
