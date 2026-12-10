// Pure arithmetic behind the upload panel (P8): percentages, the byte-weighted
// total, the header sentence and "has the queue settled?". No React here, so
// every edge case (cancelled rows, unknown totals, 0/0) is cheap to pin down.
import { describe, expect, it } from "vitest";

import type {
  UploadJob,
  UploadJobStatus,
} from "../../../../utils/uploadJobTypes";
import {
  CANCEL_ALL_CONFIRM_MS,
  areAllTerminal,
  hasLiveJobs,
  isCancelableStatus,
  isFinalizing,
  panelDisplayModel,
  panelTitleState,
  percentOf,
  showsRowProgress,
  showsSentOfTotal,
  totalProgress,
} from "./uploadPanelModel";

function job(over: Partial<UploadJob> = {}): UploadJob {
  return {
    id: "a",
    filePath: "C:\\music\\a.mp3",
    parentId: "FOLDER-1",
    fileName: "a.mp3",
    mimeType: "audio/mpeg",
    totalSize: 1000,
    status: "uploading",
    uploaded: 0,
    total: 1000,
    batchId: "batch-1",
    relativePath: "a.mp3",
    ...over,
  };
}

const MB = 1024 * 1024;

describe("percentOf", () => {
  it("rounds the byte ratio into 0..100", () => {
    expect(percentOf(job({ uploaded: 500, total: 1000 }))).toBe(50);
    expect(percentOf(job({ uploaded: 1, total: 3 }))).toBe(33);
  });

  it("returns 0 instead of NaN when the total is unknown", () => {
    expect(percentOf(job({ uploaded: 0, total: 0 }))).toBe(0);
    // A stale counter can exceed the total after a resumed session; the width
    // must stay a legal percentage.
    expect(percentOf(job({ uploaded: 2000, total: 1000 }))).toBe(100);
  });
});

describe("status classification", () => {
  it("shows a progress rail only while bytes are moving", () => {
    const withBar: UploadJobStatus[] = ["uploading", "paused"];
    const withoutBar: UploadJobStatus[] = [
      "queued",
      "succeeded",
      "failed",
      "cancelled",
    ];
    for (const status of withBar) expect(showsRowProgress(status)).toBe(true);
    for (const status of withoutBar) {
      expect(showsRowProgress(status)).toBe(false);
    }
  });

  it("shows sent/total only while bytes are moving", () => {
    expect(showsSentOfTotal("uploading")).toBe(true);
    expect(showsSentOfTotal("paused")).toBe(true);
    for (const status of [
      "queued",
      "succeeded",
      "failed",
      "cancelled",
    ] as const) {
      // A settled row states the file size once, not "44.9 MB / 44.9 MB".
      expect(showsSentOfTotal(status)).toBe(false);
    }
  });

  it("cancels queued, paused and uploading jobs, never terminal ones", () => {
    expect(isCancelableStatus("uploading")).toBe(true);
    expect(isCancelableStatus("paused")).toBe(true);
    expect(isCancelableStatus("queued")).toBe(true);
    expect(isCancelableStatus("succeeded")).toBe(false);
    expect(isCancelableStatus("failed")).toBe(false);
    expect(isCancelableStatus("cancelled")).toBe(false);
  });

  it("treats a full buffer still in flight as finalizing", () => {
    expect(isFinalizing(job({ status: "uploading", uploaded: 1000 }))).toBe(
      true,
    );
    expect(isFinalizing(job({ status: "uploading", uploaded: 999 }))).toBe(
      false,
    );
    // A paused job at 100% is not finalizing: it is waiting for the user.
    expect(isFinalizing(job({ status: "paused", uploaded: 1000 }))).toBe(false);
  });

  it("keeps the confirm window long enough to read the flipped label", () => {
    expect(CANCEL_ALL_CONFIRM_MS).toBe(3000);
  });
});

describe("totalProgress", () => {
  it("weights bytes, not files", () => {
    // One 100 MB file at 10% plus nine 1 MB files at 100%: 19 MB of 109 MB.
    // Counting FILES would report 90% and look almost done.
    const jobs = [
      job({
        id: "big",
        total: 100 * MB,
        totalSize: 100 * MB,
        uploaded: 10 * MB,
      }),
      ...Array.from({ length: 9 }, (_unused, index) =>
        job({
          id: `small-${String(index)}`,
          status: "succeeded",
          total: MB,
          totalSize: MB,
          uploaded: MB,
        }),
      ),
    ];

    const progress = totalProgress(jobs);

    expect(progress).toEqual({
      uploaded: 19 * MB,
      total: 109 * MB,
      percent: 17,
    });
  });

  it("drops cancelled jobs from both the numerator and the denominator", () => {
    const progress = totalProgress([
      job({ id: "ok", status: "succeeded", uploaded: 500, total: 1000 }),
      job({ id: "gone", status: "cancelled", uploaded: 0, total: 9000 }),
    ]);

    expect(progress).toEqual({ uploaded: 500, total: 1000, percent: 50 });
  });

  it("returns null when nothing is left to add up", () => {
    expect(totalProgress([])).toBeNull();
    expect(
      totalProgress([job({ status: "cancelled", uploaded: 0, total: 1000 })]),
    ).toBeNull();
  });

  it("stays at 0% while every total is still unknown", () => {
    expect(totalProgress([job({ total: 0, uploaded: 0 })])).toEqual({
      uploaded: 0,
      total: 0,
      percent: 0,
    });
  });
});

