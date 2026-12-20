// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeTab } from "./HomeTab";
import en from "../../locales/en/translation.json";
import type { Track, UserProfile } from "../../types";
import type { DriveFile } from "../../db/db";
import type { FolderVisitEntry, RecentPlayedEntry } from "../../utils/history";
import { SYNC_EVENT_NAMES } from "../../utils/proSyncManager";
import { DEBUG_EVENTS } from "../debug/debugEvents";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the
  // shipped copy instead of hard-coded fallbacks.
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({
      t: (key: string, fallback?: string) => resolveKey(key) ?? fallback ?? key,
      i18n: { language: "en" },
    }),
  };
});

vi.mock("lucide-react", () => {
  const icons = [
    "Clock",
    "Sparkles",
    "Folder",
    "Repeat",
    "PlusCircle",
    "ChevronRight",
    "Pin",
  ];
  const Stub = () => null;
  return Object.fromEntries(icons.map((n) => [n, Stub]));
});

vi.mock("../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => mocks.pinnedIds,
}));

const mocks = vi.hoisted(() => ({
  pinnedIds: new Set<string>(),
  getRecentlyPlayedWithDates: vi.fn(),
  getHeavyRotation: vi.fn(),
  getRandomDiscoveries: vi.fn(),
  getMostVisitedFolders: vi.fn(),
  dbFilesToArray: vi.fn(),
  captureError: vi.fn(),
  prefetchVisibleTracks: vi.fn(),
  FullRecentViewSpy: vi.fn((props: FullRecentViewProps) => {
    void props;
    return null;
  }),
}));

vi.mock("../../utils/history", () => ({
  getRecentlyPlayedWithDates: mocks.getRecentlyPlayedWithDates,
  getHeavyRotation: mocks.getHeavyRotation,
  getRandomDiscoveries: mocks.getRandomDiscoveries,
  getMostVisitedFolders: mocks.getMostVisitedFolders,
}));
vi.mock("../../db/db", () => ({
  db: {
    files: {
      where: () => ({
        equals: () => ({ toArray: mocks.dbFilesToArray }),
      }),
    },
  },
}));
vi.mock("../../utils/errorLog", () => ({ captureError: mocks.captureError }));
vi.mock("../../utils/streamPrefetcher", () => ({
  prefetchVisibleTracks: mocks.prefetchVisibleTracks,
}));
vi.mock("../../hooks/useResponsiveItems", () => ({
  useResponsiveItems: () => 5,
}));
// Child components pull in metadata fetching / virtualized lists — stand-ins
// keep the HomeTab slice under test focused on section-level behavior. The
// PremiumCard stub renders the track title so data assertions stay readable,
// wires onClick to onPlay so card clicks are testable, and marks overlay cards
// with a distinct data-testid + data-overlay so "View All" behavior can be
// asserted without importing the real (metadata-fetching) component.
vi.mock("./components/PremiumCard", () => ({
  PremiumCard: ({
    track,
    onPlay,
    isOverlayBtn,
  }: {
    track: Track;
    onPlay: () => void;
    isOverlayBtn?: boolean;
  }) => (
    <div
      data-testid={isOverlayBtn ? "premium-card-overlay" : "premium-card"}
      data-overlay={isOverlayBtn ? "true" : undefined}
      role="button"
      tabIndex={0}
      onClick={onPlay}
      onKeyDown={onPlay}
    >
      {track.title}
    </div>
  ),
}));
vi.mock("./components/FullRecentView", () => ({
  FullRecentView: (props: FullRecentViewProps) =>
    mocks.FullRecentViewSpy(props),
}));

interface HomeTabProps {
  onPlay: (track: Track, contextQueue?: Track[]) => void;
  onOpenFolder: (id: string, name: string) => void;
  token: string | null;
  userProfile?: UserProfile;
  currentTrack?: Track | null;
  isActive?: boolean;
}

interface FullRecentViewProps {
  recent: Track[];
  title?: string;
  onBack: () => void;
  onPlay: (track: Track, ctx: Track[]) => void;
  token: string | null;
  currentTrack?: Track | null;
}

function baseProps(over: Partial<HomeTabProps> = {}): HomeTabProps {
  return {
    onPlay: () => {},
    onOpenFolder: () => {},
    token: "tok-1",
    ...over,
  };
}

beforeEach(() => {
  mocks.pinnedIds = new Set<string>();
});

// db.files mirror row (the shape useHomeData reads now, per db.ts DriveFile).
function mirrorRow(over: Partial<DriveFile> = {}): DriveFile {
  return {
    id: "f-1",
    name: "Song.mp3",
    mimeType: "audio/mpeg",
    parentId: "root",
    size: 1024,
    modifiedTime: "2026-01-01T00:00:00Z",
    trashed: false,
    isFolder: false,
    userEmail: "default",
    ...over,
  };
}

const DRIVE_FILES_CHANGED = "drive-files-changed";

