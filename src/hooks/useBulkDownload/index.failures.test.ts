// @vitest-environment jsdom
import {
  MockChannel,
  startBehavior,
  listStub,
  metadataStub,
  metadataState,
  mockedInvoke,
  mockedGetValidToken,
  mockedGetEffectiveDownloadPath,
  mockedGetCustomDownloadPath,
  mockedJoin,
  t,
  setupListings,
  folderItem,
  looseItem,
} from "./useBulkDownloadTestUtils";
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
  it("cancelling during the metadata prefetch ends the job without a download", async () => {
    // Loose files are metadata-probed up front (bounded parallel); an
    // abort there must still end as "cancelled", never start the job.
    metadataState.abortable = true;
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      const run = hook.result.current.handleBulkDownload([looseItem]);
      await hook.result.current.cancelBulkDownload();
      await run;
    });
    expect(hook.result.current.summary?.cancelled).toBe(true);
    expect(hook.result.current.bulkMessage).toContain("Download cancelled.");
    expect(
      mockedInvoke.mock.calls.filter((c) => c[0] === "start_file_download"),
    ).toHaveLength(0);
  });

  it("one failing file does not stop the job; the summary lists it", async () => {
    startBehavior.set("f2", "network: a network error occurred");
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      await hook.result.current.handleBulkDownload([folderItem]);
    });
    expect(hook.result.current.summary?.completed).toBe(1);
    expect(hook.result.current.summary?.total).toBe(2);
    expect(hook.result.current.summary?.failed).toHaveLength(1);
    expect(hook.result.current.summary?.failed[0]?.name).toBe(
      "My Folder/Sub/b.mp3",
    );
    expect(hook.result.current.summary?.fatalKind).toBeUndefined();
    expect(hook.result.current.bulkMessage).toContain("1 failed");
    // A partial finish is an error toast (red "!"), not a success check.
    expect(hook.result.current.bulkMessageKind).toBe("error");
    expect(
      mockedInvoke.mock.calls.filter((c) => c[0] === "start_file_download"),
    ).toHaveLength(2);
  });

  it("a gone loose file counts as failed without invoking a download", async () => {
    metadataStub.set("loose", { metadata: {}, fileGone: true });
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      await hook.result.current.handleBulkDownload([looseItem]);
    });
    expect(hook.result.current.summary?.completed).toBe(0);
    expect(hook.result.current.summary?.total).toBe(1);
    expect(hook.result.current.summary?.failed).toHaveLength(1);
    expect(hook.result.current.bulkMessage).toContain("1 failed");
    expect(
      mockedInvoke.mock.calls.filter((c) => c[0] === "start_file_download"),
    ).toHaveLength(0);
  });

  it("an invalid_path failure stops the whole job as a destination fatal", async () => {
    startBehavior.set(
      "f1",
      "invalid_path: the destination folder is outside the download folder",
    );
    startBehavior.set(
      "f2",
      "invalid_path: the destination folder is outside the download folder",
    );
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      await hook.result.current.handleBulkDownload([folderItem]);
    });
    expect(hook.result.current.summary?.fatalKind).toBe("destination");
    expect(hook.result.current.bulkMessageKind).toBe("error");
  });

  it("an unauthorized failure stops the whole job as fatal", async () => {
    startBehavior.set("f1", "unauthorized: the Google sign-in expired");
    startBehavior.set("f2", "unauthorized: the Google sign-in expired");
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      await hook.result.current.handleBulkDownload([folderItem]);
    });
    expect(hook.result.current.summary?.fatalKind).toBe("unauthorized");
    expect(hook.result.current.summary?.cancelled).toBe(false);
  });

  it("refuses to start when the destination cannot fit the selection", async () => {
    mockedInvoke.mockImplementation((cmd: string) => {
      if (cmd === "file_download_free_space") return Promise.resolve(150);
      return Promise.reject(new Error(`unexpected invoke ${cmd}`));
    });
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      await hook.result.current.handleBulkDownload([folderItem]);
    });
    expect(hook.result.current.summary?.fatalKind).toBe("no_space");
    // The no_space toast must be the red "!" — the kind is what
    // DownloadToast's icon reads.
    expect(hook.result.current.bulkMessageKind).toBe("error");
    expect(
      mockedInvoke.mock.calls.filter((c) => c[0] === "start_file_download"),
    ).toHaveLength(0);
  });

  it("cancelling one file lets the rest of the job finish", async () => {
    // Five files, concurrency 4: four run, one stays queued. Cancelling
    // a running file frees its slot for the queued one.
    listStub.entries.set("root", [
      { id: "f1", name: "a.mp3", mimeType: "audio/mpeg", size: "100" },
      { id: "f2", name: "b.mp3", mimeType: "audio/mpeg", size: "100" },
      { id: "f3", name: "c.mp3", mimeType: "audio/mpeg", size: "100" },
      { id: "f4", name: "d.mp3", mimeType: "audio/mpeg", size: "100" },
      { id: "f5", name: "e.mp3", mimeType: "audio/mpeg", size: "100" },
    ]);
    const started = new Set<string>();
    const resolvers = new Map<string, (v: unknown) => void>();
    const downloadIdToFile = new Map<string, string>();
    mockedInvoke.mockImplementation((cmd: string, args?: unknown) => {
      if (cmd === "file_download_free_space")
        return Promise.resolve(10_000_000);
      if (cmd === "ensure_download_directory")
        return Promise.resolve(undefined);
      if (cmd === "cancel_file_download") {
        const downloadId = (args as { downloadId: string }).downloadId;
        const fileId = downloadIdToFile.get(downloadId);
        const reject = resolvers.get(fileId ?? "");
        resolvers.delete(fileId ?? "");
        reject?.(new Error("cancelled: user cancelled"));
        return Promise.resolve(true);
      }
      if (cmd === "start_file_download") {
        const request = (
          args as { request: { fileId: string; downloadId: string } }
        ).request;
        started.add(request.fileId);
        downloadIdToFile.set(request.downloadId, request.fileId);
        return new Promise((resolve, reject) => {
          resolvers.set(request.fileId, (v: unknown) => {
            if (v instanceof Error) reject(v);
            else resolve(v);
          });
        });
      }
      return Promise.resolve(undefined);
    });

    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      const run = hook.result.current.handleBulkDownload([folderItem]);
      await vi.waitFor(() => {
        expect(started.size).toBe(4);
      });
      await hook.result.current.cancelBulkFile(0);
      // The queued fifth file takes the freed slot.
      await vi.waitFor(() => {
        expect(started.size).toBe(5);
      });
      for (const [fileId, resolve] of [...resolvers.entries()]) {
        resolve({ path: `/Downloads/${fileId}`, size: 100, resumed: false });
      }
      await run;
    });

    expect(hook.result.current.summary?.completed).toBe(4);
    expect(hook.result.current.summary?.total).toBe(5);
    expect(hook.result.current.summary?.failed).toHaveLength(0);
    expect(hook.result.current.bulkFileStates[0]?.status).toBe("cancelled");
    expect(
      hook.result.current.bulkFileStates.filter((s) => s.status === "done"),
    ).toHaveLength(4);
  });
});
