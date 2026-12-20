import { describe, expect, it, vi } from "vitest";
import type { DriveFileItem } from "./driveTypes";
import type { DriveItem, Track } from "../types";
import type { DriveFileMetadata } from "./fileDownload";
import {
  assignDestNames,
  computeFolderProgress,
  expandSelectionToPlan,
  expandTelegramSelectionToPlan,
  isFolderDownloadFatalKind,
  scanFolderTree,
  type FolderDownloadFileInput,
  type FolderDownloadScan,
  type PlannedBulkFile,
} from "./folderDownload";

const FOLDER = "application/vnd.google-apps.folder";
const SHORTCUT = "application/vnd.google-apps.shortcut";
const DOC = "application/vnd.google-apps.document";

function item(
  overrides: Partial<DriveFileItem> & { id: string; name: string },
): DriveFileItem {
  return { mimeType: "audio/mpeg", ...overrides };
}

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

describe("computeFolderProgress", () => {
  it("aggregates completed count, bytes and percent", () => {
    const progress = computeFolderProgress([
      { downloaded: 100, total: 100, done: true },
      { downloaded: 50, total: 200, done: false },
      { downloaded: 0, total: undefined, done: false },
    ]);
    expect(progress).toEqual({
      completed: 1,
      total: 3,
      downloadedBytes: 150,
      totalBytes: 300,
      percent: 50,
    });
  });

  it("has no percent while no total is known", () => {
    expect(
      computeFolderProgress([{ downloaded: 10, done: false }]).percent,
    ).toBeUndefined();
  });
});

