// @vitest-environment jsdom
import { baseProps, mirrorRow, DRIVE_FILES_CHANGED, __hoisted } from "./testUtils";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeTab } from "./HomeTab";
import type { DriveFile } from "../../db/db";
import { SYNC_EVENT_NAMES } from "../../utils/proSyncManager";
const { mocks } = __hoisted();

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
