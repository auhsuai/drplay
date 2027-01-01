// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useSieutamphimListingRefresh } from "../../../hooks/useSieutamphimListingRefresh";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown> | string) =>
      typeof options === "string"
        ? options
        : options && "count" in options
          ? `${key}:${String(options.count)}`
          : key,
  }),
}));
vi.mock("../../../hooks/useSieutamphimListingRefresh", () => ({
  useSieutamphimListingRefresh: vi.fn(),
}));

import {
  SieutamphimHeaderRefresh,
  SieutamphimListingStatus,
} from "./SieutamphimListingStatus";

const mockedHook = vi.mocked(useSieutamphimListingRefresh);

function state(
  overrides: Partial<ReturnType<typeof useSieutamphimListingRefresh>> = {},
): ReturnType<typeof useSieutamphimListingRefresh> {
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

describe("SieutamphimListingStatus body status", () => {
  it("renders nothing outside SieuTamPhim folders", () => {
    mockedHook.mockReturnValue(state({ active: false }));
    render(<SieutamphimListingStatus currentFolderId="root-A" />);
    expect(screen.queryByTestId("stp-listing-status")).toBeNull();
    expect(screen.queryByTestId("stp-refresh-button")).toBeNull();
  });

  it("renders nothing while idle", () => {
    mockedHook.mockReturnValue(state());
    render(<SieutamphimListingStatus currentFolderId="sieutamphim" />);
    expect(screen.queryByTestId("stp-listing-status")).toBeNull();
  });

  it("renders nothing while refreshing or loading", () => {
    mockedHook.mockReturnValue(state({ refreshing: true }));
    const view = render(
      <SieutamphimListingStatus currentFolderId="sieutamphim" />,
    );
    expect(screen.queryByTestId("stp-listing-status")).toBeNull();
    expect(screen.queryByText("stp.refreshing")).toBeNull();
    view.rerender(
      <SieutamphimListingStatus refresh={state({ loading: true })} />,
    );
    expect(screen.queryByTestId("stp-listing-status")).toBeNull();
    expect(screen.queryByText("stp.loading")).toBeNull();
  });

  it("shows a retryable error", () => {
    const retry = vi.fn();
    render(
      <SieutamphimListingStatus refresh={state({ error: true, retry })} />,
    );
    expect(screen.getByText("stp.load_failed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("shows a clear unopenable message without a retry button", () => {
    render(
      <SieutamphimListingStatus
        refresh={state({ unopenable: true, error: true })}
      />,
    );
    expect(screen.getByText("stp.show_unopenable")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "common.retry" })).toBeNull();
  });

  it("shows a clear open-failed message with a retry button", () => {
    const retry = vi.fn();
    render(
      <SieutamphimListingStatus
        refresh={state({ error: true, openFailed: true, retry })}
      />,
    );
    expect(screen.getByText("stp.show_open_failed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });
});

describe("SieutamphimHeaderRefresh header control", () => {
  it("renders nothing when inactive", () => {
    render(<SieutamphimHeaderRefresh refresh={state({ active: false })} />);
    expect(screen.queryByTestId("stp-refresh-button")).toBeNull();
  });

  it("calls refreshNow and disables while busy", () => {
    const refreshNow = vi.fn();
    const view = render(
      <SieutamphimHeaderRefresh refresh={state({ refreshNow })} />,
    );
    const button = screen.getByTestId("stp-refresh-button");
    expect(button.getAttribute("aria-label")).toBe("stp.refresh");
    expect(button.getAttribute("title")).toBe("stp.refresh");
    fireEvent.click(button);
    expect(refreshNow).toHaveBeenCalledTimes(1);
    view.rerender(
      <SieutamphimHeaderRefresh
        refresh={state({ refreshing: true, refreshNow })}
      />,
    );
    expect(
      screen.getByTestId("stp-refresh-button").hasAttribute("disabled"),
    ).toBe(true);
    expect(
      screen.getByTestId("stp-refresh-button").querySelector(".animate-spin"),
    ).not.toBeNull();
  });
});
