// @vitest-environment jsdom
import { MockChannel, startBehavior, listStub, metadataStub, metadataState, mockedInvoke, mockedGetValidToken, mockedGetEffectiveDownloadPath, mockedGetCustomDownloadPath, mockedJoin, t, setupListings, folderItem, looseItem } from "./useBulkDownloadTestUtils";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriveItem } from "../../types";
import type { InvokeArgs } from "@tauri-apps/api/core";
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
  it("downloads a mixed selection: loose file plus a whole folder tree", async () => {
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      await hook.result.current.handleBulkDownload([looseItem, folderItem]);
    });
    expect(hook.result.current.isBulkDownloading).toBe(false);
    expect(hook.result.current.summary?.completed).toBe(3);
    expect(hook.result.current.summary?.total).toBe(3);
    expect(hook.result.current.summary?.failed).toHaveLength(0);
    expect(hook.result.current.bulkMessage).toContain(
      "Downloaded 3 of 3 files",
    );
    expect(hook.result.current.bulkMessageKind).toBe("success");
    // Loose file straight into /Downloads, folder files under /Downloads/My Folder.
    const starts = mockedInvoke.mock.calls.filter(
      (c) => c[0] === "start_file_download",
    );
    expect(starts).toHaveLength(3);
    const dests = starts.map(
      (c) => (c[1] as { request: { destPath: string } }).request.destPath,
    );
    expect(dests).toContain("/Downloads/single.mp3");
    expect(dests).toContain("/Downloads/My Folder/a.mp3");
    expect(dests).toContain("/Downloads/My Folder/Sub/b.mp3");
  });

  it("propagates resourceKey for loose and folder files into start_file_download", async () => {
    listStub.entries.set("root", [
      {
        id: "f1",
        name: "a.mp3",
        mimeType: "audio/mpeg",
        size: "100",
        resourceKey: "rk-folder-file",
      },
    ]);
    const sharedLoose: DriveItem = {
      ...looseItem,
      id: "loose-shared",
      title: "shared.mp3",
      resourceKey: "rk-loose",
    };
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      await hook.result.current.handleBulkDownload([sharedLoose, folderItem]);
    });
    const requests = mockedInvoke.mock.calls
      .filter((c) => c[0] === "start_file_download")
      .map(
        (c) =>
          (c[1] as { request: { fileId: string; resourceKey?: string } })
            .request,
      );
    expect(
      requests
        .map((r) => [r.fileId, r.resourceKey])
        .sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ["f1", "rk-folder-file"],
      ["loose-shared", "rk-loose"],
    ]);
  });

  it("builds each destination with ONE join per file, not one per segment", async () => {
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      await hook.result.current.handleBulkDownload([folderItem]);
    });
    // 1 job-level root join (ensure_download_directory) + exactly 1 per
    // file: 2 files = 3 IPC round trips, not 1 + 2 + 3 = 6.
    expect(mockedJoin).toHaveBeenCalledTimes(3);
    // Every path segment goes into a single call, `dir` still the base.
    expect(mockedJoin.mock.calls).toContainEqual([
      "/Downloads",
      "My Folder",
      "Sub",
      "b.mp3",
    ]);
    expect(mockedJoin.mock.calls).toContainEqual([
      "/Downloads",
      "My Folder",
      "a.mp3",
    ]);
    expect(mockedJoin.mock.calls).toContainEqual(["/Downloads", "My Folder"]);
  });

  it("registers the default download dir too, so the Rust root cannot go stale", async () => {
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      await hook.result.current.handleBulkDownload([looseItem]);
    });
    const registerIdx = mockedInvoke.mock.calls.findIndex(
      (c) => c[0] === "register_download_path",
    );
    const startIdx = mockedInvoke.mock.calls.findIndex(
      (c) => c[0] === "start_file_download",
    );
    expect(mockedInvoke.mock.calls[registerIdx]).toEqual([
      "register_download_path",
      { path: "/Downloads" },
    ]);
    expect(startIdx).toBeGreaterThan(registerIdx);
  });

  it("still runs the job when register_download_path fails (scope extend must not block the flow)", async () => {
    const base = mockedInvoke.getMockImplementation();
    mockedInvoke.mockImplementation((cmd: string, args?: InvokeArgs) => {
      if (cmd === "register_download_path") {
        return Promise.reject(new Error("scope denied"));
      }
      return base ? base(cmd, args) : Promise.resolve(undefined);
    });
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      await hook.result.current.handleBulkDownload([looseItem]);
    });
    expect(hook.result.current.summary?.completed).toBe(1);
  });

  it("a rejected join fails only that file, exactly like any other error", async () => {
    // No new error swallowing: the join rejection still flows through the
    // per-file catch (unknown kind = non-fatal), so the job keeps going.
    mockedJoin.mockImplementation((...parts: string[]) =>
      parts.includes("b.mp3")
        ? Promise.reject(new Error("path: join failed"))
        : Promise.resolve(parts.join("/")),
    );
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      await hook.result.current.handleBulkDownload([folderItem]);
    });
    expect(hook.result.current.summary?.completed).toBe(1);
    expect(hook.result.current.summary?.total).toBe(2);
    expect(hook.result.current.summary?.failed.map((f) => f.name)).toEqual([
      "My Folder/Sub/b.mp3",
    ]);
    // The file whose path could not be built never reaches the streamer.
    expect(
      mockedInvoke.mock.calls.filter((c) => c[0] === "start_file_download"),
    ).toHaveLength(1);
  });
});