describe("hasLiveJobs / areAllTerminal", () => {
  it("reports a live queue only while a job can move", () => {
    expect(hasLiveJobs([job({ status: "uploading" })])).toBe(true);
    expect(hasLiveJobs([job({ status: "paused" })])).toBe(true);
    expect(hasLiveJobs([job({ status: "queued" })])).toBe(false);
    expect(
      hasLiveJobs([job({ status: "queued" }), job({ status: "paused" })]),
    ).toBe(true);
  });

  it("treats an empty queue as not settled (nothing to announce)", () => {
    expect(areAllTerminal([])).toBe(false);
    expect(areAllTerminal([job({ status: "queued" })])).toBe(false);
    expect(
      areAllTerminal([
        job({ status: "succeeded" }),
        job({ status: "failed" }),
        job({ status: "cancelled" }),
      ]),
    ).toBe(true);
  });
});

describe("panelTitleState", () => {
  it("says 'uploading' while any job is unfinished", () => {
    expect(panelTitleState([job({ status: "uploading" })])).toEqual({
      kind: "uploading",
    });
    expect(
      panelTitleState([
        job({ status: "succeeded" }),
        job({ status: "queued" }),
      ]),
    ).toEqual({ kind: "uploading" });
  });

  it("counts the clean finish", () => {
    expect(
      panelTitleState([
        job({ status: "succeeded" }),
        job({ status: "succeeded" }),
      ]),
    ).toEqual({ kind: "done", done: 2, total: 2 });
    expect(panelTitleState([])).toEqual({ kind: "done", done: 0, total: 0 });
  });

  it("carries the failure count when the queue ends with casualties", () => {
    expect(
      panelTitleState([
        job({ status: "succeeded" }),
        job({ status: "failed" }),
        job({ status: "failed" }),
      ]),
    ).toEqual({ kind: "partial", done: 1, total: 3, failed: 2 });
  });
});

describe("panelDisplayModel", () => {
  /** Eleven finished rows: the shape the user complained about (a file each,
   *  every one of them done). */
  function elevenFinished() {
    return Array.from({ length: 11 }, (_unused, index) =>
      job({ id: `ok-${String(index)}`, status: "succeeded", uploaded: 1000 }),
    );
  }

  it("keeps the full list while any job can still move", () => {
    const jobs = [
      job({ id: "run", status: "uploading" }),
      job({ id: "ok", status: "succeeded" }),
    ];

    const model = panelDisplayModel(jobs);

    expect(model.summary).toBeNull();
    expect(model.listJobs).toEqual(jobs);
    expect(model.hiddenCount).toBe(0);
    expect(model).toMatchObject({ done: 1, failed: 0, total: 2 });
  });

  it("collapses a clean finish into a summary with no rows", () => {
    const model = panelDisplayModel(elevenFinished());

    expect(model.summary).toBe("done");
    expect(model.listJobs).toEqual([]);
    expect(model).toMatchObject({
      done: 11,
      failed: 0,
      total: 11,
      hiddenCount: 11,
    });
  });

  it("collapses the clean rows but never the failed one", () => {
    const failed = job({ id: "bad", status: "failed", uploaded: 0 });
    const model = panelDisplayModel([...elevenFinished().slice(0, 10), failed]);

    expect(model.summary).toBe("partial");
    // Exactly the one row that still has a job to do: nothing else can be
    // retried, and a collapsed failure would hide the retry button.
    expect(model.listJobs.map((row) => row.id)).toEqual(["bad"]);
    expect(model).toMatchObject({
      done: 10,
      failed: 1,
      total: 11,
      hiddenCount: 10,
    });
  });

  it("shows everything again as soon as one job is still running", () => {
    // A failure plus a live job: the queue has not settled, so the panel keeps
    // its full list (the running row must be visible).
    const model = panelDisplayModel([
      job({ id: "bad", status: "failed" }),
      job({ id: "run", status: "uploading" }),
    ]);

    expect(model.summary).toBeNull();
    expect(model.listJobs.map((row) => row.id)).toEqual(["bad", "run"]);
    expect(model).toMatchObject({ failed: 1, hiddenCount: 0, total: 2 });
  });

  it("counts a cancelled job as finished, not as a failure", () => {
    const cancelled = panelDisplayModel([
      job({ id: "ok", status: "succeeded" }),
      job({ id: "gone", status: "cancelled", uploaded: 0 }),
    ]);

    expect(cancelled.summary).toBe("done");
    // One file was uploaded, two rows are hidden — "done" counts what reached
    // Drive (same meaning as the title), `hiddenCount` counts what disappears.
    expect(cancelled).toMatchObject({ done: 1, failed: 0, hiddenCount: 2 });
    expect(cancelled.listJobs).toEqual([]);

    const mixed = panelDisplayModel([
      job({ id: "ok", status: "succeeded" }),
      job({ id: "gone", status: "cancelled", uploaded: 0 }),
      job({ id: "bad", status: "failed" }),
    ]);
    expect(mixed.summary).toBe("partial");
    expect(mixed.listJobs.map((row) => row.id)).toEqual(["bad"]);
    expect(mixed).toMatchObject({ done: 1, failed: 1, hiddenCount: 2 });
  });

  it("leaves an empty queue alone (nothing to summarise)", () => {
    expect(panelDisplayModel([])).toEqual({
      summary: null,
      done: 0,
      failed: 0,
      total: 0,
      listJobs: [],
      hiddenCount: 0,
    });
  });
});
