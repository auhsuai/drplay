// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor } from "@testing-library/react";
import type { VirtualItem } from "@tanstack/react-virtual";
import { LikedSongs } from "./LikedSongs";
import {
  VIEW_SCROLL_IDS,
  viewScrollScope,
  useDriveStore,
  type ViewScrollState,
} from "../../store/driveStore";
import { useAuthStore } from "../../store/authStore";
import { getCurrentUserEmail } from "../../utils/storageKeys";

// Regression: Liked Songs lost its scroll position on every tab switch.
// TabContentRouter unmounts the tab (only HomeTab is kept alive), so the
// `<main>` scroller and the virtualizer are recreated from scratch. The fix
// reuses the My Drive pattern (commit 8c1561f3): the resting position is
// recorded outside the tree and replayed through the virtualizer's one-shot
// initialOffset / initialMeasurementsCache.

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (k: string) => k }),
}));

vi.mock("lucide-react", () => {
  const Stub = () => null;
  return { Play: Stub, Heart: Stub, Music: Stub };
});

const mocks = vi.hoisted(() => ({
  getFavorites: vi.fn(),
  removeFavorite: vi.fn(),
  captureError: vi.fn(),
  showErrorToast: vi.fn(),
  prefetchVisibleTracks: vi.fn(),
}));

vi.mock("../../utils/favorites", () => ({
  getFavorites: mocks.getFavorites,
  removeFavorite: mocks.removeFavorite,
  FAVORITES_UPDATED_EVENT: "favorites-updated",
}));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
}));
vi.mock("../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: mocks.prefetchVisibleTracks,
}));
vi.mock("../components/MoreMenu", () => ({ MoreMenu: () => null }));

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
  scrollToOffsetCalls: [] as number[],
}));

vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: (options: RecordedOptions) => {
    virtual.options.push(options);
    return {
      getVirtualItems: () =>
        Array.from({ length: options.count }, (_, index) => ({
          index,
          key: `k${String(index)}`,
          size: 64,
          start: index * 64,
        })),
      getTotalSize: () => options.count * 64,
      measureElement: () => undefined,
      scrollToIndex: () => undefined,
      // The deferred apply: rows arrive after mount, so the saved offset is
      // re-applied once through this call.
      scrollToOffset: (offset: number) => {
        virtual.scrollToOffsetCalls.push(offset);
      },
      containerRef: { current: null },
      get scrollOffset(): number | null {
        return virtual.scrollOffset;
      },
      takeSnapshot: () => virtual.snapshot,
    };
  },
}));

function makeTracks(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `t${String(index)}`,
    title: `Liked Track ${String(index)}`,
    artist: `Artist ${String(index)}`,
    streamUrl: `https://example.com/t${String(index)}.mp3`,
  }));
}

// The captured measurements a real takeSnapshot() returns, shaped exactly like
// virtual-core's VirtualItem (index.d.ts: key/index/start/end/size/lane).
const MEASURED_ROWS: VirtualItem[] = [
  { index: 0, key: "t0", start: 0, size: 64, end: 64, lane: 0 },
  { index: 8, key: "t8", start: 512, size: 64, end: 576, lane: 0 },
];

function latestOptions(): RecordedOptions {
  const options = virtual.options[virtual.options.length - 1];
  if (options === undefined) throw new Error("virtualizer was never created");
  return options;
}

function likedScope(account = getCurrentUserEmail()): string {
  return viewScrollScope(VIEW_SCROLL_IDS.likedSongs, account);
}

function savedRecord(over: Partial<ViewScrollState> = {}): ViewScrollState {
  return {
    scope: likedScope(),
    offset: 1500,
    snapshot: MEASURED_ROWS,
    ...over,
  };
}

function simulateScroll(offset: number, snapshot: VirtualItem[] = []): void {
  virtual.scrollOffset = offset;
  virtual.snapshot = snapshot;
  const onChange = latestOptions().onChange;
  if (onChange === undefined) throw new Error("no onChange option recorded");
  onChange({ scrollOffset: offset, takeSnapshot: () => snapshot }, false);
}

// Favorites are loaded asynchronously and the list only has rows once they
// arrive (the virtualizer itself exists earlier, at count = 0), so every mount
// waits for a rendered row — that is also the moment the deferred restore runs.
async function mountWithTracks(count = 40) {
  mocks.getFavorites.mockResolvedValue(makeTracks(count));
  const view = render(<LikedSongs onPlay={vi.fn()} />);
  await waitFor(() => {
    expect(screen.getByText("Liked Track 0")).not.toBeNull();
  });
  return view;
}

