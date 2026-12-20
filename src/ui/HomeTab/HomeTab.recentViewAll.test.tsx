// @vitest-environment jsdom
import { baseProps, mirrorRow, __hoisted } from "./testUtils";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeTab } from "./HomeTab";
import type { Track } from "../../types";
const { mocks } = __hoisted();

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
