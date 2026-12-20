// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TFunction } from "i18next";
import type { DriveItem } from "../../types";
import { invoke } from "@tauri-apps/api/core";
import type { InvokeArgs } from "@tauri-apps/api/core";
import { join } from "@tauri-apps/api/path";
import { getValidToken } from "../../utils/apiClient";
import {
  getEffectiveDownloadPath,
  getCustomDownloadPath,
} from "../../utils/downloadPath";
import { useBulkDownload } from "./index";
import type { FileDownloadProgressEvent } from "../../utils/fileDownload";
import en from "../../locales/en/translation.json";

const { MockChannel, startBehavior, listStub, metadataStub, metadataState } =
  vi.hoisted(() => {
    class MockChannel {
      static instances: MockChannel[] = [];
      onmessage: (event: FileDownloadProgressEvent) => void;
      constructor(onmessage: (event: FileDownloadProgressEvent) => void) {
        this.onmessage = onmessage;
        MockChannel.instances.push(this);
      }
    }
    return {
      MockChannel,
      // fileId -> "ok" | error code string thrown by start_file_download.
      startBehavior: new Map<string, string>(),
      // folderId -> Drive listing entries the real scanFolderTree walks.
      // Mocked at the listing layer (not scanFolderTree itself): the scan
      // calls its own module-internal scanFolderTree, so mocking the
      // export would not intercept it — the real scan would hit the
      // network and hang.
      listStub: {
        entries: new Map<string, Array<Record<string, unknown>>>(),
        // When true, listings wait for the abort signal instead of
        // resolving (lets the cancel test interrupt a scan in flight).
        abortable: false,
      },
      // fileId -> metadata returned by fetchMetadataBestEffort.
      metadataStub: new Map<
        string,
        { metadata: Record<string, unknown>; fileGone: boolean }
      >(),
      // When true, metadata reads wait for the abort signal instead of
      // resolving (lets the cancel test interrupt the prefetch phase).
      // The real best-effort read swallows its own abort error and
      // resolves with empty metadata, so this mirrors production.
      metadataState: { abortable: false },
    };
  });

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  Channel: MockChannel,
}));

vi.mock("@tauri-apps/api/path", () => ({
  join: vi.fn(),
}));

vi.mock("../../utils/apiClient", () => ({
  getValidToken: vi.fn(),
  fetchWithAuth: vi.fn(),
}));

vi.mock("../../utils/downloadPath", () => ({
  getEffectiveDownloadPath: vi.fn(),
  getCustomDownloadPath: vi.fn(),
  setCustomDownloadPath: vi.fn(),
}));

vi.mock("../../utils/drivePagination", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../utils/drivePagination")>();
  return {
    ...actual,
    listFolderAllEntries: vi.fn(
      (
        _token: string,
        folderId: string,
        signal?: AbortSignal,
      ): Promise<Array<Record<string, unknown>>> => {
        if (listStub.abortable) {
          return new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              reject(new DOMException("aborted", "AbortError"));
            });
          });
        }
        return Promise.resolve(listStub.entries.get(folderId) ?? []);
      },
    ),
    fetchDriveFileById: vi.fn(() =>
      Promise.reject(new Error("no target stub")),
    ),
  };
});

vi.mock("../../utils/fileDownload", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../utils/fileDownload")>();
  return {
    ...actual,
    fetchMetadataBestEffort: vi.fn((fileId: string, signal?: AbortSignal) => {
      if (metadataState.abortable) {
        // Same shape as the real best-effort read: an aborted GET resolves
        // with empty metadata instead of rejecting.
        return new Promise<{
          metadata: import("../../utils/fileDownload").DriveFileMetadata;
          fileGone: boolean;
        }>((resolve) => {
          signal?.addEventListener(
            "abort",
            () => {
              resolve({ metadata: {}, fileGone: false });
            },
            { once: true },
          );
        });
      }
      const hit = metadataStub.get(fileId);
      if (hit) return Promise.resolve(hit);
      return Promise.resolve({
        metadata: { size: 50, mimeType: "audio/mpeg" },
        fileGone: false,
      });
    }),
  };
});

const mockedInvoke = vi.mocked(invoke);
const mockedGetValidToken = vi.mocked(getValidToken);
const mockedGetEffectiveDownloadPath = vi.mocked(getEffectiveDownloadPath);
const mockedGetCustomDownloadPath = vi.mocked(getCustomDownloadPath);
const mockedJoin = vi.mocked(join);

