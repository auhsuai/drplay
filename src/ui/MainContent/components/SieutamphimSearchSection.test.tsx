// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { SieutamphimSearchSection } from "./SieutamphimSearchSection";
import type { StpShowSummary } from "../../../utils/sieutamphimApi";
import {
  ensureStpCoverCached,
  stpCoverUrl,
} from "../../../utils/sieutamphimCovers";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown> | string) =>
      typeof options === "string" ? options : key,
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

vi.mock("../../../utils/sieutamphimCovers", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../utils/sieutamphimCovers")>();
  return {
    ...actual,
    ensureStpCoverCached: vi.fn(),
  };
});

const mockedEnsure = vi.mocked(ensureStpCoverCached);

const SHOW_REMOTE: StpShowSummary = {
  slug: "conan",
  title: "Thám Tử Lừng Danh Conan",
  url: "/xem-phim/conan/",
  poster:
    "/wp-content/themes/sieutamphim/assets/posters/conan.webp?v=1794417039",
};

const SHOW_LOCAL: StpShowSummary = {
  slug: "conan",
  title: "Thám Tử Lừng Danh Conan",
  url: "/xem-phim/conan/",
  poster:
    "/wp-content/themes/sieutamphim/assets/posters/conan.webp?v=1794417039",
  coverPath: "C:\\data\\stp-covers\\conan.webp",
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("SieutamphimSearchSection visibility", () => {
  it("renders nothing for idle or a settled zero-hit search (no empty notice)", () => {
    const view = render(
      <SieutamphimSearchSection
        state={{ status: "idle", items: [] }}
        onSelect={() => {}}
      />,
    );
    expect(screen.queryByTestId("stp-search-section")).toBeNull();
    expect(screen.queryByText("stp.search.heading")).toBeNull();
    view.rerender(
      <SieutamphimSearchSection
        state={{ status: "success", items: [] }}
        onSelect={() => {}}
      />,
    );
    expect(screen.queryByTestId("stp-search-section")).toBeNull();
    expect(screen.queryByText("stp.search.empty")).toBeNull();
  });

  it("renders the heading, loading and error states", () => {
    const view = render(
      <SieutamphimSearchSection
        state={{ status: "loading", items: [] }}
        onSelect={() => {}}
      />,
    );
    const section = screen.getByTestId("stp-search-section");
    expect(section.getAttribute("aria-label")).toBe("stp.search.heading");
    expect(screen.getByText("stp.search.heading")).toBeTruthy();
    expect(screen.getByTestId("stp-search-loading").getAttribute("role")).toBe(
      "status",
    );
    expect(screen.getByText("stp.search.loading")).toBeTruthy();

    view.rerender(
      <SieutamphimSearchSection
        state={{ status: "error", items: [] }}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByTestId("stp-search-error").getAttribute("role")).toBe(
      "status",
    );
    expect(screen.getByText("stp.search.error")).toBeTruthy();
  });
});

describe("SieutamphimSearchSection covers and selection", () => {
  it("shows the local cover URL when the result already has coverPath", () => {
    render(
      <SieutamphimSearchSection
        state={{ status: "success", items: [SHOW_LOCAL] }}
        onSelect={() => {}}
      />,
    );
    const img = screen.getByTestId("stp-search-cover");
    expect(img.getAttribute("src")).toBe(
      stpCoverUrl(SHOW_LOCAL.coverPath ?? ""),
    );
    expect(mockedEnsure).not.toHaveBeenCalled();
  });

  it("shows a placeholder until the local cover is cached, then switches to it", async () => {
    let resolveCover: ((value: string | null) => void) | undefined;
    mockedEnsure.mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveCover = resolve;
        }),
    );
    render(
      <SieutamphimSearchSection
        state={{ status: "success", items: [SHOW_REMOTE] }}
        onSelect={() => {}}
      />,
    );
    expect(screen.queryByTestId("stp-search-cover")).toBeNull();
    expect(screen.getByTestId("stp-search-placeholder")).toBeTruthy();
    expect(mockedEnsure).toHaveBeenCalledWith(
      SHOW_REMOTE.slug,
      SHOW_REMOTE.poster,
    );

    resolveCover?.("C:\\data\\stp-covers\\conan.webp");
    await waitFor(() => {
      expect(
        screen.getByTestId("stp-search-cover").getAttribute("src"),
      ).toBe(stpCoverUrl("C:\\data\\stp-covers\\conan.webp"));
    });
    expect(screen.queryByTestId("stp-search-placeholder")).toBeNull();
  });

  it("falls back to the placeholder when the local cover fails and passes coverPath on select", async () => {
    mockedEnsure.mockResolvedValue("C:\\data\\stp-covers\\conan.webp");
    const onSelect = vi.fn();
    render(
      <SieutamphimSearchSection
        state={{ status: "success", items: [SHOW_REMOTE] }}
        onSelect={onSelect}
      />,
    );
    await waitFor(() => {
      expect(mockedEnsure).toHaveBeenCalled();
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const img = screen.queryByTestId("stp-search-cover");
      if (img === null) break;
      fireEvent.error(img);
      if (attempt === 0) {
        // A single transient error retries instead of latching the fallback.
        expect(
          screen.getByTestId("stp-search-cover").getAttribute("src"),
        ).toContain("retry=1");
      }
    }
    expect(screen.queryByTestId("stp-search-cover")).toBeNull();
    const placeholder = screen.getByTestId("stp-search-placeholder");
    expect(placeholder).toBeTruthy();
    // STP placeholder uses the same Link icon as HHPanda.
    expect(placeholder.querySelector(".lucide-link")).not.toBeNull();

    const row = screen.getByTestId("stp-search-row");
    expect(row.getAttribute("data-stp-slug")).toBe(SHOW_REMOTE.slug);
    expect(row.getAttribute("aria-label")).toBe(SHOW_REMOTE.title);
    expect(row.getAttribute("title")).toBe(SHOW_REMOTE.title);
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: SHOW_REMOTE.slug,
        title: SHOW_REMOTE.title,
        coverPath: "C:\\data\\stp-covers\\conan.webp",
      }),
    );
  });

  it("does not request a cover when the result has neither coverPath nor poster", () => {
    render(
      <SieutamphimSearchSection
        state={{
          status: "success",
          items: [{ slug: "no-poster", title: "No Poster" }],
        }}
        onSelect={() => {}}
      />,
    );
    expect(mockedEnsure).not.toHaveBeenCalled();
    expect(screen.getByTestId("stp-search-placeholder")).toBeTruthy();
  });
});