describe("HomeTab Recently Added delta sync", () => {
  beforeEach(() => {
    mocks.getRecentlyPlayedWithDates.mockResolvedValue([]);
    mocks.getHeavyRotation.mockResolvedValue([]);
    mocks.getRandomDiscoveries.mockResolvedValue([]);
    mocks.getMostVisitedFolders.mockResolvedValue([]);
    mocks.dbFilesToArray.mockReset();
    mocks.captureError.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("1. reads the mirror once on mount and renders the section with tracks", async () => {
    mocks.dbFilesToArray.mockResolvedValue([
      mirrorRow({ id: "a", name: "First.mp3" }),
    ]);
    render(<HomeTab {...baseProps()} />);

    expect(await screen.findByText("First.mp3")).toBeTruthy();
    expect(screen.getByText("Recently Added")).toBeTruthy();
    expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(1);
  });

  it("1b. sanitizes invalid modifiedTime: viewDate is undefined, not NaN", async () => {
    mocks.dbFilesToArray.mockResolvedValue([
      mirrorRow({ id: "bad", name: "Broken.mp3", modifiedTime: "not-a-date" }),
      mirrorRow({
        id: "missing",
        name: "NoDate.mp3",
        modifiedTime: undefined,
      }),
      ...Array.from({ length: 5 }, (_, i) =>
        mirrorRow({ id: `g-${String(i)}`, name: `Good ${String(i)}.mp3` }),
      ),
    ]);
    render(<HomeTab {...baseProps()} />);
    await screen.findByText("Good 0.mp3");

    fireEvent.click(screen.getByTestId("premium-card-overlay"));

    expect(mocks.FullRecentViewSpy).toHaveBeenCalledTimes(1);
    const firstCall = mocks.FullRecentViewSpy.mock.calls[0];
    if (firstCall === undefined)
      throw new Error("expected FullRecentView call");
    const props = firstCall[0];
    const byId = new Map(
      (props.recent as Array<{ id: string; viewDate?: number }>).map((t) => [
        t.id,
        t,
      ]),
    );
    const bad = byId.get("bad");
    const missing = byId.get("missing");
    if (!bad || !missing) throw new Error("expected sanitized tracks");
    expect("viewDate" in bad).toBe(true);
    expect(bad.viewDate).toBeUndefined();
    expect("viewDate" in missing).toBe(true);
    expect(missing.viewDate).toBeUndefined();
  });

  it("2. refetches ONLY recently added (not the whole loadData) on drive-files-changed", async () => {
    mocks.dbFilesToArray.mockResolvedValue([
      mirrorRow({ id: "a", name: "First.mp3" }),
    ]);
    render(<HomeTab {...baseProps()} />);
    await screen.findByText("First.mp3");
    expect(mocks.getRecentlyPlayedWithDates).toHaveBeenCalledTimes(1);

    mocks.dbFilesToArray.mockResolvedValue([
      mirrorRow({ id: "b", name: "Second.mp3" }),
    ]);
    act(() => {
      window.dispatchEvent(
        new CustomEvent(DRIVE_FILES_CHANGED, { detail: { count: 1 } }),
      );
    });
    // Trailing-edge debounce: the refetch is scheduled, not fired, while
    // still inside the window (RED without the debounce — the call happened
    // synchronously on dispatch).
    expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(1);

    await waitFor(
      () => {
        expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(2);
      },
      { timeout: 2000 },
    );
    expect(await screen.findByText("Second.mp3")).toBeTruthy();
    expect(screen.queryByText("First.mp3")).toBeNull();
    // Delta sync must not re-run the heavy local loads.
    expect(mocks.getRecentlyPlayedWithDates).toHaveBeenCalledTimes(1);
  });

  it("3. generation guard: stale response never overwrites the newest one (burst collapsed + overlapping fetches)", async () => {
    const deferred: Array<{ resolve: (v: DriveFile[]) => void }> = [];
    mocks.dbFilesToArray
      .mockReturnValueOnce(
        new Promise((resolve) => {
          deferred.push({ resolve });
        }),
      )
      .mockReturnValueOnce(
        new Promise((resolve) => {
          deferred.push({ resolve });
        }),
      );
    render(<HomeTab {...baseProps()} />);
    await waitFor(() => {
      expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(1);
    });

    // Two delta events inside the debounce window collapse into ONE call
    // (previously each event fired its own fetch → 3 calls total).
    act(() => {
      window.dispatchEvent(new CustomEvent(DRIVE_FILES_CHANGED));
      window.dispatchEvent(new CustomEvent(DRIVE_FILES_CHANGED));
    });
    await waitFor(
      () => {
        expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(2);
      },
      { timeout: 2000 },
    );

    // Newest request (the debounced burst call) resolves FIRST with fresh data.
    await act(async () => {
      const d1 = deferred[1];
      if (d1 === undefined) throw new Error("expected deferred[1]");
      d1.resolve([mirrorRow({ id: "c", name: "Newest.mp3" })]);
      await Promise.resolve();
    });
    expect(await screen.findByText("Newest.mp3")).toBeTruthy();

    // The older (mount) response arrives later — it must be dropped, not applied.
    await act(async () => {
      const d0 = deferred[0];
      if (d0 === undefined) throw new Error("expected deferred[0]");
      d0.resolve([mirrorRow({ id: "a", name: "Oldest.mp3" })]);
      await Promise.resolve();
    });

    expect(screen.queryByText("Oldest.mp3")).toBeNull();
    expect(screen.getByText("Newest.mp3")).toBeTruthy();
  });

  it("4. does not fetch when token is null, even after drive-files-changed", async () => {
    render(<HomeTab {...baseProps({ token: null })} />);
    await waitFor(() => {
      expect(mocks.getRecentlyPlayedWithDates).toHaveBeenCalledTimes(1);
    });

    act(() => {
      window.dispatchEvent(new CustomEvent(DRIVE_FILES_CHANGED));
    });
    // Wait past the debounce window: the scheduled callback must still bail
    // on the null token — no fetch may ever run.
    await new Promise((r) => setTimeout(r, 1100));
    expect(mocks.dbFilesToArray).not.toHaveBeenCalled();
    expect(screen.queryByText("Recently Added")).toBeNull();
  });

  it("5. fetch rejection: captureError logged and previous state kept", async () => {
    mocks.dbFilesToArray.mockResolvedValue([
      mirrorRow({ id: "a", name: "First.mp3" }),
    ]);
    render(<HomeTab {...baseProps()} />);
    await screen.findByText("First.mp3");

    mocks.dbFilesToArray.mockRejectedValue(new Error("network down"));
    act(() => {
      window.dispatchEvent(new CustomEvent(DRIVE_FILES_CHANGED));
    });
    await waitFor(
      () => {
        expect(mocks.captureError).toHaveBeenCalledTimes(1);
      },
      { timeout: 2000 },
    );

    const firstCall = mocks.captureError.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected captureError call");
    const errArg = firstCall[0] as {
      source: string;
      level: string;
      message: string;
    };
    expect(errArg.source).toBe("HomeTab");
    expect(errArg.level).toBe("warn");
    expect(errArg.message).toContain("failed-to-load-recently-added");
    // Old data must survive a failed refetch.
    expect(screen.getByText("First.mp3")).toBeTruthy();
  });

  it("6. unmount removes the listener AND cancels a pending debounced refresh", async () => {
    mocks.dbFilesToArray.mockResolvedValue([]);
    const { unmount } = render(<HomeTab {...baseProps()} />);
    await waitFor(() => {
      expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(1);
    });

    // A delta event while mounted schedules a debounced refetch...
    act(() => {
      window.dispatchEvent(new CustomEvent(DRIVE_FILES_CHANGED));
    });
    // ...but unmounting before the window elapses must cancel the pending
    // timer: no fetch may run after unmount (RED without the debounce — the
    // call fired synchronously on dispatch and could not be cancelled).
    unmount();
    await new Promise((r) => setTimeout(r, 1100));
    expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(1);

    // Firing the event after unmount does nothing either (listener removed).
    act(() => {
      window.dispatchEvent(new CustomEvent(DRIVE_FILES_CHANGED));
    });
    expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(1);
  });

  it("7. recent-updated still runs the full loadData (getRecentlyPlayedWithDates re-fetches)", async () => {
    mocks.dbFilesToArray.mockResolvedValue([]);
    render(<HomeTab {...baseProps()} />);
    await waitFor(() => {
      expect(mocks.getRecentlyPlayedWithDates).toHaveBeenCalledTimes(1);
    });

    act(() => {
      window.dispatchEvent(new Event("recent-updated"));
    });
    await waitFor(() => {
      expect(mocks.getRecentlyPlayedWithDates).toHaveBeenCalledTimes(2);
    });
  });

  it("8. rerender does not register duplicate drive-files-changed listeners", async () => {
    mocks.dbFilesToArray.mockResolvedValue([]);
    const { rerender } = render(<HomeTab {...baseProps()} />);
    await waitFor(() => {
      expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(1);
    });

    rerender(
      <HomeTab
        {...baseProps({
          userProfile: { name: "X", email: "x@y.z", picture: "" },
        })}
      />,
    );
    expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(1);

    act(() => {
      window.dispatchEvent(new CustomEvent(DRIVE_FILES_CHANGED));
    });
    await waitFor(
      () => {
        expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(2);
      },
      { timeout: 2000 },
    );
    // A duplicate listener would have pushed this to 3.
    expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(2);
  });

  it("9. hides the section when a refetch returns no audio files", async () => {
    mocks.dbFilesToArray.mockResolvedValue([
      mirrorRow({ id: "a", name: "First.mp3" }),
    ]);
    render(<HomeTab {...baseProps()} />);
    await screen.findByText("First.mp3");
    expect(screen.getByText("Recently Added")).toBeTruthy();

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

    expect(screen.queryByText("Recently Added")).toBeNull();
  });

  it("10. refetches recently added when pro-sync-complete fires (sync worker detected new Drive files)", async () => {
    mocks.dbFilesToArray.mockResolvedValue([
      mirrorRow({ id: "a", name: "First.mp3" }),
    ]);
    render(<HomeTab {...baseProps()} />);
    await screen.findByText("First.mp3");
    expect(mocks.getRecentlyPlayedWithDates).toHaveBeenCalledTimes(1);

    mocks.dbFilesToArray.mockResolvedValue([
      mirrorRow({ id: "b", name: "Second.mp3" }),
    ]);
    act(() => {
      window.dispatchEvent(new CustomEvent(SYNC_EVENT_NAMES.complete));
    });

    // pro-sync-complete funnels through the same trailing debounce.
    await waitFor(
      () => {
        expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(2);
      },
      { timeout: 2000 },
    );
    expect(await screen.findByText("Second.mp3")).toBeTruthy();
    expect(screen.queryByText("First.mp3")).toBeNull();
    // Delta sync must not re-run the heavy local loads.
    expect(mocks.getRecentlyPlayedWithDates).toHaveBeenCalledTimes(1);
  });

  it("11. pro-sync-complete with null token does not fetch", async () => {
    render(<HomeTab {...baseProps({ token: null })} />);
    await waitFor(() => {
      expect(mocks.getRecentlyPlayedWithDates).toHaveBeenCalledTimes(1);
    });

    act(() => {
      window.dispatchEvent(new CustomEvent(SYNC_EVENT_NAMES.complete));
    });
    // Wait past the debounce window: the scheduled callback must still bail
    // on the null token — no fetch may ever run.
    await new Promise((r) => setTimeout(r, 1100));
    expect(mocks.dbFilesToArray).not.toHaveBeenCalled();
    expect(screen.queryByText("Recently Added")).toBeNull();
  });

  it("12. burst of N drive-files-changed events collapses to exactly ONE refetch (trailing debounce)", async () => {
    mocks.dbFilesToArray.mockResolvedValue([
      mirrorRow({ id: "a", name: "First.mp3" }),
    ]);
    render(<HomeTab {...baseProps()} />);
    await screen.findByText("First.mp3");
    expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(1);

    mocks.dbFilesToArray.mockResolvedValue([
      mirrorRow({ id: "b", name: "Second.mp3" }),
    ]);
    act(() => {
      for (let i = 0; i < 8; i += 1) {
        window.dispatchEvent(
          new CustomEvent(DRIVE_FILES_CHANGED, { detail: { count: 1 } }),
        );
      }
    });
    // Trailing-edge debounce: nothing may fire while the burst is inside the
    // window. Without the debounce each event fired its own fetch (RED).
    expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(1);
    await waitFor(
      () => {
        expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(2);
      },
      { timeout: 2000 },
    );
    // Exactly one refetch for the whole burst, then the fresh data renders.
    expect(mocks.dbFilesToArray).toHaveBeenCalledTimes(2);
    expect(await screen.findByText("Second.mp3")).toBeTruthy();
  });
});

describe("HomeTab Recently Added mirror query (db.files source)", () => {
  beforeEach(() => {
    mocks.getRecentlyPlayedWithDates.mockResolvedValue([]);
    mocks.getHeavyRotation.mockResolvedValue([]);
    mocks.getRandomDiscoveries.mockResolvedValue([]);
    mocks.getMostVisitedFolders.mockResolvedValue([]);
    mocks.dbFilesToArray.mockReset();
    mocks.captureError.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("M1. sorts the mirror newest-first (modifiedTime desc) with a deterministic id-asc tie-break", async () => {
    mocks.dbFilesToArray.mockResolvedValue([
      mirrorRow({
        id: "n1",
        name: "N.mp3",
        modifiedTime: "2026-03-01T00:00:00Z",
      }),
      mirrorRow({
        id: "z-song",
        name: "Z.mp3",
        modifiedTime: "2026-02-01T00:00:00Z",
      }),
      mirrorRow({
        id: "a-song",
        name: "A.mp3",
        modifiedTime: "2026-02-01T00:00:00Z",
      }),
    ]);
    render(<HomeTab {...baseProps()} />);

    const cards = await screen.findAllByTestId("premium-card");
    expect(cards.map((c) => c.textContent)).toEqual([
      "N.mp3",
      "A.mp3",
      "Z.mp3",
    ]);
  });

  it("M2. filters the mirror to non-folder, non-trashed, playable-extension rows", async () => {
    mocks.dbFilesToArray.mockResolvedValue([
      mirrorRow({ id: "f1", name: "Song.mp3" }),
      mirrorRow({ id: "f2", name: "Album.mp3", isFolder: true }),
      mirrorRow({ id: "f3", name: "Old.mp3", trashed: true }),
      mirrorRow({ id: "f4", name: "Notes.txt" }),
      // `.wvx` is a look-alike that stays outside the allowlist.
      mirrorRow({ id: "f5", name: "Track.wvx" }),
      mirrorRow({ id: "f6", name: "Vibe.flac" }),
    ]);
    render(<HomeTab {...baseProps()} />);

    await screen.findByText("Song.mp3");
    expect(screen.getByText("Vibe.flac")).toBeTruthy();
    expect(screen.queryByText("Album.mp3")).toBeNull();
    expect(screen.queryByText("Old.mp3")).toBeNull();
    expect(screen.queryByText("Notes.txt")).toBeNull();
    expect(screen.queryByText("Track.wvx")).toBeNull();
  });

  it("M3. caps the mirror list at 100 tracks and keeps the overlay contract working", async () => {
    mocks.dbFilesToArray.mockResolvedValue(
      Array.from({ length: 110 }, (_, i) =>
        mirrorRow({
          id: `ra-${String(i)}`,
          name: `Track ${String(i)}.mp3`,
          modifiedTime: new Date(
            Date.UTC(2026, 0, 1, 0, 0, 109 - i),
          ).toISOString(),
        }),
      ),
    );
    render(<HomeTab {...baseProps()} />);

    await screen.findByText("Track 4.mp3");
    fireEvent.click(screen.getByTestId("premium-card-overlay"));

    const firstCall = mocks.FullRecentViewSpy.mock.calls[0];
    if (firstCall === undefined)
      throw new Error("expected FullRecentView call");
    const props = firstCall[0];
    expect(props.recent).toHaveLength(100);
    // Newest-first: row 0 carries the largest modifiedTime of the 110 seeded.
    expect(props.recent[0]?.id).toBe("ra-0");
    expect(props.recent[99]?.id).toBe("ra-99");
  });
});

describe("HomeTab Recently Added View All (overlay reuses Recent Files mechanism)", () => {
  beforeEach(() => {
    mocks.getRecentlyPlayedWithDates.mockResolvedValue([]);
    mocks.getHeavyRotation.mockResolvedValue([]);
    mocks.getRandomDiscoveries.mockResolvedValue([]);
    mocks.getMostVisitedFolders.mockResolvedValue([]);
    mocks.dbFilesToArray.mockReset();
    mocks.captureError.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  const sixRecentlyAdded = () =>
    Array.from({ length: 6 }, (_, i) =>
      mirrorRow({ id: `ra-${String(i)}`, name: `Track ${String(i)}.mp3` }),
    );

  it("a. last visible card is an overlay (6 > 5) and click opens full view with all 6 tracks + title", async () => {
    mocks.dbFilesToArray.mockResolvedValue(sixRecentlyAdded());
    const onPlay = vi.fn();
    render(<HomeTab {...baseProps({ onPlay })} />);

    await screen.findByText("Track 4.mp3");
    // The 6th track lies beyond the visibleCount slice — must NOT render.
    expect(screen.queryByText("Track 5.mp3")).toBeNull();

    const overlayCard = screen.getByTestId("premium-card-overlay");
    expect(overlayCard.getAttribute("data-overlay")).toBe("true");
    expect(overlayCard.textContent).toContain("Track 4.mp3");
    // The overlay card must NOT trigger playback.
    expect(onPlay).not.toHaveBeenCalled();

    fireEvent.click(overlayCard);

    expect(mocks.FullRecentViewSpy).toHaveBeenCalledTimes(1);
    const firstCall = mocks.FullRecentViewSpy.mock.calls[0];
    if (firstCall === undefined)
      throw new Error("expected FullRecentView call");
    const props = firstCall[0];
    expect(props.recent.map((t: Track) => t.id)).toEqual([
      "ra-0",
      "ra-1",
      "ra-2",
      "ra-3",
      "ra-4",
      "ra-5",
    ]);
    expect(props.title).toBe("Recently Added");
    expect(typeof props.onBack).toBe("function");
    expect(props.token).toBe("tok-1");
  });

  it("carries each mirror row's parentId on Recently Added tracks (search path source)", async () => {
    mocks.dbFilesToArray.mockResolvedValue(
      Array.from({ length: 6 }, (_, i) =>
        mirrorRow({
          id: `ra-${String(i)}`,
          name: `Track ${String(i)}.mp3`,
          parentId: `folder-${String(i)}`,
        }),
      ),
    );
    render(<HomeTab {...baseProps()} />);

    await screen.findByText("Track 4.mp3");
    fireEvent.click(screen.getByTestId("premium-card-overlay"));
    const firstCall = mocks.FullRecentViewSpy.mock.calls[0];
    if (firstCall === undefined)
      throw new Error("expected FullRecentView call");
    const props = firstCall[0];
    expect(props.recent.map((t: Track) => t.parentId)).toEqual([
      "folder-0",
      "folder-1",
      "folder-2",
      "folder-3",
      "folder-4",
      "folder-5",
    ]);
  });

  it("b. no overlay when 3 <= 5; clicking the first card plays it with the recently-added context", async () => {
    mocks.dbFilesToArray.mockResolvedValue([
      mirrorRow({ id: "ra-0", name: "Track 0.mp3" }),
      mirrorRow({ id: "ra-1", name: "Track 1.mp3" }),
      mirrorRow({ id: "ra-2", name: "Track 2.mp3" }),
    ]);
    const onPlay = vi.fn();
    render(<HomeTab {...baseProps({ onPlay })} />);

    await screen.findByText("Track 0.mp3");
    // 3 <= visibleCount → every card is a normal card, no overlay anywhere.
    expect(screen.queryByTestId("premium-card-overlay")).toBeNull();
    expect(screen.getAllByTestId("premium-card").length).toBe(3);

    const firstCard = screen.getAllByTestId("premium-card")[0];
    if (firstCard === undefined) throw new Error("expected premium card");
    fireEvent.click(firstCard);

    expect(onPlay).toHaveBeenCalledTimes(1);
    const firstCall = onPlay.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected onPlay call");
    const [track, context] = firstCall as [Track, Track[]];
    expect(track.id).toBe("ra-0");
    expect(context.map((t: Track) => t.id)).toEqual(["ra-0", "ra-1", "ra-2"]);
    // Playback path must NOT open the full view.
    expect(mocks.FullRecentViewSpy).not.toHaveBeenCalled();
  });

  it("c. back from the full view returns to the grid", async () => {
    mocks.dbFilesToArray.mockResolvedValue(sixRecentlyAdded());
    render(<HomeTab {...baseProps()} />);

    await screen.findByText("Track 4.mp3");
    fireEvent.click(screen.getByTestId("premium-card-overlay"));
    expect(mocks.FullRecentViewSpy).toHaveBeenCalledTimes(1);

    act(() => {
      const firstCall = mocks.FullRecentViewSpy.mock.calls[0];
      if (firstCall === undefined)
        throw new Error("expected FullRecentView call");
      firstCall[0].onBack();
    });

    // Full view was rendered once; going back re-renders the grid, not the view.
    expect(mocks.FullRecentViewSpy).toHaveBeenCalledTimes(1);
    expect(screen.getByText("Recently Added")).toBeTruthy();
    expect(screen.getByTestId("premium-card-overlay")).toBeTruthy();
  });

  it('d. exactly 5 items (= visibleCount desktop) shows the overlay and opens full view with all 5 (contract flip: was "no overlay")', async () => {
    // Regression (a): 5 items == visibleCount means the API page was full
    // (pageSize=100 capped), so more files may exist behind it. The last card
    // must become a View All entry — previously `5 > 5` was always false, so
    // the overlay NEVER appeared with a full page on desktop.
    mocks.dbFilesToArray.mockResolvedValue(
      Array.from({ length: 5 }, (_, i) =>
        mirrorRow({ id: `ra-${String(i)}`, name: `Track ${String(i)}.mp3` }),
      ),
    );
    render(<HomeTab {...baseProps()} />);

    await screen.findByText("Track 4.mp3");
    const overlayCard = screen.getByTestId("premium-card-overlay");
    expect(overlayCard.getAttribute("data-overlay")).toBe("true");
    expect(overlayCard.textContent).toContain("Track 4.mp3");

    fireEvent.click(overlayCard);

    expect(mocks.FullRecentViewSpy).toHaveBeenCalledTimes(1);
    const firstCall = mocks.FullRecentViewSpy.mock.calls[0];
    if (firstCall === undefined)
      throw new Error("expected FullRecentView call");
    const props = firstCall[0];
    expect(props.recent.map((t: Track) => t.id)).toEqual([
      "ra-0",
      "ra-1",
      "ra-2",
      "ra-3",
      "ra-4",
    ]);
  });

  it("e. 100 items: grid renders 5 cards, index 4 is the overlay, full view receives all 100", async () => {
    // Regression (b): the mirror can hold up to 100 items (the cap); the grid
    // must still slice to visibleCount and the full view must get the whole
    // list. Distinct modifiedTimes pin the mirror order newest-first
    // (ra-0 = newest) instead of relying on the id tie-break.
    mocks.dbFilesToArray.mockResolvedValue(
      Array.from({ length: 100 }, (_, i) =>
        mirrorRow({
          id: `ra-${String(i)}`,
          name: `Track ${String(i)}.mp3`,
          modifiedTime: new Date(
            Date.UTC(2026, 0, 1, 0, 0, 99 - i),
          ).toISOString(),
        }),
      ),
    );
    render(<HomeTab {...baseProps()} />);

    await screen.findByText("Track 4.mp3");
    expect(screen.queryByText("Track 5.mp3")).toBeNull();
    expect(screen.getAllByTestId("premium-card").length).toBe(4);
    const overlayCard = screen.getByTestId("premium-card-overlay");
    expect(overlayCard.textContent).toContain("Track 4.mp3");

    fireEvent.click(overlayCard);

    expect(mocks.FullRecentViewSpy).toHaveBeenCalledTimes(1);
    const firstCall = mocks.FullRecentViewSpy.mock.calls[0];
    if (firstCall === undefined)
      throw new Error("expected FullRecentView call");
    const props = firstCall[0];
    expect(props.recent).toHaveLength(100);
    expect(props.recent[99]?.id).toBe("ra-99");
  });

  it("f. 4 items (< visibleCount): no overlay, clicking a card plays with the 4-item context (unchanged contract)", async () => {
    // Regression (c): a short list must NOT show the overlay (`4 >= 5` false),
    // and playback must keep working with the visible slice as context.
    mocks.dbFilesToArray.mockResolvedValue(
      Array.from({ length: 4 }, (_, i) =>
        mirrorRow({ id: `ra-${String(i)}`, name: `Track ${String(i)}.mp3` }),
      ),
    );
    const onPlay = vi.fn();
    render(<HomeTab {...baseProps({ onPlay })} />);

    await screen.findByText("Track 0.mp3");
    expect(screen.queryByTestId("premium-card-overlay")).toBeNull();
    expect(screen.getAllByTestId("premium-card").length).toBe(4);

    const firstCard = screen.getAllByTestId("premium-card")[0];
    if (firstCard === undefined) throw new Error("expected premium card");
    fireEvent.click(firstCard);

    expect(onPlay).toHaveBeenCalledTimes(1);
    const firstCall = onPlay.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected onPlay call");
    const [track, context] = firstCall as [Track, Track[]];
    expect(track.id).toBe("ra-0");
    expect(context.map((t: Track) => t.id)).toEqual([
      "ra-0",
      "ra-1",
      "ra-2",
      "ra-3",
    ]);
    expect(mocks.FullRecentViewSpy).not.toHaveBeenCalled();
  });

  it("g. guard: removed header View All button must not come back (3 <= visibleCount); section still renders cards", async () => {
    mocks.dbFilesToArray.mockResolvedValue([
      mirrorRow({ id: "ra-0", name: "Track 0.mp3" }),
      mirrorRow({ id: "ra-1", name: "Track 1.mp3" }),
      mirrorRow({ id: "ra-2", name: "Track 2.mp3" }),
    ]);
    render(<HomeTab {...baseProps()} />);
    await screen.findByText("Track 0.mp3");

    // The removed header entry point must stay gone while the section renders.
    expect(screen.queryByTestId("view-all-recently-added")).toBeNull();
    // Short list still renders all cards; 3 <= visibleCount → no overlay.
    expect(screen.getAllByTestId("premium-card").length).toBe(3);
    expect(screen.queryByTestId("premium-card-overlay")).toBeNull();
  });
});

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

  it("a. shows 5 section skeletons + greeting skeleton while every fetch is pending (null state)", () => {
    mockAllPending({
      recent: deferred<RecentPlayedEntry[]>(),
      heavy: deferred<Track[]>(),
      discover: deferred<Track[]>(),
      folders: deferred<FolderVisitEntry[]>(),
      added: deferred<DriveFile[]>(),
    });
    render(<HomeTab {...baseProps()} />);

    expect(screen.getAllByTestId("home-skeleton-section")).toHaveLength(5);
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
    expect(screen.getAllByTestId("home-skeleton-section")).toHaveLength(5);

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

    expect(screen.queryByTestId("home-skeleton-section")).toBeNull();
    expect(screen.queryByTestId("home-greeting-skeleton")).toBeNull();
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
    expect(screen.getAllByTestId("home-skeleton-section")).toHaveLength(4);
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
    expect(screen.getAllByTestId("home-skeleton-section")).toHaveLength(5);

    await act(async () => {
      d.recent.resolve([]);
      d.heavy.resolve([]);
      d.discover.resolve([]);
      d.folders.resolve([]);
      d.added.resolve([]);
      await Promise.resolve();
    });

    expect(screen.queryByTestId("home-skeleton-section")).toBeNull();
    expect(screen.queryByTestId("home-greeting-skeleton")).toBeNull();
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

    expect(screen.getByTestId("home-greeting-skeleton")).toBeTruthy();
    expect(screen.queryByText(/^Good (morning|afternoon|evening)/)).toBeNull();

    await act(async () => {
      d.recent.resolve([{ track: track({ id: "r1" }), createdAt: 1 }]);
      d.heavy.resolve([]);
      d.discover.resolve([]);
      d.folders.resolve([]);
      d.added.resolve([]);
      await Promise.resolve();
    });

    expect(screen.queryByTestId("home-greeting-skeleton")).toBeNull();
    expect(screen.getByText(/^Good (morning|afternoon|evening)/)).toBeTruthy();
  });
});

describe("HomeTab loadData stale-write race", () => {
  beforeEach(() => {
    mocks.getRecentlyPlayedWithDates.mockReset();
    mocks.getHeavyRotation.mockReset();
    mocks.getRandomDiscoveries.mockReset();
    mocks.getMostVisitedFolders.mockReset();
    mocks.dbFilesToArray.mockReset();
    mocks.captureError.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  function deferred<T>() {
    let resolve!: (v: T) => void;
    const promise = new Promise<T>((res) => {
      resolve = res;
    });
    return { promise, resolve };
  }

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

  it("a. stale loadData never overwrites a newer loadData (newest flow wins)", async () => {
    // loadData awaits its reads SEQUENTIALLY, so an older flow can only still
    // be mid-flight on its last read when a newer flow runs to completion.
    const stale = {
      recent: deferred<RecentPlayedEntry[]>(),
      heavy: deferred<Track[]>(),
      discover: deferred<Track[]>(),
      folders: deferred<FolderVisitEntry[]>(),
    };
    const fresh = {
      recent: deferred<RecentPlayedEntry[]>(),
      heavy: deferred<Track[]>(),
      discover: deferred<Track[]>(),
      folders: deferred<FolderVisitEntry[]>(),
    };
    mocks.getRecentlyPlayedWithDates
      .mockReturnValueOnce(stale.recent.promise)
      .mockReturnValueOnce(fresh.recent.promise);
    mocks.getHeavyRotation
      .mockReturnValueOnce(stale.heavy.promise)
      .mockReturnValueOnce(fresh.heavy.promise);
    mocks.getRandomDiscoveries
      .mockReturnValueOnce(stale.discover.promise)
      .mockReturnValueOnce(fresh.discover.promise);
    mocks.getMostVisitedFolders
      .mockReturnValueOnce(stale.folders.promise)
      .mockReturnValueOnce(fresh.folders.promise);
    mocks.dbFilesToArray.mockResolvedValue([]);

    render(<HomeTab {...baseProps()} />);

    // Advance flow 1 (mount) one read at a time until its LAST read is pending.
    await act(async () => {
      stale.recent.resolve([
        { track: track({ id: "old-r", title: "Old Recent" }), createdAt: 1 },
      ]);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(mocks.getHeavyRotation).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      stale.heavy.resolve([track({ id: "old-h", title: "Old Heavy" })]);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(mocks.getRandomDiscoveries).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      stale.discover.resolve([track({ id: "old-d", title: "Old Discover" })]);
      await Promise.resolve();
    });
    await waitFor(() => {
      expect(mocks.getMostVisitedFolders).toHaveBeenCalledTimes(1);
    });

    // Flow 2 starts (recent-updated) while flow 1's last read is still pending.
    act(() => {
      window.dispatchEvent(new Event("recent-updated"));
    });
    await waitFor(() => {
      expect(mocks.getRecentlyPlayedWithDates).toHaveBeenCalledTimes(2);
    });

    // The NEWER flow completes first: every section shows the fresh data.
    await act(async () => {
      fresh.recent.resolve([
        { track: track({ id: "new-r", title: "New Recent" }), createdAt: 2 },
      ]);
      fresh.heavy.resolve([track({ id: "new-h", title: "New Heavy" })]);
      fresh.discover.resolve([track({ id: "new-d", title: "New Discover" })]);
      fresh.folders.resolve([folder({ id: "new-v", name: "New Folder" })]);
      await Promise.resolve();
    });
    expect(await screen.findByText("New Recent")).toBeTruthy();
    expect(screen.getByText("New Heavy")).toBeTruthy();
    expect(screen.getByText("New Discover")).toBeTruthy();
    expect(screen.getByText("New Folder")).toBeTruthy();

    // Flow 1's LAST read resolves late with stale data. Without a generation
    // guard in loadData this write lands after the fresh data (RED — stale
    // overwrites newest).
    await act(async () => {
      stale.folders.resolve([folder({ id: "old-v", name: "Old Folder" })]);
      await Promise.resolve();
    });

    expect(screen.queryByText("Old Folder")).toBeNull();
    expect(screen.getByText("New Folder")).toBeTruthy();
    expect(screen.getByText("New Recent")).toBeTruthy();
  });

  it("b. stale loadData stops at its FIRST read when a newer flow starts (no partial overwrite)", async () => {
    const staleRecent = deferred<RecentPlayedEntry[]>();
    const freshRecent = deferred<RecentPlayedEntry[]>();
    mocks.getRecentlyPlayedWithDates
      .mockReturnValueOnce(staleRecent.promise)
      .mockReturnValueOnce(freshRecent.promise);
    mocks.getHeavyRotation.mockResolvedValue([
      track({ id: "h", title: "Heavy" }),
    ]);
    mocks.getRandomDiscoveries.mockResolvedValue([
      track({ id: "d", title: "Discover" }),
    ]);
    mocks.getMostVisitedFolders.mockResolvedValue([
      folder({ id: "v", name: "Folder" }),
    ]);
    mocks.dbFilesToArray.mockResolvedValue([]);

    render(<HomeTab {...baseProps()} />);
    await waitFor(() => {
      expect(mocks.getRecentlyPlayedWithDates).toHaveBeenCalledTimes(1);
    });

    // Newer flow starts while the older flow is stuck on its first read.
    act(() => {
      window.dispatchEvent(new Event("recent-updated"));
    });
    await waitFor(() => {
      expect(mocks.getRecentlyPlayedWithDates).toHaveBeenCalledTimes(2);
    });

    // Newest flow resolves first → fresh data rendered.
    await act(async () => {
      freshRecent.resolve([
        { track: track({ id: "new-r", title: "New Recent" }), createdAt: 2 },
      ]);
      await Promise.resolve();
    });
    expect(await screen.findByText("New Recent")).toBeTruthy();

    // Older flow's read resolves LAST. Without a guard it overwrites recent
    // with stale data (RED).
    await act(async () => {
      staleRecent.resolve([
        { track: track({ id: "old-r", title: "Old Recent" }), createdAt: 1 },
      ]);
      await Promise.resolve();
    });

    expect(screen.queryByText("Old Recent")).toBeNull();
    expect(screen.getByText("New Recent")).toBeTruthy();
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

    expect(screen.getByTestId("home-greeting-skeleton")).not.toBeNull();
    expect(screen.getAllByTestId("home-skeleton-section")).toHaveLength(5);
    expect(screen.queryByText("Recent Track")).toBeNull();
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

describe("HomeTab Ctrl+F guard (browser find dialog must not open on Home)", () => {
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

  // A spy registered AFTER HomeTab's own listener: window listeners run in
  // registration order, so the spy observes the final defaultPrevented state
  // — the exact thing the WebView's default find dialog checks before opening.
  function collectDefaultPrevented(): {
    values: boolean[];
    remove: () => void;
  } {
    const values: boolean[] = [];
    const spy = (e: Event) => {
      values.push((e as KeyboardEvent).defaultPrevented);
    };
    window.addEventListener("keydown", spy);
    return {
      values,
      remove: () => {
        window.removeEventListener("keydown", spy);
      },
    };
  }

  it("active: every Ctrl+F variant is prevented (find dialog must not open)", async () => {
    render(<HomeTab {...baseProps({ isActive: true })} />);
    await screen.findByText("Recent Track");
    const { values, remove } = collectDefaultPrevented();
    try {
      fireEvent.keyDown(window, { key: "f", ctrlKey: true });
      // Uppercase F + Shift hits the same guard branch (key.toLowerCase()).
      fireEvent.keyDown(window, { key: "F", ctrlKey: true, shiftKey: true });
      // Meta variant (macOS) is covered by the same (ctrlKey || metaKey) check.
      fireEvent.keyDown(window, { key: "f", metaKey: true });
      expect(values).toEqual([true, true, true]);
    } finally {
      remove();
    }
  });

  it("inactive: Ctrl+F is NOT prevented (other tabs keep their shortcut)", async () => {
    render(<HomeTab {...baseProps({ isActive: false })} />);
    await screen.findByText("Recent Track");
    const { values, remove } = collectDefaultPrevented();
    try {
      fireEvent.keyDown(window, { key: "f", ctrlKey: true });
      // The spy fires, but HomeTab's guard is not registered -> the event
      // survives unprevented (the WebView find dialog would open).
      expect(values).toEqual([false]);
    } finally {
      remove();
    }
  });

  it("unmount: listener is removed, Ctrl+F no longer prevented", async () => {
    const { unmount } = render(<HomeTab {...baseProps({ isActive: true })} />);
    await screen.findByText("Recent Track");
    unmount();
    const { values, remove } = collectDefaultPrevented();
    try {
      fireEvent.keyDown(window, { key: "f", ctrlKey: true });
      expect(values).toEqual([false]);
    } finally {
      remove();
    }
  });

  it("isActive true -> false via rerender removes the listener", async () => {
    const { rerender } = render(<HomeTab {...baseProps({ isActive: true })} />);
    await screen.findByText("Recent Track");
    const { values, remove } = collectDefaultPrevented();
    try {
      fireEvent.keyDown(window, { key: "f", ctrlKey: true });
      expect(values).toEqual([true]);

      rerender(<HomeTab {...baseProps({ isActive: false })} />);
      fireEvent.keyDown(window, { key: "f", ctrlKey: true });
      // The spy still fires, but HomeTab's guard is gone -> not prevented.
      expect(values).toEqual([true, false]);
    } finally {
      remove();
    }
  });

  it("other keys are not intercepted", async () => {
    render(<HomeTab {...baseProps({ isActive: true })} />);
    await screen.findByText("Recent Track");
    const { values, remove } = collectDefaultPrevented();
    try {
      fireEvent.keyDown(window, { key: "n" });
      fireEvent.keyDown(window, { key: "Escape" });
      expect(values).toEqual([false, false]);
    } finally {
      remove();
    }
  });
});

describe("HomeTab first-load failure + blocked storage (P2-11-5 / P2-11-6)", () => {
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

  it("a failed first recently-added load clears the skeleton instead of hanging forever", async () => {
    mocks.getRecentlyPlayedWithDates.mockResolvedValue([]);
    mocks.getHeavyRotation.mockResolvedValue([]);
    mocks.getRandomDiscoveries.mockResolvedValue([]);
    mocks.getMostVisitedFolders.mockResolvedValue([]);
    mocks.dbFilesToArray.mockRejectedValue(new Error("network down"));

    render(<HomeTab {...baseProps()} />);

    await waitFor(() => {
      expect(mocks.captureError).toHaveBeenCalledTimes(1);
    });
    const errArg = mocks.captureError.mock.calls[0]?.[0] as {
      message: string;
    };
    expect(errArg.message).toContain("failed-to-load-recently-added");

    // null is the only skeleton trigger: after the failed first load there
    // must be no section left in its skeleton state.
    await waitFor(() => {
      expect(screen.queryAllByTestId("home-skeleton-section")).toHaveLength(0);
    });
  });

  it("renders the greeting when sessionStorage access throws (blocked storage)", async () => {
    const getItemSpy = vi
      .spyOn(Storage.prototype, "getItem")
      .mockImplementation(() => {
        throw new DOMException("blocked", "SecurityError");
      });
    const setItemSpy = vi
      .spyOn(Storage.prototype, "setItem")
      .mockImplementation(() => {
        throw new DOMException("blocked", "SecurityError");
      });
    try {
      mocks.getRecentlyPlayedWithDates.mockResolvedValue([]);
      mocks.getHeavyRotation.mockResolvedValue([]);
      mocks.getRandomDiscoveries.mockResolvedValue([]);
      mocks.getMostVisitedFolders.mockResolvedValue([]);
      mocks.dbFilesToArray.mockResolvedValue([]);

      render(<HomeTab {...baseProps()} />);

      // The lazy initializer must survive the blocked read; a stable default
      // visit count keeps the greeting cycle working.
      expect(
        await screen.findByText(/Good (morning|afternoon|evening)/),
      ).toBeTruthy();
    } finally {
      getItemSpy.mockRestore();
      setItemSpy.mockRestore();
    }
  });
});

describe("HomeTab home-section playback isolation (viewDate strip)", () => {
  beforeEach(() => {
    mocks.getRecentlyPlayedWithDates.mockResolvedValue([
      {
        track: {
          id: "r-1",
          title: "Recent Track",
          artist: "Artist",
          streamUrl: "",
        },
        createdAt: 111,
      },
      {
        track: {
          id: "r-2",
          title: "Recent Track 2",
          artist: "Artist",
          streamUrl: "",
        },
        createdAt: 222,
      },
    ]);
    mocks.getHeavyRotation.mockResolvedValue([]);
    mocks.getRandomDiscoveries.mockResolvedValue([]);
    mocks.getMostVisitedFolders.mockResolvedValue([]);
    mocks.dbFilesToArray.mockResolvedValue([
      mirrorRow({ id: "ra-0", name: "Track 0.mp3" }),
      mirrorRow({ id: "ra-1", name: "Track 1.mp3" }),
    ]);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("strips viewDate from the played track and every context item in the quick-access (Recent Files) grid", async () => {
    const onPlay = vi.fn();
    render(<HomeTab {...baseProps({ onPlay })} />);
    await screen.findByText("Recent Track");

    const firstCard = screen.getAllByTestId("premium-card")[0];
    if (firstCard === undefined) throw new Error("expected premium card");
    fireEvent.click(firstCard);

    expect(onPlay).toHaveBeenCalledTimes(1);
    const firstCall = onPlay.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected onPlay call");
    const [played, context] = firstCall as [Track, Track[]];
    // The view-only timestamp must never cross the playback boundary.
    expect("viewDate" in played).toBe(false);
    expect(context.every((item) => !("viewDate" in item))).toBe(true);
    // Legit Track props survive.
    expect(played.id).toBe("r-1");
    expect(played.title).toBe("Recent Track");
    expect(played.artist).toBe("Artist");
    expect(played.streamUrl).toBe("");
    // Queue covers the visible slice in display order.
    expect(context.map((item) => item.id)).toEqual(["r-1", "r-2"]);
    // The source RecentItem rows (display/prefetch layer) keep their
    // viewDate — the strip is a playback boundary, not a data wipe.
    expect(mocks.prefetchVisibleTracks).toHaveBeenCalledWith(
      expect.arrayContaining([
        expect.objectContaining({ id: "r-1", viewDate: 111 }),
        expect.objectContaining({ id: "r-2", viewDate: 222 }),
      ]),
    );
  });

  it("strips viewDate from the played track and every context item in the Recently Added grid", async () => {
    const onPlay = vi.fn();
    render(<HomeTab {...baseProps({ onPlay })} />);
    await screen.findByText("Track 0.mp3");

    const cards = screen.getAllByTestId("premium-card");
    const firstCard = cards[cards.length - 2];
    if (firstCard === undefined) throw new Error("expected premium card");
    fireEvent.click(firstCard);

    expect(onPlay).toHaveBeenCalledTimes(1);
    const firstCall = onPlay.mock.calls[0];
    if (firstCall === undefined) throw new Error("expected onPlay call");
    const [played, context] = firstCall as [Track, Track[]];
    expect("viewDate" in played).toBe(false);
    expect(context.every((item) => !("viewDate" in item))).toBe(true);
    expect(played.id).toBe("ra-0");
    expect(context.map((item) => item.id)).toEqual(["ra-0", "ra-1"]);
  });
});

describe("HomeTab pinned folder badge (Jump Back In)", () => {
  beforeEach(() => {
    mocks.getRecentlyPlayedWithDates.mockResolvedValue([]);
    mocks.getHeavyRotation.mockResolvedValue([]);
    mocks.getRandomDiscoveries.mockResolvedValue([]);
    mocks.getMostVisitedFolders.mockResolvedValue([
      { id: "folder-1", name: "Pinned Folder", count: 3, lastVisited: 100 },
      { id: "folder-2", name: "Plain Folder", count: 1, lastVisited: 50 },
    ]);
    mocks.dbFilesToArray.mockResolvedValue([]);
    mocks.captureError.mockReset();
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it("shows the Pin badge only on the pinned RecentFolderCard", async () => {
    mocks.pinnedIds = new Set(["folder-1"]);
    render(<HomeTab {...baseProps()} />);

    expect(await screen.findByText("Pinned Folder")).toBeTruthy();
    const pinnedCard = screen
      .getByText("Pinned Folder")
      .closest<HTMLElement>('[role="button"]');
    const plainCard = screen
      .getByText("Plain Folder")
      .closest<HTMLElement>('[role="button"]');
    if (pinnedCard === null || plainCard === null) {
      throw new Error("expected folder cards");
    }
    expect(within(pinnedCard).getByTestId("pin-badge")).toBeTruthy();
    expect(within(plainCard).queryByTestId("pin-badge")).toBeNull();
  });
});
