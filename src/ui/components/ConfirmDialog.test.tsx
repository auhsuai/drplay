// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ConfirmDialog } from "./ConfirmDialog";
import type { ConfirmDialogProps } from "./ConfirmDialog";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string) => (key === "common.close" ? "Close" : key),
  }),
}));

const TITLE = "Use these folders as your roots?";
const BODY = "You have selected 2 folders.";

afterEach(() => {
  cleanup();
});

function renderDialog(overrides: Partial<ConfirmDialogProps> = {}) {
  const onClose = vi.fn();
  const onConfirm = vi.fn();
  const props: ConfirmDialogProps = {
    isOpen: true,
    title: TITLE,
    body: BODY,
    confirmLabel: "Confirm",
    cancelLabel: "Cancel",
    onClose,
    onConfirm,
    isOperating: false,
    ...overrides,
  };
  const view = render(<ConfirmDialog {...props} />);
  return { ...view, props, onClose, onConfirm };
}

function backdropOf(dialog: HTMLElement): HTMLElement {
  const backdrop = dialog.parentElement;
  if (!backdrop) throw new Error("dialog has no backdrop");
  return backdrop;
}

describe("ConfirmDialog", () => {
  it("renders the title and body", () => {
    renderDialog();

    const dialog = screen.getByRole("dialog", { name: TITLE });
    expect(dialog).toBeTruthy();
    expect(screen.getByText(BODY)).toBeTruthy();
  });

  it("shows the commit error when one is provided", () => {
    renderDialog({ errorMessage: "Couldn't save your root folders." });

    expect(screen.getByRole("alert").textContent).toBe(
      "Couldn't save your root folders.",
    );
  });

  it("moves initial focus to Cancel", () => {
    renderDialog();

    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
  });

  it("calls onConfirm when Confirm is clicked", () => {
    const { onConfirm } = renderDialog();

    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));

    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("closes on Escape", () => {
    const { onClose } = renderDialog();

    fireEvent.keyDown(window, { key: "Escape" });

    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes on a backdrop click but not on a click inside the dialog", () => {
    const { onClose } = renderDialog();
    const dialog = screen.getByRole("dialog", { name: TITLE });

    fireEvent.click(screen.getByText(BODY));
    expect(onClose).not.toHaveBeenCalled();

    fireEvent.click(backdropOf(dialog));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("disables both actions while operating and ignores Escape and backdrop", () => {
    const { onClose, onConfirm } = renderDialog({ isOperating: true });
    const dialog = screen.getByRole("dialog", { name: TITLE });

    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Confirm" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();

    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(backdropOf(dialog));

    expect(onClose).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("renders nothing while closed", () => {
    renderDialog({ isOpen: false });

    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

// The countdown is opt-in: it exists so a caller can stop a destructive-looking
// choice from being clicked before the user has read the dialog. Every test here
// therefore also pins the "no prop = old behaviour" case, because a regression
// that started a timer for every ConfirmDialog would break the other call sites.
describe("ConfirmDialog countdown", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // One act per second: each tick reschedules the timeout from an effect, and a
  // single 5000 ms jump would run only the first (not yet scheduled) one.
  function tickSeconds(count: number) {
    for (let index = 0; index < count; index++) {
      act(() => {
        vi.advanceTimersByTime(1000);
      });
    }
  }

  it("counts down in the confirm label and drops the number at zero", () => {
    renderDialog({ countdownSeconds: 5 });

    expect(screen.getByRole("button", { name: "Confirm (5)" })).toBeDisabled();

    tickSeconds(1);
    expect(screen.getByRole("button", { name: "Confirm (4)" })).toBeDisabled();

    tickSeconds(4);
    const confirm = screen.getByRole("button", { name: "Confirm" });
    expect(confirm).toBeEnabled();
    expect(confirm.textContent).toBe("Confirm");
  });

  it("blocks Confirm, Cancel, Close, Escape and the backdrop while counting", () => {
    const { onClose, onConfirm } = renderDialog({ countdownSeconds: 5 });
    const dialog = screen.getByRole("dialog", { name: TITLE });

    expect(screen.getByRole("button", { name: "Confirm (5)" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Confirm (5)" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(backdropOf(dialog));

    expect(onConfirm).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("re-enables every action once the countdown is over", () => {
    const { onClose, onConfirm } = renderDialog({ countdownSeconds: 5 });
    tickSeconds(5);

    expect(screen.getByRole("button", { name: "Confirm" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Close" })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);

    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps the old behaviour and starts no timer without the prop", () => {
    const { onClose, onConfirm } = renderDialog();

    const confirm = screen.getByRole("button", { name: "Confirm" });
    expect(confirm).toBeEnabled();
    expect(confirm.textContent).toBe("Confirm");

    // A render may leave React's own one-shot scheduler tick behind in jsdom;
    // draining it must leave NOTHING (a countdown would have rescheduled).
    act(() => {
      vi.advanceTimersByTime(10_000);
    });
    expect(vi.getTimerCount()).toBe(0);
    expect(confirm.textContent).toBe("Confirm");
    expect(confirm).toBeEnabled();

    fireEvent.click(confirm);
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("restarts the countdown when the dialog is reopened", () => {
    const { rerender, props } = renderDialog({ countdownSeconds: 5 });
    tickSeconds(2);
    expect(screen.getByRole("button", { name: "Confirm (3)" })).toBeTruthy();

    rerender(<ConfirmDialog {...props} isOpen={false} />);
    expect(screen.queryByRole("dialog")).toBeNull();
    // A closed dialog must not keep a tick alive.
    expect(vi.getTimerCount()).toBe(0);

    rerender(<ConfirmDialog {...props} isOpen={true} />);
    expect(screen.getByRole("button", { name: "Confirm (5)" })).toBeDisabled();
  });
});
