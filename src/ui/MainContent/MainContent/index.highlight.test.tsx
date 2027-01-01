// @vitest-environment jsdom
import {
  describe,
  it,
  expect,
  vi,
  beforeEach,
  afterEach,
  type Mock,
} from "vitest";
import {
  render,
  cleanup,
  act,
  fireEvent,
  screen,
} from "@testing-library/react";
import { MainContent } from "./index";
import type { DriveItem, Track } from "../../../types";
import {
  HIGHLIGHT_DURATION_MS,
  LOCATE_LIST_SETTLE_MS,
  LOCATE_ROW_WAIT_TIMEOUT_MS,
} from "../hooks/useHighlightScroll";
import { FLASH_DURATION_MS } from "../hooks/useHighlightFlash";

// Locate lifecycle (slice 4.2):
//   - the target row must actually appear in filteredItems before any scroll;
//   - the list must stay still for LOCATE_LIST_SETTLE_MS (debounced against
//     background refresh re-ordering) before scroll + flash fire;
//   - one locate = one smooth scrollToIndex (behavior:"smooth", align:"center"),
//     consume-once latch keyed by highlightedFileId.ts;
//   - the 30s wait timeout ends waiting cleanly (clears the highlight, no scroll);
//   - the 1s flash starts after the scroll settles.
// ITEMS_PER_PAGE is pinned to 5 through the module mock so the pagination math
// is deterministic (the real value differs per platform: mobile single-page).

const { useDriveExplorerMock, scrollToIndexSpy, virtualizerMock, toastMock } =
  vi.hoisted(() => ({
    useDriveExplorerMock: vi.fn(),
    scrollToIndexSpy: vi.fn(),
    virtualizerMock: vi.fn(),
    toastMock: {
      showErrorToast: vi.fn(),
      showInfoToast: vi.fn(),
      showSuccessToast: vi.fn(),
    },
  }));

