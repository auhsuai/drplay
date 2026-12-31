// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { Source3SearchSection } from "./Source3SearchSection";
import type { Source3ShowSummary } from "../../../utils/source3Api";
import { ensureSource3CoverCached, source3CoverUrl } from "../../../utils/source3Covers";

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
});

describe("Source3SearchSection", () => {
  it("renders nothing for idle/empty and renders loading/error states", () => {
    const view = render(
      <Source3SearchSection state={{ status: "idle", items: [] }} onSelect={() => {}} />,
    );
    expect(screen.queryByTestId("source3-search-section")).toBeNull();
    view.rerender(
      <Source3SearchSection state={{ status: "loading", items: [] }} onSelect={() => {}} />,
    );
    expect(screen.getByTestId("source3-search-loading").getAttribute("role")).toBe("status");
    expect(screen.getByText("source3.search.heading")).toBeTruthy();
    view.rerender(
      <Source3SearchSection state={{ status: "error", items: [] }} onSelect={() => {}} />,
    );
    expect(screen.getByTestId("source3-search-error").getAttribute("role")).toBe("status");
  });

  it("shows local cover and selects the show with its coverPath", async () => {
    render(
      <Source3SearchSection state={{ status: "success", items: [SHOW_LOCAL] }} onSelect={() => {}} />,
    );
    expect(screen.getByTestId("source3-search-cover").getAttribute("src")).toBe(
      source3CoverUrl(SHOW_LOCAL.coverPath ?? ""),
    );
    expect(mockedEnsure).not.toHaveBeenCalled();

    cleanup();
    mockedEnsure.mockResolvedValue("C:\\data\\source3-covers\\show.webp");
    const onSelect = vi.fn();
    render(
      <Source3SearchSection state={{ status: "success", items: [SHOW_REMOTE] }} onSelect={onSelect} />,
    );
    await waitFor(() => {
      expect(mockedEnsure).toHaveBeenCalledWith(SHOW_ID);
      expect(screen.getByTestId("source3-search-cover")).toBeTruthy();
    });
    const row = screen.getByTestId("source3-search-row");
    expect(row.getAttribute("data-source3-slug")).toBe(SHOW_ID);
    fireEvent.click(row);
    expect(onSelect).toHaveBeenCalledWith(
      expect.objectContaining({ slug: SHOW_ID, coverPath: "C:\\data\\source3-covers\\show.webp" }),
    );
  });
});
