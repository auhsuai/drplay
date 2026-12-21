import { describe, it, expect, vi } from "vitest";
import type { DriveItem } from "../../types";
import type { DriveFileMetadata } from "../fileDownload";
import { expandSelectionToPlan, type FolderDownloadScan, type PlannedBulkFile } from ".";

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
    metadata: import("../fileDownload").DriveFileMetadata,
    fileGone = false,
  ): ((fileId: string) => Promise<{
    metadata: import("../fileDownload").DriveFileMetadata;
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