import { describe, expect, it } from "vitest";
import { toUpsertableFileRow } from "./driveMapping";
import { FILES_FIELDS } from "./syncState";

describe("Drive mapping Phase 8 identity fields", () => {
  it("maps createdTime and md5Checksum from Drive responses into DB rows", () => {
    const row = toUpsertableFileRow(
      {
        id: "f1",
        name: "a.mp3",
        mimeType: "audio/mpeg",
        parents: ["root"],
        size: "2048",
        createdTime: "2024-01-01T00:00:00.000Z",
        modifiedTime: "2025-01-01T00:00:00.000Z",
        md5Checksum: "ABC123",
      },
      false,
    );
    expect(row).toMatchObject({
      id: "f1",
      size: 2048,
      createdTime: "2024-01-01T00:00:00.000Z",
      modifiedTime: "2025-01-01T00:00:00.000Z",
      md5Checksum: "ABC123",
    });
  });

  it("omits identity fields when Drive does not return them", () => {
    const row = toUpsertableFileRow(
      { id: "f2", name: "b.mp3", mimeType: "audio/mpeg", parents: ["root"] },
      false,
    );
    expect(row).not.toHaveProperty("createdTime");
    expect(row).not.toHaveProperty("md5Checksum");
  });

  it("requests createdTime and md5Checksum in the sync field mask", () => {
    expect(FILES_FIELDS).toContain("createdTime");
    expect(FILES_FIELDS).toContain("md5Checksum");
  });
});
