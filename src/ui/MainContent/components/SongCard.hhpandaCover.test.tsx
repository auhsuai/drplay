// @vitest-environment jsdom
import { mockedFetch, makeItem, baseProps } from "./songCardTestUtils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { SongCard } from "./SongCard";

beforeEach(() => {
  mockedFetch.mockReset();
  mockedFetch.mockResolvedValue({
    title: "Never",
    artist: null,
    duration: 0,
    size: 0,
    pictureData: null,
    pictureFormat: undefined,
    outcome: "unsupported",
  } as never);
});

afterEach(() => {
  cleanup();
});

const COVER_URL =
  "drplay://hhpanda-cover?path=C%3A%5Cdata%5Chhpanda-covers%5Ctien-nghich.jpg";

function hhpandaShowFolder(overrides: Record<string, unknown> = {}) {
  return makeItem({
    id: "hhpanda-show:tien-nghich",
    title: "Tiên Nghịch",
    isFolder: true,
    sourceKind: "hhpanda",
    parentId: "hhpanda",
    trackInfo: undefined,
    ...overrides,
  });
}

describe("SongCard HHPanda show folder cover", () => {
  it("renders the local cover image for an HHPanda show folder with coverUrl", () => {
    render(
      <SongCard
        {...baseProps}
        item={hhpandaShowFolder({ coverUrl: COVER_URL })}
      />,
    );
    const img = screen.getByRole("img", { name: "Tiên Nghịch" });
    expect(img.getAttribute("src")).toBe(COVER_URL);
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("decoding")).toBe("async");
    expect(img.getAttribute("width")).toBe("48");
    expect(img.getAttribute("height")).toBe("48");
    expect(img.className).toContain("object-cover");
    expect(document.querySelector('[data-source="hhpanda"]')).toBeNull();
  });

  it("falls back to the HHPanda folder icon when the cover fails to load", () => {
    render(
      <SongCard
        {...baseProps}
        item={hhpandaShowFolder({ coverUrl: COVER_URL })}
      />,
    );
    const img = screen.getByRole("img", { name: "Tiên Nghịch" });
    fireEvent.error(img);
    expect(screen.queryByRole("img", { name: "Tiên Nghịch" })).toBeNull();
    const icon = document.querySelector('[data-source="hhpanda"]');
    expect(icon).not.toBeNull();
  });

  it("keeps the icon when a show folder has no coverPath yet", () => {
    render(<SongCard {...baseProps} item={hhpandaShowFolder()} />);
    expect(screen.queryByRole("img", { name: "Tiên Nghịch" })).toBeNull();
    expect(document.querySelector('[data-source="hhpanda"]')).not.toBeNull();
  });

  it("does not change Drive or Telegram folders (no image)", () => {
    const onOpenFolder = vi.fn();
    const { rerender } = render(
      <SongCard
        {...baseProps}
        onOpenFolder={onOpenFolder}
        item={makeItem({
          id: "drive-folder-1",
          title: "Drive Folder",
          isFolder: true,
          sourceKind: "google",
          parentId: "root",
          trackInfo: undefined,
        })}
      />,
    );
    expect(screen.queryByRole("img", { name: "Drive Folder" })).toBeNull();
    expect(document.querySelector('[data-source="google"]')).not.toBeNull();

    rerender(
      <SongCard
        {...baseProps}
        onOpenFolder={onOpenFolder}
        item={makeItem({
          id: "telegram-folder-1",
          title: "Telegram Folder",
          isFolder: true,
          sourceKind: "telegram",
          parentId: "root",
          trackInfo: undefined,
        })}
      />,
    );
    expect(screen.queryByRole("img", { name: "Telegram Folder" })).toBeNull();
    expect(document.querySelector('[data-source="telegram"]')).not.toBeNull();
  });

  it("keeps folder opening working when clicking the cover image", () => {
    const onOpenFolder = vi.fn();
    render(
      <SongCard
        {...baseProps}
        onOpenFolder={onOpenFolder}
        item={hhpandaShowFolder({ coverUrl: COVER_URL })}
      />,
    );
    fireEvent.click(screen.getByRole("img", { name: "Tiên Nghịch" }));
    expect(onOpenFolder).toHaveBeenCalledWith(
      "hhpanda-show:tien-nghich",
      "Tiên Nghịch",
      "hhpanda",
    );
  });
});