vi.mock("../../../utils/simpleToast", () => ({
  showErrorToast: toastMock.showErrorToast,
  showInfoToast: toastMock.showInfoToast,
  showSuccessToast: toastMock.showSuccessToast,
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: virtualizerMock,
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

vi.mock("../../../hooks/useDriveExplorer", () => ({
  useDriveExplorer: useDriveExplorerMock,
  ITEMS_PER_PAGE: 5,
}));

// The REAL SongCard is React.memo-wrapped with a comparator that only compares
// item identity fields and IGNORES every callback prop (SongCard.tsx:258-273).
// The stale-`onPlay` bug (P2-03-1) only reproduces across exactly that memo
// boundary: a data churn that leaves the item fields equal makes the card bail
// out of re-rendering and keep its previous render's callback closure. This
// stub mirrors the comparator's item-field part (callbacks deliberately not
// compared) while staying free of the real card's Dexie/metadata/MoreMenu
// dependencies. The stub was previously a plain vi.fn wrapper, which could
// never bail out — hence no test crossed the memo boundary before.
vi.mock("../components/SongCard", async () => {
  const React = await import("react");
  const StubSongCard = React.memo(
    function StubSongCard({
      item,
      onPlay,
      isHighlighted,
    }: {
      item: DriveItem;
      onPlay: (track: Track) => void;
      isHighlighted?: boolean;
    }) {
      return (
        <button
          type="button"
          data-testid="song-card"
          data-item-id={item.id}
          data-flash={isHighlighted === true ? "on" : "off"}
          onClick={() => {
            if (!item.trackInfo) return;
            onPlay(item.trackInfo);
          }}
        />
      );
    },
    (prev, next) =>
      prev.item.id === next.item.id &&
      prev.item.title === next.item.title &&
      prev.item.isFolder === next.item.isFolder &&
      prev.item.parentId === next.item.parentId &&
      prev.item.trackInfo?.id === next.item.trackInfo?.id &&
      prev.item.trackInfo?.queueItemId === next.item.trackInfo?.queueItemId &&
      prev.item.size === next.item.size &&
      prev.isHighlighted === next.isHighlighted,
  );
  return { SongCard: StubSongCard };
});

vi.mock("../../FolderSelection/FolderSelectionScreen", () => ({
  FolderSelectionScreen: () => <div data-testid="folder-screen-stub" />,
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

// Mirrors the return shape of the real useDriveExplorer hook
// (src/hooks/useDriveExplorer.ts) — same helper as the windowing suite.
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

// MainContent is React.memo-wrapped: a props-identical rerender is skipped and
// useDriveExplorer is never re-called, so every simulated churn step swaps in
// a fresh onRefresh identity (zero UI impact) alongside the new explorer
// state — same trick the windowing suite uses with isLoading. The SAME
// highlight object is carried through every churn: its ts is what must stop
// the re-scroll while the data identity changes underneath it. The churned
// listing keeps the SAME shape (itemCount) so any highlighted id stays
// resolvable — only the array identity is new, like real Dexie writes.
function simulateDataChurn(
  rerender: (ui: React.ReactElement) => void,
  highlight: { id: string; ts: number; folderId: string },
  itemCount = 3,
): void {
  useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(itemCount)));
  rerender(
    <MainContent
      {...baseProps}
      highlightedFileId={highlight}
      onRefresh={vi.fn()}
    />,
  );
}

function advance(ms: number): void {
  act(() => {
    vi.advanceTimersByTime(ms);
  });
}

function settleList(): void {
  advance(LOCATE_LIST_SETTLE_MS);
}

describe("MainContent locate lifecycle: wait row, settle, smooth scroll, flash", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    virtualizerMock.mockImplementation(({ count }: { count: number }) => ({
      getVirtualItems: () =>
        Array.from({ length: count }, (_, i) => ({
          index: i,
          key: i,
          size: 92,
          start: i * 92,
        })),
      getTotalSize: () => count * 92,
      measureElement: vi.fn(),
      scrollToIndex: scrollToIndexSpy,
      containerRef: { current: document.createElement("div") },
    }));
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(3)));
  });

  afterEach(() => {
    cleanup();
    if (vi.isFakeTimers()) vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("B2: waits for the list settle beat, smooth-scrolls once, then ignores data churn with the same ts", () => {
    const highlight = { id: "id1", ts: 1000, folderId: "root" };
    const { rerender } = render(
      <MainContent {...baseProps} highlightedFileId={highlight} />,
    );

    // No hard scroll on the navigation render — the list gets its settle beat.
    expect(scrollToIndexSpy).not.toHaveBeenCalled();
    settleList();
    expect(scrollToIndexSpy).toHaveBeenCalledTimes(1);
    expect(scrollToIndexSpy).toHaveBeenCalledWith(1, {
      align: "center",
      behavior: "smooth",
    });

    // Search refresh / Dexie write: brand-new array identities, same ts.
    simulateDataChurn(rerender, highlight);
    simulateDataChurn(rerender, highlight);
    settleList();

    expect(scrollToIndexSpy).toHaveBeenCalledTimes(1);
  });

  it("pagination path: switches to the target page first, then smooth-scrolls once inside that page", () => {
    const items12 = makeItems(12);
    const explorerPage1 = makeExplorerState(items12);
    useDriveExplorerMock.mockReturnValue(explorerPage1);
    const highlight = { id: "id11", ts: 2000, folderId: "root" };

    const { rerender } = render(
      <MainContent {...baseProps} highlightedFileId={highlight} />,
    );

    // Target row settles on page 3 (floor(11 / 5) + 1 ≠ 1): switch pages and
    // DO NOT scroll while the old page is still on screen.
    expect(explorerPage1.setCurrentPage).not.toHaveBeenCalled();
    settleList();
    expect(explorerPage1.setCurrentPage).toHaveBeenCalledTimes(1);
    expect(explorerPage1.setCurrentPage).toHaveBeenCalledWith(3);
    expect(scrollToIndexSpy).not.toHaveBeenCalled();

    // The page commit lands (real hook flips currentPage and slices
    // currentItems; filteredItems stays the FULL list). Its rerun takes the
    // same-page branch and scrolls smoothly once, for row 11 % 5 = 1.
    useDriveExplorerMock.mockReturnValue({
      ...makeExplorerState(items12),
      currentPage: 3,
      currentItems: makeItems(12).slice(10),
    });
    rerender(
      <MainContent
        {...baseProps}
        highlightedFileId={highlight}
        onRefresh={vi.fn()}
      />,
    );
    expect(scrollToIndexSpy).not.toHaveBeenCalled();
    settleList();
    expect(scrollToIndexSpy).toHaveBeenCalledTimes(1);
    expect(scrollToIndexSpy).toHaveBeenNthCalledWith(1, 1, {
      align: "center",
      behavior: "smooth",
    });
  });

  it("a NEW locate (fresh ts) scrolls again after the previous one was consumed", () => {
    const firstLocate = { id: "id1", ts: 1000, folderId: "root" };
    const { rerender } = render(
      <MainContent {...baseProps} highlightedFileId={firstLocate} />,
    );
    settleList();
    expect(scrollToIndexSpy).toHaveBeenCalledTimes(1);

    const secondLocate = { id: "id2", ts: 2000, folderId: "root" };
    rerender(
      <MainContent
        {...baseProps}
        highlightedFileId={secondLocate}
        onRefresh={vi.fn()}
      />,
    );
    settleList();

    expect(scrollToIndexSpy).toHaveBeenCalledTimes(2);
    expect(scrollToIndexSpy).toHaveBeenNthCalledWith(2, 2, {
      align: "center",
      behavior: "smooth",
    });
  });

  it("never hard-scrolls the old page when the target page commit is slow: zero scrolls until the commit lands", () => {
    const items12 = makeItems(12);
    const explorerPage1 = makeExplorerState(items12);
    useDriveExplorerMock.mockReturnValue(explorerPage1);
    const highlight = { id: "id11", ts: 3000, folderId: "root" };

    const { rerender } = render(
      <MainContent {...baseProps} highlightedFileId={highlight} />,
    );
    settleList();
    expect(explorerPage1.setCurrentPage).toHaveBeenCalledWith(3);
    expect(scrollToIndexSpy).not.toHaveBeenCalled();

    // No page commit arrives yet: repeated settle windows and churn still
    // never scroll against the old page and never re-issue setCurrentPage.
    simulateDataChurn(rerender, highlight, 12);
    settleList();
    settleList();
    expect(explorerPage1.setCurrentPage).toHaveBeenCalledTimes(1);
    expect(scrollToIndexSpy).not.toHaveBeenCalled();
  });

  it("row arriving late (after >5s from navigation) still scrolls and flashes", () => {
    const clearHighlightedFile = vi.fn();
    const highlight = { id: "id1", ts: 4000, folderId: "root" };
    useDriveExplorerMock.mockReturnValue(makeExplorerState([]));
    const { container, rerender } = render(
      <MainContent
        {...baseProps}
        highlightedFileId={highlight}
        clearHighlightedFile={clearHighlightedFile}
      />,
    );

    advance(6000);
    expect(scrollToIndexSpy).not.toHaveBeenCalled();
    expect(clearHighlightedFile).not.toHaveBeenCalled();

    // The web listing finally answers with the target row.
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(3)));
    rerender(
      <MainContent
        {...baseProps}
        highlightedFileId={highlight}
        clearHighlightedFile={clearHighlightedFile}
        onRefresh={vi.fn()}
      />,
    );
    expect(scrollToIndexSpy).not.toHaveBeenCalled();
    settleList();
    expect(scrollToIndexSpy).toHaveBeenCalledTimes(1);
    expect(scrollToIndexSpy).toHaveBeenCalledWith(1, {
      align: "center",
      behavior: "smooth",
    });

    const card = container.querySelector('[data-item-id="id1"]');
    expect(card?.getAttribute("data-flash")).toBe("on");
  });

  it("flash starts only after the scroll settles and lasts ~1s", () => {
    const highlight = { id: "id1", ts: 5000, folderId: "root" };
    const { container } = render(
      <MainContent {...baseProps} highlightedFileId={highlight} />,
    );
    const cardBefore = container.querySelector('[data-item-id="id1"]');
    expect(cardBefore?.getAttribute("data-flash")).toBe("off");

    advance(LOCATE_LIST_SETTLE_MS - 1);
    expect(scrollToIndexSpy).not.toHaveBeenCalled();
    expect(
      container
        .querySelector('[data-item-id="id1"]')
        ?.getAttribute("data-flash"),
    ).toBe("off");

    advance(1);
    expect(scrollToIndexSpy).toHaveBeenCalledTimes(1);
    expect(
      container
        .querySelector('[data-item-id="id1"]')
        ?.getAttribute("data-flash"),
    ).toBe("on");

    advance(FLASH_DURATION_MS - 1);
    expect(
      container
        .querySelector('[data-item-id="id1"]')
        ?.getAttribute("data-flash"),
    ).toBe("on");

    advance(1);
    expect(
      container
        .querySelector('[data-item-id="id1"]')
        ?.getAttribute("data-flash"),
    ).toBe("off");
  });

  it("background refresh re-ordering the list while waiting resets the settle beat and scrolls to the final index", () => {
    const highlight = { id: "id1", ts: 6000, folderId: "root" };
    const initial = makeItems(3);
    useDriveExplorerMock.mockReturnValue(makeExplorerState(initial));
    const { rerender } = render(
      <MainContent {...baseProps} highlightedFileId={highlight} />,
    );

    advance(LOCATE_LIST_SETTLE_MS - 50);
    expect(scrollToIndexSpy).not.toHaveBeenCalled();

    // Background refresh reorders the list: id1 moves from index 1 to index 0.
    const reordered = [
      initial[1] as DriveItem,
      initial[0] as DriveItem,
      initial[2] as DriveItem,
    ];
    useDriveExplorerMock.mockReturnValue(makeExplorerState(reordered));
    rerender(
      <MainContent
        {...baseProps}
        highlightedFileId={highlight}
        onRefresh={vi.fn()}
      />,
    );

    // The old beat would fire now, but the churn reset it.
    advance(LOCATE_LIST_SETTLE_MS - 50);
    expect(scrollToIndexSpy).not.toHaveBeenCalled();

    advance(50);
    expect(scrollToIndexSpy).toHaveBeenCalledTimes(1);
    expect(scrollToIndexSpy).toHaveBeenCalledWith(0, {
      align: "center",
      behavior: "smooth",
    });
  });

  it("after locate: focuses the grid on the target row, sets active row/aria-activedescendant, selects it without entering selection mode", () => {
    const setSelectedIds = vi.fn();
    const setIsSelectionMode = vi.fn();
    useDriveExplorerMock.mockReturnValue({
      ...makeExplorerState(makeItems(3)),
      setSelectedIds,
      setIsSelectionMode,
    });
    const highlight = { id: "id1", ts: 7000, folderId: "root" };

    render(<MainContent {...baseProps} highlightedFileId={highlight} />);
    settleList();

    const grid = screen.getByRole("grid");
    expect(document.activeElement).toBe(grid);
    expect(grid.getAttribute("aria-activedescendant")).toBe("song-row-1");
    expect(setSelectedIds).toHaveBeenCalledTimes(1);
    const selected = setSelectedIds.mock.calls[0]?.[0] as Set<string>;
    expect([...selected]).toEqual(["id1"]);
    expect(setIsSelectionMode).not.toHaveBeenCalled();
  });

  it("clears the highlight 5s after it lands on the row, never 5s after navigation alone", () => {
    const clearHighlightedFile = vi.fn();
    const highlight = { id: "id1", ts: 8000, folderId: "root" };
    render(
      <MainContent
        {...baseProps}
        highlightedFileId={highlight}
        clearHighlightedFile={clearHighlightedFile}
      />,
    );

    // Row is present but the countdown only starts once the locate lands.
    settleList();
    expect(clearHighlightedFile).not.toHaveBeenCalled();
    advance(HIGHLIGHT_DURATION_MS - 1);
    expect(clearHighlightedFile).not.toHaveBeenCalled();
    advance(1);
    expect(clearHighlightedFile).toHaveBeenCalledTimes(1);
  });

  it("wait timeout (30s): ends waiting cleanly by clearing the highlight and shows a reason toast, with no late scroll when the row arrives afterwards", () => {
    const clearHighlightedFile = vi.fn();
    const highlight = { id: "id1", ts: 9000, folderId: "root" };
    useDriveExplorerMock.mockReturnValue(makeExplorerState([]));
    const { rerender } = render(
      <MainContent
        {...baseProps}
        highlightedFileId={highlight}
        clearHighlightedFile={clearHighlightedFile}
      />,
    );

    advance(LOCATE_ROW_WAIT_TIMEOUT_MS - 1);
    expect(clearHighlightedFile).not.toHaveBeenCalled();
    advance(1);
    expect(clearHighlightedFile).toHaveBeenCalledTimes(1);
    expect(toastMock.showErrorToast).toHaveBeenCalledTimes(1);
    expect(toastMock.showErrorToast).toHaveBeenCalledWith("locate.row_timeout");

    // A row arriving after the wait already timed out must not yank the list.
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(3)));
    rerender(
      <MainContent
        {...baseProps}
        highlightedFileId={highlight}
        clearHighlightedFile={clearHighlightedFile}
        onRefresh={vi.fn()}
      />,
    );
    settleList();
    expect(scrollToIndexSpy).not.toHaveBeenCalled();
  });

  it("stays a no-op when there is nothing to scroll to: null highlight, unknown id, empty items", () => {
    // No highlight at all.
    const noHighlight = render(<MainContent {...baseProps} />);
    expect(scrollToIndexSpy).not.toHaveBeenCalled();
    noHighlight.unmount();

    // Highlight whose id is absent from the listing.
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(3)));
    const missingId = render(
      <MainContent
        {...baseProps}
        highlightedFileId={{ id: "missing", ts: 9100, folderId: "root" }}
      />,
    );
    settleList();
    expect(scrollToIndexSpy).not.toHaveBeenCalled();
    missingId.unmount();

    // Empty listing.
    useDriveExplorerMock.mockReturnValue(makeExplorerState([]));
    render(
      <MainContent
        {...baseProps}
        highlightedFileId={{ id: "id1", ts: 9200, folderId: "root" }}
      />,
    );
    settleList();
    expect(scrollToIndexSpy).not.toHaveBeenCalled();
  });
});

