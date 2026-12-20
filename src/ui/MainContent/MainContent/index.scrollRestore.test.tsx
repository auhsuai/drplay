// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { StrictMode } from "react";
import { render, cleanup, waitFor } from "@testing-library/react";
import type { VirtualItem } from "@tanstack/react-virtual";
import { MainContent } from "./index";
import {
  myDriveScopeKey,
  useDriveStore,
  type DriveScrollState,
} from "../../../store/driveStore";
import { getCurrentUserEmail } from "../../../utils/storageKeys";
import type { DriveItem } from "../../../types";

// Regression: My Drive lost its scroll position on every tab switch.
// TabContentRouter UNMOUNTS <MainContent> when the user leaves the My Drive
// tab, so the `<main>` scroller, the virtualized list and the page state were
// all recreated from scratch on the way back. The fix keeps a position record
// outside the tree and replays it through TanStack Virtual's official restore
// path — takeSnapshot() + scrollOffset feeding initialOffset /
// initialMeasurementsCache (virtual-core index.d.ts:72,78,188).
//
// Covered here:
//   1 — same folder/page/sort → offset + measurements are handed back;
//   2 — a mismatch (folder, page, sort, search, account) never restores;
//   3 — the page itself is restored from the record (the offset is only
//       meaningful on the page it was captured on);
//   4 — an empty listing at mount restores once the rows arrive;
//   5 — a live highlight for the folder outranks the stored offset;
//   6 — capture is debounced (no store write per scroll frame) and the final
//       position is flushed synchronously on unmount;
//   7 — nothing is scrolled programmatically after mount.

type FakeInstance = {
  scrollOffset: number | null;
  takeSnapshot: () => VirtualItem[];
};

type RecordedOptions = {
  count: number;
  initialOffset?: number | (() => number) | undefined;
  initialMeasurementsCache?: VirtualItem[] | undefined;
  onChange?: ((instance: FakeInstance, sync: boolean) => void) | undefined;
};

const virtual = vi.hoisted(() => ({
  options: [] as RecordedOptions[],
  scrollOffset: null as number | null,
  snapshot: [] as VirtualItem[],
}));

const scrollToIndexSpy = vi.hoisted(() => vi.fn());
const scrollToOffsetSpy = vi.hoisted(() => vi.fn());

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (options: RecordedOptions) => {
    virtual.options.push(options);
    return {
      getVirtualItems: () => [],
      getTotalSize: () => 0,
      measureElement: () => undefined,
      scrollToIndex: scrollToIndexSpy,
      scrollToOffset: scrollToOffsetSpy,
      containerRef: { current: null },
      // Getter, not a snapshot: the list reports the virtualizer's CURRENT
      // offset on unmount, long after the instance was created.
      get scrollOffset(): number | null {
        return virtual.scrollOffset;
      },
      takeSnapshot: () => virtual.snapshot,
    };
  },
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

// ITEMS_PER_PAGE is re-exported because useHighlightScroll imports it.
vi.mock("../../../hooks/useDriveExplorer", () => ({
  useDriveExplorer: useDriveExplorerMock,
  ITEMS_PER_PAGE: 50,
}));

