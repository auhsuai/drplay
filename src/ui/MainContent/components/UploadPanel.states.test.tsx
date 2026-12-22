// @vitest-environment jsdom
import { copy, MB, job, expandDetails, renderPanel } from "./testUtils";
// UploadPanel: one row per job, a live bar, per-job controls, and closing the
// panel NEVER stops the transfer (both FABs reopen it while the queue keeps
// draining). P8 also pinned the panel to a non-modal `role="region"`, made the
// bars meaningful (only while bytes move), and added the armed "Cancel all".
import { describe, expect, it } from "vitest";
import { fireEvent, screen } from "@testing-library/react";
import {
  cancelJob,
  clearFinishedJobs,
  pauseJob,
  resumeJob,
  type UploadJob,
} from "../../../utils/uploadQueue";
import en from "../../../locales/en/translation.json";

describe("UploadPanel - collapse when finished (P10)", () => {
  /** The case the user reported: eleven uploads, eleven permanent rows. */
  function elevenSucceeded(): UploadJob[] {
    return Array.from({ length: 11 }, (_unused, index) =>
      job({
        id: `ok-${String(index)}`,
        status: "succeeded",
        uploaded: 1000,
      }),
    );
  }

  const rows = () => screen.queryAllByRole("listitem");

  it("replaces eleven finished rows with one sentence", () => {
    renderPanel({ jobs: elevenSucceeded() });

    expect(screen.getByTestId("upload-panel-summary").textContent).toBe(
      copy("upload.summary_done", { count: 11 }),
    );
    expect(screen.getByTestId("upload-panel-details-toggle").textContent).toBe(
      en.upload.show_details,
    );
    // Not one row is rendered: this is what used to grow forever.
    expect(rows()).toHaveLength(0);
    expect(screen.queryByTestId("upload-job-ok-0")).toBeNull();
  });

  it("opens the full list on 'Show details' and folds it back", () => {
    renderPanel({ jobs: elevenSucceeded() });

    fireEvent.click(screen.getByTestId("upload-panel-details-toggle"));

    expect(rows()).toHaveLength(11);
    expect(screen.getByTestId("upload-panel-details-toggle").textContent).toBe(
      en.upload.hide_details,
    );

    fireEvent.click(screen.getByTestId("upload-panel-details-toggle"));

    expect(rows()).toHaveLength(0);
    expect(screen.getByTestId("upload-panel-details-toggle").textContent).toBe(
      en.upload.show_details,
    );
  });

  it("comes back collapsed after the panel is closed and reopened", () => {
    const { rerender } = renderPanel({ jobs: elevenSucceeded() });
    expandDetails();
    expect(rows()).toHaveLength(11);

    // Closing only hides the panel (the transfer must survive); reopening it
    // must NOT resume an expansion the user has already left behind.
    rerender({ open: false });
    rerender({ open: true });

    expect(rows()).toHaveLength(0);
    expect(screen.getByTestId("upload-panel-details-toggle").textContent).toBe(
      en.upload.show_details,
    );
  });

  it("keeps the failed rows on screen even while collapsed", () => {
    const failed = job({ id: "bad", status: "failed", uploaded: 0 });
    renderPanel({ jobs: [...elevenSucceeded().slice(0, 10), failed] });

    expect(screen.getByTestId("upload-panel-summary").textContent).toBe(
      copy("upload.summary_partial", { done: 10, count: 11, failed: 1 }),
    );
    // A collapsed failure would hide the only route to a retry.
    expect(rows()).toHaveLength(1);
    expect(screen.getByTestId("upload-job-bad").dataset.status).toBe("failed");
    expect(screen.getByTestId("upload-job-bad-retry")).toBeTruthy();
    expect(screen.queryByTestId("upload-job-ok-0")).toBeNull();
  });

  it("shows every row again when the queue is still running", () => {
    renderPanel({
      jobs: [
        job({ id: "run", status: "uploading" }),
        job({ id: "ok", status: "succeeded" }),
      ],
    });

    expect(screen.queryByTestId("upload-panel-summary")).toBeNull();
    expect(screen.queryByTestId("upload-panel-details-toggle")).toBeNull();
    expect(rows()).toHaveLength(2);
  });

  it("keeps the header summary row from flex shrink and lets it wrap when details expand the panel", () => {
    // The panel is a max-height flex column. Expanding 11 rows makes the body's
    // content taller than the panel, so the column has negative free space and
    // shrinks its children. The summary row keeps `shrink-0` and now wraps via
    // `flex-wrap` instead of the old fixed-height clipped line.
    renderPanel({ jobs: elevenSucceeded() });

    const countLine = screen.getByTestId("upload-panel-count").parentElement;
    expect(countLine).not.toBeNull();
    const tokens = (countLine?.className ?? "").split(/\s+/);
    expect(tokens).toContain("flex-wrap");
    expect(tokens).toContain("shrink-0");
    expect(tokens).not.toContain("h-6");
    expect(tokens).not.toContain("overflow-hidden");

    expandDetails();
    expect(screen.getByTestId("upload-panel-count").parentElement).toBe(
      countLine,
    );
    expect(countLine?.className).toContain("shrink-0");
  });

  it("offers 'Clear completed' only once a job has finished", () => {
    const { rerender } = renderPanel({
      jobs: [job({ id: "run", status: "uploading" })],
    });
    expect(screen.queryByTestId("upload-panel-clear-finished")).toBeNull();

    rerender({
      jobs: [
        job({ id: "run", status: "uploading" }),
        job({ id: "ok", status: "succeeded" }),
      ],
    });
    const button = screen.getByTestId("upload-panel-clear-finished");
    expect(button.textContent).toBe(en.upload.clear_finished);
    // A plain action, not a destructive one: no red paint.
    expect(button.className).not.toContain("text-red");

    fireEvent.click(button);

    expect(clearFinishedJobs).toHaveBeenCalledTimes(1);
    // It never cancels anything on the way out.
    expect(cancelJob).not.toHaveBeenCalled();
  });

  it("counts a cancelled job as something to clear", () => {
    renderPanel({ jobs: [job({ id: "gone", status: "cancelled" })] });

    expect(screen.getByTestId("upload-panel-clear-finished")).toBeTruthy();
  });
});

