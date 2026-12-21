// @vitest-environment jsdom
import { mockedFetch, makeItem, baseProps } from "./songCardTestUtils";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, act } from "@testing-library/react";
import { SongCard } from "./SongCard";
import { LIST_DATE_TRACK, LIST_SIZE_TRACK } from "./listColumnLayout";
import type { DriveItem } from "../../../types";

// The subtitle is the card's ONLY artist surface before playback: the artist
// used to reach the queue entry on click (onPlay) but never the row, so a file
// whose metadata knew both artist and duration still showed the duration alone.
// New rule — one line built from the halves that are actually known:
//   artist • duration | artist | duration | (nothing at all)
// A 0/estimated duration is UNKNOWN (never "–" / "00:00:00"), and a
// whitespace-only artist is treated as absent.
describe("SongCard subtitle (artist + duration)", () => {
  const SUBTITLE_TESTID = "song-card-subtitle";

  beforeEach(() => {
    mockedFetch.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  // No `v` → a REAL parse (see useSongCardMetadata: only v>=9 marks a
  // placeholder), so `loaded` is true unless a test passes v: 9.
  function metadata(over: Record<string, unknown>): never {
    return {
      title: "Fetched Title",
      artist: null,
      duration: 0,
      durationEstimated: false,
      size: 1000,
      pictureData: null,
      pictureFormat: undefined,
      ...over,
    } as never;
  }

  function renderFile(meta: Record<string, unknown>, trackArtist = "") {
    mockedFetch.mockResolvedValue(metadata(meta));
    const track = makeItem().trackInfo as NonNullable<DriveItem["trackInfo"]>;
    return render(
      <SongCard
        {...baseProps}
        item={makeItem({ trackInfo: { ...track, artist: trackArtist } })}
      />,
    );
  }

  // The card debounces metadata by 150ms. For a NEGATIVE assertion the load
  // has to be proven complete first, otherwise "no subtitle" would pass just
  // because nothing has rendered yet.
  async function waitForMetadataLoad() {
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await Promise.resolve();
    });
  }

  it("renders artist • duration when metadata knows both", async () => {
    renderFile({ artist: "Artist A", duration: 125 });
    const subtitle = await screen.findByTestId(SUBTITLE_TESTID);
    expect(subtitle.textContent).toBe("Artist A • 2:05");
    // Typography of the old duration-only line is preserved.
    const text = subtitle.querySelector("span");
    for (const cls of ["text-[11px]", "font-medium", "tracking-wide"]) {
      expect(text?.className).toContain(cls);
    }
  });

  it("renders the artist alone when the duration is unknown (estimated)", async () => {
    renderFile({ artist: "Artist A", duration: 0, durationEstimated: true });
    const subtitle = await screen.findByTestId(SUBTITLE_TESTID);
    expect(subtitle.textContent).toBe("Artist A");
    expect(screen.queryByText("–")).toBeNull();
    expect(screen.queryByText("00:00:00")).toBeNull();
  });

  it("renders the duration alone when there is no artist", async () => {
    renderFile({ artist: null, duration: 125 }, "");
    const subtitle = await screen.findByTestId(SUBTITLE_TESTID);
    expect(subtitle.textContent).toBe("2:05");
  });

  it("renders no subtitle line at all when neither half is known", async () => {
    renderFile({ artist: null, duration: 0 });
    await waitForMetadataLoad();
    expect(screen.queryByTestId(SUBTITLE_TESTID)).toBeNull();
    expect(screen.queryByText("–")).toBeNull();
    expect(screen.queryByText("00:00:00")).toBeNull();
  });

  it("never shows placeholder metadata (v:9) as a subtitle", async () => {
    renderFile({ artist: "Unknown Artist", duration: 125, v: 9 });
    await waitForMetadataLoad();
    expect(screen.queryByTestId(SUBTITLE_TESTID)).toBeNull();
    expect(screen.queryByText("Unknown Artist")).toBeNull();
    expect(screen.queryByText("2:05")).toBeNull();
  });

  it("falls back to trackInfo.artist when the metadata artist is whitespace", async () => {
    renderFile({ artist: "   ", duration: 125 }, "Fallback");
    const subtitle = await screen.findByTestId(SUBTITLE_TESTID);
    expect(subtitle.textContent).toBe("Fallback • 2:05");
  });

  it("treats a whitespace-only artist with no fallback as no artist", async () => {
    renderFile({ artist: "   ", duration: 125 }, "");
    const subtitle = await screen.findByTestId(SUBTITLE_TESTID);
    expect(subtitle.textContent).toBe("2:05");
  });

  it("falls back to trackInfo.artist when the metadata artist is null", async () => {
    renderFile({ artist: null, duration: 125 }, "Fallback");
    const subtitle = await screen.findByTestId(SUBTITLE_TESTID);
    expect(subtitle.textContent).toBe("Fallback • 2:05");
  });

  it("folder rows keep the folders subtitle and never get a file subtitle", () => {
    render(
      <SongCard
        {...baseProps}
        item={makeItem({
          title: "My Folder",
          isFolder: true,
          trackInfo: undefined,
        })}
      />,
    );
    expect(screen.getByText("drive.folders")).not.toBeNull();
    expect(screen.queryByTestId(SUBTITLE_TESTID)).toBeNull();
    expect(mockedFetch).not.toHaveBeenCalled();
  });
});


