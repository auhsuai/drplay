// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useHhpandaListingRefresh } from "../../../hooks/useHhpandaListingRefresh";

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
vi.mock("../../../hooks/useHhpandaListingRefresh", () => ({
  useHhpandaListingRefresh: vi.fn(),
}));

import { HhpandaListingStatus } from "./HhpandaListingStatus";

const mockedHook = vi.mocked(useHhpandaListingRefresh);

function state(
  overrides: Partial<ReturnType<typeof useHhpandaListingRefresh>> = {},
): ReturnType<typeof useHhpandaListingRefresh> {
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

describe("HhpandaListingStatus refresh control", () => {
  it("renders nothing outside HHPanda folders", () => {
    mockedHook.mockReturnValue(state({ active: false }));
    render(<HhpandaListingStatus currentFolderId="root-A" />);
    expect(screen.queryByTestId("hhpanda-listing-status")).toBeNull();
    expect(screen.queryByTestId("hhpanda-refresh-button")).toBeNull();
  });

  it("shows an accessible refresh button even when idle and calls refreshNow", () => {
    const refreshNow = vi.fn();
    mockedHook.mockReturnValue(state({ refreshNow }));
    render(<HhpandaListingStatus currentFolderId="hhpanda" />);
    const button = screen.getByTestId("hhpanda-refresh-button");
    expect(button.getAttribute("aria-label")).toBe("hhpanda.refresh");
    expect(button.getAttribute("title")).toBe("hhpanda.refresh");
    expect(button.hasAttribute("disabled")).toBe(false);
    fireEvent.click(button);
    expect(refreshNow).toHaveBeenCalledTimes(1);
    expect(screen.queryByText("hhpanda.loading")).toBeNull();
  });

  it("disables the button and shows a spinner while refreshing", () => {
    mockedHook.mockReturnValue(state({ refreshing: true }));
    render(<HhpandaListingStatus currentFolderId="hhpanda" />);
    const button = screen.getByTestId("hhpanda-refresh-button");
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(screen.getByTestId("hhpanda-listing-status").textContent).toContain(
      "hhpanda.refreshing",
    );
    expect(button.querySelector(".animate-spin")).not.toBeNull();
  });

  it("keeps the loading indicator and retryable error state", () => {
    mockedHook.mockReturnValue(state({ loading: true }));
    const view = render(<HhpandaListingStatus currentFolderId="hhpanda" />);
    expect(view.getByText("hhpanda.loading")).toBeTruthy();
    view.unmount();

    const retry = vi.fn();
    mockedHook.mockReturnValue(state({ error: true, retry }));
    render(<HhpandaListingStatus currentFolderId="hhpanda" />);
    expect(screen.getByText("hhpanda.load_failed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });
});
