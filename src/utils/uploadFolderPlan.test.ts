import { describe, expect, it } from "vitest";
import {
  fileNameOf,
  parentDirOf,
  planFolderUpload,
  type UploadTree,
} from "./uploadFolderPlan";

// The planner is pure: it maps the Rust scan onto "which Drive folders to
// create, which files to queue, and how many files the user should be told
// about". Every assertion below is about that mapping, never about I/O.

function tree(overrides: Partial<UploadTree> = {}): UploadTree {
  return {
    dirs: [],
    files: [],
    truncated: false,
    skipped: 0,
    ...overrides,
  };
}

describe("parentDirOf / fileNameOf", () => {
  it("splits on the LAST slash, so nesting depth does not matter", () => {
    expect(parentDirOf("Album/Disc 1/01.mp3")).toBe("Album/Disc 1");
    expect(parentDirOf("Album/01.mp3")).toBe("Album");
    expect(fileNameOf("Album/Disc 1/01.mp3")).toBe("01.mp3");
    expect(fileNameOf("Album/01.mp3")).toBe("01.mp3");
  });

  it("treats a file at the root of the batch as having no parent", () => {
    expect(parentDirOf("z.mp3")).toBe("");
    expect(fileNameOf("z.mp3")).toBe("z.mp3");
  });
});

describe("planFolderUpload", () => {
  it("keeps audio + video files and counts the rest as skipped", () => {
    const plan = planFolderUpload(
      tree({
        dirs: ["Album", "Album/A", "Album/B"],
        files: [
          { relativePath: "Album/A/x.mp3", size: 10 },
          { relativePath: "Album/B/y.flac", size: 20 },
          { relativePath: "Album/z.txt", size: 30 },
        ],
      }),
    );

    expect(plan.files).toEqual([
      { relativePath: "Album/A/x.mp3", size: 10, relativeDir: "Album/A" },
      { relativePath: "Album/B/y.flac", size: 20, relativeDir: "Album/B" },
    ]);
    expect(plan.skippedFiles).toBe(1);
  });

  it("reports a root file with an empty relativeDir", () => {
    const plan = planFolderUpload(
      tree({ files: [{ relativePath: "z.mp3", size: 5 }] }),
    );

    expect(plan.files).toEqual([
      { relativePath: "z.mp3", size: 5, relativeDir: "" },
    ]);
    expect(plan.skippedFiles).toBe(0);
  });

  it("emits the Rust directory order untouched (parent before child)", () => {
    const dirs = ["a", "a/b", "a/b/c", "empty"];
    const plan = planFolderUpload(tree({ dirs: [...dirs] }));

    expect(plan.dirs).toEqual(dirs);
  });

  it("accepts upper-case extensions and video containers", () => {
    const plan = planFolderUpload(
      tree({
        files: [
          { relativePath: "A/UP.MP3", size: 1 },
          { relativePath: "A/clip.mkv", size: 2 },
          { relativePath: "A/cover.jpg", size: 3 },
          { relativePath: "A/.nomedia", size: 4 },
        ],
      }),
    );

    expect(plan.files.map((file) => file.relativePath)).toEqual([
      "A/UP.MP3",
      "A/clip.mkv",
    ]);
    expect(plan.skippedFiles).toBe(2);
  });

  it("keeps a file whose directory the scan did not list", () => {
    // Defensive: the create step has to add the missing ancestor rather than
    // drop a playable file or file it at the batch root.
    const plan = planFolderUpload(
      tree({ files: [{ relativePath: "ghost/sub/x.mp3", size: 7 }] }),
    );

    expect(plan.files).toEqual([
      { relativePath: "ghost/sub/x.mp3", size: 7, relativeDir: "ghost/sub" },
    ]);
    expect(plan.dirs).toEqual([]);
  });

  it("does not mutate the tree it was given", () => {
    const input = tree({
      dirs: ["a"],
      files: [{ relativePath: "a/x.mp3", size: 1 }],
    });
    planFolderUpload(input);

    expect(input.dirs).toEqual(["a"]);
    expect(input.files).toHaveLength(1);
  });
});
