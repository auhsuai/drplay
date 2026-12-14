import { describe, expect, it } from "vitest";
import { isDuplicateTagTitle } from "./duplicateTagTitle";
import type { CachedMetadata } from "./types";

const REAL_V = 8;
const PLACEHOLDER_V = 9;

function entry(title: string, v: number = REAL_V): CachedMetadata {
  return {
    title,
    artist: "Some Artist",
    duration: 0,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    size: 1000,
    v,
  };
}

function cacheOf(
  rows: Record<string, CachedMetadata>,
): (fileId: string) => CachedMetadata | undefined {
  return (fileId) => rows[fileId];
}

const TITLE = "One Piece - 0055 - ...";

describe("isDuplicateTagTitle (copied-tag heuristic)", () => {
  it("flags a title another real file in the SAME folder already carries", () => {
    const duplicate = isDuplicateTagTitle({
      fileId: "T",
      parentId: "F",
      title: TITLE,
      siblings: [
        { id: "T", parentId: "F" },
        { id: "S", parentId: "F" },
      ],
      getEntry: cacheOf({ S: entry(TITLE) }),
    });

    expect(duplicate).toBe(true);
  });

  it("does not flag the same title when the sibling lives in ANOTHER folder", () => {
    const duplicate = isDuplicateTagTitle({
      fileId: "T",
      parentId: "F",
      title: TITLE,
      siblings: [{ id: "S", parentId: "G" }],
      getEntry: cacheOf({ S: entry(TITLE) }),
    });

    expect(duplicate).toBe(false);
  });

  it("does not flag when the sibling has no real entry (miss or placeholder v9)", () => {
    const miss = isDuplicateTagTitle({
      fileId: "T",
      parentId: "F",
      title: TITLE,
      siblings: [{ id: "S", parentId: "F" }],
      getEntry: cacheOf({}),
    });
    const placeholder = isDuplicateTagTitle({
      fileId: "T",
      parentId: "F",
      title: TITLE,
      siblings: [{ id: "S", parentId: "F" }],
      getEntry: cacheOf({ S: entry(TITLE, PLACEHOLDER_V) }),
    });

    expect(miss).toBe(false);
    expect(placeholder).toBe(false);
  });

  it("never treats the file itself as a confirming sibling", () => {
    const duplicate = isDuplicateTagTitle({
      fileId: "T",
      parentId: "F",
      title: TITLE,
      // The playing file is in the queue too (and already has its own real row).
      siblings: [{ id: "T", parentId: "F" }],
      getEntry: cacheOf({ T: entry(TITLE) }),
    });

    expect(duplicate).toBe(false);
  });

  it("does not flag when the folder id is missing on either side", () => {
    const fileWithoutParent = isDuplicateTagTitle({
      fileId: "T",
      parentId: undefined,
      title: TITLE,
      siblings: [{ id: "S", parentId: undefined }],
      getEntry: cacheOf({ S: entry(TITLE) }),
    });
    const siblingWithoutParent = isDuplicateTagTitle({
      fileId: "T",
      parentId: "F",
      title: TITLE,
      siblings: [{ id: "S" }],
      getEntry: cacheOf({ S: entry(TITLE) }),
    });

    expect(fileWithoutParent).toBe(false);
    expect(siblingWithoutParent).toBe(false);
  });

  it("does not flag a different cached title or a different real title", () => {
    const differentSiblingTitle = isDuplicateTagTitle({
      fileId: "T",
      parentId: "F",
      title: TITLE,
      siblings: [{ id: "S", parentId: "F" }],
      getEntry: cacheOf({ S: entry("Another Title") }),
    });
    const siblingTitleDiffersFromParsed = isDuplicateTagTitle({
      fileId: "T",
      parentId: "F",
      title: "Parsed Title",
      siblings: [{ id: "S", parentId: "F" }],
      getEntry: cacheOf({ S: entry(TITLE) }),
    });

    expect(differentSiblingTitle).toBe(false);
    expect(siblingTitleDiffersFromParsed).toBe(false);
  });

  it("does not flag an empty parsed title (there is no tag to judge)", () => {
    const duplicate = isDuplicateTagTitle({
      fileId: "T",
      parentId: "F",
      title: "",
      siblings: [{ id: "S", parentId: "F" }],
      getEntry: cacheOf({ S: entry("") }),
    });

    expect(duplicate).toBe(false);
  });

  it("ignores a sibling whose cache row lacks a numeric version", () => {
    const duplicate = isDuplicateTagTitle({
      fileId: "T",
      parentId: "F",
      title: TITLE,
      siblings: [{ id: "S", parentId: "F" }],
      getEntry: cacheOf({
        S: { ...entry(TITLE), v: undefined } as unknown as CachedMetadata,
      }),
    });

    expect(duplicate).toBe(false);
  });
});
