// @vitest-environment jsdom
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, cleanup, waitFor } from "@testing-library/react";
import type { VirtualItem } from "@tanstack/react-virtual";
import { PlaylistView } from "./PlaylistView";
import {
  VIEW_SCROLL_IDS,
  viewScrollScope,
  useDriveStore,
  type ViewScrollState,
} from "../../store/driveStore";
import { useAuthStore } from "../../store/authStore";
import { getCurrentUserEmail } from "../../utils/storageKeys";
import type { Playlist } from "../../utils/playlists";

// Regression: a playlist lost its scroll position on every tab switch.
// TabContentRouter unmounts the view (only HomeTab is kept alive) AND gives
// PlaylistView `key={activeTab}`, so switching playlists is a remount too.
// The fix reuses the My Drive pattern (commit 8c1561f3): the resting position
// is recorded outside the tree and replayed through initialOffset /
// initialMeasurementsCache. Scope = account + view + playlistId, so playlist A
// and playlist B keep independent positions.

vi.mock("react-i18next", () => {
  const t = (key: string): string => key;
  return { useTranslation: () => ({ t }) };
});

vi.mock("lucide-react", () => {
  const Stub = () => null;
  const icons = [
    "Music",
    "Play",
    "X",
    "Trash2",
    "Camera",
    "Ellipsis",
    "LoaderCircle",
    "SquareCheckBig",
    "MapPin",
    "ListX",
    "Link",
    "Check",
    "Square",
    "CircleAlert",
    "Info",
    "GripVertical",
  ];
  return Object.fromEntries(icons.map((name) => [name, Stub]));
});

const mocks = vi.hoisted(() => ({
  getPlaylistById: vi.fn(),
  removeTrackFromPlaylist: vi.fn(),
  removeTracksFromPlaylist: vi.fn(),
  getPlaylists: vi.fn(),
  addTrackToPlaylist: vi.fn(),
  deletePlaylist: vi.fn(),
  updatePlaylist: vi.fn(),
  captureError: vi.fn(),
  showErrorToast: vi.fn(),
  prefetchVisibleTracks: vi.fn(),
}));

vi.mock("../../utils/playlists", () => ({
  getPlaylistById: mocks.getPlaylistById,
  removeTrackFromPlaylist: mocks.removeTrackFromPlaylist,
  removeTracksFromPlaylist: mocks.removeTracksFromPlaylist,
  getPlaylists: mocks.getPlaylists,
  addTrackToPlaylist: mocks.addTrackToPlaylist,
  deletePlaylist: mocks.deletePlaylist,
  updatePlaylist: mocks.updatePlaylist,
}));
vi.mock("../../utils/driveApi", () => ({
  deleteFile: vi.fn(),
  moveFile: vi.fn(),
}));
vi.mock("../../db/db", () => ({
  db: { files: { delete: vi.fn(), update: vi.fn() } },
}));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
}));
vi.mock("../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: mocks.prefetchVisibleTracks,
}));
vi.mock("../components/ImageCropperModal", () => ({
  ImageCropperModal: () => null,
}));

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
          size: 60,
          start: index * 60,
        })),
      getTotalSize: () => options.count * 60,
      measureElement: () => undefined,
      scrollToIndex: () => undefined,
      // The deferred apply: the playlist loads after mount, so the saved
      // offset is re-applied once the rows exist.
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
    title: `Track ${String(index)}`,
    artist: `Artist ${String(index)}`,
    streamUrl: `https://example.com/t${String(index)}.mp3`,
    parentId: "parent-1",
    parentName: "Folder One",
  }));
}

function makePlaylist(id: string, trackCount = 40): Playlist {
  return {
    id,
    userEmail: getCurrentUserEmail(),
    name: `Playlist ${id}`,
    createdAt: 1000,
    tracks: makeTracks(trackCount),
  };
}

const MEASURED_ROWS: VirtualItem[] = [
  { index: 0, key: "t0", start: 0, size: 60, end: 60, lane: 0 },
  { index: 12, key: "t12", start: 720, size: 60, end: 780, lane: 0 },
];

function latestOptions(): RecordedOptions {
  const options = virtual.options[virtual.options.length - 1];
  if (options === undefined) throw new Error("virtualizer was never created");
  return options;
}

function playlistScope(playlistId: string, account = getCurrentUserEmail()) {
  return viewScrollScope(
    `${VIEW_SCROLL_IDS.playlistPrefix}${playlistId}`,
    account,
  );
}

