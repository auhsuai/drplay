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

import {
  HhpandaHeaderRefresh,
  HhpandaListingStatus,
} from "./HhpandaListingStatus";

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

describe("HhpandaListingStatus body status", () => {
  it("renders nothing outside HHPanda folders", () => {
    mockedHook.mockReturnValue(state({ active: false }));
    render(<HhpandaListingStatus currentFolderId="root-A" />);
    expect(screen.queryByTestId("hhpanda-listing-status")).toBeNull();
    expect(screen.queryByTestId("hhpanda-refresh-button")).toBeNull();
  });

  it("renders nothing while idle (no status message, no body refresh button)", () => {
    mockedHook.mockReturnValue(state());
    render(<HhpandaListingStatus currentFolderId="hhpanda" />);
    expect(screen.queryByTestId("hhpanda-listing-status")).toBeNull();
    expect(screen.queryByTestId("hhpanda-refresh-button")).toBeNull();
    expect(screen.queryByText("hhpanda.loading")).toBeNull();
    expect(screen.queryByText("hhpanda.refreshing")).toBeNull();
  });

  it("shows the refreshing message and spinner but no body refresh button", () => {
    mockedHook.mockReturnValue(state({ refreshing: true }));
    render(<HhpandaListingStatus currentFolderId="hhpanda" />);
    expect(screen.queryByTestId("hhpanda-refresh-button")).toBeNull();
    const status = screen.getByTestId("hhpanda-listing-status");
    expect(status.textContent).toContain("hhpanda.refreshing");
    expect(status.querySelector(".animate-spin")).not.toBeNull();
  });

  it("keeps the loading indicator without a body refresh button", () => {
    mockedHook.mockReturnValue(state({ loading: true }));
    render(<HhpandaListingStatus currentFolderId="hhpanda" />);
    expect(screen.queryByTestId("hhpanda-refresh-button")).toBeNull();
    expect(screen.getByText("hhpanda.loading")).toBeTruthy();
  });

  it("keeps the retryable error state without a body refresh button", () => {
    const retry = vi.fn();
    mockedHook.mockReturnValue(state({ error: true, retry }));
    render(<HhpandaListingStatus currentFolderId="hhpanda" />);
    expect(screen.queryByTestId("hhpanda-refresh-button")).toBeNull();
    expect(screen.getByText("hhpanda.load_failed")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "common.retry" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("renders the supplied shared refresh state without connecting a second hook", () => {
    render(<HhpandaListingStatus refresh={state({ refreshing: true })} />);
    expect(screen.getByTestId("hhpanda-listing-status").textContent).toContain(
      "hhpanda.refreshing",
    );
    expect(mockedHook).not.toHaveBeenCalled();
  });
});

describe("HhpandaHeaderRefresh header control", () => {
  it("renders nothing outside HHPanda folders", () => {
    mockedHook.mockReturnValue(state({ active: false }));
    render(<HhpandaHeaderRefresh currentFolderId="root-A" />);
    expect(screen.queryByTestId("hhpanda-refresh-button")).toBeNull();
  });

  it("shows an accessible refresh button even when idle and calls refreshNow", () => {
    const refreshNow = vi.fn();
    mockedHook.mockReturnValue(state({ refreshNow }));
    render(<HhpandaHeaderRefresh currentFolderId="hhpanda" />);
    const button = screen.getByTestId("hhpanda-refresh-button");
    expect(button.getAttribute("aria-label")).toBe("hhpanda.refresh");
    expect(button.getAttribute("title")).toBe("hhpanda.refresh");
    expect(button.hasAttribute("disabled")).toBe(false);
    fireEvent.click(button);
    expect(refreshNow).toHaveBeenCalledTimes(1);
    expect(button.querySelector(".animate-spin")).toBeNull();
  });

  it("disables the button and shows a spinner while refreshing", () => {
    mockedHook.mockReturnValue(state({ refreshing: true }));
    render(<HhpandaHeaderRefresh currentFolderId="hhpanda" />);
    const button = screen.getByTestId("hhpanda-refresh-button");
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(button.querySelector(".animate-spin")).not.toBeNull();
  });

  it("disables the button while loading (busy)", () => {
    mockedHook.mockReturnValue(state({ loading: true }));
    render(<HhpandaHeaderRefresh currentFolderId="hhpanda" />);
    const button = screen.getByTestId("hhpanda-refresh-button");
    expect(button.hasAttribute("disabled")).toBe(true);
    expect(button.querySelector(".animate-spin")).toBeNull();
  });

  it("uses the supplied shared refresh state without connecting a hook", () => {
    const refreshNow = vi.fn();
    render(<HhpandaHeaderRefresh refresh={state({ refreshNow })} />);
    fireEvent.click(screen.getByTestId("hhpanda-refresh-button"));
    expect(refreshNow).toHaveBeenCalledTimes(1);
    expect(mockedHook).not.toHaveBeenCalled();
  });
});
