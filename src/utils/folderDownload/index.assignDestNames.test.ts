import { describe, it, expect } from "vitest";
import { assignDestNames, type FolderDownloadFileInput } from ".";

describe("assignDestNames", () => {
  const input = (
    name: string,
    relativeDir: string[] = [],
  ): FolderDownloadFileInput => ({
    id: name,
    name,
    mimeType: "audio/mpeg",
    relativeDir,
  });

  it("sanitizes folder segments and file names", () => {
    const [file] = assignDestNames([input("a:b?.mp3", ["My: Folder"])]);
    expect(file?.destRelativePath).toEqual(["My_ Folder", "a_b_.mp3"]);
  });

  it("suffixes duplicate names in the same directory with (1), (2)", () => {
    const files = assignDestNames([
      input("song.mp3"),
      input("song.mp3"),
      input("song.mp3"),
    ]);
    expect(files.map((f) => f.destName)).toEqual([
      "song.mp3",
      "song (1).mp3",
      "song (2).mp3",
    ]);
  });

  it("allows the same name in different directories", () => {
    const files = assignDestNames([
      input("song.mp3"),
      input("song.mp3", ["Sub"]),
    ]);
    expect(files.map((f) => f.destName)).toEqual(["song.mp3", "song.mp3"]);
  });

  it("suffixes a file that collides with a sibling folder name", () => {
    const files = assignDestNames(
      [input("Sub")],
      new Map([["[]", new Set(["Sub"])]]),
    );
    expect(files[0]?.destName).toBe("Sub (1)");
  });

  it("keeps the extension when suffixing an extensionless name", () => {
    const files = assignDestNames([input("README"), input("README")]);
    expect(files.map((f) => f.destName)).toEqual(["README", "README (1)"]);
  });
});