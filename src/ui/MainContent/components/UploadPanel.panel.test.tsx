// @vitest-environment jsdom
import {
  copy,
  MB,
  job,
  expandDetails,
  renderPanel,
  t,
  type PanelProps,
} from "./testUtils";
// UploadPanel: one row per job, a live bar, per-job controls, and closing the
// panel NEVER stops the transfer (both FABs reopen it while the queue keeps
// draining). P8 also pinned the panel to a non-modal `role="region"`, made the
// bars meaningful (only while bytes move), and added the armed "Cancel all".
import { describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { UploadPanel } from "./UploadPanel";
import {
  cancelJob,
  pauseJob,
  resumeJob,
  retryJob,
} from "../../../utils/uploadQueue";
import en from "../../../locales/en/translation.json";

describe("UploadPanel", () => {
  it("renders the empty state when the queue has no job", () => {
    renderPanel();
    expect(screen.getByTestId("upload-panel-empty").textContent).toBe(
      en.upload.queue_empty,
    );
  });

  it("renders one row per job with its status", () => {
    renderPanel({
      jobs: [
        job({ id: "run", status: "uploading", uploaded: 500 }),
        job({ id: "ok", status: "succeeded", uploaded: 1000 }),
        job({ id: "bad", status: "failed" }),
      ],
    });

    expect(screen.getByTestId("upload-job-run").dataset.status).toBe(
      "uploading",
    );
    expect(screen.getByTestId("upload-job-ok").dataset.status).toBe(
      "succeeded",
    );
    expect(screen.getByTestId("upload-job-bad").dataset.status).toBe("failed");
    // The header count carries its unit instead of a bare "1 of 3".
    expect(screen.getByTestId("upload-panel-count").textContent).toBe(
      copy("upload.count", { done: 1, count: 3 }),
    );
  });

  it("shows the sent/total bytes and a 50% progressbar for a running job", () => {
    renderPanel({ jobs: [job({ id: "run", uploaded: 500, total: 1000 })] });

    const bar = screen.getByTestId("upload-job-run-progress");
    expect(bar.getAttribute("role")).toBe("progressbar");
    expect(bar.getAttribute("aria-valuenow")).toBe("50");
    const row = screen.getByTestId("upload-job-run");
    expect(within(row).getByText("50%")).toBeTruthy();
    expect(within(row).getByText("500 B / 1000 B")).toBeTruthy();
  });

  it("renders a row progressbar only while the job can still move", () => {
    renderPanel({
      jobs: [
        job({ id: "run", status: "uploading", uploaded: 500 }),
        job({ id: "hold", status: "paused", uploaded: 500 }),
        job({ id: "wait", status: "queued", uploaded: 0 }),
        job({ id: "ok", status: "succeeded", uploaded: 1000 }),
        job({ id: "bad", status: "failed", uploaded: 0 }),
        job({ id: "gone", status: "cancelled", uploaded: 100 }),
      ],
    });

    expect(screen.getByTestId("upload-job-run-progress")).toBeTruthy();
    expect(screen.getByTestId("upload-job-hold-progress")).toBeTruthy();
    // A settled row used to keep a full-width rail that read as a divider.
    for (const id of ["wait", "ok", "bad", "gone"]) {
      expect(screen.queryByTestId(`upload-job-${id}-progress`)).toBeNull();
    }
  });

  it("picks each row's icon from the file's MIME type", () => {
    renderPanel({
      jobs: [
        job({ id: "song", mimeType: "audio/mpeg" }),
        job({ id: "clip", mimeType: "video/mp4" }),
        job({ id: "doc", mimeType: "application/pdf" }),
      ],
    });

    const glyph = (id: string) =>
      screen.getByTestId(`upload-job-${id}`).querySelector("svg");

    expect(glyph("song")?.getAttribute("class")).toContain("lucide-music");
    expect(glyph("clip")?.getAttribute("class")).toContain("lucide-film");
    expect(glyph("doc")?.getAttribute("class")).toContain("lucide-file");
    // Decorative: the file name next to it is the accessible text.
    expect(glyph("song")?.getAttribute("aria-hidden")).toBe("true");
  });

  it("states a finished row's size once instead of 'X / X'", () => {
    const total = Math.round(44.9 * MB);
    renderPanel({
      jobs: [
        job({ id: "ok", status: "succeeded", uploaded: total, total }),
        job({ id: "gone", status: "cancelled", uploaded: 400, total }),
      ],
    });
    // P10: a settled panel collapses; the row is still one click away.
    expandDetails();

    const done = screen.getByTestId("upload-job-ok-size");
    expect(done.textContent).toBe("44.9 MB");
    expect(done.textContent).not.toContain(" / ");
    // The old row printed "44.9 MB / 44.9 MB", which reads as a glitch.
    expect(screen.queryByText("44.9 MB / 44.9 MB")).toBeNull();
    // A cancelled row reports what the file was worth, not the bytes it managed
    // to send before the user pulled the plug.
    expect(screen.getByTestId("upload-job-gone-size").textContent).toBe(
      "44.9 MB",
    );
  });

  it("shows split part progress only for jobs that report it", () => {
    renderPanel({
      jobs: [
        job({
          id: "split",
          status: "uploading",
          uploaded: 500,
          total: 1000,
          partIndex: 2,
          partCount: 5,
          driveToTelegram: {
            driveFileId: "drive-1",
            peerId: "self",
            targetName: "Saved Messages",
            accountId: "g@example.com",
          },
        }),
        job({ id: "plain", status: "uploading", uploaded: 500, total: 1000 }),
      ],
    });

    expect(screen.getByTestId("upload-job-split-part").textContent).toBe(
      copy("upload.part_progress", { index: 2, total: 5 }),
    );
    expect(screen.queryByTestId("upload-job-plain-part")).toBeNull();
  });

  it("says 'finalizing' once every byte is sent but the server is not done", () => {
    renderPanel({
      jobs: [job({ id: "run", status: "uploading", uploaded: 1000 })],
    });

    expect(screen.getByTestId("upload-job-run-status").textContent).toBe(
      en.upload.status.finalizing,
    );
    // The bar is still there (the row is not settled) and reads 100%.
    expect(
      screen
        .getByTestId("upload-job-run-progress")
        .getAttribute("aria-valuenow"),
    ).toBe("100");
  });

  it("shows the localized message for a failed job and retries it", () => {
    const failed = job({
      id: "bad",
      status: "failed",
      uploaded: 0,
      error: { code: "network", message: "network: dropped" },
      // P9: a retried file must stay in the pick it came from.
      batchId: "b1",
      folderName: "Album",
      relativePath: "Album/a.mp3",
    });
    renderPanel({ jobs: [failed] });

    expect(screen.getByTestId("upload-job-bad-error").textContent).toBe(
      en.upload.errors.network,
    );

    fireEvent.click(screen.getByTestId("upload-job-bad-retry"));

    // Retry goes through the queue so it can recover the write-only session URI
    // from the persisted row (same upload id / Drive file id).
    expect(retryJob).toHaveBeenCalledWith(failed);
  });

  it("retries every failed job through the same input mapping (batch kept)", () => {
    const first = job({
      id: "bad-1",
      status: "failed",
      uploaded: 0,
      batchId: "b1",
      folderName: "Album",
      relativePath: "Album/a.mp3",
    });
    const second = job({
      id: "bad-2",
      status: "failed",
      uploaded: 0,
      batchId: "b2",
      folderName: undefined,
      relativePath: "b.mp3",
    });
    renderPanel({ jobs: [first, second] });

    fireEvent.click(screen.getByTestId("upload-panel-retry-all"));

    // One queue retry per failed row (each keeps its own persisted row).
    expect(retryJob).toHaveBeenCalledTimes(2);
    expect(retryJob).toHaveBeenNthCalledWith(1, first);
    expect(retryJob).toHaveBeenNthCalledWith(2, second);
  });

  it("pauses a running job, resumes a paused one and cancels the rest", () => {
    renderPanel({
      jobs: [
        job({ id: "run", status: "uploading" }),
        job({ id: "hold", status: "paused" }),
        job({ id: "wait", status: "queued", uploaded: 0 }),
      ],
    });

    fireEvent.click(screen.getByTestId("upload-job-run-pause"));
    expect(pauseJob).toHaveBeenCalledWith("run");

    fireEvent.click(screen.getByTestId("upload-job-hold-resume"));
    expect(resumeJob).toHaveBeenCalledWith("hold");

    fireEvent.click(screen.getByTestId("upload-job-wait-cancel"));
    expect(cancelJob).toHaveBeenCalledWith("wait");

    // The running row offers pause + cancel, never resume.
    expect(screen.queryByTestId("upload-job-run-resume")).toBeNull();
  });

  it("shows a check instead of controls for a finished job", () => {
    renderPanel({ jobs: [job({ id: "ok", status: "succeeded" })] });
    // P10: settled -> collapsed; the row itself is unchanged once opened.
    expandDetails();

    const row = screen.getByTestId("upload-job-ok");
    expect(within(row).getByTestId("upload-job-ok-done")).toBeTruthy();
    expect(screen.queryByTestId("upload-job-ok-pause")).toBeNull();
    expect(screen.queryByTestId("upload-job-ok-cancel")).toBeNull();
  });

  it("keeps the size and status columns fixed and drops the per-row speed", () => {
    renderPanel({
      jobs: [
        job({ id: "run", uploaded: 500, speedBytesPerSec: 2 * MB }),
        job({ id: "short", uploaded: 10, total: 1000 }),
      ],
    });

    const size = screen.getByTestId("upload-job-run-size");
    expect(size.className).toContain("tabular-nums");
    expect(size.className).toContain("w-24");
    expect(size.className).toContain("shrink-0");

    const status = screen.getByTestId("upload-job-run-status");
    expect(status.className).toContain("w-[4.75rem]");
    expect(status.className).toContain("truncate");

    // The controls sit in their own fixed slot, so a row with two buttons and a
    // row with none keep the columns above in the same place.
    expect(screen.getByTestId("upload-job-run-controls").className).toContain(
      "w-14",
    );
    expect(screen.getByTestId("upload-job-short-controls").className).toContain(
      "w-14",
    );

    // The name keeps every leftover pixel, which is why the speed column left.
    const name = within(screen.getByTestId("upload-job-run")).getByTitle(
      "a.mp3",
    );
    expect(name.className).toContain("flex-1");
    expect(name.className).toContain("min-w-0");

    // The total speed still shows in the header, so nothing was lost.
    expect(
      within(screen.getByTestId("upload-job-run")).queryByText(/\/s$/),
    ).toBeNull();
  });

  it("closes without cancelling anything", () => {
    const { props } = renderPanel({
      jobs: [job({ id: "run", status: "uploading" })],
    });

    fireEvent.click(screen.getByTestId("upload-panel-close"));

    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(props.onHideFab).not.toHaveBeenCalled();
    expect(cancelJob).not.toHaveBeenCalled();
  });

  it("footer hide-fab hides the FAB without closing the panel contract or cancelling anything", () => {
    const { props } = renderPanel({
      jobs: [job({ id: "run", status: "uploading" })],
    });

    const hide = screen.getByTestId("upload-panel-hide-fab");
    expect(hide.getAttribute("aria-label")).toBe(en.upload.hide_fab);
    expect(hide.getAttribute("title")).toBe(en.upload.hide_fab);
    expect(hide.querySelector("svg.lucide-eye-off")).not.toBeNull();

    fireEvent.click(hide);

    expect(props.onHideFab).toHaveBeenCalledTimes(1);
    expect(props.onClose).not.toHaveBeenCalled();
    expect(cancelJob).not.toHaveBeenCalled();
  });

  it("hides the footer hide-FAB action when the panel was opened from a menu request", () => {
    renderPanel({
      canHideFab: false,
      jobs: [job({ id: "run", status: "uploading" })],
    });

    expect(screen.queryByTestId("upload-panel-hide-fab")).toBeNull();
    // The rest of the footer keeps working.
    expect(screen.getByTestId("upload-panel-pause-all")).toBeTruthy();
    expect(screen.getByTestId("upload-panel-cancel-all")).toBeTruthy();
  });

  it("renders the panel centred with a dimmed backdrop when the FAB is hidden", () => {
    const { props } = renderPanel({
      centered: true,
      jobs: [
        job({ id: "run", status: "uploading" }),
        job({ id: "hold", status: "paused" }),
        job({ id: "bad", status: "failed" }),
        job({ id: "ok", status: "succeeded", uploaded: 1000 }),
      ],
    });

    const backdrop = screen.getByTestId("upload-panel-backdrop");
    for (const token of [
      "fixed",
      "inset-0",
      "z-[9999]",
      "flex",
      "items-center",
      "justify-center",
      "bg-black/50",
      "backdrop-blur-sm",
      "px-4",
    ]) {
      expect(backdrop.className.split(/\s+/)).toContain(token);
    }
    const panel = screen.getByTestId("upload-panel");
    expect(panel.getAttribute("role")).toBe("region");
    expect(panel.className).not.toContain("absolute");
    expect(panel.className).not.toContain("bottom-4");
    expect(panel.className).not.toContain("left-4");
    expect(panel.className).not.toContain("right-4");

    // Every panel function stays present in the centred wrapper.
    expect(screen.getByTestId("upload-panel-close")).toBeTruthy();
    expect(screen.getByTestId("upload-panel-hide-fab")).toBeTruthy();
    expect(screen.getByTestId("upload-panel-pause-all")).toBeTruthy();
    expect(screen.getByTestId("upload-panel-resume-all")).toBeTruthy();
    expect(screen.getByTestId("upload-panel-cancel-all")).toBeTruthy();
    expect(screen.getByTestId("upload-panel-clear-finished")).toBeTruthy();
    expect(screen.getByTestId("upload-panel-retry-all")).toBeTruthy();
    expect(screen.getByTestId("upload-job-run")).toBeTruthy();

    // Clicking inside the panel does not dismiss via the backdrop.
    fireEvent.click(panel);
    expect(props.onClose).not.toHaveBeenCalled();
    // Backdrop click closes the panel only.
    fireEvent.click(backdrop);
    expect(props.onClose).toHaveBeenCalledTimes(1);
    expect(props.onHideFab).not.toHaveBeenCalled();
    expect(cancelJob).not.toHaveBeenCalled();
  });

  it("portals the centred backdrop to document.body so transformed tab ancestors cannot clip it", () => {
    const props: PanelProps = {
      open: true,
      onClose: vi.fn(),
      onHideFab: vi.fn(),
      jobs: [job({ id: "run" })],
      aggregateBytesPerSec: 0,
      t,
      centered: true,
    };
    const { container } = render(
      <div
        data-testid="transformed-tab"
        style={{ transform: "translate3d(0, 0, 0)" }}
      >
        <UploadPanel {...props} />
      </div>,
    );

    const backdrop = screen.getByTestId("upload-panel-backdrop");
    expect(backdrop.parentElement).toBe(document.body);
    expect(
      container.querySelector('[data-testid="upload-panel-backdrop"]'),
    ).toBeNull();
    const tokens = backdrop.className.split(/\s+/);
    expect(tokens).toEqual(
      expect.arrayContaining(["fixed", "inset-0", "z-[9999]"]),
    );
    expect(tokens).not.toContain("pointer-events-none");
    expect(backdrop.contains(screen.getByTestId("upload-panel"))).toBe(true);

    fireEvent.click(backdrop);
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("keeps summary, collapsed rows and the footer inside the centred panel", () => {
    renderPanel({
      centered: true,
      jobs: [
        job({ id: "ok-1", status: "succeeded", uploaded: 1000 }),
        job({ id: "ok-2", status: "succeeded", uploaded: 1000 }),
      ],
    });

    expect(screen.getByTestId("upload-panel-backdrop")).toBeTruthy();
    expect(screen.getByTestId("upload-panel-summary")).toBeTruthy();
    expandDetails();
    expect(screen.getByTestId("upload-job-ok-1")).toBeTruthy();
    expect(screen.getByTestId("upload-panel-close")).toBeTruthy();
    expect(screen.getByTestId("upload-panel-hide-fab")).toBeTruthy();
  });

  it("keeps the panel anchored with no backdrop while the FAB is visible", () => {
    renderPanel({ jobs: [job({ id: "run", status: "uploading" })] });

    expect(screen.queryByTestId("upload-panel-backdrop")).toBeNull();
    const panel = screen.getByTestId("upload-panel");
    expect(panel.className).toContain("absolute");
    expect(panel.className).toContain("left-4");
    expect(panel.className).toContain("bottom-4");
  });

  it("closes on Escape", () => {
    const { props } = renderPanel({ jobs: [job({ id: "run" })] });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(props.onClose).toHaveBeenCalledTimes(1);
  });

  it("shows the aggregate speed and the remaining time", () => {
    renderPanel({
      jobs: [job({ id: "run", uploaded: 0, total: 10 * 1024 * 1024 })],
      aggregateBytesPerSec: 1024 * 1024,
    });

    expect(screen.getByTestId("upload-panel-speed").textContent).toContain(
      `${en.upload.speed}: 1 MB/s`,
    );
    expect(screen.getByTestId("upload-panel-eta").textContent).toContain(
      `${en.upload.eta}: 0:10`,
    );
  });

  it("is a non-modal region, not a dialog", () => {
    renderPanel({ jobs: [job({ id: "run" })] });

    const panel = screen.getByTestId("upload-panel");
    expect(panel.getAttribute("role")).toBe("region");
    expect(panel.getAttribute("aria-label")).toBe(en.upload.title);
    // No backdrop, no focus trap, no aria-modal: calling it a dialog would lie.
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("renders the aggregate bar only while a job is still moving", () => {
    const { rerender } = renderPanel({
      jobs: [
        job({ id: "run", status: "uploading", uploaded: 500, total: 1000 }),
      ],
    });

    const bar = screen.getByTestId("upload-panel-progress");
    expect(bar.getAttribute("role")).toBe("progressbar");
    expect(bar.getAttribute("aria-label")).toBe(en.upload.total_progress);
    expect(bar.getAttribute("aria-valuenow")).toBe("50");

    rerender({
      jobs: [
        job({ id: "run", status: "uploading", uploaded: 500, total: 1000 }),
        job({ id: "ok", status: "succeeded", uploaded: 1000, total: 1000 }),
      ],
    });
    // Still live (25 MB of 50 MB), so the bar stays.
    expect(
      screen.getByTestId("upload-panel-progress").getAttribute("aria-valuenow"),
    ).toBe("75");

    // All terminal: a finished panel carries no bar at all.
    rerender({
      jobs: [
        job({ id: "run", status: "succeeded", uploaded: 1000, total: 1000 }),
        job({ id: "ok", status: "succeeded", uploaded: 1000, total: 1000 }),
      ],
    });
    expect(screen.queryByTestId("upload-panel-progress")).toBeNull();
  });

  it("computes the aggregate bar over bytes, not files", () => {
    // 100 MB file at 10% + nine 1 MB files at 100%: 19 MB of 109 MB.
    // Counting files would say 90%.
    renderPanel({
      jobs: [
        job({
          id: "big",
          status: "uploading",
          uploaded: 10 * MB,
          total: 100 * MB,
        }),
        ...Array.from({ length: 9 }, (_unused, index) =>
          job({
            id: `small-${String(index)}`,
            status: "succeeded",
            uploaded: MB,
            total: MB,
          }),
        ),
      ],
    });

    expect(
      screen.getByTestId("upload-panel-progress").getAttribute("aria-valuenow"),
    ).toBe("17");
  });

  it("titles the panel by state and counts with its unit", () => {
    const { rerender } = renderPanel({
      jobs: [job({ id: "run", status: "uploading" })],
    });
    expect(screen.getByTestId("upload-panel-title").textContent).toBe(
      en.upload.title_uploading,
    );

    rerender({
      jobs: [
        job({ id: "one", status: "succeeded" }),
        job({ id: "two", status: "succeeded" }),
      ],
    });
    expect(screen.getByTestId("upload-panel-title").textContent).toBe(
      copy("upload.title_done", { done: 2, count: 2 }),
    );

    rerender({
      jobs: [
        job({ id: "one", status: "succeeded" }),
        job({ id: "two", status: "failed" }),
      ],
    });
    expect(screen.getByTestId("upload-panel-title").textContent).toBe(
      copy("upload.title_partial", { done: 1, total: 2, failed: 1 }),
    );
  });

  it("requires a second click before cancelling everything", () => {
    renderPanel({
      jobs: [
        job({ id: "run", status: "uploading" }),
        job({ id: "hold", status: "paused" }),
        job({ id: "wait", status: "queued", uploaded: 0 }),
        job({ id: "ok", status: "succeeded" }),
      ],
    });

    const button = screen.getByTestId("upload-panel-cancel-all");
    expect(button.textContent).toBe(en.upload.cancel_all);

    fireEvent.click(button);

    // Armed, not executed: cancelling throws away the bytes already sent.
    expect(button.textContent).toBe(en.upload.cancel_all_confirm);
    expect(button.getAttribute("aria-label")).toBe(
      en.upload.cancel_all_confirm,
    );
    expect(cancelJob).not.toHaveBeenCalled();

    fireEvent.click(button);

    expect(cancelJob).toHaveBeenCalledTimes(3);
    expect(cancelJob).toHaveBeenCalledWith("run");
    expect(cancelJob).toHaveBeenCalledWith("hold");
    expect(cancelJob).toHaveBeenCalledWith("wait");
    // A finished job is not "active" and must not be cancelled again.
    expect(cancelJob).not.toHaveBeenCalledWith("ok");
    expect(button.textContent).toBe(en.upload.cancel_all);
  });

  it("disarms 'Cancel all' by itself after the confirm window", () => {
    vi.useFakeTimers();
    renderPanel({ jobs: [job({ id: "run", status: "uploading" })] });

    const button = screen.getByTestId("upload-panel-cancel-all");
    fireEvent.click(button);
    expect(button.textContent).toBe(en.upload.cancel_all_confirm);

    act(() => {
      vi.advanceTimersByTime(3000);
    });

    expect(button.textContent).toBe(en.upload.cancel_all);
    // The next click arms again instead of cancelling: the window had closed.
    fireEvent.click(button);
    expect(button.textContent).toBe(en.upload.cancel_all_confirm);
    expect(cancelJob).not.toHaveBeenCalled();
  });

  it("hides 'Cancel all' when nothing is left to cancel", () => {
    renderPanel({ jobs: [job({ id: "ok", status: "succeeded" })] });
    expect(screen.queryByTestId("upload-panel-cancel-all")).toBeNull();
  });

  it("announces the settled verdict once, and not on every progress tick", () => {
    const { rerender } = renderPanel({
      jobs: [job({ id: "run", status: "uploading", uploaded: 100 })],
    });

    const live = () => screen.getByTestId("upload-panel-live");
    expect(live().getAttribute("aria-live")).toBe("polite");
    expect(live().getAttribute("role")).toBe("status");
    expect(live().className).toContain("sr-only");
    expect(live().textContent).toBe("");

    // Bytes moved, status did not: the live region stays silent.
    rerender({
      jobs: [job({ id: "run", status: "uploading", uploaded: 900 })],
    });
    expect(live().textContent).toBe("");

    rerender({
      jobs: [job({ id: "run", status: "succeeded", uploaded: 1000 })],
    });
    expect(live().textContent).toBe(
      copy("upload.title_done", { done: 1, count: 1 }),
    );

    // ...and it does not repeat itself while the panel sits there.
    rerender({
      jobs: [job({ id: "run", status: "succeeded", uploaded: 1000 })],
    });
    expect(live().textContent).toBe(
      copy("upload.title_done", { done: 1, count: 1 }),
    );
  });

  it("anchors the popover toward the screen centre based on the bubble corner", () => {
    const { rerender } = renderPanel({
      jobs: [job({ id: "run", status: "uploading" })],
    });
    let panel = screen.getByTestId("upload-panel");
    expect(panel.className).toContain("left-4");
    expect(panel.className).toContain("bottom-4");
    expect(panel.className).not.toContain("right-4");

    rerender({ anchorCorner: "bottom-right" });
    panel = screen.getByTestId("upload-panel");
    expect(panel.className).toContain("right-4");
    expect(panel.className).toContain("bottom-4");
    expect(panel.className).not.toContain("left-4");
    // Never wider than the content column minus the 16px margins.
    expect(panel.className).toContain("max-w-[calc(100%_-_2rem)]");
  });

  it("shows compact waiting / active / failed counts on the summary row", () => {
    renderPanel({
      jobs: [
        job({ id: "wait-1", status: "queued", uploaded: 0, total: 1000 }),
        job({ id: "wait-2", status: "queued", uploaded: 0, total: 1000 }),
        job({ id: "run", status: "uploading", uploaded: 500, total: 1000 }),
        job({ id: "bad", status: "failed", uploaded: 0, total: 1000 }),
        job({ id: "ok", status: "succeeded", uploaded: 1000, total: 1000 }),
      ],
    });

    const row = screen.getByTestId("upload-panel-count").parentElement;
    expect(row).not.toBeNull();
    expect(screen.getByTestId("upload-stat-waiting").parentElement).toBe(row);
    expect(screen.getByTestId("upload-stat-active").parentElement).toBe(row);
    expect(screen.getByTestId("upload-stat-failed").parentElement).toBe(row);
    expect(screen.getByTestId("upload-stat-waiting").textContent).toContain(
      "2",
    );
    expect(screen.getByTestId("upload-stat-active").textContent).toContain("1");
    expect(screen.getByTestId("upload-stat-failed").textContent).toContain("1");
    expect(
      screen.getByTestId("upload-stat-waiting").getAttribute("title"),
    ).toBe(en.upload.status.queued);
    expect(screen.getByTestId("upload-stat-active").getAttribute("title")).toBe(
      en.upload.status.uploading,
    );
    expect(screen.getByTestId("upload-stat-failed").getAttribute("title")).toBe(
      copy("upload.group_failed", { count: 1 }),
    );
    // Overall progress over 1500 of 5000 bytes stays present while bytes move.
    expect(
      screen.getByTestId("upload-panel-progress").getAttribute("aria-valuenow"),
    ).toBe("30");
  });

  it.each([
    ["anchored", false],
    ["centred", true],
  ] as const)(
    "puts the failed count inline right after the summary text on the same wrapping row (%s form)",
    (_form, centered) => {
      renderPanel({
        centered,
        jobs: [
          job({ id: "bad-1", status: "failed" }),
          job({ id: "bad-2", status: "failed" }),
          job({ id: "bad-3", status: "failed" }),
          job({ id: "bad-4", status: "failed" }),
        ],
      });

      const count = screen.getByTestId("upload-panel-count");
      const row = count.parentElement;
      expect(row).not.toBeNull();
      const tokens = (row?.className ?? "").split(/\s+/);
      expect(tokens).toContain("flex-wrap");
      expect(tokens).toContain("shrink-0");
      expect(tokens).not.toContain("h-6");
      expect(tokens).not.toContain("overflow-hidden");

      const failed = screen.getByTestId("upload-stat-failed");
      expect(failed.parentElement).toBe(row);
      expect(
        count.compareDocumentPosition(failed) &
          Node.DOCUMENT_POSITION_FOLLOWING,
      ).toBeTruthy();
      expect(count.textContent).toBe(
        copy("upload.count", { done: 0, count: 4 }),
      );
      expect(failed.textContent).toContain("4");
      expect(failed.getAttribute("title")).toBe("4 failed");
      expect(failed.getAttribute("aria-label")).toBe("4 failed");
      expect(failed.className).toContain("text-red-600");
      expect(failed.className).toContain("dark:text-red-400");
      expect(failed.querySelector("svg.lucide-circle-alert")).not.toBeNull();
    },
  );

  it("renders queue actions as icon buttons with tooltips and accessible labels", () => {
    renderPanel({
      jobs: [
        job({ id: "run", status: "uploading" }),
        job({ id: "hold", status: "paused" }),
        job({ id: "ok", status: "succeeded", uploaded: 1000 }),
        job({ id: "bad", status: "failed" }),
      ],
    });

    const cases: Array<[string, string]> = [
      ["upload-panel-pause-all", en.upload.pause_all],
      ["upload-panel-resume-all", en.upload.resume_all],
      ["upload-panel-cancel-all", en.upload.cancel_all],
      ["upload-panel-clear-finished", en.upload.clear_finished],
      ["upload-panel-retry-all", en.upload.retry_all],
      ["upload-panel-hide-fab", en.upload.hide_fab],
    ];
    for (const [testId, label] of cases) {
      const button = screen.getByTestId(testId);
      expect(button.getAttribute("aria-label")).toBe(label);
      expect(button.getAttribute("title")).toBe(label);
      expect(button.querySelector("svg")).not.toBeNull();
      // The short text stays available to screen readers without widening the row.
      expect(button.querySelector(".sr-only")?.textContent).toBe(label);
    }
    expect(
      within(screen.getByTestId("upload-panel-cancel-all")).getByText(
        en.upload.cancel_all,
        { selector: "span" },
      ).className,
    ).toContain("sr-only");
  });
});
