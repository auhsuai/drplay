// @vitest-environment jsdom
import { mockedFetch, makeItem, baseProps } from "./songCardTestUtils";
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, act } from "@testing-library/react";
import { SongCard } from "./SongCard";
import { LIST_DATE_WIDTH, LIST_SIZE_TRACK } from "./listColumnLayout";
import type { DriveItem } from "../../../types";

describe("SongCard now-playing visual distinction (hover-like gray, no lift)", () => {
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

  const cardDiv = (container: HTMLElement): HTMLDivElement | null =>
    container.querySelector<HTMLDivElement>(".p-3");

  it("playing card uses the hover-like gray bg (same as idle hover), not the accent tint (light/dark)", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} isCurrent />,
    );
    const card = cardDiv(container);
    expect(card).not.toBeNull();
    expect(card?.className).toContain("bg-gray-100 dark:bg-[#2a2b2f]");
    expect(card?.className).not.toContain("bg-brand-primary/10");
    expect(card?.className).not.toContain("bg-[#F8F9FA]");
    expect(card?.className).toContain("shadow-sm");
  });

  it("playing card is NOT lifted in its static state (no standalone -translate-y-1; only the shared hover lift on the inner card survives while the root hitbox stays put)", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} isCurrent />,
    );
    const card = cardDiv(container);
    expect(card?.className).not.toMatch(/(^|\s)-translate-y-1(\s|$)/);
    expect(card?.className).toContain("group-hover:-translate-y-1");
    const root = container.querySelector<HTMLDivElement>('div[role="button"]');
    expect(root?.className).not.toContain("hover:-translate-y-1");
  });

  it("playing card keeps the blue title and blue icon accents (hover-like)", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} isCurrent />,
    );
    expect(container.querySelector("h3")?.className).toContain(
      "text-brand-text!",
    );
    const iconBox = container.querySelector(".lucide-music")?.parentElement;
    expect(iconBox?.className).toContain("bg-brand-primary/10!");
    expect(iconBox?.className).toContain("text-brand-text!");
  });

  it("idle card keeps the original bg/hover unchanged", () => {
    const { container } = render(<SongCard {...baseProps} item={makeItem()} />);
    const card = cardDiv(container);
    expect(card?.className).toContain("bg-[#F8F9FA] dark:bg-[#202124]");
    expect(card?.className).toContain(
      "hover:bg-gray-100 dark:hover:bg-[#2a2b2f]",
    );
    expect(card?.className).not.toContain("bg-brand-primary/10");
  });

  it("selected branch keeps priority and its own classes when selection mode is on", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem()} isSelected isSelectionMode />,
    );
    const card = cardDiv(container);
    expect(card?.className).toContain(
      "bg-brand-primary/10 dark:bg-brand-primary/20 hover:bg-brand-primary/20 dark:hover:bg-brand-primary/30",
    );
    expect(card?.className).not.toContain("hover:bg-white");
  });
});

describe("SongCard size display uses shared formatBytes semantics (subtitle → dedicated column)", () => {
  beforeEach(() => {
    mockedFetch.mockReset();
  });

  afterEach(() => {
    cleanup();
  });

  // The size display moved from the subtitle (meta.size, gated on the async
  // metadata load) to the dedicated Size column (item.size, always visible).
  // The shared formatBytes semantics must survive the move.
  const renderWithSize = (size: number, duration = 123) => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration,
      size,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
    return render(<SongCard {...baseProps} item={makeItem({ size })} />);
  };

  it('size 0 → shows "0 B" in the column (old formatSize returned "0 MB")', async () => {
    renderWithSize(0, 0);
    expect(await screen.findByText("0 B")).not.toBeNull();
    // No artist + unknown (0) duration → the row has NO subtitle line at all
    // now that the old "–" placeholder is gone. Waiting on the debounced fetch
    // first proves this assertion runs after the metadata load.
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByTestId("song-card-subtitle")).toBeNull();
    expect(screen.queryByText("00:00:00")).toBeNull();
  });

  it("real metadata duration renders formatted (no regression)", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 123,
      durationEstimated: false,
      size: 500 * 1024,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
    render(<SongCard {...baseProps} item={makeItem({ size: 500 * 1024 })} />);
    expect(await screen.findByText("2:03")).not.toBeNull();
    expect(screen.queryByText("–")).toBeNull();
  });

  it("estimated duration does not render a fake subtitle (no dash placeholder)", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      durationEstimated: true,
      size: 0,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
    render(<SongCard {...baseProps} item={makeItem({ size: 0 })} />);
    // Proven load BEFORE asserting absence — the old code rendered "–" here.
    await waitFor(() => {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await Promise.resolve();
    });
    expect(screen.queryByTestId("song-card-subtitle")).toBeNull();
    expect(screen.queryByText("–")).toBeNull();
    expect(screen.queryByText("00:00:00")).toBeNull();
  });

  it('500 KB (512000 B) → shows "500 KB", not "0.5 MB"', async () => {
    renderWithSize(500 * 1024);
    expect(await screen.findByText("500 KB")).not.toBeNull();
    expect(screen.queryByText("0.5 MB")).toBeNull();
  });

  it('5 MB → shows "5 MB", not "5.0 MB" (shared util trims trailing .0)', async () => {
    renderWithSize(5 * 1024 * 1024);
    expect(await screen.findByText("5 MB")).not.toBeNull();
    expect(screen.queryByText("5.0 MB")).toBeNull();
  });

  it('1.5 MB (1536 KB) → shows "1.5 MB" (fraction digits preserved for non-whole units)', async () => {
    renderWithSize(1536 * 1024);
    expect(await screen.findByText("1.5 MB")).not.toBeNull();
  });

  it("a metadata size that disagrees with the listing size is ignored (column reads item.size)", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      durationEstimated: true,
      size: 4096,
      pictureData: null,
      pictureFormat: undefined,
    } as never);
    render(<SongCard {...baseProps} item={makeItem({ size: 8192 })} />);
    expect(await screen.findByText("8 KB")).not.toBeNull();
    expect(screen.queryByText("4 KB")).toBeNull();
  });
});

