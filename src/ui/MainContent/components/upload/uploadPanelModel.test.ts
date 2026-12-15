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
  groupUploadJobs,
  hasLiveJobs,
  isCancelableStatus,
  isFinalizing,
  isFinishedStatus,
  panelDisplayModel,
  panelTitleState,
  percentOf,
  showsRowProgress,
  showsSentOfTotal,
  totalProgress,
  type UploadFolderGroup,
  type UploadPanelGroups,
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
      "skipped",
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
      "skipped",
    ] as const) {
      // A settled row states the file size once, not "44.9 MB / 44.9 MB".
      expect(showsSentOfTotal(status)).toBe(false);
    }
  });

  it("classifies skipped as finished, never cancellable or failed", () => {
    expect(isFinishedStatus("skipped")).toBe(true);
    expect(isCancelableStatus("skipped")).toBe(false);
    expect(showsRowProgress("skipped")).toBe(false);
    expect(showsSentOfTotal("skipped")).toBe(false);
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

  it("drops skipped jobs from both sides like cancelled ones", () => {
    const progress = totalProgress([
      job({ id: "ok", status: "succeeded", uploaded: 500, total: 1000 }),
      job({ id: "dup", status: "skipped", uploaded: 0, total: 9000 }),
    ]);

    expect(progress).toEqual({ uploaded: 500, total: 1000, percent: 50 });
    expect(
      totalProgress([job({ status: "skipped", uploaded: 0, total: 1000 })]),
    ).toBeNull();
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
        job({ status: "skipped" }),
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
    ).toEqual({ kind: "done", done: 2, total: 2, skipped: 0 });
    expect(panelTitleState([])).toEqual({
      kind: "done",
      done: 0,
      total: 0,
      skipped: 0,
    });
  });

  it("carries the failure count when the queue ends with casualties", () => {
    expect(
      panelTitleState([
        job({ status: "succeeded" }),
        job({ status: "failed" }),
        job({ status: "failed" }),
      ]),
    ).toEqual({ kind: "partial", done: 1, total: 3, failed: 2, skipped: 0 });
  });

  it("treats skipped rows as finished, never as failures", () => {
    expect(
      panelTitleState([
        job({ status: "succeeded" }),
        job({ status: "skipped" }),
      ]),
    ).toEqual({ kind: "done", done: 1, total: 2, skipped: 1 });
    expect(panelTitleState([job({ status: "skipped" })])).toEqual({
      kind: "done",
      done: 0,
      total: 1,
      skipped: 1,
    });
    expect(
      panelTitleState([
        job({ status: "succeeded" }),
        job({ status: "failed" }),
        job({ status: "skipped" }),
      ]),
    ).toEqual({
      kind: "partial",
      done: 1,
      total: 3,
      failed: 1,
      skipped: 1,
    });
    expect(
      panelTitleState([
        job({ status: "uploading" }),
        job({ status: "skipped" }),
      ]),
    ).toEqual({ kind: "uploading" });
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

// P12c2: one folder upload used to land in the panel as fifty unrelated rows, so
// "which of these belongs to the album I just picked" was unanswerable. The
// queue already carries the answer (`batchId` + `folderName`); this is the pure
// fold from a flat list to "folder groups + loose files", with the ORIGINAL
// order preserved (a session can mix both kinds).
describe("groupUploadJobs", () => {
  /** A file from a folder pick: one batch, one folder name, a path inside it. */
  function picked(
    id: string,
    batchId: string,
    over: Partial<UploadJob> = {},
  ): UploadJob {
    return job({
      id,
      batchId,
      folderName: "Album",
      fileName: `${id}.mp3`,
      relativePath: `Album/${id}.mp3`,
      ...over,
    });
  }

  /** `noUncheckedIndexedAccess` is on: presence is asserted once, here, instead
   *  of `!` at every use site. */
  function groupAt(
    groups: UploadPanelGroups,
    index: number,
  ): UploadFolderGroup {
    const group = groups.folders[index];
    if (group === undefined) {
      throw new Error(`no folder group at index ${String(index)}`);
    }
    return group;
  }

  function looseAt(groups: UploadPanelGroups, index: number): UploadJob {
    const row = groups.loose[index];
    if (row === undefined) {
      throw new Error(`no loose job at index ${String(index)}`);
    }
    return row;
  }

  it("folds one folder pick into a single group with its tallies", () => {
    const groups = groupUploadJobs([
      picked("a", "b1", { status: "succeeded", uploaded: 1000 }),
      picked("b", "b1", { status: "uploading", uploaded: 500 }),
      picked("c", "b1", { status: "failed", uploaded: 0 }),
      picked("d", "b1", { status: "succeeded", uploaded: 1000 }),
      picked("e", "b1", { status: "queued", uploaded: 0 }),
    ]);

    expect(groups.folders).toHaveLength(1);
    const group = groupAt(groups, 0);
    expect(group).toMatchObject({
      batchId: "b1",
      folderName: "Album",
      done: 2,
      total: 5,
      failed: 1,
      hasFailure: true,
    });
    // The group keeps the list's own order: the panel is a live view, not a
    // sorted report, and a row that jumps around is a row you lose.
    expect(group.jobs.map((row) => row.id)).toEqual(["a", "b", "c", "d", "e"]);
    expect(groups.loose).toEqual([]);
  });

  it("keeps loose files out of the groups, even inside the same batch", () => {
    const loose = job({ id: "single", batchId: "b1" });
    const groups = groupUploadJobs([loose, picked("a", "b1")]);

    expect(groups.folders.map((group) => group.batchId)).toEqual(["b1"]);
    expect(groupAt(groups, 0).jobs.map((row) => row.id)).toEqual(["a"]);
    // A loose file never joins a folder group just because they share a pick.
    expect(groups.loose.map((row) => row.id)).toEqual(["single"]);
  });

  it("treats an empty folder name as loose (nothing to label)", () => {
    // Defensive: a restored row with "" must not produce an unnamed header.
    const groups = groupUploadJobs([job({ id: "blank", folderName: "" })]);

    expect(groups.folders).toEqual([]);
    expect(groups.loose.map((row) => row.id)).toEqual(["blank"]);
  });

  it("makes one group per batch, in first-appearance order", () => {
    const groups = groupUploadJobs([
      picked("a", "b1"),
      picked("c", "b2", { folderName: "Live" }),
      picked("b", "b1"),
      picked("d", "b2", { folderName: "Live" }),
    ]);

    expect(groups.folders.map((group) => group.batchId)).toEqual(["b1", "b2"]);
    expect(groups.folders.map((group) => group.folderName)).toEqual([
      "Album",
      "Live",
    ]);
    expect(groupAt(groups, 0).jobs.map((row) => row.id)).toEqual(["a", "b"]);
    expect(groupAt(groups, 1).jobs.map((row) => row.id)).toEqual(["c", "d"]);
  });

  it("names the group after its first job", () => {
    const groups = groupUploadJobs([
      picked("a", "b1", { folderName: "First" }),
      picked("b", "b1", { folderName: "Second" }),
    ]);

    expect(groupAt(groups, 0).folderName).toBe("First");
  });

  it("keeps the overall order of groups and loose files for the renderer", () => {
    const first = job({ id: "loose-1" });
    const second = job({ id: "loose-2" });
    const groups = groupUploadJobs([
      first,
      picked("a", "b1"),
      second,
      picked("z", "b2", { folderName: "Live" }),
    ]);

    // Interleaved: the user may upload a folder, then drop a file, then pick
    // another folder, and the panel must not reshuffle that story.
    expect(
      groups.entries.map((entry) =>
        entry.kind === "folder" ? entry.group.batchId : entry.job.id,
      ),
    ).toEqual(["loose-1", "b1", "loose-2", "b2"]);
    // A group appears exactly once, at the position of its FIRST job.
    expect(
      groups.entries.filter((entry) => entry.kind === "folder"),
    ).toHaveLength(2);
  });

  it("never mutates the list it is handed", () => {
    const jobs = [picked("a", "b1"), job({ id: "loose-1" }), picked("b", "b1")];
    const snapshot = [...jobs];
    const orderBefore = jobs.map((row) => row.id);

    const groups = groupUploadJobs(jobs);

    expect(jobs).toEqual(snapshot);
    expect(jobs.map((row) => row.id)).toEqual(orderBefore);
    // The same job objects, not clones: a row must stay the object the queue
    // mutates, otherwise the panel would render a frozen copy.
    expect(groupAt(groups, 0).jobs[0]).toBe(jobs[0]);
    expect(looseAt(groups, 0)).toBe(jobs[1]);
  });

  it("counts skipped members separately without calling the group failed", () => {
    const groups = groupUploadJobs([
      picked("a", "b1", { status: "succeeded", uploaded: 1000 }),
      picked("b", "b1", { status: "skipped", uploaded: 0 }),
      picked("c", "b1", { status: "skipped", uploaded: 0 }),
    ]);

    const group = groupAt(groups, 0);
    expect(group).toMatchObject({
      done: 1,
      total: 3,
      failed: 0,
      skipped: 2,
      hasFailure: false,
    });
    expect(hasLiveJobs(group.jobs)).toBe(false);
  });

  it("returns nothing to render for an empty queue", () => {
    expect(groupUploadJobs([])).toEqual({
      folders: [],
      loose: [],
      entries: [],
    });
  });
});
