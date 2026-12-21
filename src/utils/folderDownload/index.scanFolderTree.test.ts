import { describe, it, expect } from "vitest";
import type { DriveFileItem } from "../driveTypes";
import { scanFolderTree } from ".";
import { FOLDER, SHORTCUT, DOC, item } from "./testUtils";

describe("scanFolderTree", () => {
  it("returns the tree structure: nested files keep their relativeDir", async () => {
    const listEntries = (
      _token: string,
      folderId: string,
    ): Promise<DriveFileItem[]> =>
      Promise.resolve(
        folderId === "root"
          ? [
              item({ id: "a", name: "song.mp3", size: "100" }),
              item({ id: "sub", name: "Sub", mimeType: FOLDER }),
            ]
          : folderId === "sub"
            ? [
                item({ id: "b", name: "deep.flac", size: "200" }),
                item({ id: "sub2", name: "Deep", mimeType: FOLDER }),
              ]
            : [item({ id: "c", name: "x.mkv", size: "300" })],
      );
    const scan = await scanFolderTree("tok", "root", "Root", { listEntries });
    expect(scan.totalFiles).toBe(3);
    expect(scan.totalBytes).toBe(600);
    expect(scan.truncated).toBe(false);
    expect(scan.files.map((f) => f.destRelativePath.join("/"))).toEqual([
      "song.mp3",
      "Sub/deep.flac",
      "Sub/Deep/x.mkv",
    ]);
  });

  it("propagates each file's resourceKey from listings and shortcut targets", async () => {
    const listEntries = (
      _token: string,
      folderId: string,
    ): Promise<DriveFileItem[]> =>
      Promise.resolve(
        folderId === "root"
          ? [
              item({
                id: "a",
                name: "song.mp3",
                size: "100",
                resourceKey: "rk-a",
              }),
              item({
                id: "sc",
                name: "Linked.mp3",
                mimeType: SHORTCUT,
                shortcutDetails: { targetId: "target" },
              }),
              item({ id: "plain", name: "plain.mp3", size: "10" }),
            ]
          : [],
      );
    const fetchTarget = (): Promise<DriveFileItem> =>
      Promise.resolve(
        item({
          id: "target",
          name: "orig.mp3",
          size: "77",
          resourceKey: "rk-target",
        }),
      );
    const scan = await scanFolderTree("tok", "root", "Root", {
      listEntries,
      fetchTarget,
    });
    expect(scan.files.map((f) => [f.id, f.resourceKey])).toEqual([
      ["a", "rk-a"],
      ["target", "rk-target"],
      ["plain", undefined],
    ]);
  });

  it("mediaOnly keeps only playable media files", async () => {
    const listEntries = (): Promise<DriveFileItem[]> =>
      Promise.resolve([
        item({ id: "a", name: "song.mp3" }),
        item({ id: "b", name: "notes.txt", mimeType: "text/plain" }),
        item({ id: "c", name: "movie.mkv" }),
      ]);
    const scan = await scanFolderTree("tok", "root", "Root", {
      listEntries,
      mediaOnly: true,
    });
    expect(scan.files.map((f) => f.name)).toEqual(["song.mp3", "movie.mkv"]);
    expect(scan.skipped).toEqual([]);
  });

  it("reports truncation when the file cap is hit", async () => {
    const listEntries = (): Promise<DriveFileItem[]> =>
      Promise.resolve([
        item({ id: "a", name: "1.mp3" }),
        item({ id: "b", name: "2.mp3" }),
        item({ id: "c", name: "3.mp3" }),
      ]);
    const scan = await scanFolderTree("tok", "root", "Root", {
      listEntries,
      maxFiles: 2,
    });
    expect(scan.totalFiles).toBe(2);
    expect(scan.truncated).toBe(true);
  });

  it("resolves a shortcut to a folder and walks it under the shortcut name", async () => {
    const listEntries = (
      _token: string,
      folderId: string,
    ): Promise<DriveFileItem[]> =>
      Promise.resolve(
        folderId === "root"
          ? [
              item({
                id: "sc",
                name: "Linked",
                mimeType: SHORTCUT,
                shortcutDetails: { targetId: "real-folder" },
              }),
            ]
          : [item({ id: "f", name: "inside.mp3", size: "50" })],
      );
    const fetchTarget = (): Promise<DriveFileItem> =>
      Promise.resolve(
        item({ id: "real-folder", name: "Real", mimeType: FOLDER }),
      );
    const scan = await scanFolderTree("tok", "root", "Root", {
      listEntries,
      fetchTarget,
    });
    expect(scan.files.map((f) => f.destRelativePath.join("/"))).toEqual([
      "Linked/inside.mp3",
    ]);
    expect(scan.skipped).toEqual([]);
  });

  it("resolves a shortcut to a file under the shortcut name", async () => {
    const listEntries = (): Promise<DriveFileItem[]> =>
      Promise.resolve([
        item({
          id: "sc",
          name: "My Song.mp3",
          mimeType: SHORTCUT,
          shortcutDetails: { targetId: "real-file" },
        }),
      ]);
    const fetchTarget = (): Promise<DriveFileItem> =>
      Promise.resolve(
        item({
          id: "real-file",
          name: "orig.mp3",
          size: "77",
          md5Checksum: "m",
        }),
      );
    const scan = await scanFolderTree("tok", "root", "Root", {
      listEntries,
      fetchTarget,
    });
    expect(scan.files).toHaveLength(1);
    expect(scan.files[0]?.id).toBe("real-file");
    expect(scan.files[0]?.name).toBe("My Song.mp3");
    expect(scan.files[0]?.size).toBe(77);
    expect(scan.files[0]?.md5Checksum).toBe("m");
  });

  it("lists an unresolvable shortcut and a shortcut cycle as skipped, never as files", async () => {
    const listEntries = (): Promise<DriveFileItem[]> =>
      Promise.resolve([
        item({
          id: "sc1",
          name: "Broken",
          mimeType: SHORTCUT,
          shortcutDetails: { targetId: "gone" },
        }),
        item({
          id: "sc2",
          name: "Loop",
          mimeType: SHORTCUT,
          shortcutDetails: { targetId: "root" },
        }),
        item({
          id: "sc3",
          name: "NoTarget",
          mimeType: SHORTCUT,
          shortcutDetails: {},
        }),
      ]);
    const fetchTarget = (): Promise<DriveFileItem> =>
      Promise.reject(new Error("Failed to fetch file gone (404)"));
    const scan = await scanFolderTree("tok", "root", "Root", {
      listEntries,
      fetchTarget,
    });
    expect(scan.files).toEqual([]);
    expect(scan.skipped).toEqual([
      { name: "Broken", relativePath: "Broken", reason: "shortcut_unresolved" },
      { name: "Loop", relativePath: "Loop", reason: "shortcut_cycle" },
      {
        name: "NoTarget",
        relativePath: "NoTarget",
        reason: "shortcut_unresolved",
      },
    ]);
  });

  it("skips native Docs files and non-downloadable files, listing both", async () => {
    const listEntries = (): Promise<DriveFileItem[]> =>
      Promise.resolve([
        item({ id: "d", name: "Doc", mimeType: DOC }),
        item({
          id: "e",
          name: "locked.mp3",
          capabilities: { canDownload: false },
        }),
        item({ id: "f", name: "ok.mp3" }),
      ]);
    const scan = await scanFolderTree("tok", "root", "Root", { listEntries });
    expect(scan.files.map((f) => f.name)).toEqual(["ok.mp3"]);
    expect(scan.skipped).toEqual([
      { name: "Doc", relativePath: "Doc", reason: "native_doc" },
      {
        name: "locked.mp3",
        relativePath: "locked.mp3",
        reason: "no_download_permission",
      },
    ]);
  });
});