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

  it("portals its full-window backdrop to document.body above transformed editor ancestors", () => {
    const { container } = render(
      <div
        data-testid="transformed-editor"
        style={{ transform: "translate3d(0, 0, 0)" }}
      >
        <RetentionNoticeDialog onClose={vi.fn()} />
      </div>,
    );
    const dialog = screen.getByRole("dialog", {
      name: "Workspace cleanup notice",
    });
    const backdrop = dialog.parentElement as HTMLElement;
    expect(backdrop.parentElement).toBe(document.body);
    expect(container.querySelector('[role="dialog"]')).toBeNull();
    const tokens = backdrop.className.split(/\s+/);
    expect(tokens).toEqual(expect.arrayContaining(["fixed", "inset-0"]));
    expect(tokens).not.toContain("pointer-events-none");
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
