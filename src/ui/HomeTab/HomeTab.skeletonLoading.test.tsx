// @vitest-environment jsdom
import {
  baseProps,
  mirrorRow,
  DRIVE_FILES_CHANGED,
  __hoisted,
} from "./testUtils";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeTab } from "./HomeTab";
import type { Track } from "../../types";
import type { DriveFile } from "../../db/db";
import type { FolderVisitEntry, RecentPlayedEntry } from "../../utils/history";
import { DEBUG_EVENTS } from "../debug/debugEvents";
const { mocks } = __hoisted();

describe("HomeTab skeleton loading (null-state contract)", () => {
  beforeEach(() => {
    mocks.getRecentlyPlayedWithDates.mockReset();
    mocks.getHeavyRotation.mockReset();
    mocks.getRandomDiscoveries.mockReset();
    mocks.getMostVisitedFolders.mockReset();
    mocks.dbFilesToArray.mockReset();
    mocks.captureError.mockReset();
    mocks.prefetchVisibleTracks.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  const track = (over: Partial<Track> = {}): Track => ({
    id: "t-1",
    title: "Track 1",
    artist: "Artist 1",
    streamUrl: "stream://t-1",
    ...over,
  });

  const folder = (over: Partial<FolderVisitEntry> = {}): FolderVisitEntry => ({
    id: "v-1",
    name: "Folder 1",
    count: 3,
    lastVisited: Date.now(),
    ...over,
  });

  // Deferred promises keep every fetch pending until the test resolves them,
  // so the component stays in its "never loaded" (null) state on demand.
  function deferred<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

  function mockAllPending(d: {
    recent: {
      promise: Promise<RecentPlayedEntry[]>;
      resolve: (v: RecentPlayedEntry[]) => void;
    };
    heavy: { promise: Promise<Track[]>; resolve: (v: Track[]) => void };
    discover: { promise: Promise<Track[]>; resolve: (v: Track[]) => void };
    folders: {
      promise: Promise<FolderVisitEntry[]>;
      resolve: (v: FolderVisitEntry[]) => void;
    };
    added: {
      promise: Promise<DriveFile[]>;
      resolve: (v: DriveFile[]) => void;
    };
  }) {
    mocks.getRecentlyPlayedWithDates.mockReturnValue(d.recent.promise);
    mocks.getHeavyRotation.mockReturnValue(d.heavy.promise);
    mocks.getRandomDiscoveries.mockReturnValue(d.discover.promise);
    mocks.getMostVisitedFolders.mockReturnValue(d.folders.promise);
    mocks.dbFilesToArray.mockReturnValue(d.added.promise);
  }

  it("a. shows 5 section skeletons + greeting skeleton while every fetch is pending (null state)", async () => {
    mockAllPending({
      recent: deferred<RecentPlayedEntry[]>(),
      heavy: deferred<Track[]>(),
      discover: deferred<Track[]>(),
      folders: deferred<FolderVisitEntry[]>(),
      added: deferred<DriveFile[]>(),
    });
    render(<HomeTab {...baseProps()} />);

    await waitFor(() => {
      expect(screen.getAllByTestId("home-skeleton-section")).toHaveLength(5);
    });
    expect(screen.getByTestId("home-greeting-skeleton")).toBeTruthy();
    expect(screen.queryByText("Recent Files")).toBeNull();
    expect(screen.queryByText("Recently Added")).toBeNull();
    expect(screen.queryByText("Most Played")).toBeNull();
    expect(screen.queryByText("Discover")).toBeNull();
    expect(screen.queryByText("Pick Up Where You Left Off")).toBeNull();
  });

  it("b. resolving every fetch replaces all skeletons with real sections", async () => {
    const d = {
      recent: deferred<RecentPlayedEntry[]>(),
      heavy: deferred<Track[]>(),
      discover: deferred<Track[]>(),
      folders: deferred<FolderVisitEntry[]>(),
      added: deferred<DriveFile[]>(),
    };
    mockAllPending(d);
    render(<HomeTab {...baseProps()} />);
    await waitFor(() => {
      expect(screen.getAllByTestId("home-skeleton-section")).toHaveLength(5);
    });

    await act(async () => {
      d.recent.resolve([
        { track: track({ id: "r1" }), createdAt: 1 },
        { track: track({ id: "r2" }), createdAt: 2 },
        { track: track({ id: "r3" }), createdAt: 3 },
      ]);
      d.heavy.resolve([
        track({ id: "h1" }),
        track({ id: "h2" }),
        track({ id: "h3" }),
      ]);
      d.discover.resolve([
        track({ id: "d1" }),
        track({ id: "d2" }),
        track({ id: "d3" }),
      ]);
      d.folders.resolve([folder({ id: "v1" })]);
      d.added.resolve([
        mirrorRow({ id: "a1", name: "New 1.mp3" }),
        mirrorRow({ id: "a2", name: "New 2.mp3" }),
        mirrorRow({ id: "a3", name: "New 3.mp3" }),
      ]);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryByTestId("home-skeleton-section")).toBeNull();
      expect(screen.queryByTestId("home-greeting-skeleton")).toBeNull();
    });
    expect(screen.getByText("Recent Files")).toBeTruthy();
    expect(screen.getByText("Recently Added")).toBeTruthy();
    expect(screen.getByText("Most Played")).toBeTruthy();
    expect(screen.getByText("Discover")).toBeTruthy();
    expect(screen.getByText("Pick Up Where You Left Off")).toBeTruthy();
    expect(screen.getAllByTestId("premium-card")).toHaveLength(12);
  });

  it("c. partial resolve: only the resolved section renders, the other four stay skeleton", async () => {
    const d = {
      recent: deferred<RecentPlayedEntry[]>(),
      heavy: deferred<Track[]>(),
      discover: deferred<Track[]>(),
      folders: deferred<FolderVisitEntry[]>(),
      added: deferred<DriveFile[]>(),
    };
    mockAllPending(d);
    render(<HomeTab {...baseProps()} />);

    await act(async () => {
      d.recent.resolve([
        { track: track({ id: "r1" }), createdAt: 1 },
        { track: track({ id: "r2" }), createdAt: 2 },
        { track: track({ id: "r3" }), createdAt: 3 },
      ]);
      await Promise.resolve();
    });

    expect(screen.getByText("Recent Files")).toBeTruthy();
    expect(screen.getAllByTestId("premium-card")).toHaveLength(3);
    await waitFor(() => {
      expect(screen.getAllByTestId("home-skeleton-section")).toHaveLength(4);
    });
    expect(screen.queryByText("Recently Added")).toBeNull();
    expect(screen.queryByText("Most Played")).toBeNull();
    expect(screen.queryByText("Discover")).toBeNull();
    expect(screen.queryByText("Pick Up Where You Left Off")).toBeNull();
  });

  it("d. delta sync after a completed load never re-shows skeletons (no flicker)", async () => {
    const d = {
      recent: deferred<RecentPlayedEntry[]>(),
      heavy: deferred<Track[]>(),
      discover: deferred<Track[]>(),
      folders: deferred<FolderVisitEntry[]>(),
      added: deferred<DriveFile[]>(),
    };
    mockAllPending(d);
    render(<HomeTab {...baseProps()} />);

    await act(async () => {
      d.recent.resolve([
        { track: track({ id: "r1" }), createdAt: 1 },
        { track: track({ id: "r2" }), createdAt: 2 },
        { track: track({ id: "r3" }), createdAt: 3 },
      ]);
      d.heavy.resolve([]);
      d.discover.resolve([]);
      d.folders.resolve([]);
      d.added.resolve([mirrorRow({ id: "a1", name: "New.mp3" })]);
      await Promise.resolve();
    });
    expect(screen.queryByTestId("home-skeleton-section")).toBeNull();

    mocks.dbFilesToArray.mockResolvedValue([]);
    act(() => {
      window.dispatchEvent(new CustomEvent(DRIVE_FILES_CHANGED));
    });
    await waitFor(
      () => {
        expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(2);
      },
      { timeout: 2000 },
    );

    expect(screen.queryByTestId("home-skeleton-section")).toBeNull();
    expect(screen.queryByTestId("home-greeting-skeleton")).toBeNull();
    expect(screen.getByText("Recent Files")).toBeTruthy();
  });

  it("e. all fetches resolving to [] means truly empty: no skeleton, no section", async () => {
    const d = {
      recent: deferred<RecentPlayedEntry[]>(),
      heavy: deferred<Track[]>(),
      discover: deferred<Track[]>(),
      folders: deferred<FolderVisitEntry[]>(),
      added: deferred<DriveFile[]>(),
    };
    mockAllPending(d);
    render(<HomeTab {...baseProps()} />);
    await waitFor(() => {
      expect(screen.getAllByTestId("home-skeleton-section")).toHaveLength(5);
    });

    await act(async () => {
      d.recent.resolve([]);
      d.heavy.resolve([]);
      d.discover.resolve([]);
      d.folders.resolve([]);
      d.added.resolve([]);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryByTestId("home-skeleton-section")).toBeNull();
      expect(screen.queryByTestId("home-greeting-skeleton")).toBeNull();
    });
    expect(screen.queryByText("Recent Files")).toBeNull();
    expect(screen.queryByText("Recently Added")).toBeNull();
    expect(screen.queryByText("Most Played")).toBeNull();
    expect(screen.queryByText("Discover")).toBeNull();
    expect(screen.queryByText("Pick Up Where You Left Off")).toBeNull();
  });

  it("f. prefetch effect survives the all-null state and receives exactly the resolved ids", async () => {
    const d = {
      recent: deferred<RecentPlayedEntry[]>(),
      heavy: deferred<Track[]>(),
      discover: deferred<Track[]>(),
      folders: deferred<FolderVisitEntry[]>(),
      added: deferred<DriveFile[]>(),
    };
    mockAllPending(d);
    render(<HomeTab {...baseProps()} />);

    // All-null state: the spread must not throw and nothing is prefetched yet.
    expect(mocks.prefetchVisibleTracks).not.toHaveBeenCalled();

    await act(async () => {
      d.recent.resolve([
        { track: track({ id: "r1" }), createdAt: 1 },
        { track: track({ id: "r2" }), createdAt: 2 },
      ]);
      await Promise.resolve();
    });

    expect(mocks.prefetchVisibleTracks).toHaveBeenCalledTimes(1);
    expect(mocks.prefetchVisibleTracks).toHaveBeenCalledWith([
      { ...track({ id: "r1" }), viewDate: 1 },
      { ...track({ id: "r2" }), viewDate: 2 },
    ]);
  });

  it("g. greeting skeleton shows only while recent is null, then the real greeting replaces it", async () => {
    const d = {
      recent: deferred<RecentPlayedEntry[]>(),
      heavy: deferred<Track[]>(),
      discover: deferred<Track[]>(),
      folders: deferred<FolderVisitEntry[]>(),
      added: deferred<DriveFile[]>(),
    };
    mockAllPending(d);
    render(<HomeTab {...baseProps()} />);

    expect(await screen.findByTestId("home-greeting-skeleton")).toBeTruthy();
    expect(screen.queryByText(/^Good (morning|afternoon|evening)/)).toBeNull();

    await act(async () => {
      d.recent.resolve([{ track: track({ id: "r1" }), createdAt: 1 }]);
      d.heavy.resolve([]);
      d.discover.resolve([]);
      d.folders.resolve([]);
      d.added.resolve([]);
      await Promise.resolve();
    });

    await waitFor(() => {
      expect(screen.queryByTestId("home-greeting-skeleton")).toBeNull();
    });
    expect(screen.getByText(/^Good (morning|afternoon|evening)/)).toBeTruthy();
  });
});