// "Uploaded 1 files" was the visible bug: the English copy has a singular form
// for exactly one file, and i18next only picks it when the call passes `count`.
describe("UploadPanel - plural copy (P11)", () => {
  it("says 'file' for one file and 'files' for many", () => {
    const { rerender } = renderPanel({
      jobs: [job({ id: "one", status: "succeeded", uploaded: 1000 })],
    });

    const summary = () => screen.getByTestId("upload-panel-summary");
    const title = () => screen.getByTestId("upload-panel-title");

    expect(summary().textContent).toBe("Uploaded 1 file");
    expect(summary().textContent).not.toContain("files");
    // The title pluralises on the total, which equals the done count here.
    expect(title().textContent).toBe("Uploaded 1 of 1 file");

    rerender({
      jobs: [
        job({ id: "one", status: "succeeded", uploaded: 1000 }),
        job({ id: "two", status: "succeeded", uploaded: 1000 }),
      ],
    });

    expect(summary().textContent).toBe("Uploaded 2 files");
    expect(title().textContent).toBe("Uploaded 2 of 2 files");
  });

  it("pluralises the partial summary and the header count on the total", () => {
    renderPanel({
      jobs: [
        job({ id: "one", status: "succeeded", uploaded: 1000 }),
        job({ id: "bad", status: "failed", uploaded: 0 }),
      ],
    });

    expect(screen.getByTestId("upload-panel-summary").textContent).toBe(
      "Uploaded 1 of 2 files · 1 failed",
    );
    expect(screen.getByTestId("upload-panel-count").textContent).toBe(
      "1 of 2 files",
    );
  });

  it("keeps the singular header count without a total to pluralise", () => {
    renderPanel({
      jobs: [job({ id: "one", status: "uploading", uploaded: 250 })],
    });

    expect(screen.getByTestId("upload-panel-count").textContent).toBe(
      "0 of 1 file",
    );
  });
});

