import { describe, expect, it } from "vitest";
import { FOLDER_MIME } from "./driveTypes";
import {
  findFileConflict,
  findFolderMergeTarget,
  isFolderEntry,
  isIdenticalFile,
  nextKeepBothFileName,
  pickConflictCandidate,
  type UploadConflictEntry,
} from "./uploadConflictRules";

function entry(
  overrides: Partial<UploadConflictEntry> & { id: string; name: string },
): UploadConflictEntry {
  return {
    mimeType: "audio/mpeg",
    ...overrides,
  };
}

function folder(
  overrides: Partial<UploadConflictEntry> & { id: string; name: string },
): UploadConflictEntry {
  return {
    mimeType: FOLDER_MIME,
    ...overrides,
  };
}

describe("nextKeepBothFileName", () => {
  it("appends (1) before the last extension", () => {
    expect(nextKeepBothFileName("report.txt", new Set(["report.txt"]))).toBe(
      "report (1).txt",
    );
  });

  it("increments an existing (n) suffix instead of restarting at 1", () => {
    expect(
      nextKeepBothFileName("report (1).txt", new Set(["report (1).txt"])),
    ).toBe("report (2).txt");
    expect(
      nextKeepBothFileName(
        "report (1).txt",
        new Set(["report.txt", "report (1).txt"]),
      ),
    ).toBe("report (2).txt");
  });

  it("picks the first free number when earlier suffixes are taken", () => {
    expect(
      nextKeepBothFileName(
        "report.txt",
        new Set(["report.txt", "report (1).txt", "report (2).txt"]),
      ),
    ).toBe("report (3).txt");
    expect(
      nextKeepBothFileName(
        "report.txt",
        new Set(["report.txt", "report (2).txt"]),
      ),
    ).toBe("report (1).txt");
  });

  it("keeps extensionless names and dotfiles intact", () => {
    expect(nextKeepBothFileName("README", new Set(["README"]))).toBe(
      "README (1)",
    );
    expect(nextKeepBothFileName("README (1)", new Set(["README (1)"]))).toBe(
      "README (2)",
    );
    expect(nextKeepBothFileName(".env", new Set([".env"]))).toBe(".env (1)");
    expect(nextKeepBothFileName(".env (1)", new Set([".env (1)"]))).toBe(
      ".env (2)",
    );
  });

  it("splits only the final extension of a multi-dot name", () => {
    expect(
      nextKeepBothFileName("archive.tar.gz", new Set(["archive.tar.gz"])),
    ).toBe("archive.tar (1).gz");
    expect(
      nextKeepBothFileName(
        "archive.tar (1).gz",
        new Set(["archive.tar (1).gz"]),
      ),
    ).toBe("archive.tar (2).gz");
  });

  it("matches names exactly (case and spacing are preserved)", () => {
    expect(nextKeepBothFileName("report.txt", new Set(["Report.TXT"]))).toBe(
      "report (1).txt",
    );
    expect(nextKeepBothFileName("my file.txt", new Set(["my file.txt"]))).toBe(
      "my file (1).txt",
    );
  });

  it("does not treat a non-numeric parenthetical as a counter", () => {
    expect(
      nextKeepBothFileName(
        "report (final).txt",
        new Set(["report (final).txt"]),
      ),
    ).toBe("report (final) (1).txt");
  });

  it("never mutates the input set", () => {
    const names = new Set(["report.txt"]);
    const result = nextKeepBothFileName("report.txt", names);

    expect(result).toBe("report (1).txt");
    expect([...names]).toEqual(["report.txt"]);
  });
});

describe("folder vs file classification", () => {
  it("detects folders by the Drive folder MIME type", () => {
    expect(isFolderEntry(folder({ id: "f", name: "a" }))).toBe(true);
    expect(isFolderEntry(entry({ id: "f", name: "a" }))).toBe(false);
  });

  it("only treats non-folder entries with the exact name as file conflicts", () => {
    const entries = [
      folder({ id: "d", name: "a" }),
      entry({ id: "f", name: "a" }),
      entry({ id: "g", name: "A" }),
    ];

    expect(findFileConflict(entries, "a")?.id).toBe("f");
    expect(findFileConflict(entries, "b")).toBeNull();
    expect(findFileConflict([folder({ id: "d", name: "a" })], "a")).toBeNull();
  });

  it("only merges with folders of the exact same name", () => {
    const entries = [
      entry({ id: "f", name: "a" }),
      folder({ id: "d", name: "a" }),
      folder({ id: "e", name: "A" }),
    ];

    expect(findFolderMergeTarget(entries, "a")?.id).toBe("d");
    expect(findFolderMergeTarget(entries, "b")).toBeNull();
    expect(
      findFolderMergeTarget([entry({ id: "f", name: "a" })], "a"),
    ).toBeNull();
  });

  it("never lets a folder satisfy a file conflict and vice versa", () => {
    const fileEntries = [entry({ id: "f", name: "a" })];

    expect(findFolderMergeTarget(fileEntries, "a")).toBeNull();
    expect(findFileConflict(fileEntries, "a")?.id).toBe("f");
  });
});

