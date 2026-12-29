// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { HhpandaSearchSection } from "./HhpandaSearchSection";
import type { HhpandaShowSummary } from "../../../utils/hhpandaApi";
import {
  buildHhpandaCoverUrl,
  ensureHhpandaCoverCached,
} from "../../../utils/hhpandaCovers";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown> | string) =>
      typeof options === "string" ? options : key,
  }),
  initReactI18next: { type: "3rdParty", init: () => {} },
}));

vi.mock("../../../utils/hhpandaCovers", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../utils/hhpandaCovers")>();
  return {
    ...actual,
    ensureHhpandaCoverCached: vi.fn(),
  };
});

const mockedEnsure = vi.mocked(ensureHhpandaCoverCached);

const SHOW_REMOTE: HhpandaShowSummary = {
  slug: "van-tuong-chi-vuong",
  title: "Van Tuong Chi Vuong",
  url: "https://hhpanda.st/van-tuong-chi-vuong",
  thumbnail:
    "https://hhpanda.st/wp-content/uploads/2026/12/Van-Tuong-Chi-Vuong.jpg",
};

const SHOW_LOCAL: HhpandaShowSummary = {
  slug: "tien-nghich",
  title: "Tien Nghich",
  url: "https://hhpanda.st/tien-nghich",
  thumbnail: "https://hhpanda.st/wp-content/uploads/tien-nghich.jpg",
  coverPath: "C:\\data\\hhpanda-covers\\tien-nghich.jpg",
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("HhpandaSearchSection covers", () => {
  it("shows the local cover URL when the result already has coverPath", () => {
    render(
      <HhpandaSearchSection
        state={{ status: "success", items: [SHOW_LOCAL] }}
        onSelect={() => {}}
      />,
    );
    const img = screen.getByTestId("hhpanda-search-cover");
    expect(img.getAttribute("src")).toBe(
      buildHhpandaCoverUrl(SHOW_LOCAL.coverPath ?? ""),
    );
    expect(mockedEnsure).not.toHaveBeenCalled();
  });

  it("caches a remote thumbnail in the background and switches to the local file", async () => {
    let resolveCover: ((value: string | null) => void) | undefined;
    mockedEnsure.mockImplementation(
      () =>
        new Promise<string | null>((resolve) => {
          resolveCover = resolve;
        }),
    );
    render(
      <HhpandaSearchSection
        state={{ status: "success", items: [SHOW_REMOTE] }}
        onSelect={() => {}}
      />,
    );
    const img = screen.getByTestId("hhpanda-search-cover");
    expect(img.getAttribute("src")).toBe(SHOW_REMOTE.thumbnail);
    expect(mockedEnsure).toHaveBeenCalledWith(
      SHOW_REMOTE.slug,
      SHOW_REMOTE.thumbnail,
    );

    resolveCover?.("C:\\data\\hhpanda-covers\\van-tuong-chi-vuong.jpg");
    await waitFor(() => {
      expect(
        screen.getByTestId("hhpanda-search-cover").getAttribute("src"),
      ).toBe(
        buildHhpandaCoverUrl(
          "C:\\data\\hhpanda-covers\\van-tuong-chi-vuong.jpg",
        ),
      );
    });
  });

  it("falls back to the folder icon when the thumbnail fails and passes coverPath on select", async () => {
    mockedEnsure.mockResolvedValue(
      "C:\\data\\hhpanda-covers\\van-tuong-chi-vuong.jpg",
    );
    const onSelect = vi.fn();
    render(
      <HhpandaSearchSection
        state={{ status: "success", items: [SHOW_REMOTE] }}
        onSelect={onSelect}
      />,
    );
    await waitFor(() => {
      expect(mockedEnsure).toHaveBeenCalled();
    });
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const img = screen.queryByTestId("hhpanda-search-cover");
      if (img === null) break;
      fireEvent.error(img);
    }
    expect(screen.queryByTestId("hhpanda-search-cover")).toBeNull();

    const row = screen.getByTestId("hhpanda-search-row");
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: SHOW_REMOTE.slug,
        coverPath: "C:\\data\\hhpanda-covers\\van-tuong-chi-vuong.jpg",
      }),
    );
  });
});