describe("UploadPanel - Pause all / Resume all", () => {
  it("shows Pause all while an active job exists and pauses only active jobs", () => {
    renderPanel({
      jobs: [
        job({ id: "run", status: "uploading", uploaded: 250 }),
        job({ id: "wait", status: "queued", uploaded: 0 }),
        job({ id: "hold", status: "paused", uploaded: 250 }),
        job({ id: "ok", status: "succeeded", uploaded: 1000 }),
        job({ id: "bad", status: "failed", uploaded: 0 }),
        job({ id: "gone", status: "cancelled", uploaded: 100 }),
      ],
    });

    const pauseAll = screen.getByTestId("upload-panel-pause-all");
    expect(pauseAll.textContent).toBe(en.upload.pause_all);
    const resumeAll = screen.getByTestId("upload-panel-resume-all");
    expect(resumeAll.textContent).toBe(en.upload.resume_all);

    fireEvent.click(pauseAll);

    expect(pauseJob).toHaveBeenCalledTimes(2);
    expect(pauseJob).toHaveBeenCalledWith("run");
    expect(pauseJob).toHaveBeenCalledWith("wait");
    expect(pauseJob).not.toHaveBeenCalledWith("hold");
    expect(pauseJob).not.toHaveBeenCalledWith("ok");
    expect(pauseJob).not.toHaveBeenCalledWith("bad");
    expect(pauseJob).not.toHaveBeenCalledWith("gone");
    expect(resumeJob).not.toHaveBeenCalled();
  });

  it("shows Resume all while a paused job exists and resumes only paused jobs", () => {
    renderPanel({
      jobs: [
        job({ id: "hold", status: "paused", uploaded: 250 }),
        job({ id: "hold2", status: "paused", uploaded: 100 }),
        job({ id: "ok", status: "succeeded", uploaded: 1000 }),
        job({ id: "bad", status: "failed", uploaded: 0 }),
      ],
    });

    const resumeAll = screen.getByTestId("upload-panel-resume-all");
    expect(resumeAll.textContent).toBe(en.upload.resume_all);
    // No active job: Pause all is gone while Resume all stays.
    expect(screen.queryByTestId("upload-panel-pause-all")).toBeNull();

    fireEvent.click(resumeAll);

    expect(resumeJob).toHaveBeenCalledTimes(2);
    expect(resumeJob).toHaveBeenCalledWith("hold");
    expect(resumeJob).toHaveBeenCalledWith("hold2");
    expect(resumeJob).not.toHaveBeenCalledWith("ok");
    expect(resumeJob).not.toHaveBeenCalledWith("bad");
    expect(pauseJob).not.toHaveBeenCalled();
  });

  it("hides both queue-wide pause buttons when nothing is active or paused", () => {
    renderPanel({
      jobs: [
        job({ id: "ok", status: "succeeded", uploaded: 1000 }),
        job({ id: "bad", status: "failed", uploaded: 0 }),
        job({ id: "gone", status: "cancelled", uploaded: 100 }),
      ],
    });

    expect(screen.queryByTestId("upload-panel-pause-all")).toBeNull();
    expect(screen.queryByTestId("upload-panel-resume-all")).toBeNull();
  });

  it("shows only Pause all when jobs are active but none are paused", () => {
    renderPanel({
      jobs: [
        job({ id: "run", status: "uploading", uploaded: 250 }),
        job({ id: "wait", status: "queued", uploaded: 0 }),
      ],
    });

    expect(screen.getByTestId("upload-panel-pause-all")).toBeTruthy();
    expect(screen.queryByTestId("upload-panel-resume-all")).toBeNull();
  });
});