const t = ((key: string, options?: Record<string, unknown>) => {
  let acc: unknown = en;
  for (const part of key.split(".")) {
    if (typeof acc === "object" && acc !== null) {
      acc = (acc as Record<string, unknown>)[part];
    } else {
      return "";
    }
  }
  if (typeof acc !== "string") return "";
  return acc.replace(/\{\{(\w+)\}\}/g, (_m, name: string) => {
    const value = options?.[name];
    return typeof value === "string" || typeof value === "number"
      ? String(value)
      : "";
  });
}) as unknown as TFunction;

const FOLDER_MIME = "application/vnd.google-apps.folder";

function setupListings(): void {
  listStub.entries.set("root", [
    { id: "f1", name: "a.mp3", mimeType: "audio/mpeg", size: "100" },
    { id: "sub", name: "Sub", mimeType: FOLDER_MIME },
  ]);
  listStub.entries.set("sub", [
    { id: "f2", name: "b.mp3", mimeType: "audio/mpeg", size: "200" },
  ]);
}

const folderItem: DriveItem = {
  id: "root",
  title: "My Folder",
  isFolder: true,
};

const looseItem: DriveItem = {
  id: "loose",
  title: "single.mp3",
  isFolder: false,
};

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
  it("bulk-downloads Telegram tracks through telegram_start_download without a Google token", async () => {
    mockedGetValidToken.mockResolvedValue(null);
    const tgItems: DriveItem[] = [
      {
        id: "-1001:7",
        title: "TG Song",
        isFolder: false,
        size: 2048,
        sourceKind: "telegram",
        trackInfo: {
          id: "-1001:7",
          title: "TG Song",
          artist: "",
          streamUrl: "",
          source: "telegram",
          size: 2048,
          originalName: "song.mp3",
        },
      },
    ];
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      await hook.result.current.handleBulkDownload(tgItems);
    });

    expect(hook.result.current.summary?.completed).toBe(1);
    expect(hook.result.current.summary?.total).toBe(1);
    expect(hook.result.current.bulkMessageKind).toBe("success");
    const call = mockedInvoke.mock.calls.find(
      (c) => c[0] === "telegram_start_download",
    );
    expect(call?.[1]).toMatchObject({
      request: {
        peerId: "-1001",
        messageId: 7,
        destPath: "/Downloads/song.mp3",
        expectedSize: 2048,
      },
    });
    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(
      mockedInvoke.mock.calls.filter((c) => c[0] === "start_file_download"),
    ).toHaveLength(0);
  });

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

  it("downloads Telegram-only selections through telegram_start_download without Drive metadata/auth", async () => {
    mockedGetValidToken.mockResolvedValue(null);
    const telegramItem: DriveItem = {
      id: "-1001:42",
      title: "TG Song",
      isFolder: false,
      sourceKind: "telegram",
      trackInfo: {
        id: "-1001:42",
        source: "telegram",
        title: "TG Song",
        artist: "",
        streamUrl: "",
        originalName: "TG Song.flac",
      },
    };
    const hook = renderHook(() => useBulkDownload(t));

    await act(async () => {
      await hook.result.current.handleBulkDownload([telegramItem]);
    });
    expect(mockedGetValidToken).not.toHaveBeenCalled();
    const telegramStarts = mockedInvoke.mock.calls.filter(
      (c) => c[0] === "telegram_start_download",
    );
    expect(telegramStarts).toHaveLength(1);
    expect(
      mockedInvoke.mock.calls.filter((c) => c[0] === "start_file_download"),
    ).toHaveLength(0);
    expect(hook.result.current.summary?.completed).toBe(1);

    const preview = await hook.result.current.previewBulkSelection([
      telegramItem,
    ]);
    expect(preview?.files).toHaveLength(1);
    expect(preview?.files[0]?.file.destName).toBe("TG Song.flac");
    expect(mockedGetValidToken).not.toHaveBeenCalled();
  });

  it("skips Telegram items in a mixed selection instead of sending them to Drive", async () => {
    const telegramItem: DriveItem = {
      id: "-1001:42",
      title: "TG Song",
      isFolder: false,
      sourceKind: "telegram",
    };
    const hook = renderHook(() => useBulkDownload(t));

    await act(async () => {
      await hook.result.current.handleBulkDownload([telegramItem, looseItem]);
    });

    const starts = mockedInvoke.mock.calls.filter(
      (c) => c[0] === "start_file_download",
    );
    expect(starts).toHaveLength(1);
    const request = (starts[0]?.[1] as { request: { fileId: string } }).request;
    expect(request.fileId).toBe("loose");
  });
});
