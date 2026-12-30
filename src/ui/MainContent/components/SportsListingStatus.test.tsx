// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { SportsListingRefreshState } from "../../../hooks/useSportsListingRefresh";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import {
  SportsHeaderRefresh,
  SportsListingStatus,
} from "./SportsListingStatus";

function state(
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

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe("SportsListingStatus", () => {
  it("renders nothing while inactive or idle", () => {
    const { rerender } = render(
      <SportsListingStatus refresh={state({ active: false })} />,
    );
    expect(screen.queryByTestId("sports-listing-status")).toBeNull();
    rerender(<SportsListingStatus refresh={state()} />);
    expect(screen.queryByTestId("sports-listing-status")).toBeNull();
  });

  it("shows loading and refreshing states with a spinner", () => {
    const { rerender } = render(
      <SportsListingStatus refresh={state({ loading: true })} />,
    );
    expect(
      screen.getByTestId("sports-listing-status").textContent,
    ).toContain("sports.loading");
    rerender(<SportsListingStatus refresh={state({ refreshing: true })} />);
    expect(
      screen.getByTestId("sports-listing-status").textContent,
    ).toContain("sports.refreshing");
    expect(
      screen
        .getByTestId("sports-listing-status")
        .querySelector(".animate-spin"),
    ).not.toBeNull();
  });

  it("shows the error state with a retry button", () => {
    const retry = vi.fn();
    render(<SportsListingStatus refresh={state({ error: true, retry })} />);
    expect(
      screen.getByTestId("sports-listing-status").textContent,
    ).toContain("sports.load_failed");
    fireEvent.click(screen.getByText("common.retry"));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("renders the headers refresh button only when active and disables it while busy", () => {
    const refreshNow = vi.fn();
    const { rerender } = render(
      <SportsHeaderRefresh refresh={state({ refreshNow })} />,
    );
    const button = screen.getByTestId("sports-refresh-button");
    fireEvent.click(button);
    expect(refreshNow).toHaveBeenCalledTimes(1);
    rerender(
      <SportsHeaderRefresh refresh={state({ loading: true, refreshNow })} />,
    );
    expect(
      screen.getByTestId("sports-refresh-button").hasAttribute("disabled"),
    ).toBe(true);
    rerender(
      <SportsHeaderRefresh refresh={state({ active: false, refreshNow })} />,
    );
    expect(screen.queryByTestId("sports-refresh-button")).toBeNull();
  });
});