describe("UploadPanel - skipped jobs (Slice 3)", () => {
  it("renders a skipped row as neutral history with no controls or error", () => {
    renderPanel({
      jobs: [
        job({
          id: "dup",
          status: "skipped",
          uploaded: 0,
          error: { code: "network", message: "network: dropped" },
        }),
      ],
    });
    expandDetails();

    const row = screen.getByTestId("upload-job-dup");
    expect(row.dataset.status).toBe("skipped");
    expect(screen.getByTestId("upload-job-dup-status").textContent).toBe(
      en.upload.status.skipped,
    );
    expect(screen.getByTestId("upload-job-dup-skipped")).toBeTruthy();
    expect(screen.queryByTestId("upload-job-dup-progress")).toBeNull();
    expect(screen.queryByTestId("upload-job-dup-retry")).toBeNull();
    expect(screen.queryByTestId("upload-job-dup-cancel")).toBeNull();
    expect(screen.queryByTestId("upload-job-dup-pause")).toBeNull();
    expect(screen.queryByTestId("upload-job-dup-resume")).toBeNull();
    expect(screen.queryByTestId("upload-job-dup-error")).toBeNull();
    expect(screen.getByTestId("upload-job-dup-size").textContent).not.toContain(
      " / ",
    );
  });

  it("counts skipped beside succeeded as finished and never as failure", () => {
    renderPanel({
      jobs: [
        job({ id: "ok", status: "succeeded", uploaded: 1000 }),
        job({ id: "dup", status: "skipped", uploaded: 0 }),
      ],
    });

    expect(screen.getByTestId("upload-panel-title").textContent).toBe(
      copy("upload.title_done_skipped", { done: 1, count: 2, skipped: 1 }),
    );
    expect(screen.getByTestId("upload-panel-summary").textContent).toBe(
      copy("upload.summary_done_skipped", { count: 1, skipped: 1 }),
    );
    expect(
      screen.getByTestId("upload-panel-summary").textContent,
    ).not.toContain("failed");
    expect(screen.getByTestId("upload-panel-count").textContent).toBe(
      copy("upload.count", { done: 1, count: 2 }),
    );
    expect(screen.getByTestId("upload-panel-clear-finished")).toBeTruthy();
    expect(screen.queryByTestId("upload-panel-retry-all")).toBeNull();
    expect(screen.queryByTestId("upload-panel-cancel-all")).toBeNull();

    expandDetails();
    expect(screen.getByTestId("upload-job-dup").dataset.status).toBe("skipped");
  });

  it("treats a skipped-only queue as finished, with no failed controls", () => {
    renderPanel({
      jobs: [job({ id: "dup", status: "skipped", uploaded: 0 })],
    });

    expect(screen.getByTestId("upload-panel-title").textContent).toBe(
      copy("upload.title_done_skipped", { done: 0, count: 1, skipped: 1 }),
    );
    expect(screen.getByTestId("upload-panel-summary").textContent).toBe(
      copy("upload.summary_done_skipped", { count: 0, skipped: 1 }),
    );
    expect(
      screen.getByTestId("upload-panel-summary").textContent,
    ).not.toContain("failed");
    expect(screen.queryByTestId("upload-panel-pause-all")).toBeNull();
    expect(screen.queryByTestId("upload-panel-resume-all")).toBeNull();
    expect(screen.queryByTestId("upload-panel-cancel-all")).toBeNull();
    expect(screen.queryByTestId("upload-panel-retry-all")).toBeNull();

    fireEvent.click(screen.getByTestId("upload-panel-clear-finished"));
    expect(clearFinishedJobs).toHaveBeenCalledTimes(1);
  });

  it("keeps failed counting separate when skipped jobs are mixed in", () => {
    renderPanel({
      jobs: [
        job({ id: "ok", status: "succeeded", uploaded: 1000 }),
        job({ id: "bad", status: "failed", uploaded: 0 }),
        job({ id: "dup", status: "skipped", uploaded: 0 }),
      ],
    });

    expect(screen.getByTestId("upload-panel-title").textContent).toBe(
      copy("upload.title_partial_skipped", {
        done: 1,
        count: 3,
        failed: 1,
        skipped: 1,
      }),
    );
    expect(screen.getByTestId("upload-panel-summary").textContent).toBe(
      copy("upload.summary_partial_skipped", {
        done: 1,
        count: 3,
        failed: 1,
        skipped: 1,
      }),
    );
    expect(screen.getByTestId("upload-job-bad")).toBeTruthy();
    expect(screen.queryByTestId("upload-job-dup")).toBeNull();

    expandDetails();
    expect(screen.getByTestId("upload-job-dup").dataset.status).toBe("skipped");
  });

  it("does not count skipped bytes as remaining work", () => {
    renderPanel({
      jobs: [
        job({
          id: "run",
          status: "uploading",
          uploaded: 0,
          total: 10 * MB,
        }),
        job({
          id: "dup",
          status: "skipped",
          uploaded: 0,
          total: 100 * MB,
        }),
      ],
      aggregateBytesPerSec: MB,
    });

    expect(screen.getByTestId("upload-panel-eta").textContent).toContain(
      `${en.upload.eta}: 0:10`,
    );
  });
});
