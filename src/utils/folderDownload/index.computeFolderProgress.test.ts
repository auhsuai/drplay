import { describe, it, expect } from "vitest";
import { computeFolderProgress } from ".";

describe("computeFolderProgress", () => {
  it("aggregates completed count, bytes and percent", () => {
    const progress = computeFolderProgress([
      { downloaded: 100, total: 100, done: true },
      { downloaded: 50, total: 200, done: false },
      { downloaded: 0, total: undefined, done: false },
    ]);
    expect(progress).toEqual({
      completed: 1,
      total: 3,
      downloadedBytes: 150,
      totalBytes: 300,
      percent: 50,
    });
  });

  it("has no percent while no total is known", () => {
    expect(
      computeFolderProgress([{ downloaded: 10, done: false }]).percent,
    ).toBeUndefined();
  });
});