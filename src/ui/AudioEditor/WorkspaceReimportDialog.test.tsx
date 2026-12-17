// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WorkspaceReimportDialog } from "./WorkspaceReimportDialog";

describe("WorkspaceReimportDialog", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it("renders a blocking Reimporting... modal with progress and no dismiss controls", () => {
    const onRetry = vi.fn();
    render(
      <WorkspaceReimportDialog
        status="loading"
        percent={42.4}
        error={null}
        onRetry={onRetry}
      />,
    );
    const dialog = screen.getByRole("dialog", {
      name: "Reimporting workspace files",
    });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByText("Reimporting...")).toBeInTheDocument();
    const progress = screen.getByRole("progressbar", {
      name: "Reimport progress",
    });
    expect(progress).toHaveAttribute("aria-valuenow", "42");
    expect(progress).toHaveAttribute("aria-valuemin", "0");
    expect(progress).toHaveAttribute("aria-valuemax", "100");
    expect(screen.getByText("42%")).toBeInTheDocument();
    expect(screen.queryByRole("button")).toBeNull();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();

    const escape = new KeyboardEvent("keydown", {
      key: "Escape",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(escape);
    expect(escape.defaultPrevented).toBe(true);
  });

  it("shows the failure message with a Retry button and no cancel", () => {
    const onRetry = vi.fn();
    render(
      <WorkspaceReimportDialog
        status="error"
        percent={25}
        error="src-271: Drive denied access (403)"
        onRetry={onRetry}
      />,
    );
    const dialog = screen.getByRole("dialog", { name: "Reimport failed" });
    expect(dialog).toHaveAttribute("aria-modal", "true");
    expect(screen.getByRole("alert")).toHaveTextContent(
      "src-271: Drive denied access (403)",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Close" })).toBeNull();
  });
});
