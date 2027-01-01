// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { HhpandaSearchSection } from "./HhpandaSearchSection";
import type { HhpandaShowSummary } from "../../../utils/hhpandaApi";
import {
  buildHhpandaCoverUrl,
  ensureHhpandaCoverCached,
} from "../../../utils/hhpandaCovers";
import { hhpandaShowFolderId } from "../../../utils/hhpandaRoot";

const pinMocks = vi.hoisted(() => ({
  pinItem: vi.fn(),
  unpinItem: vi.fn(),
}));
const pinnedMocks = vi.hoisted(() => ({
  pinnedIds: new Set<string>(),
}));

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

vi.mock("../../../utils/pins", () => pinMocks);
vi.mock("../../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => pinnedMocks.pinnedIds,
}));

const mockedEnsure = vi.mocked(ensureHhpandaCoverCached);

const SHOW_REMOTE: HhpandaShowSummary = {
  slug: "vs1_1234567890abcdef12345678",
  title: "Van Tuong Chi Vuong",
  hasCover: true,
};

const SHOW_LOCAL: HhpandaShowSummary = {
  slug: "tien-nghich",
  title: "Tien Nghich",
  coverPath: "C:\\data\\hhpanda-covers\\tien-nghich.jpg",
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  pinnedMocks.pinnedIds.clear();
  pinMocks.pinItem.mockReset();
  pinMocks.unpinItem.mockReset();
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

  it("caches the cover in the background and switches to the local file", async () => {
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
    expect(screen.queryByTestId("hhpanda-search-cover")).toBeNull();
    expect(mockedEnsure).toHaveBeenCalledWith(SHOW_REMOTE.slug);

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

describe("HhpandaSearchSection row menu and pin", () => {
  it("renders nothing while loading and renders the error box with Retry on failure", () => {
    const onRetry = vi.fn();
    const view = render(
      <HhpandaSearchSection
        state={{ status: "loading", items: [] }}
        onSelect={() => {}}
        onRetry={onRetry}
      />,
    );
    expect(screen.queryByTestId("hhpanda-search-section")).toBeNull();
    view.rerender(
      <HhpandaSearchSection
        state={{ status: "error", items: [] }}
        onSelect={() => {}}
        onRetry={onRetry}
      />,
    );
    expect(
      screen.getByTestId("hhpanda-search-error").getAttribute("role"),
    ).toBe("status");
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("shows the blue HHPanda web badge only for global search rows", () => {
    const view = render(
      <HhpandaSearchSection
        state={{ status: "success", items: [SHOW_LOCAL] }}
        onSelect={() => {}}
        showSourceBadge
      />,
    );
    const badge = screen.getByTestId("web-source-badge");
    expect(badge.textContent).toBe("drive.source_hhpanda");
    expect(badge.getAttribute("data-web-source")).toBe("hhpanda");
    expect(badge.className).toContain("bg-blue-500/10");
    expect(badge.className).toContain("text-blue-700");
    expect(badge.className).toContain("dark:bg-blue-400/20");

    view.rerender(
      <HhpandaSearchSection
        state={{ status: "success", items: [SHOW_LOCAL] }}
        onSelect={() => {}}
      />,
    );
    expect(screen.queryByTestId("web-source-badge")).toBeNull();
  });

  it("omits the web heading while keeping the section aria-label", () => {
    render(
      <HhpandaSearchSection
        state={{ status: "success", items: [SHOW_LOCAL] }}
        onSelect={() => {}}
      />,
    );
    const section = screen.getByTestId("hhpanda-search-section");
    expect(section.getAttribute("aria-label")).toBe("hhpanda.search.heading");
    expect(screen.queryByText("hhpanda.search.heading")).toBeNull();
  });

  it("opens Skip segments + Pin on right-click and pins the show folder id", async () => {
    pinMocks.pinItem.mockResolvedValue(true);
    render(
      <HhpandaSearchSection
        state={{ status: "success", items: [SHOW_LOCAL] }}
        onSelect={() => {}}
      />,
    );
    const row = screen.getByTestId("hhpanda-search-row");
    fireEvent.contextMenu(row, { clientX: 12, clientY: 24 });

    const menu = await screen.findByRole("menu", undefined, { timeout: 5000 });
    expect(
      within(menu).getByRole("menuitem", {
        name: "skip_segments.menu_open",
      }),
    ).toBeTruthy();
    expect(
      within(menu).queryByRole("menuitem", { name: "menu.select_multiple" }),
    ).toBeNull();

    fireEvent.click(within(menu).getByRole("menuitem", { name: "pin_to_top" }));
    expect(pinMocks.pinItem).toHaveBeenCalledWith(
      hhpandaShowFolderId(SHOW_LOCAL.slug),
    );
    await waitFor(() => {
      expect(screen.queryByRole("menu")).toBeNull();
    });
  });

  it("shows the pin badge and Unpin when the show folder is pinned", async () => {
    pinnedMocks.pinnedIds.add(hhpandaShowFolderId(SHOW_LOCAL.slug));
    render(
      <HhpandaSearchSection
        state={{ status: "success", items: [SHOW_LOCAL] }}
        onSelect={() => {}}
      />,
    );
    const row = screen.getByTestId("hhpanda-search-row");
    expect(within(row).getByTestId("pin-badge")).toBeTruthy();

    fireEvent.contextMenu(row);
    const menu = await screen.findByRole("menu", undefined, { timeout: 5000 });
    expect(
      within(menu).getByRole("menuitem", { name: "unpin_from_top" }),
    ).toBeTruthy();
  });
});