describe("MainContent scroll-to-top folder-awareness (B3 fix 2026-08-23)", () => {
  // jsdom ships no Element.scrollTo — install an assertable prototype stub
  // for each test and remove it afterwards so other suites stay untouched.
  let scrollTopSpy: Mock;

  beforeEach(() => {
    scrollTopSpy = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      writable: true,
      value: scrollTopSpy,
    });
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(3)));
  });

  afterEach(() => {
    cleanup();
    if (vi.isFakeTimers()) vi.useRealTimers();
    const proto = HTMLElement.prototype as unknown as { scrollTo?: unknown };
    delete proto.scrollTo;
  });

  it("B3 fix: manual navigation to folder Z while ANOTHER folder's highlight is alive still scrolls to top", () => {
    const highlight = { id: "id1", ts: 1000, folderId: "folder-y" };
    const { rerender } = render(
      <MainContent
        {...baseProps}
        currentFolderId="folder-y"
        highlightedFileId={highlight}
      />,
    );
    expect(scrollTopSpy).not.toHaveBeenCalled();

    rerender(
      <MainContent
        {...baseProps}
        currentFolderId="folder-z"
        highlightedFileId={highlight}
      />,
    );

    expect(scrollTopSpy).toHaveBeenCalledTimes(1);
    expect(scrollTopSpy).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
  });

  it("B3 lock: destination-folder highlight still suppresses scroll-to-top (locate flow owns the viewport)", () => {
    const highlight = { id: "id1", ts: 1000, folderId: "folder-z" };
    const { rerender } = render(
      <MainContent
        {...baseProps}
        currentFolderId="root"
        highlightedFileId={highlight}
      />,
    );
    expect(scrollTopSpy).not.toHaveBeenCalled();

    rerender(
      <MainContent
        {...baseProps}
        currentFolderId="folder-z"
        highlightedFileId={highlight}
      />,
    );

    expect(scrollTopSpy).not.toHaveBeenCalled();
  });

  it("B3 lock: cleared (expired) highlight no longer suppresses scroll-to-top", () => {
    const { rerender } = render(
      <MainContent
        {...baseProps}
        currentFolderId="root"
        highlightedFileId={null}
      />,
    );
    expect(scrollTopSpy).not.toHaveBeenCalled();

    rerender(
      <MainContent
        {...baseProps}
        currentFolderId="folder-z"
        highlightedFileId={null}
      />,
    );

    expect(scrollTopSpy).toHaveBeenCalledTimes(1);
    expect(scrollTopSpy).toHaveBeenCalledWith({ top: 0, behavior: "smooth" });
  });

  it("UHS-1 fix: re-entry into the destination folder inside the highlight window scrolls the row again (latch is per folder visit)", () => {
    vi.useFakeTimers();
    scrollToIndexSpy.mockClear();
    const highlight = { id: "id1", ts: 1000, folderId: "folder-z" };

    const { rerender } = render(
      <MainContent
        {...baseProps}
        currentFolderId="folder-z"
        highlightedFileId={highlight}
      />,
    );
    // Locate lands in folder-z: one smooth scroll after the settle beat.
    settleList();
    expect(scrollToIndexSpy).toHaveBeenCalledTimes(1);

    // Leave folder-z within the 5s window: the highlight no longer matches
    // the destination, so the ordinary scroll-to-top runs. folder-y's listing
    // does not contain the located item (Drive ids are unique), so the reset
    // latch must not fire a row scroll in the wrong folder.
    const otherFolderItems = makeItems(3).map((item, i) => ({
      ...item,
      id: `other${String(i)}`,
    }));
    useDriveExplorerMock.mockReturnValue(makeExplorerState(otherFolderItems));
    rerender(
      <MainContent
        {...baseProps}
        currentFolderId="folder-y"
        highlightedFileId={highlight}
        onRefresh={vi.fn()}
      />,
    );
    expect(scrollTopSpy).toHaveBeenCalledTimes(1);
    expect(scrollToIndexSpy).toHaveBeenCalledTimes(1);
    settleList();
    expect(scrollToIndexSpy).toHaveBeenCalledTimes(1);

    // Come back: the live destination highlight keeps scroll-top suppressed
    // AND the folder-change latch reset lets the row scroll run again,
    // instead of the viewport staying stuck at folder-y's offset.
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(3)));
    rerender(
      <MainContent
        {...baseProps}
        currentFolderId="folder-z"
        highlightedFileId={highlight}
        onRefresh={vi.fn()}
      />,
    );
    settleList();
    expect(scrollTopSpy).toHaveBeenCalledTimes(1);
    expect(scrollToIndexSpy).toHaveBeenCalledTimes(2);
  });
});