// Trash-parity icon set for the Drive list: video files render the inline
// film SVG (same artwork TrashItemRow ships), music files keep Music, folders
// keep Folder, and cover art still wins over every icon.
describe("SongCard video icon (film, Trash parity)", () => {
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

  it.each(["movie.mkv", "clip.mp4"])(
    "renders the film SVG with rect artwork for %s",
    (name) => {
      const { container } = render(
        <SongCard
          {...baseProps}
          item={makeItem({
            trackInfo: {
              ...makeItem().trackInfo,
              originalName: name,
            } as NonNullable<DriveItem["trackInfo"]>,
          })}
        />,
      );
      const film = container.querySelector("svg.lucide-film");
      expect(film).not.toBeNull();
      expect(film?.getAttribute("viewBox")).toBe("0 0 24 24");
      expect(film?.querySelector("rect")).not.toBeNull();
    },
  );

  it("keeps Music for song.mp3 (no film icon)", () => {
    const { container } = render(<SongCard {...baseProps} item={makeItem()} />);
    expect(container.querySelector("svg.lucide-film")).toBeNull();
    expect(container.querySelector(".lucide-music")).not.toBeNull();
  });

  it("keeps Music for an extension-less non-folder", () => {
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          trackInfo: {
            ...makeItem().trackInfo,
            originalName: "extensionless",
          } as NonNullable<DriveItem["trackInfo"]>,
        })}
      />,
    );
    expect(container.querySelector("svg.lucide-film")).toBeNull();
    expect(container.querySelector(".lucide-music")).not.toBeNull();
  });

  it("folders keep the Folder icon (no film)", () => {
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({ isFolder: true, trackInfo: undefined })}
      />,
    );
    expect(container.querySelector("svg.lucide-film")).toBeNull();
    expect(container.querySelector(".lucide-folder")).not.toBeNull();
  });

  it("cover art still wins over the film icon", async () => {
    mockedFetch.mockResolvedValue({
      title: "Fetched Title",
      artist: null,
      duration: 0,
      size: 0,
      pictureData: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      pictureFormat: "image/png",
    } as never);
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          trackInfo: {
            ...makeItem().trackInfo,
            originalName: "movie.mkv",
          } as NonNullable<DriveItem["trackInfo"]>,
        })}
      />,
    );
    await screen.findByAltText("movie.mkv");
    expect(container.querySelector("svg.lucide-film")).toBeNull();
    expect(container.querySelector("img")).not.toBeNull();
    // The full filename (with .mkv) is the displayed title, and the ID3
    // title still does not replace it.
    expect(screen.getByText("movie.mkv")).not.toBeNull();
    expect(screen.queryByText("Fetched Title")).toBeNull();
  });
});

// Virtual root ("Root Folders") rows are folder navigation targets with no
// date/size — the header is already hidden there, so the two "—" placeholders
// would float with no header above them. hideColumns drops both cells and
// nothing else.
describe("SongCard hideColumns (virtual root rows)", () => {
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

  it("omits the date and size cells (no — placeholders) while keeping title and subtitle", () => {
    const { container } = render(
      <SongCard
        {...baseProps}
        item={makeItem({
          title: "My Root",
          isFolder: true,
          trackInfo: undefined,
        })}
        hideColumns
      />,
    );

    // Both column tracks are gone.
    const dateWidth = LIST_DATE_WIDTH;
    const sizeWidth = LIST_SIZE_TRACK.split(" ")[0] ?? "";
    const cells = Array.from(container.querySelectorAll("span"));
    expect(cells.filter((el) => el.className.includes(dateWidth))).toHaveLength(
      0,
    );
    expect(
      cells.filter(
        (el) =>
          el.className.includes(sizeWidth) &&
          el.className.includes("text-right"),
      ),
    ).toHaveLength(0);
    // No dash placeholders anywhere in the row.
    expect(screen.queryAllByText("—")).toHaveLength(0);

    // The row still renders its identity + folder subtitle.
    expect(screen.getByText("My Root")).not.toBeNull();
    expect(screen.getByText("drive.folders")).not.toBeNull();
  });

  it("still renders both columns by default (hideColumns omitted)", () => {
    const { container } = render(
      <SongCard {...baseProps} item={makeItem({ modifiedTime: undefined })} />,
    );
    const dateWidth = LIST_DATE_WIDTH;
    expect(
      Array.from(container.querySelectorAll("span")).filter((el) =>
        el.className.includes(dateWidth),
      ),
    ).toHaveLength(1);
    // Missing date/size → the two placeholders are present again.
    expect(screen.getAllByText("—")).toHaveLength(2);
  });
});
