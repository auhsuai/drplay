// @vitest-environment jsdom
import { baseProps, mirrorRow, __hoisted } from "./testUtils";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { HomeTab } from "./HomeTab";
import type { Track } from "../../types";
const { mocks } = __hoisted();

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
    // Prefetch is triggered from a post-commit effect, so it can land after
    // the card click has already synchronously flushed the playback assertions.
    await waitFor(() => {
      expect(mocks.prefetchVisibleTracks).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ id: "r-1", viewDate: 111 }),
          expect.objectContaining({ id: "r-2", viewDate: 222 }),
        ]),
      );
    });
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