describe("LikedSongs scroll restore (tab-switch regression)", () => {
  beforeEach(() => {
    virtual.options.length = 0;
    virtual.scrollOffset = null;
    virtual.snapshot = [];
    virtual.scrollToOffsetCalls.length = 0;
    useDriveStore.setState({ viewScroll: {} });
    useAuthStore.setState({ userProfile: null });
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    useDriveStore.setState({ viewScroll: {} });
    useAuthStore.setState({ userProfile: null });
  });

  it("captures the position on unmount and hands it back to the next mount", async () => {
    const first = await mountWithTracks();
    simulateScroll(1500, MEASURED_ROWS);
    first.unmount();

    // Flushed synchronously by the unmount cleanup.
    expect(useDriveStore.getState().viewScroll[likedScope()]).toEqual(
      savedRecord(),
    );

    await mountWithTracks();
    // Two things make the restore real, and both are asserted:
    //  1. the mount-time options (consumed by the library on its first pass);
    expect(latestOptions().initialOffset).toBe(1500);
    expect(latestOptions().initialMeasurementsCache).toEqual(MEASURED_ROWS);
    //  2. the deferred re-apply once favorites arrive (this view mounts the
    //     virtualizer at count=0, so a real browser clamps #1 to 0).
    expect(virtual.scrollToOffsetCalls).toEqual([1500]);
  });

  it("never restores a position captured for a DIFFERENT account", async () => {
    // Realistic store state: the foreign account's record lives under ITS OWN
    // scope key (that is what the store writes), so this mount cannot even
    // find an entry.
    const foreign = likedScope("previous@example.com");
    useDriveStore.setState({
      viewScroll: { [foreign]: savedRecord({ scope: foreign }) },
    });

    await mountWithTracks();
    expect(latestOptions().initialOffset).toBe(0);

    // Defence in depth: even a record parked under THIS key whose own scope
    // names another account is refused.
    cleanup();
    virtual.options.length = 0;
    useDriveStore.setState({
      viewScroll: {
        [likedScope()]: savedRecord({ scope: foreign }),
      },
    });
    await mountWithTracks();
    expect(latestOptions().initialOffset).toBe(0);
    expect(latestOptions().initialMeasurementsCache ?? []).toEqual([]);
  });

  it("coalesces scroll notifications into one store write instead of one per frame", async () => {
    const writes: ViewScrollState[] = [];
    const unsubscribe = useDriveStore.subscribe((state) => {
      const record = state.viewScroll[likedScope()];
      if (record !== undefined) writes.push(record);
    });

    await mountWithTracks();
    for (let frame = 1; frame <= 5; frame += 1) {
      simulateScroll(frame * 100);
    }
    // Nothing synchronous: the snapshot is taken at rest, never per frame.
    expect(writes).toHaveLength(0);

    await waitFor(() => {
      expect(useDriveStore.getState().viewScroll[likedScope()]?.offset).toBe(
        500,
      );
    });
    expect(writes).toHaveLength(1);
    unsubscribe();
  });

  it("does not force the viewport after mount — a later scroll is only captured", async () => {
    await mountWithTracks();
    simulateScroll(1500, MEASURED_ROWS);
    cleanup();

    await mountWithTracks();
    expect(latestOptions().initialOffset).toBe(1500);

    simulateScroll(240, []);
    await waitFor(() => {
      expect(useDriveStore.getState().viewScroll[likedScope()]?.offset).toBe(
        240,
      );
    });
    // The options are read once by the library; a later scroll never rewinds.
    expect(latestOptions().initialOffset).toBe(1500);
  });

  it("survives the list shrinking (unlike removes a row) without crashing", async () => {
    const first = await mountWithTracks(40);
    simulateScroll(1500, MEASURED_ROWS);
    first.unmount();

    // Fewer favorites on the way back: the restored offset points past the
    // end of the list, which the virtualizer/browser clamp — it must not
    // throw and the rows must still render.
    await mountWithTracks(2);
    expect(latestOptions().initialOffset).toBe(1500);
    expect(screen.getByText("Liked Track 0")).not.toBeNull();
    expect(screen.getByText("Liked Track 1")).not.toBeNull();
  });

  it("starts at the top when nothing was recorded", async () => {
    await mountWithTracks();
    expect(latestOptions().initialOffset).toBe(0);
    expect(latestOptions().initialMeasurementsCache ?? []).toEqual([]);
    // No deferred apply either: nothing was recorded.
    expect(virtual.scrollToOffsetCalls).toEqual([]);
  });

  it("applies a pending restore exactly once, when favorites arrive after mount", async () => {
    // The real-world shape of this view: the virtualizer is created while
    // favorites are still loading (count=0), so a browser clamps the
    // mount-time initialOffset to the header-only height. The saved offset is
    // re-applied when rows land — exactly once, never on later renders.
    useDriveStore.setState({
      viewScroll: { [likedScope()]: savedRecord() },
    });

    mocks.getFavorites.mockResolvedValue(makeTracks(40));
    render(<LikedSongs onPlay={vi.fn()} />);

    await waitFor(() => {
      expect(virtual.scrollToOffsetCalls).toEqual([1500]);
    });
    expect(virtual.scrollToOffsetCalls).toHaveLength(1);
  });
});