describe("isFolderDownloadFatalKind", () => {
  it("treats only token, disk-full and save failures as folder-fatal", () => {
    expect(isFolderDownloadFatalKind("unauthorized")).toBe(true);
    expect(isFolderDownloadFatalKind("no_space")).toBe(true);
    expect(isFolderDownloadFatalKind("save")).toBe(true);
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

describe("expandSelectionToPlan", () => {
  const folderScan = (
    files: FolderDownloadScan["files"],
    extra: Partial<FolderDownloadScan> = {},
  ): FolderDownloadScan => ({
    rootName: "Album",
    files,
    skipped: [],
    truncated: false,
    totalBytes: files.reduce((s, f) => s + (f.size ?? 0), 0),
    totalFiles: files.length,
    ...extra,
  });

  const scanFile = (
    id: string,
    name: string,
    size: number,
    destRelativePath: string[],
  ): FolderDownloadScan["files"][number] => ({
    id,
    name,
    mimeType: "audio/mpeg",
    size,
    relativeDir: destRelativePath.slice(0, -1),
    destName: destRelativePath[destRelativePath.length - 1] ?? name,
    destRelativePath,
  });

  const driveItem = (
    overrides: Partial<DriveItem> & { id: string; title: string },
  ): DriveItem => ({ isFolder: false, ...overrides });

  const meta = (
    metadata: import("./fileDownload").DriveFileMetadata,
    fileGone = false,
  ): ((fileId: string) => Promise<{
    metadata: import("./fileDownload").DriveFileMetadata;
    fileGone: boolean;
  }>) => {
    return () => Promise.resolve({ metadata, fileGone });
  };

  it("expands a folder and a loose file into one plan with separate roots", async () => {
    const plan = await expandSelectionToPlan(
      [
        driveItem({ id: "fld", title: "Album", isFolder: true }),
        driveItem({ id: "loose", title: "single.mp3" }),
      ],
      "tok",
      {
        scanFolder: () =>
          Promise.resolve(
            folderScan([scanFile("f1", "a.mp3", 100, ["a.mp3"])]),
          ),
        fetchMetadata: meta({ size: 50, mimeType: "audio/mpeg" }),
      },
    );
    expect(plan.roots).toEqual(["Album"]);
    expect(plan.totalFiles).toBe(2);
    expect(plan.totalBytes).toBe(150);
    expect(plan.truncated).toBe(false);
    expect(
      plan.files.map((f) =>
        [...f.rootSegments, ...f.file.destRelativePath].join("/"),
      ),
    ).toEqual(["Album/a.mp3", "single.mp3"]);
  });

  it("propagates a loose DriveItem's resourceKey into the plan and metadata read", async () => {
    const metadataCalls: Array<{
      fileId: string;
      resourceKey: string | undefined;
    }> = [];
    const plan = await expandSelectionToPlan(
      [
        driveItem({
          id: "shared",
          title: "linked.mp3",
          resourceKey: "rk-shared",
        }),
      ],
      "tok",
      {
        fetchMetadata: (fileId, _signal, resourceKey) => {
          metadataCalls.push({ fileId, resourceKey });
          return Promise.resolve({
            metadata: { size: 10, mimeType: "audio/mpeg" },
            fileGone: false,
          });
        },
      },
    );
    expect(metadataCalls).toEqual([
      { fileId: "shared", resourceKey: "rk-shared" },
    ]);
    expect(plan.files[0]?.file.resourceKey).toBe("rk-shared");
  });

  it("de-duplicates two selected folders with the same name", async () => {
    const plan = await expandSelectionToPlan(
      [
        driveItem({ id: "f1", title: "Album", isFolder: true }),
        driveItem({ id: "f2", title: "Album", isFolder: true }),
      ],
      "tok",
      {
        scanFolder: (_t, folderId) =>
          Promise.resolve(
            folderScan([scanFile(`${folderId}-song`, "a.mp3", 10, ["a.mp3"])]),
          ),
        fetchMetadata: meta({}),
      },
    );
    expect(plan.roots).toEqual(["Album", "Album (1)"]);
    expect(
      plan.files.map((f) =>
        [...f.rootSegments, ...f.file.destRelativePath].join("/"),
      ),
    ).toEqual(["Album/a.mp3", "Album (1)/a.mp3"]);
  });

  it("suffixes a loose file that collides with a selected folder root", async () => {
    const plan = await expandSelectionToPlan(
      [
        driveItem({ id: "fld", title: "Album", isFolder: true }),
        driveItem({ id: "loose", title: "Album" }),
      ],
      "tok",
      {
        scanFolder: () => Promise.resolve(folderScan([])),
        fetchMetadata: meta({ size: 10, mimeType: "text/plain" }),
      },
    );
    expect(plan.roots).toEqual(["Album"]);
    expect(
      plan.files.map((f) =>
        [...f.rootSegments, ...f.file.destRelativePath].join("/"),
      ),
    ).toEqual(["Album (1)"]);
  });

  it("skips a native-Doc loose file and reports a gone file as unavailable", async () => {
    const plan = await expandSelectionToPlan(
      [
        driveItem({ id: "doc", title: "Notes" }),
        driveItem({ id: "gone", title: "old.mp3" }),
        driveItem({ id: "ok", title: "song.mp3" }),
      ],
      "tok",
      {
        fetchMetadata: (fileId) => {
          if (fileId === "doc")
            return Promise.resolve({
              metadata: {
                mimeType: "application/vnd.google-apps.document",
              },
              fileGone: false,
            });
          if (fileId === "gone")
            return Promise.resolve({ metadata: {}, fileGone: true });
          return Promise.resolve({
            metadata: { size: 10, mimeType: "audio/mpeg" },
            fileGone: false,
          });
        },
      },
    );
    expect(plan.files).toHaveLength(1);
    expect(plan.skipped).toHaveLength(1);
    expect(plan.skipped[0]?.reason).toBe("native_doc");
    expect(plan.unavailable).toEqual([{ name: "old.mp3", kind: "not_found" }]);
  });

  it("skips a loose file the account may not download", async () => {
    const plan = await expandSelectionToPlan(
      [driveItem({ id: "x", title: "secret.mp3" })],
      "tok",
      {
        fetchMetadata: meta({
          size: 10,
          mimeType: "audio/mpeg",
          canDownload: false,
        }),
      },
    );
    expect(plan.files).toHaveLength(0);
    expect(plan.skipped[0]?.reason).toBe("no_download_permission");
  });

  it("prefetches loose-file metadata with bounded concurrency, in selection order", async () => {
    const items = Array.from({ length: 12 }, (_, i) =>
      driveItem({ id: `loose-${String(i)}`, title: `song-${String(i)}.mp3` }),
    );
    let inFlight = 0;
    let maxInFlight = 0;
    let calls = 0;
    const plan = await expandSelectionToPlan(items, "tok", {
      fetchMetadata: async () => {
        calls++;
        inFlight++;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 20));
        inFlight--;
        return {
          metadata: { size: 10, mimeType: "audio/mpeg" },
          fileGone: false,
        };
      },
    });
    // The prefetch is genuinely parallel but bounded at 4 (serial before).
    expect(maxInFlight).toBeGreaterThan(1);
    expect(maxInFlight).toBeLessThanOrEqual(4);
    // Exactly one metadata read per loose item, none duplicated.
    expect(calls).toBe(12);
    expect(plan.files.map((f) => f.file.destName)).toEqual(
      items.map((i) => i.title),
    );
    expect(plan.totalBytes).toBe(120);
  });

  it("keeps files/skipped/unavailable order identical when metadata answers out of order", async () => {
    const selection = [
      driveItem({ id: "looseA", title: "a.mp3" }),
      driveItem({ id: "fld", title: "Album", isFolder: true }),
      driveItem({ id: "gone", title: "gone.mp3" }),
      driveItem({ id: "looseB", title: "b.mp3" }),
    ];
    const scanFolder = (): Promise<FolderDownloadScan> =>
      Promise.resolve(
        folderScan([scanFile("f1", "in.mp3", 100, ["Sub", "in.mp3"])], {
          skipped: [
            { name: "Doc", relativePath: "Sub/Doc", reason: "native_doc" },
          ],
        }),
      );
    const metadataFor = (
      fileId: string,
    ): { metadata: DriveFileMetadata; fileGone: boolean } =>
      fileId === "gone"
        ? { metadata: {}, fileGone: true }
        : { metadata: { size: 10, mimeType: "audio/mpeg" }, fileGone: false };

    // Reference plan: every stub answers in the same microtask, so no
    // prefetch batch can influence the result.
    const reference = await expandSelectionToPlan(selection, "tok", {
      scanFolder,
      fetchMetadata: (fileId) => Promise.resolve(metadataFor(fileId)),
    });
    // Same stubs, answers reversed (the LAST loose file is the slowest).
    const delayedIds: string[] = [];
    const delayed = await expandSelectionToPlan(selection, "tok", {
      scanFolder,
      fetchMetadata: async (fileId) => {
        delayedIds.push(fileId);
        await new Promise((resolve) =>
          setTimeout(resolve, fileId === "looseB" ? 30 : 5),
        );
        return metadataFor(fileId);
      },
    });
    expect(delayed).toEqual(reference);
    // Exactly one read per loose item, in selection order, none for the
    // folder (its listing already carries size/md5).
    expect(delayedIds).toEqual(["looseA", "gone", "looseB"]);

    const path = (entry: PlannedBulkFile): string =>
      [...entry.rootSegments, ...entry.file.destRelativePath].join("/");
    expect(delayed.files.map(path)).toEqual([
      "Album/Sub/in.mp3",
      "a.mp3",
      "b.mp3",
    ]);
    expect(delayed.skipped.map((s) => `${s.reason}:${s.relativePath}`)).toEqual(
      ["native_doc:Sub/Doc"],
    );
    expect(delayed.unavailable).toEqual([
      { name: "gone.mp3", kind: "not_found" },
    ]);
    expect(delayed.roots).toEqual(["Album"]);
    expect(delayed.totalBytes).toBe(120);
    expect(delayed.truncated).toBe(false);
  });

  it("rejects when the selection is aborted while loose metadata is in flight", async () => {
    const items = Array.from({ length: 4 }, (_, i) =>
      driveItem({ id: `loose-${String(i)}`, title: `s${String(i)}.mp3` }),
    );
    const controller = new AbortController();
    const started: string[] = [];
    const run = expandSelectionToPlan(items, "tok", {
      signal: controller.signal,
      // Mirrors fetchMetadataBestEffort: an aborted read RESOLVES with empty
      // metadata instead of rejecting, so only the ordered pass's
      // throwIfAborted() can stop the plan.
      fetchMetadata: (fileId, signal) => {
        started.push(fileId);
        return new Promise((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              resolve({ metadata: {}, fileGone: false });
            },
            { once: true },
          );
        });
      },
    });
    await vi.waitFor(() => {
      expect(started).toHaveLength(4);
    });
    controller.abort();
    await expect(run).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("expandTelegramSelectionToPlan", () => {
  const track = (id: string, extra: Partial<Track> = {}): Track => ({
    id,
    title: "Title",
    artist: "",
    streamUrl: "",
    ...extra,
  });

  it("maps Telegram items, de-duplicates names, and reports unresolved items", () => {
    const plan = expandTelegramSelectionToPlan([
      {
        id: "123:1",
        title: "Loose title",
        isFolder: false,
        size: 10,
        trackInfo: track("123:1", { originalName: "Song.mp3", size: 20 }),
      },
      {
        id: "123:2",
        title: "Song.mp3",
        isFolder: false,
        trackInfo: track("123:2", { originalName: "  " }),
      },
      { id: "-1001:3", title: "Missing", isFolder: false },
      { id: "drive-file", title: "Not telegram", isFolder: false },
    ]);

    expect(plan.files).toEqual([
      {
        rootSegments: [],
        file: {
          id: "123:1",
          name: "Song.mp3",
          mimeType: "audio/mpeg",
          size: 10,
          relativeDir: [],
          telegram: { peerId: "123", messageId: 1 },
          destName: "Song.mp3",
          destRelativePath: ["Song.mp3"],
        },
      },
      {
        rootSegments: [],
        file: {
          id: "123:2",
          name: "Song.mp3",
          mimeType: "audio/mpeg",
          size: undefined,
          relativeDir: [],
          telegram: { peerId: "123", messageId: 2 },
          destName: "Song (1).mp3",
          destRelativePath: ["Song (1).mp3"],
        },
      },
    ]);
    expect(plan.unavailable).toEqual([
      { name: "Missing", kind: "not_found" },
    ]);
    expect(plan.skipped).toEqual([]);
    expect(plan.roots).toEqual([]);
    expect(plan.truncated).toBe(false);
    expect(plan.totalFiles).toBe(2);
    expect(plan.totalBytes).toBe(10);
  });
});