// Date column: every row (folders included) renders its real modifiedTime in
// a dedicated column; missing/malformed timestamps render "—", never a
// fabricated date (same policy as TrashItemRow.formatDeletedDate).
describe("SongCard date column", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      size: 0,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  it("renders the real modifiedTime via the same zero-padded locale expression", () => {
    const raw = "2026-03-01T12:34:56.000Z";
    const expected = new Date(raw).toLocaleDateString(undefined, {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
    const { container } = render(
      <SongCard {...baseProps} item={makeItem({ modifiedTime: raw })} />,
    );
    expect(screen.getByText(expected)).not.toBeNull();
    // The date lives in the shared Date track (LIST_DATE_TRACK), so header and
    // row stay in lockstep — assert the token's own class string, not a raw
    // arbitrary-value selector.
    const dateCells = Array.from(container.querySelectorAll("span")).filter(
      (el) => el.className.includes(LIST_DATE_TRACK.split(" ")[1] ?? ""),
    );
    expect(dateCells).toHaveLength(1);
    expect(dateCells[0]?.textContent).toBe(expected);
  });

  it("zero-pads single-digit day and month (01/03, not 1/3)", () => {
    const raw = "2026-03-01T12:00:00.000Z";
    render(<SongCard {...baseProps} item={makeItem({ modifiedTime: raw })} />);

    const date = new Date(raw);
    const padded = date.toLocaleDateString(undefined, {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
    const unpadded = date.toLocaleDateString();
    expect(padded).not.toBe(unpadded);
    expect(screen.getByText(padded)).not.toBeNull();
    expect(screen.queryByText(unpadded)).toBeNull();
  });

  it("folders show their real modifiedTime too", () => {
    const raw = "2026-02-15T08:00:00.000Z";
    const expected = new Date(raw).toLocaleDateString(undefined, {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
    render(
      <SongCard
        {...baseProps}
        item={makeItem({
          isFolder: true,
          trackInfo: undefined,
          modifiedTime: raw,
        })}
      />,
    );
    expect(screen.getByText(expected)).not.toBeNull();
  });

  it('missing modifiedTime renders "—" (never fabricates a date)', () => {
    render(<SongCard {...baseProps} item={makeItem({})} />);
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(1);
  });

  it('malformed modifiedTime renders "—"', () => {
    render(
      <SongCard
        {...baseProps}
        item={makeItem({ modifiedTime: "not-a-date" })}
      />,
    );
    expect(screen.getAllByText("—").length).toBeGreaterThanOrEqual(1);
  });

  it("renders a Telegram track's modifiedTime in the Date column", () => {
    const raw = "2025-04-05T10:20:30.000Z";
    const expected = new Date(raw).toLocaleDateString(undefined, {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    });
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "-1001:42",
          title: "TG Song",
          modifiedTime: raw,
          sourceKind: "telegram",
          trackInfo: {
            id: "-1001:42",
            title: "TG Song",
            artist: "Artist",
            streamUrl: "",
            source: "telegram",
            originalName: "tg.mp3",
            modifiedTime: raw,
          },
        })}
      />,
    );
    const dateCells = Array.from(container.querySelectorAll("span")).filter(
      (el) => el.className.includes(LIST_DATE_TRACK.split(" ")[1] ?? ""),
    );
    expect(dateCells).toHaveLength(1);
    expect(dateCells[0]?.textContent).toBe(expected);
  });

  it('renders "—" for a Telegram track without modifiedTime', () => {
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          id: "-1001:43",
          title: "TG Undated",
          sourceKind: "telegram",
          trackInfo: {
            id: "-1001:43",
            title: "TG Undated",
            artist: "Artist",
            streamUrl: "",
            source: "telegram",
            originalName: "tg2.mp3",
          },
        })}
      />,
    );
    const dateCells = Array.from(container.querySelectorAll("span")).filter(
      (el) => el.className.includes(LIST_DATE_TRACK.split(" ")[1] ?? ""),
    );
    expect(dateCells).toHaveLength(1);
    expect(dateCells[0]?.textContent).toBe("—");
  });

  it("memo: rerender with same id + changed modifiedTime updates the rendered date", () => {
    const old = "2026-01-01T00:00:00.000Z";
    const changed = "2026-06-15T00:00:00.000Z";
    const dateOpts = {
      day: "2-digit",
      month: "2-digit",
      year: "numeric",
    } as const;
    const { rerender } = render(
      <SongCard {...baseProps} item={makeItem({ modifiedTime: old })} />,
    );
    expect(
      screen.getByText(new Date(old).toLocaleDateString(undefined, dateOpts)),
    ).toBeTruthy();
    rerender(
      <SongCard {...baseProps} item={makeItem({ modifiedTime: changed })} />,
    );
    expect(
      screen.getByText(
        new Date(changed).toLocaleDateString(undefined, dateOpts),
      ),
    ).toBeTruthy();
    expect(
      screen.queryByText(new Date(old).toLocaleDateString(undefined, dateOpts)),
    ).toBeNull();
  });
});


