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
  "drplay://stp-cover?path=C%3A%5Cdata%5Cstp-covers%5Cconan.webp";

function stpShowFolder(overrides: Record<string, unknown> = {}) {
  return makeItem({
    id: "stp-show:conan",
    title: "Thám Tử Conan",
    isFolder: true,
    sourceKind: "sieutamphim",
    parentId: "sieutamphim",
    trackInfo: undefined,
    ...overrides,
  });
}

describe("SongCard SieuTamPhim show folder cover", () => {
  it("renders the local cover image for an STP show folder with coverUrl", () => {
    render(
      <SongCard {...baseProps} item={stpShowFolder({ coverUrl: COVER_URL })} />,
    );
    const img = screen.getByRole("img", { name: "Thám Tử Conan" });
    expect(img.getAttribute("src")).toBe(COVER_URL);
    expect(img.getAttribute("loading")).toBe("lazy");
    expect(img.getAttribute("decoding")).toBe("async");
    expect(img.getAttribute("width")).toBe("48");
    expect(img.getAttribute("height")).toBe("48");
    expect(img.className).toContain("object-cover");
    expect(document.querySelector('[data-source="sieutamphim"]')).toBeNull();
  });

  it("falls back to the Clapperboard folder icon when the cover fails", () => {
    render(
      <SongCard {...baseProps} item={stpShowFolder({ coverUrl: COVER_URL })} />,
    );
    const img = screen.getByRole("img", { name: "Thám Tử Conan" });
    fireEvent.error(img);
    expect(screen.queryByRole("img", { name: "Thám Tử Conan" })).toBeNull();
    const icon = document.querySelector('[data-source="sieutamphim"]');
    expect(icon).not.toBeNull();
    expect(icon?.querySelector(".lucide-clapperboard")).not.toBeNull();
  });

  it("keeps the icon when an STP show folder has no coverPath yet", () => {
    render(<SongCard {...baseProps} item={stpShowFolder()} />);
    expect(screen.queryByRole("img", { name: "Thám Tử Conan" })).toBeNull();
    expect(document.querySelector('[data-source="sieutamphim"]')).not.toBeNull();
  });

  it("keeps folder opening working when clicking the cover image", () => {
    const onOpenFolder = vi.fn();
    render(
      <SongCard
        {...baseProps}
        onOpenFolder={onOpenFolder}
        item={stpShowFolder({ coverUrl: COVER_URL })}
      />,
    );
    fireEvent.click(screen.getByRole("img", { name: "Thám Tử Conan" }));
    expect(onOpenFolder).toHaveBeenCalledWith(
      "stp-show:conan",
      "Thám Tử Conan",
      "sieutamphim",
    );
  });
});
