// @vitest-environment jsdom
import { MockChannel, startBehavior, listStub, metadataStub, metadataState, mockedInvoke, mockedGetValidToken, mockedGetEffectiveDownloadPath, mockedGetCustomDownloadPath, mockedJoin, t, setupListings, folderItem, looseItem } from "./useBulkDownloadTestUtils";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBulkDownload } from "./index";

beforeEach(() => {
  vi.clearAllMocks();
  MockChannel.instances.length = 0;
  startBehavior.clear();
  metadataStub.clear();
  listStub.entries.clear();
  setupListings();
  listStub.abortable = false;
  metadataState.abortable = false;
  mockedGetValidToken.mockResolvedValue("tok");
  mockedGetEffectiveDownloadPath.mockResolvedValue("/Downloads");
  mockedGetCustomDownloadPath.mockReturnValue(null);
  mockedJoin.mockImplementation((...parts: string[]) =>
    Promise.resolve(parts.join("/")),
  );
  mockedInvoke.mockImplementation((cmd: string, args?: unknown) => {
    switch (cmd) {
      case "file_download_free_space":
        return Promise.resolve(10_000_000);
      case "ensure_download_directory":
      case "register_download_path":
        return Promise.resolve(undefined);
      case "pause_file_download":
      case "resume_file_download":
      case "cancel_file_download":
        return Promise.resolve(true);
      case "telegram_cancel_download":
        return Promise.resolve(undefined);
      case "telegram_start_download": {
        const request = (
          args as {
            request: { destPath: string; expectedSize?: number };
          }
        ).request;
        return Promise.resolve({
          path: request.destPath,
          size: request.expectedSize ?? 100,
          resumed: false,
        });
      }
      case "start_file_download": {
        const request = (
          args as {
            request: { fileId: string; downloadId: string };
          }
        ).request;
        const behavior = startBehavior.get(request.fileId) ?? "ok";
        if (behavior !== "ok") return Promise.reject(new Error(behavior));
        return Promise.resolve({
          path: "/Downloads/x",
          size: 100,
          resumed: false,
        });
      }
      default:
        return Promise.reject(new Error(`unexpected invoke ${cmd}`));
    }
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("useBulkDownload", () => {
  it("a selection with nothing downloadable reports empty instead of 0-file done", async () => {
    metadataStub.set("loose", {
      metadata: { mimeType: "application/vnd.google-apps.document" },
      fileGone: false,
    });
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      await hook.result.current.handleBulkDownload([looseItem]);
    });
    expect(hook.result.current.isBulkDownloading).toBe(false);
    expect(hook.result.current.bulkMessage).toContain(
      "Nothing in the selection can be downloaded.",
    );
    expect(
      mockedInvoke.mock.calls.filter((c) => c[0] === "start_file_download"),
    ).toHaveLength(0);
  });

  it("cancelling during the scan ends the job as cancelled", async () => {
    listStub.abortable = true;
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      const run = hook.result.current.handleBulkDownload([folderItem]);
      await hook.result.current.cancelBulkDownload();
      await run;
    });
    expect(hook.result.current.isBulkDownloading).toBe(false);
    expect(hook.result.current.summary?.cancelled).toBe(true);
    expect(hook.result.current.bulkMessage).toContain("Download cancelled.");
    expect(hook.result.current.bulkMessageKind).toBe("info");
  });

  it("previews the selection without starting a job: 2-file folder + 1 loose file = 3 files", async () => {
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      const plan = await hook.result.current.previewBulkSelection([
        looseItem,
        folderItem,
      ]);
      expect(plan?.totalFiles).toBe(3);
      // Folder files (100 + 200) + loose file (metadata default 50).
      expect(plan?.totalBytes).toBe(350);
    });
    expect(hook.result.current.previewPlan?.totalFiles).toBe(3);
    expect(hook.result.current.isPreviewing).toBe(false);
    expect(hook.result.current.isBulkDownloading).toBe(false);
    expect(
      mockedInvoke.mock.calls.filter((c) => c[0] === "start_file_download"),
    ).toHaveLength(0);
  });

  it("starts a planned subset: unticked files are never downloaded", async () => {
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      const plan = await hook.result.current.previewBulkSelection([
        looseItem,
        folderItem,
      ]);
      if (plan === null) throw new Error("preview returned no plan");
      // Keep only the loose file (plan order: folder files first, then
      // the loose file last).
      const subset = {
        ...plan,
        files: plan.files.filter((f) => f.rootSegments.length === 0),
        totalBytes: 50,
        totalFiles: 1,
      };
      await hook.result.current.startPlannedDownload(subset);
    });
    expect(hook.result.current.summary?.completed).toBe(1);
    expect(hook.result.current.summary?.total).toBe(1);
    const starts = mockedInvoke.mock.calls.filter(
      (c) => c[0] === "start_file_download",
    );
    expect(starts).toHaveLength(1);
    expect(
      (starts[0]?.[1] as { request: { fileId: string } }).request.fileId,
    ).toBe("loose");
  });

  it("ignores a second download while one job is running", async () => {
    listStub.abortable = true;
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      const run = hook.result.current.handleBulkDownload([folderItem]);
      // Second call while the first job holds the guard: no second scan.
      await hook.result.current.handleBulkDownload([looseItem]);
      await hook.result.current.cancelBulkDownload();
      await run;
    });
    expect(hook.result.current.summary?.cancelled).toBe(true);
  });
});
