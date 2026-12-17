// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RetentionNoticeDialog } from "./RetentionNoticeDialog";

describe("RetentionNoticeDialog", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("explains cleanup, with OK/Cancel and Don't show again on the same row", () => {
    const onClose = vi.fn();
    render(<RetentionNoticeDialog onClose={onClose} />);
    const dialog = screen.getByRole("dialog", {
      name: "Workspace cleanup notice",
    });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(dialog).toHaveTextContent(/DrPlay/i);
    expect(dialog).toHaveTextContent(/Editor settings/i);
    const checkbox = screen.getByRole("checkbox", {
      name: "Don't show again",
    });
    const ok = screen.getByRole("button", { name: "OK" });
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(checkbox).not.toBeChecked();
    const checkboxLabel = checkbox.closest("label");
    expect(checkboxLabel?.parentElement).toBe(ok.parentElement);
    expect(cancel.parentElement).toBe(ok.parentElement);

    fireEvent.click(ok);
    expect(onClose).toHaveBeenLastCalledWith(false);
  });

  it("persists the Don't show again checkbox on both OK and Cancel", () => {
    const onClose = vi.fn();
    render(<RetentionNoticeDialog onClose={onClose} />);
    const checkbox = screen.getByRole("checkbox", {
      name: "Don't show again",
    });
    fireEvent.click(checkbox);
    expect(checkbox).toBeChecked();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onClose).toHaveBeenLastCalledWith(true);

    cleanup();
    onClose.mockClear();
    render(<RetentionNoticeDialog onClose={onClose} />);
    fireEvent.click(screen.getByRole("checkbox", { name: "Don't show again" }));
    fireEvent.click(screen.getByRole("checkbox", { name: "Don't show again" }));
    fireEvent.click(screen.getByRole("button", { name: "OK" }));
    expect(onClose).toHaveBeenLastCalledWith(false);
  });
});
