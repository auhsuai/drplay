// @vitest-environment jsdom
import { beforeEach, describe, expect, it } from "vitest";
import { ROOT_FOLDER_ID } from "../driveConstants";
import { USER_EMAIL_KEY } from "../storageKeys";
import {
  CHAPTER_SCOPE_FOLDER_KEY_PREFIX,
  buildChapterScopeFolders,
  chapterScopeFolderKey,
  readChapterScopeFolder,
  writeChapterScopeFolder,
} from "./folderScanScope";

const EMAIL = "listener@example.com";
const ROOTS = [
  { id: "root-a", name: "Anime" },
  { id: "root-b", name: "Courses" },
];

beforeEach(() => {
  localStorage.clear();
  localStorage.setItem(USER_EMAIL_KEY, EMAIL);
});

describe("buildChapterScopeFolders", () => {
  it("offers the configured roots in order", () => {
    expect(buildChapterScopeFolders(ROOTS, null)).toEqual(ROOTS);
  });

  it("appends the folder open in the explorer", () => {
    expect(
      buildChapterScopeFolders(ROOTS, { id: "open", name: "Season 2" }),
    ).toEqual([...ROOTS, { id: "open", name: "Season 2" }]);
  });

  it("deduplicates the open folder when it is already a root", () => {
    const folders = buildChapterScopeFolders(ROOTS, ROOTS[0] ?? null);
    expect(folders.map((folder) => folder.id)).toEqual(["root-a", "root-b"]);
  });

  it("never offers the Drive root sentinel as a scan target", () => {
    // A scan against "root" would list every video in the account from a button
    // that looked like it covered one folder.
    const folders = buildChapterScopeFolders(ROOTS, {
      id: ROOT_FOLDER_ID,
      name: "My Drive",
    });
    expect(folders.map((folder) => folder.id)).not.toContain(ROOT_FOLDER_ID);
  });

  it("drops entries with a blank id", () => {
    const folders = buildChapterScopeFolders(
      [{ id: "", name: "Broken" }, ...ROOTS],
      null,
    );
    expect(folders).toEqual(ROOTS);
  });

  it("returns an empty list for a signed-out install with no roots", () => {
    expect(buildChapterScopeFolders([], null)).toEqual([]);
  });
});

describe("readChapterScopeFolder / writeChapterScopeFolder", () => {
  it("round-trips a chosen folder", () => {
    writeChapterScopeFolder(EMAIL, "root-b");
    expect(readChapterScopeFolder(EMAIL, ROOTS)).toBe("root-b");
    expect(localStorage.getItem(chapterScopeFolderKey(EMAIL))).toBe("root-b");
  });

  it("keys per account, so a second account sees no choice", () => {
    writeChapterScopeFolder(EMAIL, "root-b");
    expect(readChapterScopeFolder("other@example.com", ROOTS)).toBeNull();
  });

  it("ignores a stored folder that is no longer available", () => {
    writeChapterScopeFolder(EMAIL, "deleted-folder");
    // Returning it would select a row the picker cannot render.
    expect(readChapterScopeFolder(EMAIL, ROOTS)).toBeNull();
  });

  it("refuses to store under the no-account sentinel", () => {
    writeChapterScopeFolder("default", "root-a");
    expect(localStorage.getItem(chapterScopeFolderKey("default"))).toBeNull();
  });

  it("reads nothing when the account is not settled", () => {
    localStorage.setItem(chapterScopeFolderKey("default"), "root-a");
    expect(readChapterScopeFolder("default", ROOTS)).toBeNull();
  });

  it("uses a versioned key so an old shape cannot be misread as a folder id", () => {
    expect(chapterScopeFolderKey(EMAIL)).toBe(
      `${CHAPTER_SCOPE_FOLDER_KEY_PREFIX}:${EMAIL}`,
    );
  });
});
