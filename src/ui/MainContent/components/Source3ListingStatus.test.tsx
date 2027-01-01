// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useSource3ListingRefresh } from "../../../hooks/useSource3ListingRefresh";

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
vi.mock("../../../hooks/useSource3ListingRefresh", () => ({
  useSource3ListingRefresh: vi.fn(),
}));

import { Source3ListingStatus } from "./Source3ListingStatus";

const mockedHook = vi.mocked(useSource3ListingRefresh);

function state(
  overrides: Partial<ReturnType<typeof useSource3ListingRefresh>> = {},
): ReturnType<typeof useSource3ListingRefresh> {
  return {
    active: true,
    loading: false,
    error: false,
    unopenable: false,
    openFailed: false,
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

describe("Source3ListingStatus body status", () => {
  it("renders nothing outside source3 folders or while idle", () => {
    mockedHook.mockReturnValue(state({ active: false }));
    const view = render(<Source3ListingStatus currentFolderId="root-A" />);
    expect(screen.queryByTestId("source3-listing-status")).toBeNull();
    view.rerender(<Source3ListingStatus refresh={state()} />);
    expect(screen.queryByTestId("source3-listing-status")).toBeNull();
    expect(screen.queryByText("source3.loading")).toBeNull();
    expect(screen.queryByText("source3.refreshing")).toBeNull();
  });

  it("renders nothing while loading or refreshing", () => {
    mockedHook.mockReturnValue(state({ refreshing: true }));
    const view = render(<Source3ListingStatus currentFolderId="source3" />);
    expect(screen.queryByTestId("source3-listing-status")).toBeNull();
    expect(screen.queryByText("source3.refreshing")).toBeNull();
    view.rerender(<Source3ListingStatus refresh={state({ loading: true })} />);
    expect(screen.queryByTestId("source3-listing-status")).toBeNull();
    expect(screen.queryByText("source3.loading")).toBeNull();
  });

  it("shows the error state with a retry button", () => {
    const retry = vi.fn();
    render(<Source3ListingStatus refresh={state({ error: true, retry })} />);
    expect(screen.getByTestId("source3-listing-status").textContent).toContain(
      "source3.load_failed",
    );
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("shows a clear unopenable message without a retry button", () => {
    render(
      <Source3ListingStatus
        refresh={state({ unopenable: true, error: true })}
      />,
    );
    expect(screen.getByText("source3.show_unopenable")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "common.retry" })).toBeNull();
  });

  it("shows a clear open-failed message with a retry button", () => {
    const retry = vi.fn();
    render(
      <Source3ListingStatus
        refresh={state({ error: true, openFailed: true, retry })}
      />,
    );
    expect(screen.getByText("source3.show_open_failed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("renders the supplied shared refresh state without connecting a second hook", () => {
    render(<Source3ListingStatus refresh={state({ error: true })} />);
    expect(screen.getByTestId("source3-listing-status").textContent).toContain(
      "source3.load_failed",
    );
    expect(mockedHook).not.toHaveBeenCalled();
  });
});
