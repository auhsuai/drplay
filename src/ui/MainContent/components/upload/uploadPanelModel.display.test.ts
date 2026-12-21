import { describe, expect, it } from "vitest";

import { panelDisplayModel } from "./uploadPanelModel";
import { job } from "./uploadPanelModel.testUtils";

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

  it("counts skipped as finished and collapses it with the clean history", () => {
    const done = panelDisplayModel([
      job({ id: "ok", status: "succeeded" }),
      job({ id: "dup", status: "skipped", uploaded: 0 }),
    ]);

    expect(done.summary).toBe("done");
    expect(done).toMatchObject({
      done: 1,
      failed: 0,
      skipped: 1,
      total: 2,
      hiddenCount: 2,
    });
    expect(done.listJobs).toEqual([]);

    const only = panelDisplayModel([
      job({ id: "dup", status: "skipped", uploaded: 0 }),
    ]);
    expect(only.summary).toBe("done");
    expect(only).toMatchObject({
      done: 0,
      failed: 0,
      skipped: 1,
      total: 1,
      hiddenCount: 1,
    });

    const mixed = panelDisplayModel([
      job({ id: "ok", status: "succeeded" }),
      job({ id: "dup", status: "skipped", uploaded: 0 }),
      job({ id: "bad", status: "failed" }),
    ]);
    expect(mixed.summary).toBe("partial");
    expect(mixed.listJobs.map((row) => row.id)).toEqual(["bad"]);
    expect(mixed).toMatchObject({
      done: 1,
      failed: 1,
      skipped: 1,
      total: 3,
      hiddenCount: 2,
    });
  });

  it("leaves an empty queue alone (nothing to summarise)", () => {
    expect(panelDisplayModel([])).toEqual({
      summary: null,
      done: 0,
      failed: 0,
      skipped: 0,
      total: 0,
      listJobs: [],
      hiddenCount: 0,
    });
  });
});