vi.mock("../components/SongCard", () => ({
  SongCard: vi.fn(({ item }: { item: DriveItem }) => (
    <div data-testid="song-card" data-item-id={item.id} />
  )),
}));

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
function makeExplorerState(items: DriveItem[], page = 1) {
  return {
    searchQuery: "",
    setSearchQuery: vi.fn(),
    currentPage: page,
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

// One measured row, shaped exactly like virtual-core's takeSnapshot() output
// (index.d.ts: VirtualItem = { key, index, start, end, size, lane }).
const MEASURED_ROWS: VirtualItem[] = [
  { index: 0, key: "id0", start: 0, size: 96, end: 96, lane: 0 },
  { index: 1, key: "id1", start: 96, size: 96, end: 192, lane: 0 },
  { index: 20, key: "id20", start: 1920, size: 96, end: 2016, lane: 0 },
];

// The restore record shape (driveStore DriveScrollState): everything that
// decides WHICH rows are on screen rides along, so a mismatch on any field
// means "do not restore".
function savedRecord(over: Partial<DriveScrollState> = {}): DriveScrollState {
  return {
    scope: myDriveScopeKey(getCurrentUserEmail(), "root"),
    page: 1,
    sortOption: "name_natural",
    searchQuery: "",
    offset: 1500,
    snapshot: MEASURED_ROWS,
    ...over,
  };
}

function latestOptions(): RecordedOptions {
  const options = virtual.options[virtual.options.length - 1];
  if (options === undefined) throw new Error("virtualizer was never created");
  return options;
}

// Drives the virtualizer's onChange the way a real scroll does: the instance
// reports the offset it observed and can answer takeSnapshot().
function simulateScroll(offset: number, snapshot: VirtualItem[] = []): void {
  virtual.scrollOffset = offset;
  virtual.snapshot = snapshot;
  const onChange = latestOptions().onChange;
  if (onChange === undefined) throw new Error("no onChange option recorded");
  onChange({ scrollOffset: offset, takeSnapshot: () => snapshot }, false);
}

describe("MainContent My Drive scroll restore (tab-switch regression)", () => {
  beforeEach(() => {
    virtual.options.length = 0;
    virtual.scrollOffset = 0;
    virtual.snapshot = [];
    scrollToIndexSpy.mockClear();
    scrollToOffsetSpy.mockClear();
    useDriveStore.setState({ myDriveScroll: null });
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(50)));
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    useDriveStore.setState({ myDriveScroll: null });
  });

  it("captures the position on unmount and hands it back to the next mount of the same folder", () => {
    const first = render(<MainContent {...baseProps} />);
    expect(virtual.options).toHaveLength(1);

    simulateScroll(1500, MEASURED_ROWS);
    first.unmount();

    // Flushed synchronously by the unmount cleanup — no debounce wait needed.
    expect(useDriveStore.getState().myDriveScroll).toEqual(savedRecord());

    // Tab switch back: a brand-new list + virtualizer instance.
    render(<MainContent {...baseProps} />);

    const restored = latestOptions();
    expect(restored.initialOffset).toBe(1500);
    expect(restored.initialMeasurementsCache).toEqual(MEASURED_ROWS);
  });

  it("never restores a position captured for a DIFFERENT folder", () => {
    useDriveStore.setState({
      myDriveScroll: savedRecord({
        scope: myDriveScopeKey(getCurrentUserEmail(), "folder-other"),
        offset: 900,
      }),
    });

    render(<MainContent {...baseProps} currentFolderId="root" />);

    expect(latestOptions().initialOffset).toBe(0);
    expect(latestOptions().initialMeasurementsCache ?? []).toEqual([]);
  });

  it("never restores a position captured for a DIFFERENT account", () => {
    useDriveStore.setState({
      myDriveScroll: savedRecord({
        scope: myDriveScopeKey("previous@example.com", "root"),
      }),
    });

    render(<MainContent {...baseProps} />);

    expect(latestOptions().initialOffset).toBe(0);
  });

  it("never restores a position captured for a DIFFERENT page", () => {
    // Saved on page 2, but the explorer renders page 1: the offset then
    // describes rows that are not on screen at all.
    useDriveStore.setState({
      myDriveScroll: savedRecord({ page: 2, offset: 900 }),
    });

    render(<MainContent {...baseProps} />);
    expect(latestOptions().initialOffset).toBe(0);

    // Same record, page matching the explorer → the offset is meaningful.
    cleanup();
    virtual.options.length = 0;
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(50), 2));
    render(<MainContent {...baseProps} />);
    expect(latestOptions().initialOffset).toBe(900);
  });

  it("never restores a position captured for a DIFFERENT result set (sort or search)", () => {
    useDriveStore.setState({
      myDriveScroll: savedRecord({ sortOption: "size desc" }),
    });
    render(<MainContent {...baseProps} sortOption="name" />);
    expect(latestOptions().initialOffset).toBe(0);

    cleanup();
    virtual.options.length = 0;
    useDriveStore.setState({
      myDriveScroll: savedRecord({ searchQuery: "moonlight" }),
    });
    render(<MainContent {...baseProps} />);
    expect(latestOptions().initialOffset).toBe(0);
  });

  it("restores PAGE + offset together, so the offset lands on the rows it was taken on", () => {
    useDriveStore.setState({
      myDriveScroll: savedRecord({ page: 3, offset: 1200 }),
    });

    // The real useDriveExplorer takes its initial page from this same record
    // (see useDriveExplorer.pageRestore.test.tsx); the mock mirrors it.
    useDriveExplorerMock.mockImplementation(() => {
      const record = useDriveStore.getState().myDriveScroll;
      return makeExplorerState(makeItems(50), record?.page ?? 1);
    });

    render(<MainContent {...baseProps} />);

    expect(latestOptions().initialOffset).toBe(1200);
    expect(latestOptions().initialMeasurementsCache).toEqual(MEASURED_ROWS);
  });

  it("lets a live highlight for this folder own the viewport (no offset restore)", () => {
    useDriveStore.setState({ myDriveScroll: savedRecord() });

    render(
      <MainContent
        {...baseProps}
        highlightedFileId={{ id: "id30", ts: 1000, folderId: "root" }}
      />,
    );

    expect(latestOptions().initialOffset).toBe(0);
  });

  it("restores once the listing arrives, even when the list is empty at mount", () => {
    useDriveStore.setState({ myDriveScroll: savedRecord() });
    // First committed frame after remount: Dexie has not answered yet, so the
    // view renders the empty branch and no virtualizer exists.
    useDriveExplorerMock.mockReturnValue(makeExplorerState([]));
    const view = render(<MainContent {...baseProps} />);
    expect(virtual.options).toHaveLength(0);

    // Rows land: the list mounts and consumes the saved position.
    useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(50)));
    view.rerender(<MainContent {...baseProps} onRefresh={vi.fn()} />);

    expect(virtual.options).toHaveLength(1);
    expect(latestOptions().initialOffset).toBe(1500);
    expect(latestOptions().initialMeasurementsCache).toEqual(MEASURED_ROWS);
  });

  it("survives React StrictMode's double mount (dev builds) without losing the capture", () => {
    // StrictMode mounts, tears down and re-mounts every component in dev. The
    // capture must remain a real reading of where the list stood, not a value
    // zeroed by the throwaway first mount.
    const first = render(
      <StrictMode>
        <MainContent {...baseProps} />
      </StrictMode>,
    );
    simulateScroll(1500, MEASURED_ROWS);
    first.unmount();

    expect(useDriveStore.getState().myDriveScroll?.offset).toBe(1500);

    render(
      <StrictMode>
        <MainContent {...baseProps} />
      </StrictMode>,
    );
    expect(latestOptions().initialOffset).toBe(1500);
    expect(latestOptions().initialMeasurementsCache).toEqual(MEASURED_ROWS);
  });

  it("does not replay a saved position when the folder changes before the rows arrive", () => {
    // jsdom ships no Element.scrollTo; useHighlightScroll calls it on a folder
    // change. Same prototype stub the highlight suite installs.
    const scrollToStub = vi.fn();
    Object.defineProperty(HTMLElement.prototype, "scrollTo", {
      configurable: true,
      writable: true,
      value: scrollToStub,
    });
    try {
      useDriveStore.setState({ myDriveScroll: savedRecord() });
      // Mount on an empty listing, so no list exists yet and the position is
      // still pending.
      useDriveExplorerMock.mockReturnValue(makeExplorerState([]));
      const view = render(<MainContent {...baseProps} />);

      // The user navigates INTO another folder while it loads: the pending
      // position belongs to the folder they left.
      useDriveExplorerMock.mockReturnValue(makeExplorerState(makeItems(50)));
      view.rerender(
        <MainContent
          {...baseProps}
          currentFolderId="folder-new"
          currentFolderName="New"
          onRefresh={vi.fn()}
        />,
      );

      expect(virtual.options).toHaveLength(1);
      expect(latestOptions().initialOffset).toBe(0);
      expect(latestOptions().initialMeasurementsCache ?? []).toEqual([]);
    } finally {
      const proto = HTMLElement.prototype as unknown as { scrollTo?: unknown };
      delete proto.scrollTo;
    }
  });

  it("coalesces scroll notifications into one store write instead of one per frame", () => {
    const writes: (DriveScrollState | null)[] = [];
    const unsubscribe = useDriveStore.subscribe((state) => {
      writes.push(state.myDriveScroll);
    });

    render(<MainContent {...baseProps} />);
    // Five frames of scrolling inside one debounce window.
    for (let frame = 1; frame <= 5; frame += 1) {
      simulateScroll(frame * 100);
    }
    // Nothing written synchronously: the snapshot is taken at rest, not per
    // frame (a scroll must never cost a store write × frame).
    expect(writes).toHaveLength(0);

    return waitFor(() => {
      expect(useDriveStore.getState().myDriveScroll?.offset).toBe(500);
    }).then(() => {
      expect(writes).toHaveLength(1);
      unsubscribe();
    });
  });

  it("does not force the viewport after mount — a normal scroll is only captured", () => {
    render(<MainContent {...baseProps} />);
    simulateScroll(1500, MEASURED_ROWS);
    cleanup();

    render(<MainContent {...baseProps} />);
    expect(latestOptions().initialOffset).toBe(1500);
    scrollToIndexSpy.mockClear();
    scrollToOffsetSpy.mockClear();

    // The user scrolls somewhere else after the restore: the new position is
    // recorded, and nothing is scrolled programmatically (initialOffset /
    // initialMeasurementsCache are read once, on the first measurement pass).
    simulateScroll(240, []);

    return waitFor(() => {
      expect(useDriveStore.getState().myDriveScroll?.offset).toBe(240);
    }).then(() => {
      expect(scrollToOffsetSpy).not.toHaveBeenCalled();
      expect(scrollToIndexSpy).not.toHaveBeenCalled();
      expect(latestOptions().initialOffset).toBe(1500);
    });
  });
});