describe("pickConflictCandidate", () => {
  it("prefers the newest parseable modifiedTime", () => {
    const entries = [
      entry({
        id: "z",
        name: "a",
        modifiedTime: "2024-01-01T00:00:00Z",
      }),
      entry({
        id: "a",
        name: "a",
        modifiedTime: "2025-01-01T00:00:00Z",
      }),
    ];

    expect(pickConflictCandidate(entries)?.id).toBe("a");
  });

  it("treats missing or invalid modifiedTime as older than any valid time", () => {
    const entries = [
      entry({ id: "z", name: "a" }),
      entry({ id: "y", name: "a", modifiedTime: "not-a-date" }),
      entry({ id: "a", name: "a", modifiedTime: "2024-01-01T00:00:00Z" }),
    ];

    expect(pickConflictCandidate(entries)?.id).toBe("a");
  });

  it("breaks ties by id descending", () => {
    const sameTime = "2024-01-01T00:00:00Z";
    expect(
      pickConflictCandidate([
        entry({ id: "id-a", name: "a", modifiedTime: sameTime }),
        entry({ id: "id-b", name: "a", modifiedTime: sameTime }),
      ])?.id,
    ).toBe("id-b");
    expect(
      pickConflictCandidate([
        entry({ id: "id-a", name: "a" }),
        entry({ id: "id-b", name: "a" }),
      ])?.id,
    ).toBe("id-b");
  });

  it("returns null for an empty list and picks deterministically for folders too", () => {
    expect(pickConflictCandidate([])).toBeNull();
    expect(
      findFolderMergeTarget(
        [
          folder({
            id: "id-a",
            name: "x",
            modifiedTime: "2024-01-01T00:00:00Z",
          }),
          folder({
            id: "id-b",
            name: "x",
            modifiedTime: "2024-01-01T00:00:00Z",
          }),
        ],
        "x",
      )?.id,
    ).toBe("id-b");
  });
});

describe("isIdenticalFile", () => {
  const existing = entry({
    id: "f",
    name: "song.mp3",
    size: "1024",
    md5Checksum: "ABCdef0123",
  });

  it("is true when size and md5 match (case-insensitive, string or number size)", () => {
    expect(
      isIdenticalFile(existing, { totalSize: 1024, md5: "abcdef0123" }),
    ).toBe(true);
    expect(
      isIdenticalFile(
        entry({
          id: "f",
          name: "song.mp3",
          size: 1024,
          md5Checksum: "ABCdef0123",
        }),
        { totalSize: 1024, md5: "ABCDEF0123" },
      ),
    ).toBe(true);
  });

  it("is false when md5 or size is missing, empty or different", () => {
    expect(
      isIdenticalFile(entry({ id: "f", name: "song.mp3", size: "1024" }), {
        totalSize: 1024,
        md5: "abcdef0123",
      }),
    ).toBe(false);
    expect(
      isIdenticalFile(
        entry({
          id: "f",
          name: "song.mp3",
          size: "1024",
          md5Checksum: "",
        }),
        { totalSize: 1024, md5: "abcdef0123" },
      ),
    ).toBe(false);
    expect(
      isIdenticalFile(
        entry({
          id: "f",
          name: "song.mp3",
          size: "1024",
          md5Checksum: "ABCdef0123",
        }),
        { totalSize: 1025, md5: "abcdef0123" },
      ),
    ).toBe(false);
    expect(
      isIdenticalFile(
        entry({
          id: "f",
          name: "song.mp3",
          size: "not-a-number",
          md5Checksum: "ABCdef0123",
        }),
        { totalSize: 1024, md5: "abcdef0123" },
      ),
    ).toBe(false);
    expect(
      isIdenticalFile(
        entry({
          id: "f",
          name: "song.mp3",
          md5Checksum: "ABCdef0123",
        }),
        { totalSize: 1024, md5: "abcdef0123" },
      ),
    ).toBe(false);
  });

  it("is false when the local md5 is empty, whitespace or undefined", () => {
    expect(isIdenticalFile(existing, { totalSize: 1024 })).toBe(false);
    expect(isIdenticalFile(existing, { totalSize: 1024, md5: "" })).toBe(false);
    expect(isIdenticalFile(existing, { totalSize: 1024, md5: "   " })).toBe(
      false,
    );
    expect(
      isIdenticalFile(existing, {
        totalSize: 1024,
        md5: "0000000000",
      }),
    ).toBe(false);
  });

  it("is false for folders and native Google Docs without checksum/size", () => {
    expect(
      isIdenticalFile(
        folder({
          id: "d",
          name: "song.mp3",
          size: "1024",
          md5Checksum: "ABCdef0123",
        }),
        { totalSize: 1024, md5: "abcdef0123" },
      ),
    ).toBe(false);
    expect(
      isIdenticalFile(
        entry({
          id: "doc",
          name: "notes",
          mimeType: "application/vnd.google-apps.document",
        }),
        { totalSize: 1024, md5: "abcdef0123" },
      ),
    ).toBe(false);
  });
});
