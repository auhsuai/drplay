// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import type { SportsListingRefreshState } from "../../../hooks/useSportsListingRefresh";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { SORT_OPTION_KEY, SPORTS_SORT_KEY } from "../../../utils/storageKeys";
import { setSportsSort } from "../../../utils/sportsSort";
import { SportsListHeader } from "./SportsListHeader";

function refreshState(
  overrides: Partial<SportsListingRefreshState> = {},
): SportsListingRefreshState {
  return {
    active: true,
    loading: false,
    error: false,
    refreshing: false,
    retry: vi.fn(),
    refreshNow: vi.fn(),
    ...overrides,
  };
}

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  localStorage.clear();
});

describe("SportsListHeader", () => {
  it("renders the 3 sports sort columns with default time active", () => {
    render(<SportsListHeader refresh={refreshState()} />);
    expect(screen.getByTestId("sports-sort-name").textContent).toContain(
      "sports.sort.name",
    );
    expect(screen.getByTestId("sports-sort-league").textContent).toContain(
      "sports.sort.league",
    );
    expect(screen.getByTestId("sports-sort-time").textContent).toContain(
      "sports.sort.time",
    );
    expect(
      screen.getByTestId("sports-col-time").getAttribute("aria-sort"),
    ).toBe("ascending");
    expect(
      screen.getByTestId("sports-col-name").getAttribute("aria-sort"),
    ).toBe("none");
    expect(
      screen.getByTestId("sports-col-league").getAttribute("aria-sort"),
    ).toBe("none");
    expect(screen.getAllByTestId("sports-sort-indicator")).toHaveLength(1);
    expect(
      screen
        .getByTestId("sports-col-time")
        .contains(screen.getByTestId("sports-sort-indicator")),
    ).toBe(true);
  });

  it("persists sort changes under the sports key only and moves the indicator", () => {
    localStorage.setItem(SORT_OPTION_KEY, "modifiedTime desc");
    render(<SportsListHeader refresh={refreshState()} />);
    fireEvent.click(screen.getByTestId("sports-sort-league"));
    expect(localStorage.getItem(SPORTS_SORT_KEY)).toBe("league");
    expect(localStorage.getItem(SORT_OPTION_KEY)).toBe("modifiedTime desc");
    expect(
      screen.getByTestId("sports-col-league").getAttribute("aria-sort"),
    ).toBe("ascending");
    expect(
      screen.getByTestId("sports-col-time").getAttribute("aria-sort"),
    ).toBe("none");

    fireEvent.click(screen.getByTestId("sports-sort-name"));
    expect(localStorage.getItem(SPORTS_SORT_KEY)).toBe("name");
    expect(
      screen.getByTestId("sports-col-name").getAttribute("aria-sort"),
    ).toBe("ascending");
  });

  it("uses the 20px right padding so the Time header aligns with card values", () => {
    render(<SportsListHeader refresh={refreshState()} />);
    const header = screen.getByTestId("sports-list-header");
    expect(header.className).toContain("pr-5");
    expect(header.className).toContain("pl-3");
    const timeHeader = screen.getByTestId("sports-col-time");
    expect(timeHeader.className).toContain("text-right");
    expect(timeHeader.className).toContain("w-[128px]");
    expect(screen.getByTestId("sports-sort-time").className).toContain(
      "justify-end",
    );
  });

  it("keeps the refresh button at the start of the Name column and disables while busy", () => {
    const refreshNow = vi.fn();
    const { container } = render(
      <SportsListHeader refresh={refreshState({ refreshNow })} />,
    );
    const button = screen.getByTestId("sports-refresh-button");
    expect(button.getAttribute("aria-label")).toBe("sports.refresh");
    expect(button.hasAttribute("disabled")).toBe(false);
    const root = container.firstElementChild as HTMLElement;
    const nameColumn = screen.getByTestId("sports-col-name");
    // No leading icon track: the Name column is first and starts at pl-3.
    expect(root.firstElementChild).toBe(nameColumn);
    expect(nameColumn.contains(button)).toBe(true);
    expect(nameColumn.className).toContain("flex-1");
    expect(nameColumn.className).toContain("min-w-0");
    expect(nameColumn.className).not.toContain("min-w-[240px]");
    const leagueColumn = screen.getByTestId("sports-col-league");
    expect(leagueColumn.className).toContain("w-[144px]");
    expect(leagueColumn.className).toContain("shrink-0");
    expect(leagueColumn.className).not.toContain("hidden");
    expect(screen.getByTestId("sports-col-time").className).toContain(
      "w-[128px]",
    );
    fireEvent.click(button);
    expect(refreshNow).toHaveBeenCalledTimes(1);

    cleanup();
    render(<SportsListHeader refresh={refreshState({ refreshing: true })} />);
    expect(
      screen.getByTestId("sports-refresh-button").hasAttribute("disabled"),
    ).toBe(true);
  });

  it("hides the refresh button when the refresh state is inactive or absent", () => {
    const { rerender } = render(
      <SportsListHeader refresh={refreshState({ active: false })} />,
    );
    expect(screen.queryByTestId("sports-refresh-button")).toBeNull();
    rerender(<SportsListHeader />);
    expect(screen.queryByTestId("sports-refresh-button")).toBeNull();
  });

  it("reacts to external sports sort changes", () => {
    render(<SportsListHeader refresh={refreshState()} />);
    act(() => {
      setSportsSort("name");
    });
    expect(
      screen.getByTestId("sports-col-name").getAttribute("aria-sort"),
    ).toBe("ascending");
  });
});