function savedRecord(
  playlistId: string,
  over: Partial<ViewScrollState> = {},
): ViewScrollState {
  return {
    scope: playlistScope(playlistId),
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

async function mountPlaylist(playlistId: string, trackCount = 40) {
  mocks.getPlaylistById.mockResolvedValue(makePlaylist(playlistId, trackCount));
  const view = render(
    <PlaylistView playlistId={playlistId} onPlay={vi.fn()} />,
  );
  // The virtualizer exists from the first frame (count = 0); wait for a row,
  // which is also when the deferred restore applies the saved offset.
  await waitFor(() => {
    expect(document.body.textContent?.includes("Track 0")).toBe(true);
  });
  return view;
}

describe("PlaylistView scroll restore (tab-switch regression)", () => {
  beforeEach(() => {
    virtual.options.length = 0;
    virtual.scrollOffset = null;
    virtual.snapshot = [];
    virtual.scrollToOffsetCalls.length = 0;
    useDriveStore.setState({ viewScroll: {} });
    useAuthStore.setState({ userProfile: null });
    localStorage.clear();
    mocks.getPlaylistById.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    useDriveStore.setState({ viewScroll: {} });
    useAuthStore.setState({ userProfile: null });
  });

  it("captures the position on unmount and hands it back to the next mount", async () => {
    const first = await mountPlaylist("pl-1");
    simulateScroll(1500, MEASURED_ROWS);
    first.unmount();

    expect(useDriveStore.getState().viewScroll[playlistScope("pl-1")]).toEqual(
      savedRecord("pl-1"),
    );

    await mountPlaylist("pl-1");
    // Both halves of the restore are asserted:
    //  1. the mount-time options (consumed on the library's first pass);
    expect(latestOptions().initialOffset).toBe(1500);
    expect(latestOptions().initialMeasurementsCache).toEqual(MEASURED_ROWS);
    //  2. the deferred re-apply once tracks arrive (this view mounts the
    //     virtualizer at count=0, so a real browser clamps #1 to 0).
    expect(virtual.scrollToOffsetCalls).toEqual([1500]);
  });

  it("keeps a separate position per playlist — A's offset never lands on B", async () => {
    // Playlist A is scrolled and left.
    const a = await mountPlaylist("pl-a");
    simulateScroll(1500, MEASURED_ROWS);
    a.unmount();

    // Playlist B mounts (TabContentRouter remounts it on key change): nothing
    // recorded for B, so it starts at the top.
    await mountPlaylist("pl-b");
    expect(latestOptions().initialOffset).toBe(0);

    // B scrolls somewhere else, then the user returns to A.
    simulateScroll(400, []);
    await waitFor(() => {
      expect(
        useDriveStore.getState().viewScroll[playlistScope("pl-b")]?.offset,
      ).toBe(400);
    });
    cleanup();

    await mountPlaylist("pl-a");
    expect(latestOptions().initialOffset).toBe(1500);
  });

  it("never restores a position captured for a DIFFERENT account", async () => {
    useDriveStore.setState({
      viewScroll: {
        [playlistScope("pl-1")]: savedRecord("pl-1", {
          scope: playlistScope("pl-1", "previous@example.com"),
        }),
      },
    });

    await mountPlaylist("pl-1");

    expect(latestOptions().initialOffset).toBe(0);
  });

  it("coalesces scroll notifications into one store write instead of one per frame", async () => {
    const writes: ViewScrollState[] = [];
    const unsubscribe = useDriveStore.subscribe((state) => {
      const record = state.viewScroll[playlistScope("pl-1")];
      if (record !== undefined) writes.push(record);
    });

    await mountPlaylist("pl-1");
    for (let frame = 1; frame <= 5; frame += 1) {
      simulateScroll(frame * 100);
    }
    expect(writes).toHaveLength(0);

    await waitFor(() => {
      expect(
        useDriveStore.getState().viewScroll[playlistScope("pl-1")]?.offset,
      ).toBe(500);
    });
    expect(writes).toHaveLength(1);
    unsubscribe();
  });

  it("does not force the viewport after mount — a later scroll is only captured", async () => {
    await mountPlaylist("pl-1");
    simulateScroll(1500, MEASURED_ROWS);
    cleanup();

    await mountPlaylist("pl-1");
    expect(latestOptions().initialOffset).toBe(1500);

    simulateScroll(240, []);
    await waitFor(() => {
      expect(
        useDriveStore.getState().viewScroll[playlistScope("pl-1")]?.offset,
      ).toBe(240);
    });
    expect(latestOptions().initialOffset).toBe(1500);
  });

  it("starts at the top when nothing was recorded", async () => {
    await mountPlaylist("pl-1");
    expect(latestOptions().initialOffset).toBe(0);
    expect(latestOptions().initialMeasurementsCache ?? []).toEqual([]);
    expect(virtual.scrollToOffsetCalls).toEqual([]);
  });

  it("applies a pending restore exactly once, when tracks arrive after mount", async () => {
    // Real-world shape: the virtualizer exists while the playlist is still
    // loading (count=0), so the mount-time offset is clamped by the browser.
    useDriveStore.setState({
      viewScroll: { [playlistScope("pl-1")]: savedRecord("pl-1") },
    });

    mocks.getPlaylistById.mockResolvedValue(makePlaylist("pl-1", 40));
    render(<PlaylistView playlistId="pl-1" onPlay={vi.fn()} />);

    await waitFor(() => {
      expect(virtual.scrollToOffsetCalls).toEqual([1500]);
    });
    expect(virtual.scrollToOffsetCalls).toHaveLength(1);
  });
});
