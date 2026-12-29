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

// Windows/WebView2 URL for the drplay protocol handler (the origin the
// app actually emits in production).
const COVER_URL =
  "http://drplay.localhost/stp-cover?path=C%3A%5Cdata%5Cstp-covers%5Cconan.webp";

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

  it("retries the cover after a transient error before falling back", () => {
    render(
      <SongCard {...baseProps} item={stpShowFolder({ coverUrl: COVER_URL })} />,
    );
    fireEvent.error(screen.getByRole("img", { name: "Thám Tử Conan" }));
    const retried = screen.getByRole("img", { name: "Thám Tử Conan" });
    expect(retried.getAttribute("src")).toBe(`${COVER_URL}&retry=1`);
  });

  it("falls back to the shared Link folder icon after persistent cover errors", () => {
    render(
      <SongCard {...baseProps} item={stpShowFolder({ coverUrl: COVER_URL })} />,
    );
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const img = screen.queryByRole("img", { name: "Thám Tử Conan" });
      if (img === null) break;
      fireEvent.error(img);
    }
    expect(screen.queryByRole("img", { name: "Thám Tử Conan" })).toBeNull();
    const icon = document.querySelector('[data-source="sieutamphim"]');
    expect(icon).not.toBeNull();
    // SieuTamPhim uses the same Link icon as HHPanda (no Clapperboard).
    expect(icon?.querySelector(".lucide-link")).not.toBeNull();
    expect(icon?.querySelector(".lucide-clapperboard")).toBeNull();
  });

  it("shows the cover again after the row remounts (rapid pagination)", () => {
    const { unmount } = render(
      <SongCard {...baseProps} item={stpShowFolder({ coverUrl: COVER_URL })} />,
    );
    fireEvent.error(screen.getByRole("img", { name: "Thám Tử Conan" }));
    unmount();
    render(
      <SongCard {...baseProps} item={stpShowFolder({ coverUrl: COVER_URL })} />,
    );
    expect(
      screen.getByRole("img", { name: "Thám Tử Conan" }).getAttribute("src"),
    ).toBe(COVER_URL);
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