// Size column: driven by the listing's item.size (number), independent of the
// async metadata load — the subtitle no longer shows a size at all (the user
// moved size out of the subtitle into its own column).
describe("SongCard size column", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      size: 0,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
  });

  afterEach(() => {
    cleanup();
  });

  it("renders formatBytes(item.size) for a numeric size", () => {
    render(
      <SongCard {...baseProps} item={makeItem({ size: 5 * 1024 * 1024 })} />,
    );
    expect(screen.getByText("5 MB")).not.toBeNull();
  });

  it("renders formatBytes for 0-byte files (0 B, not an em dash)", () => {
    render(<SongCard {...baseProps} item={makeItem({ size: 0 })} />);
    expect(screen.getByText("0 B")).not.toBeNull();
  });

  it('folders and missing size render "—" in the shared Size track', () => {
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          isFolder: true,
          trackInfo: undefined,
          size: undefined,
        })}
      />,
    );
    // Size cell identified via the shared LIST_SIZE_TRACK width token so a
    // future track change does not silently break this assertion.
    const sizeWidth = LIST_SIZE_TRACK.split(" ")[0] ?? "";
    const sizeCells = Array.from(container.querySelectorAll("span")).filter(
      (el) =>
        el.className.includes(sizeWidth) && el.className.includes("text-right"),
    );
    expect(sizeCells).toHaveLength(1);
    expect(sizeCells[0]?.textContent).toBe("—");
  });

  it("a file with missing size renders — as well (no fabricated 0 B)", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem({ size: undefined })} />,
    );
    const sizeWidth = LIST_SIZE_TRACK.split(" ")[0] ?? "";
    const sizeCells = Array.from(container.querySelectorAll("span")).filter(
      (el) =>
        el.className.includes(sizeWidth) && el.className.includes("text-right"),
    );
    expect(sizeCells).toHaveLength(1);
    expect(sizeCells[0]?.textContent).toBe("—");
  });

  it("subtitle no longer contains a size (duration only when metadata loads)", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 123,
      durationEstimated: false,
      size: 4096,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
    render(<SongCard {...baseProps} item={makeItem({ size: 4096 })} />);
    expect(await screen.findByText("2:03")).not.toBeNull();
    // The duration-only subtitle must not grow a size segment next to it.
    // ("4 KB" appears exactly once — in the dedicated Size column.)
    expect(screen.getAllByText("4 KB")).toHaveLength(1);
  });
});
