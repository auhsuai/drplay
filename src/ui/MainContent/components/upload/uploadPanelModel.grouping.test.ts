import { describe, expect, it } from "vitest";

import type { UploadJob } from "../../../../utils/uploadJobTypes";
import {
  groupUploadJobs,
  hasLiveJobs,
  type UploadFolderGroup,
  type UploadPanelGroups,
} from "./uploadPanelModel";
import { job } from "./uploadPanelModel.testUtils";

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
