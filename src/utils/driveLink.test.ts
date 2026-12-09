import { describe, expect, it } from "vitest";
import {
  DRIVE_LEGACY_ID_PREFIX,
  buildDriveFileUrl,
  buildDriveFolderUrl,
  buildDriveItemUrl,
  normalizeDriveId,
} from "./driveLink";

// A Track.id is the Google Drive file id. Some call sites carry the legacy
// "drive_" prefix (see useLocateFile), so every URL builder normalizes first —
// a prefixed id must never leak into a link the user copies.

describe("DRIVE_LEGACY_ID_PREFIX", () => {
  it("is the prefix the locate flow strips", () => {
    expect(DRIVE_LEGACY_ID_PREFIX).toBe("drive_");
  });
});

describe("normalizeDriveId", () => {
  it("returns a plain id unchanged", () => {
    expect(normalizeDriveId("abc123")).toBe("abc123");
  });

  it("strips the legacy drive_ prefix", () => {
    expect(normalizeDriveId("drive_abc123")).toBe("abc123");
  });

  it("trims surrounding whitespace", () => {
    expect(normalizeDriveId("  abc123  ")).toBe("abc123");
    expect(normalizeDriveId("  drive_abc123 ")).toBe("abc123");
  });

  it("returns an empty string for an empty id", () => {
    expect(normalizeDriveId("")).toBe("");
    expect(normalizeDriveId("   ")).toBe("");
  });

  it("returns an empty string when the id is only the prefix", () => {
    expect(normalizeDriveId("drive_")).toBe("");
    expect(normalizeDriveId("  drive_  ")).toBe("");
  });
});

describe("buildDriveFileUrl", () => {
  it("builds the Drive file view URL", () => {
    expect(buildDriveFileUrl("abc123")).toBe(
      "https://drive.google.com/file/d/abc123/view",
    );
  });

  it("never keeps the legacy drive_ prefix in the URL", () => {
    const url = buildDriveFileUrl("drive_abc123");
    expect(url).toBe("https://drive.google.com/file/d/abc123/view");
    expect(url).not.toContain("drive_");
  });

  it("returns an empty string for an empty id or a bare prefix", () => {
    expect(buildDriveFileUrl("")).toBe("");
    expect(buildDriveFileUrl("   ")).toBe("");
    expect(buildDriveFileUrl("drive_")).toBe("");
  });

  it("percent-encodes characters that are unsafe in a path segment", () => {
    expect(buildDriveFileUrl("a b")).toBe(
      "https://drive.google.com/file/d/a%20b/view",
    );
    expect(buildDriveFileUrl("x/y")).toBe(
      "https://drive.google.com/file/d/x%2Fy/view",
    );
  });
});

describe("buildDriveFolderUrl", () => {
  it("builds the Drive folder URL", () => {
    expect(buildDriveFolderUrl("f1")).toBe(
      "https://drive.google.com/drive/folders/f1",
    );
  });

  it("strips the legacy prefix and encodes unsafe characters", () => {
    expect(buildDriveFolderUrl("drive_f 1")).toBe(
      "https://drive.google.com/drive/folders/f%201",
    );
  });

  it("returns an empty string for an empty id", () => {
    expect(buildDriveFolderUrl("")).toBe("");
    expect(buildDriveFolderUrl("drive_")).toBe("");
  });
});

describe("buildDriveItemUrl", () => {
  it("uses the folder URL when isFolder is true", () => {
    expect(buildDriveItemUrl({ id: "f1", isFolder: true })).toBe(
      "https://drive.google.com/drive/folders/f1",
    );
  });

  it("uses the file URL when isFolder is false", () => {
    expect(buildDriveItemUrl({ id: "f1", isFolder: false })).toBe(
      "https://drive.google.com/file/d/f1/view",
    );
  });

  it("defaults to the file URL when isFolder is undefined", () => {
    expect(buildDriveItemUrl({ id: "f1" })).toBe(
      "https://drive.google.com/file/d/f1/view",
    );
  });

  it("returns an empty string for an empty id", () => {
    expect(buildDriveItemUrl({ id: "", isFolder: true })).toBe("");
    expect(buildDriveItemUrl({ id: "" })).toBe("");
  });
});
