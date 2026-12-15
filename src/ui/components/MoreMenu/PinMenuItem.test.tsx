// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TFunction } from "i18next";
import { PinMenuItem } from "./PinMenuItem";

const mocks = vi.hoisted(() => ({
  pinItem: vi.fn(),
  unpinItem: vi.fn(),
  usePinnedIds: vi.fn(),
  captureError: vi.fn(),
  showErrorToast: vi.fn(),
}));

vi.mock("../../../hooks/usePinnedIds", () => ({
  usePinnedIds: mocks.usePinnedIds,
}));
vi.mock("../../../utils/pins", () => ({
  pinItem: mocks.pinItem,
  unpinItem: mocks.unpinItem,
}));
vi.mock("../../../utils/errorLog", () => ({
  captureError: mocks.captureError,
}));
vi.mock("../../../utils/simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
  showSuccessToast: vi.fn(),
}));

const t = ((key: string) => key) as unknown as TFunction;

function renderItem(
  over: Partial<React.ComponentProps<typeof PinMenuItem>> = {},
) {
  const props = {
    itemId: "drive_track-1",
    setIsOpen: vi.fn(),
    onClose: vi.fn(),
    t,
    ...over,
  };
  render(<PinMenuItem {...props} />);
  return props;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.usePinnedIds.mockReturnValue(new Set<string>());
  mocks.pinItem.mockResolvedValue(true);
  mocks.unpinItem.mockResolvedValue(true);
});

afterEach(() => {
  cleanup();
});

describe("PinMenuItem", () => {
  it("renders Pin to top for an unpinned item and nothing else", () => {
    renderItem();

    expect(screen.getByRole("menuitem", { name: "pin_to_top" })).toBeTruthy();
    expect(
      screen.queryByRole("menuitem", { name: "unpin_from_top" }),
    ).toBeNull();
  });

  it("renders Unpin from top when the item id is pinned", () => {
    mocks.usePinnedIds.mockReturnValue(new Set(["drive_track-1"]));
    renderItem();

    expect(
      screen.getByRole("menuitem", { name: "unpin_from_top" }),
    ).toBeTruthy();
    expect(screen.queryByRole("menuitem", { name: "pin_to_top" })).toBeNull();
  });

  it("pins the item, closes the menu, and calls onClose on success", async () => {
    const props = renderItem();

    fireEvent.click(screen.getByRole("menuitem", { name: "pin_to_top" }));

    await waitFor(() => {
      expect(mocks.pinItem).toHaveBeenCalledWith("drive_track-1");
    });
    expect(mocks.unpinItem).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(props.setIsOpen).toHaveBeenCalledWith(false);
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("unpins a pinned item and closes the menu", async () => {
    mocks.usePinnedIds.mockReturnValue(new Set(["drive_track-1"]));
    const props = renderItem();

    fireEvent.click(screen.getByRole("menuitem", { name: "unpin_from_top" }));

    await waitFor(() => {
      expect(mocks.unpinItem).toHaveBeenCalledWith("drive_track-1");
    });
    expect(mocks.pinItem).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(props.setIsOpen).toHaveBeenCalledWith(false);
    });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the menu open when the pin write returns false", async () => {
    mocks.pinItem.mockResolvedValue(false);
    const props = renderItem();

    fireEvent.click(screen.getByRole("menuitem", { name: "pin_to_top" }));

    await waitFor(() => {
      expect(mocks.pinItem).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(
        screen
          .getByRole("menuitem", { name: "pin_to_top" })
          .getAttribute("aria-disabled"),
      ).toBeNull();
    });
    expect(props.setIsOpen).not.toHaveBeenCalled();
    expect(props.onClose).not.toHaveBeenCalled();
  });

  it("guards against a double click while the pin write is in flight", async () => {
    let resolvePin: ((ok: boolean) => void) | undefined;
    mocks.pinItem.mockImplementation(
      () =>
        new Promise<boolean>((resolve) => {
          resolvePin = resolve;
        }),
    );
    const props = renderItem();
    const row = screen.getByRole("menuitem", { name: "pin_to_top" });

    fireEvent.click(row);
    fireEvent.click(row);

    expect(mocks.pinItem).toHaveBeenCalledTimes(1);
    expect(row.getAttribute("aria-disabled")).toBe("true");

    resolvePin?.(true);
    await waitFor(() => {
      expect(props.setIsOpen).toHaveBeenCalledWith(false);
    });
    expect(mocks.pinItem).toHaveBeenCalledTimes(1);
  });

  it("shows the localized error toast if the pin call unexpectedly rejects", async () => {
    mocks.pinItem.mockRejectedValue(new Error("boom"));
    const props = renderItem();

    fireEvent.click(screen.getByRole("menuitem", { name: "pin_to_top" }));

    await waitFor(() => {
      expect(mocks.captureError).toHaveBeenCalledWith(
        expect.objectContaining({
          level: "error",
          source: "MoreMenu",
        }),
      );
    });
    expect(mocks.showErrorToast).toHaveBeenCalledWith("pin_failed");
    expect(props.setIsOpen).not.toHaveBeenCalled();
  });

  it.each([
    ["empty", ""],
    ["blank", "   "],
    ["undefined", undefined],
  ])("renders nothing for an %s item id", (_label, itemId) => {
    renderItem({ itemId });

    expect(screen.queryAllByRole("menuitem")).toHaveLength(0);
  });
});
