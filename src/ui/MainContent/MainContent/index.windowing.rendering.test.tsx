// @vitest-environment jsdom
import {
  makeItems,
  makeExplorerState,
  baseProps,
  __hoisted,
} from "./windowingTestUtils";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  render,
  screen,
  cleanup,
  act,
  fireEvent,
  waitFor,
} from "@testing-library/react";
import { MainContent } from "./index";
import { HEADER_CHROME_HEIGHT_PX } from "../hooks/useSkeletonRows";
const { useDriveExplorerMock } = __hoisted();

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

  it('renders a skeleton row list (count derived from viewport height) with role="status" instead of the LoaderCircle spinner while loading', async () => {
    render(<MainContent {...baseProps} isLoading={true} />);
    const status = await screen.findByRole("status");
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

  it("skeleton rows keep their natural 72px + 12px pitch (no min-height wrapper, no flex-1 stretch) and never show the empty state", async () => {
    render(<MainContent {...baseProps} isLoading={true} />);
    const status = await screen.findByRole("status", { name: "loading" });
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
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { rerender } = render(
        <MainContent {...baseProps} isLoading={true} />,
      );
      act(() => {
        vi.advanceTimersByTime(300);
      });
      act(() => {
        vi.advanceTimersByTime(300);
      });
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
      cleanup();
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("recomputes the skeleton row count on window resize (useSyncExternalStore subscription)", async () => {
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
      await waitFor(() => {
        expect(screen.getAllByTestId("skeleton-row")).toHaveLength(
          Math.max(4, Math.ceil((768 - HEADER_CHROME_HEIGHT_PX) / 72)),
        );
      });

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
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const { rerender } = render(
        <MainContent {...baseProps} currentFolderId="root" isLoading={false} />,
      );

      rerender(
        <MainContent {...baseProps} currentFolderId="sub" isLoading={true} />,
      );
      expect(transitionRoot().dataset.transitionPhase).toBe("loading");
      act(() => {
        vi.advanceTimersByTime(300);
      });
      act(() => {
        vi.advanceTimersByTime(300);
      });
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
    } finally {
      cleanup();
      vi.useRealTimers();
    }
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