describe("HomeTab debug skeleton trigger", () => {
  beforeEach(() => {
    mocks.getRecentlyPlayedWithDates.mockResolvedValue([
      {
        track: {
          id: "r-1",
          title: "Recent Track",
          artist: "Artist",
          streamUrl: "",
        },
        createdAt: 1,
      },
    ]);
    mocks.getHeavyRotation.mockResolvedValue([]);
    mocks.getRandomDiscoveries.mockResolvedValue([]);
    mocks.getMostVisitedFolders.mockResolvedValue([]);
    mocks.dbFilesToArray.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  function dispatchSkeleton(target: unknown = "home") {
    act(() => {
      window.dispatchEvent(
        new CustomEvent(DEBUG_EVENTS.SKELETON, { detail: { target } }),
      );
    });
  }

  it("SKELETON target home after data loaded -> every section returns to its skeleton (null state)", async () => {
    render(<HomeTab {...baseProps()} />);
    await screen.findByText("Recent Track");
    expect(screen.queryByTestId("home-greeting-skeleton")).toBeNull();
    expect(screen.queryAllByTestId("home-skeleton-section")).toHaveLength(0);

    dispatchSkeleton();

    expect(screen.queryByText("Recent Track")).toBeNull();
    await waitFor(() => {
      expect(screen.getByTestId("home-greeting-skeleton")).not.toBeNull();
      expect(screen.getAllByTestId("home-skeleton-section")).toHaveLength(5);
    });
  });

  it("SKELETON with a non-home target leaves the loaded sections untouched", async () => {
    render(<HomeTab {...baseProps()} />);
    await screen.findByText("Recent Track");

    dispatchSkeleton("folders");

    expect(screen.queryByTestId("home-greeting-skeleton")).toBeNull();
    expect(screen.getByText("Recent Track")).not.toBeNull();
  });

  it("unmount -> dispatching SKELETON is a no-op (listener cleaned up)", async () => {
    const { unmount } = render(<HomeTab {...baseProps()} />);
    await screen.findByText("Recent Track");

    unmount();
    expect(() => {
      dispatchSkeleton();
    }).not.toThrow();
  });
});
