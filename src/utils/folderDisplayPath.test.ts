import { describe, expect, it } from "vitest";
import { formatFolderPathTail, isPathHistorySource } from "./folderDisplayPath";

describe("formatFolderPathTail", () => {
  it("keeps only the last 4 levels with a leading ellipsis for deeper paths", () => {
    expect(formatFolderPathTail("My Drive / A / B / C / D / E / F")).toBe(
      "…/C/D/E/F",
    );
  });

  it("does not add an ellipsis when the path has 4 or fewer levels", () => {
    expect(
      formatFolderPathTail("My Drive / Nhạc / FLAC / Cigarettes After Sex"),
    ).toBe("My Drive/Nhạc/FLAC/Cigarettes After Sex");
    expect(formatFolderPathTail("Folder")).toBe("Folder");
  });

  it("accepts slash separators without spaces and empty input", () => {
    expect(formatFolderPathTail("A/B/C/D/E")).toBe("…/B/C/D/E");
    expect(formatFolderPathTail("   ")).toBe("");
    expect(formatFolderPathTail(" A /  / B ")).toBe("A/B");
  });
});

describe("isPathHistorySource", () => {
  it("enables path history for Drive, Shared and Telegram only", () => {
    expect(isPathHistorySource(undefined)).toBe(true);
    expect(isPathHistorySource("google")).toBe(true);
    expect(isPathHistorySource("shared")).toBe(true);
    expect(isPathHistorySource("telegram")).toBe(true);
    expect(isPathHistorySource("hhpanda")).toBe(false);
    expect(isPathHistorySource("sieutamphim")).toBe(false);
    expect(isPathHistorySource("source3")).toBe(false);
    expect(isPathHistorySource("sports")).toBe(false);
  });
});