// P2-03-1: `handlePlay` used to close over `explorer.filteredItems` while the
// virtualized rows are memoized — after a Dexie write / delta sync re-emitted
// the listing, an already-mounted card bailed out of re-rendering (item fields
// unchanged), kept the PREVIOUS handlePlay closure and handed the player a
// stale queue snapshot (missing the newly added track). The fix keeps the
// handler identity stable (useCallback []) and reads the latest listing from a
// ref updated on every commit, so the click always builds the queue from the
// CURRENT filteredItems.
describe("MainContent play-context freshness (P2-03-1 fix)", () => {
  const highlight = { id: "missing", ts: 9000, folderId: "root" };

  beforeEach(() => {
    vi.useFakeTimers();
    virtualizerMock.mockImplementation(({ count }: { count: number }) => ({
      getVirtualItems: () =>
        Array.from({ length: count }, (_, i) => ({
          index: i,
          key: i,
          size: 92,
          start: i * 92,
        })),
      getTotalSize: () => count * 92,
      measureElement: vi.fn(),
      scrollToIndex: scrollToIndexSpy,
      containerRef: { current: document.createElement("div") },
    }));
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(3)));
  });

  afterEach(() => {
    cleanup();
    if (vi.isFakeTimers()) vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("clicking a memo-bailed card after data churn builds the queue from the LATEST filteredItems (contains the new track)", () => {
    const playMock = baseProps.onPlay as Mock;
    playMock.mockClear();

    const { container, rerender } = render(
      <MainContent {...baseProps} highlightedFileId={highlight} />,
    );

    // Data churn: same folder, same 3 cards plus a NEW track id3. The listing
    // is a brand-new array identity (like a real Dexie liveQuery re-emit), the
    // item objects keep their fields — so every mounted card memo-bails and
    // keeps its previous render's onPlay closure.
    simulateDataChurn(rerender, highlight, 4);

    const card = container.querySelector('[data-item-id="id1"]');
    if (card === null) throw new Error("card id1 was not rendered");
    fireEvent.click(card);

    expect(playMock).toHaveBeenCalledTimes(1);
    const [trackArg, queueArg] = playMock.mock.calls[0] as [Track, Track[]];
    expect(trackArg).toMatchObject({ id: "id1" });
    expect(queueArg.map((track) => track.id)).toEqual([
      "id0",
      "id1",
      "id2",
      "id3",
    ]);
  });
});
