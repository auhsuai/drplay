// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { showInfoToast, showSuccessToast } from "./simpleToast";

describe("simpleToast action buttons", () => {
  beforeEach(() => {
    document.body.innerHTML = '<div id="content-area"></div>';
    vi.useFakeTimers();
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.useRealTimers();
  });

  it("renders an action button and calls its handler on click", () => {
    const onClick = vi.fn();
    showSuccessToast("Saved", {
      actions: [{ label: "Undo", onClick }],
    });

    const button =
      document.querySelector<HTMLButtonElement>(".app-toast-action");
    expect(button?.textContent).toBe("Undo");
    button?.click();
    expect(onClick).toHaveBeenCalledTimes(1);
    expect(document.querySelector(".app-toast")).toBeNull();
  });

  it("renders multiple actions and dismisses the toast after one is picked", () => {
    const watch = vi.fn();
    const open = vi.fn();
    showInfoToast("Done", {
      actions: [
        { label: "Watch now", onClick: watch },
        { label: "Open folder", onClick: open },
      ],
    });

    const buttons = Array.from(
      document.querySelectorAll<HTMLButtonElement>(".app-toast-action"),
    );
    expect(buttons.map((b) => b.textContent)).toEqual([
      "Watch now",
      "Open folder",
    ]);
    buttons[1]?.click();
    expect(open).toHaveBeenCalledTimes(1);
    expect(watch).not.toHaveBeenCalled();
    expect(document.querySelector(".app-toast")).toBeNull();
  });

  it("keeps default duration when actions are present", () => {
    showSuccessToast("Saved", {
      actions: [{ label: "Undo", onClick: vi.fn() }],
    });
    vi.advanceTimersByTime(3000);
    expect(document.querySelector(".app-toast")).not.toBeNull();
    vi.advanceTimersByTime(200);
    expect(document.querySelector(".app-toast")).toBeNull();
  });
});
