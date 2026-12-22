import { describe, it, expect } from "vitest";
import { isFolderDownloadFatalKind } from ".";

describe("isFolderDownloadFatalKind", () => {
  it("treats only token, disk-full and destination/save failures as folder-fatal", () => {
    expect(isFolderDownloadFatalKind("unauthorized")).toBe(true);
    expect(isFolderDownloadFatalKind("no_space")).toBe(true);
    expect(isFolderDownloadFatalKind("save")).toBe(true);
    expect(isFolderDownloadFatalKind("destination")).toBe(true);
    for (const kind of [
      "network",
      "timeout",
      "not_found",
      "forbidden",
      "rate_limited",
      "checksum",
      "size",
      "cancelled",
      "already_in_progress",
      "unknown",
    ] as const) {
      expect(isFolderDownloadFatalKind(kind)).toBe(false);
    }
  });
});
