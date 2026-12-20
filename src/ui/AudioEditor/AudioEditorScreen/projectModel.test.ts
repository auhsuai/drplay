import { describe, expect, it, vi } from "vitest";
import {
  buildRestoredSourceMetaMap,
  computeReimportPercent,
  expectedSourceChecksum,
  isRestoredBaselineClean,
  missingSourceMetadataMessage,
  restoredEpisodeStatus,
  restoredWorkspaceName,
  withReimportPercent,
} from "./projectModel";

const FORMAT = {
  format: "flac",
  channels: 2,
  sampleRate: 48000,
  bitDepth: 24,
  durationFrames: 144000n,
  sizeBytes: 2000,
  md5: "md5-src",
};

function clip(id: string, sourceId?: string, sourceFormat = false) {
  return {
    id,
    name: id,
    sourceName: `${id}.flac`,
    color: "#000000",
    trackId: "t1",
    startFrame: 0n,
    durationFrames: 1000n,
    offsetFrames: 0n,
    ...(sourceId ? { sourceId } : {}),
    ...(sourceFormat ? { sourceFormat: FORMAT } : {}),
  };
}

describe("projectModel", () => {
  it("builds restored source metadata from saved sources and clip fallbacks", () => {
    const map = buildRestoredSourceMetaMap(
      [
        {
          id: "src-271",
          name: "271.flac",
          sizeBytes: 2000,
          md5: "md5-src",
        },
      ],
      [
        clip("clip-src", "src-271", true),
        clip("clip-no-source"),
        clip("clip-dub", "dub-271", true),
        clip("clip-unknown", "ghost-1"),
      ],
    );
    expect(map).toEqual({
      "src-271": {
        fileId: "src-271",
        name: "271.flac",
        sizeBytes: 2000,
        md5: "md5-src",
      },
      "dub-271": {
        fileId: "dub-271",
        name: "clip-dub.flac",
        sizeBytes: 2000,
        md5: "md5-src",
      },
      "ghost-1": {
        fileId: "ghost-1",
        name: "clip-unknown.flac",
        sizeBytes: 0,
        md5: "",
      },
    });
  });

  it("prefers saved source checksums and falls back to the clip meta", () => {
    const meta = {
      fileId: "src-271",
      name: "271.flac",
      sizeBytes: 100,
      md5: "clip-md5",
    };
    expect(
      expectedSourceChecksum(
        [{ id: "src-271", name: "271.flac", sizeBytes: 2000, md5: "saved" }],
        meta,
      ),
    ).toEqual({ md5: "saved", sizeBytes: 2000 });
    expect(expectedSourceChecksum([], meta)).toEqual({
      md5: "clip-md5",
      sizeBytes: 100,
    });
  });

  it.each([
    ["valid", { fileId: "src", name: "271.flac", sizeBytes: 1, md5: "" }, null],
    [
      "blank file id",
      { fileId: " ", name: "271.flac", sizeBytes: 1, md5: "" },
      "Missing source metadata for 271.flac",
    ],
    [
      "blank name",
      { fileId: "src", name: " ", sizeBytes: 1, md5: "" },
      "Missing source metadata for src",
    ],
    [
      "empty id and blank name",
      { fileId: "", name: " ", sizeBytes: 1, md5: "" },
      "Missing source metadata for unknown source",
    ],
    [
      "whitespace id and blank name",
      { fileId: " ", name: " ", sizeBytes: 1, md5: "" },
      "Missing source metadata for  ",
    ],
    [
      "zero size",
      { fileId: "src", name: "271.flac", sizeBytes: 0, md5: "" },
      "Missing source metadata for 271.flac",
    ],
  ])("missingSourceMetadataMessage handles %s", (_label, meta, expected) => {
    expect(missingSourceMetadataMessage(meta)).toBe(expected);
  });

  it("computes reimport percent with rounding, clamp and empty totals", () => {
    expect(computeReimportPercent(new Map(), new Map())).toBe(0);
    expect(
      computeReimportPercent(new Map([["a", 3]]), new Map([["a", 1]])),
    ).toBe(33);
    expect(
      computeReimportPercent(
        new Map([
          ["a", 2],
          ["b", 2],
        ]),
        new Map([
          ["a", 4],
          ["b", 4],
        ]),
      ),
    ).toBe(100);
  });

  it("updates only loading reimport states with progress", () => {
    expect(withReimportPercent(null, 25)).toBeNull();
    const errorState = {
      status: "error" as const,
      percent: 10,
      error: "boom",
    };
    expect(withReimportPercent(errorState, 25)).toBe(errorState);
    expect(
      withReimportPercent({ status: "loading", percent: 0, error: null }, 25),
    ).toEqual({ status: "loading", percent: 25, error: null });
  });

  it("names restored workspaces for episode and episode-less projects", () => {
    expect(restoredWorkspaceName(null)).toBe("restored-project");
    expect(restoredWorkspaceName(271)).toBe("episode-271");
  });

  it("resolves restored episode status with and without an episode", () => {
    const getStatus = vi.fn(() => "edited" as const);
    expect(restoredEpisodeStatus(null, getStatus)).toBe("unopened");
    expect(getStatus).not.toHaveBeenCalled();
    expect(restoredEpisodeStatus(271, getStatus)).toBe("edited");
    expect(getStatus).toHaveBeenCalledWith(271);
  });

  it.each([
    ["unopened", false],
    ["opened", true],
    ["edited", false],
    ["exported", true],
    ["edited_after_export", false],
  ] as const)("isRestoredBaselineClean(%s) is %s", (status, expected) => {
    expect(isRestoredBaselineClean(status)).toBe(expected);
  });
});
