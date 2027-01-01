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
import { Source3SearchSection } from "./Source3SearchSection";
import type { Source3ShowSummary } from "../../../utils/source3Api";
import {
  ensureSource3CoverCached,
  source3CoverUrl,
} from "../../../utils/source3Covers";
import { source3ShowFolderId } from "../../../utils/source3Root";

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

vi.mock("../../../utils/source3Covers", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../utils/source3Covers")>();
  return { ...actual, ensureSource3CoverCached: vi.fn() };
});

vi.mock("../../../utils/pins", () => pinMocks);
vi.mock("../../../hooks/usePinnedIds", () => ({
  usePinnedIds: () => pinnedMocks.pinnedIds,
}));

const mockedEnsure = vi.mocked(ensureSource3CoverCached);
const SHOW_ID = "vs3_1234567890abcdef12345678";
const SHOW_REMOTE: Source3ShowSummary = {
  slug: SHOW_ID,
  title: "Dragon Ball",
  hasCover: true,
};
const SHOW_LOCAL: Source3ShowSummary = {
  slug: SHOW_ID,
  title: "Dragon Ball",
  hasCover: true,
  coverPath: "C:\\data\\source3-covers\\show.webp",
};

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  pinnedMocks.pinnedIds.clear();
  pinMocks.pinItem.mockReset();
  pinMocks.unpinItem.mockReset();
});

describe("Source3SearchSection", () => {
  it("renders nothing for idle/loading/empty and renders error with Retry", () => {
    const onRetry = vi.fn();
    const view = render(
      <Source3SearchSection
        state={{ status: "idle", items: [] }}
        onSelect={() => {}}
        onRetry={onRetry}
      />,
    );
    expect(screen.queryByTestId("source3-search-section")).toBeNull();
    view.rerender(
      <Source3SearchSection
        state={{ status: "loading", items: [] }}
        onSelect={() => {}}
        onRetry={onRetry}
      />,
    );
    expect(screen.queryByTestId("source3-search-section")).toBeNull();
    view.rerender(
      <Source3SearchSection
        state={{ status: "error", items: [] }}
        onSelect={() => {}}
        onRetry={onRetry}
      />,
    );
    const section = screen.getByTestId("source3-search-section");
    expect(section.getAttribute("aria-label")).toBe("source3.search.heading");
    expect(screen.queryByText("source3.search.heading")).toBeNull();
    expect(
      screen.getByTestId("source3-search-error").getAttribute("role"),
    ).toBe("status");
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("shows local cover and selects the show with its coverPath", async () => {
    render(
      <Source3SearchSection
        state={{ status: "success", items: [SHOW_LOCAL] }}
        onSelect={() => {}}
      />,
    );
    expect(screen.getByTestId("source3-search-cover").getAttribute("src")).toBe(
      source3CoverUrl(SHOW_LOCAL.coverPath ?? ""),
    );
    expect(mockedEnsure).not.toHaveBeenCalled();

    cleanup();
    mockedEnsure.mockResolvedValue("C:\\data\\source3-covers\\show.webp");
    const onSelect = vi.fn();
    render(
      <Source3SearchSection
        state={{ status: "success", items: [SHOW_REMOTE] }}
        onSelect={onSelect}
      />,
    );
    await waitFor(() => {
      expect(mockedEnsure).toHaveBeenCalledWith(SHOW_ID);
      expect(screen.getByTestId("source3-search-cover")).toBeTruthy();
    });
    const row = screen.getByTestId("source3-search-row");
    expect(row.getAttribute("data-source3-slug")).toBe(SHOW_ID);
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({
        slug: SHOW_ID,
        coverPath: "C:\\data\\source3-covers\\show.webp",
      }),
    );
  });

  it("opens Skip segments + Pin on right-click and pins the show folder id", async () => {
    pinMocks.pinItem.mockResolvedValue(true);
    render(
      <Source3SearchSection
        state={{ status: "success", items: [SHOW_LOCAL] }}
        onSelect={() => {}}
      />,
    );
    const row = screen.getByTestId("source3-search-row");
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
    expect(pinMocks.pinItem).toHaveBeenCalledWith(source3ShowFolderId(SHOW_ID));
    await waitFor(() => {
      expect(screen.queryByRole("menu")).toBeNull();
    });
  });

  it("shows the amber Rophim web badge only for global search rows", () => {
    const view = render(
      <Source3SearchSection
        state={{ status: "success", items: [SHOW_LOCAL] }}
        onSelect={() => {}}
        showSourceBadge
      />,
    );
    const badge = screen.getByTestId("web-source-badge");
    expect(badge.textContent).toBe("drive.source_source3");
    expect(badge.getAttribute("data-web-source")).toBe("source3");
    expect(badge.className).toContain("bg-amber-500/15");
    expect(badge.className).toContain("text-amber-800");
    expect(badge.className).toContain("dark:bg-amber-400/20");

    view.rerender(
      <Source3SearchSection
        state={{ status: "success", items: [SHOW_LOCAL] }}
        onSelect={() => {}}
      />,
    );
    expect(screen.queryByTestId("web-source-badge")).toBeNull();
  });

  it("shows the pin badge and Unpin when the show folder is pinned", async () => {
    pinnedMocks.pinnedIds.add(source3ShowFolderId(SHOW_ID));
    render(
      <Source3SearchSection
        state={{ status: "success", items: [SHOW_LOCAL] }}
        onSelect={() => {}}
      />,
    );
    const row = screen.getByTestId("source3-search-row");
    expect(within(row).getByTestId("pin-badge")).toBeTruthy();

    fireEvent.contextMenu(row);
    const menu = await screen.findByRole("menu", undefined, { timeout: 5000 });
    expect(
      within(menu).getByRole("menuitem", { name: "unpin_from_top" }),
    ).toBeTruthy();
  });
});
