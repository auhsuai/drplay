// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import type { DriveLookupEntry } from "../uploadDriveLookup";
import { applyChoiceToAllRemaining, getPendingConflictCount, getUploadConflictSnapshot, resolveUploadConflict } from "../uploadConflictCoordinator";
import { cancelJob, clearFinishedJobs, discardAllUploads, enqueueUploads, getUploadJob, getUploadJobs, pauseJob, resetUploadsForTests, resumeJob } from "../uploadQueue";
import { resetUploadSessionPersistForTests } from "../uploadSessionPersist";
import { setUploadConflictMode, setUploadStreams } from "../uploadSettings";
import { SIZE, file, entry, flush } from "./uploadConflictFlow.testUtils";

const {
  MockChannel,
  invokeMock,
  getValidTokenMock,
  listChildrenMock,
  hashHandlerMock,
  captureErrorMock,
  calls,
} = vi.hoisted(() => {
  class MockChannel {
    static instances: MockChannel[] = [];
    onmessage: (event: unknown) => void;
    constructor(onmessage: (event: unknown) => void) {
      this.onmessage = onmessage;
      MockChannel.instances.push(this);
    }
  }
  return {
    MockChannel,
    invokeMock: vi.fn(),
    getValidTokenMock: vi.fn(),
    listChildrenMock: vi.fn(),
    hashHandlerMock: vi.fn<(path: string) => Promise<string>>(),
    captureErrorMock: vi.fn(() => Promise.resolve()),
    calls: {
      register: [] as string[],
      start: [] as Record<string, unknown>[],
      control: [] as Array<{ command: string; uploadId: string }>,
      hash: [] as string[],
      deferred: new Map<
        string,
        {
          resolve: (value: unknown) => void;
          reject: (error: unknown) => void;
        }
      >(),
    },
  };
});
vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  Channel: MockChannel,
}));
vi.mock("../tokenRefresh", () => ({ getValidToken: getValidTokenMock }));
vi.mock("../errorLog", () => ({ captureError: captureErrorMock }));
vi.mock("../uploadDriveLookup", () => ({
  listDriveChildEntries: listChildrenMock,
}));
function startFor(id: string): Record<string, unknown> | undefined {
  return calls.start.find((req) => req.uploadId === id);
}
async function resolveStart(
  id: string,
  result: Record<string, unknown> = {},
): Promise<void> {
  const deferred = calls.deferred.get(id);
  if (!deferred) throw new Error(`no pending start for ${id}`);
  deferred.resolve({
    fileId: `drive-${id}`,
    name: id,
    size: SIZE,
    ...result,
  });
  await flush();
}
async function rejectStart(id: string, error: unknown): Promise<void> {
  const deferred = calls.deferred.get(id);
  if (!deferred) throw new Error(`no pending start for ${id}`);
  deferred.reject(error);
  await flush();
}
beforeEach(async () => {
  localStorage.clear();
  await db.uploadSessions.clear();
  resetUploadsForTests();
  resetUploadSessionPersistForTests();
  setUploadStreams(4);
  setUploadConflictMode("ask");
  calls.register.length = 0;
  calls.start.length = 0;
  calls.control.length = 0;
  calls.hash.length = 0;
  calls.deferred.clear();
  MockChannel.instances.length = 0;

  invokeMock.mockReset();
  getValidTokenMock.mockReset();
  listChildrenMock.mockReset();
  hashHandlerMock.mockReset();
  captureErrorMock.mockClear();

  getValidTokenMock.mockResolvedValue("token-1");
  listChildrenMock.mockResolvedValue([]);
  hashHandlerMock.mockResolvedValue("abc123");

  invokeMock.mockImplementation(
    (command: string, args?: Record<string, unknown>) => {
      const rawPath = (args as { path?: unknown } | undefined)?.path;
      const pathArg = typeof rawPath === "string" ? rawPath : "";
      if (command === "register_upload_path") {
        calls.register.push(pathArg);
        return Promise.resolve();
      }
      if (command === "hash_upload_file") {
        calls.hash.push(pathArg);
        return hashHandlerMock(pathArg);
      }
      if (command === "start_file_upload") {
        const request = (args as { request: Record<string, unknown> }).request;
        const uploadId = String(request.uploadId);
        calls.start.push(request);
        return new Promise((resolve, reject) => {
          calls.deferred.set(uploadId, { resolve, reject });
        });
      }
      if (
        command === "pause_upload" ||
        command === "resume_upload" ||
        command === "cancel_upload"
      ) {
        calls.control.push({
          command,
          uploadId: (args as { uploadId: string }).uploadId,
        });
        return Promise.resolve(true);
      }
      return Promise.resolve(null);
    },
  );
});
afterEach(() => {
  resetUploadsForTests();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("upload conflict preflight — same-batch replace", () => {
  it("waits for the previous job, reuses its fileId, and does not block non-conflict jobs", async () => {
    setUploadConflictMode("replace");
    listChildrenMock.mockResolvedValue([]);

    const ids = enqueueUploads(
      [file("a.txt"), file("b.txt"), file("a.txt")],
      "folder-1",
    );
    await flush();

    const first = ids[0] ?? "";
    const other = ids[1] ?? "";
    const second = ids[2] ?? "";
    expect(calls.start.map((req) => req.uploadId).sort()).toEqual(
      [first, other].sort(),
    );
    expect(getUploadJob(second)?.status).toBe("queued");

    const firstChannelIndex = calls.start.findIndex(
      (req) => req.uploadId === first,
    );
    MockChannel.instances[firstChannelIndex]?.onmessage({
      stage: "session",
      uploadId: first,
      sessionUri: "https://upload.example/session/SECRET-1",
      total: SIZE,
      fileId: "drive-first",
    });
    await resolveStart(first);

    expect(listChildrenMock).toHaveBeenCalledTimes(1);
    expect(startFor(second)).toMatchObject({
      uploadId: second,
      fileName: "a.txt",
      conflictAction: "replace",
      replaceFileId: "drive-first",
    });
    expect(startFor(second)?.clientGeneratedId).toBeUndefined();
    expect(getUploadJob(second)?.status).toBe("uploading");
  });

  it("re-looks up Drive once when the previous job succeeded without a fileId", async () => {
    setUploadConflictMode("replace");
    listChildrenMock
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([entry("a.txt", { id: "drive-late" })]);

    const ids = enqueueUploads([file("a.txt"), file("a.txt")], "folder-1");
    await flush();
    const first = ids[0] ?? "";
    const second = ids[1] ?? "";
    expect(calls.start).toHaveLength(1);

    await resolveStart(first);
    await flush();

    expect(listChildrenMock).toHaveBeenCalledTimes(2);
    expect(listChildrenMock.mock.calls[1]?.[1]).toBe("folder-1");
    expect(startFor(second)).toMatchObject({
      conflictAction: "replace",
      replaceFileId: "drive-late",
    });
  });

  it("does not PATCH the same Drive file concurrently when replace mode has a Drive candidate and same-batch duplicates", async () => {
    setUploadConflictMode("replace");
    listChildrenMock.mockResolvedValue([
      entry("a.txt", { id: "drive-existing" }),
    ]);

    const ids = enqueueUploads([file("a.txt"), file("a.txt")], "folder-1");
    await flush();
    const first = ids[0] ?? "";
    const second = ids[1] ?? "";

    expect(calls.start.map((req) => req.uploadId)).toEqual([first]);
    expect(startFor(first)).toMatchObject({
      replaceFileId: "drive-existing",
      conflictAction: "replace",
    });
    expect(getUploadJob(second)?.status).toBe("queued");

    await resolveStart(first);
    await flush();

    expect(calls.start.map((req) => req.uploadId)).toEqual([first, second]);
    expect(startFor(second)).toMatchObject({
      replaceFileId: "drive-existing",
      conflictAction: "replace",
    });
    expect(listChildrenMock).toHaveBeenCalledTimes(1);
  });

  it("ask mode apply-all replace serializes same-batch jobs that share a Drive candidate", async () => {
    setUploadConflictMode("ask");
    listChildrenMock.mockResolvedValue([
      entry("a.txt", { id: "drive-existing" }),
    ]);

    const ids = enqueueUploads([file("a.txt"), file("a.txt")], "folder-1");
    await flush();
    const first = ids[0] ?? "";
    const second = ids[1] ?? "";
    expect(
      getUploadConflictSnapshot().activeBatch?.items.map((it) => it.uploadId),
    ).toEqual([first, second]);

    expect(applyChoiceToAllRemaining("replace")).toBe(true);
    await flush();

    expect(calls.start.map((req) => req.uploadId)).toEqual([first]);
    expect(startFor(first)).toMatchObject({
      replaceFileId: "drive-existing",
      conflictAction: "replace",
    });
    expect(getUploadJob(second)?.status).toBe("queued");

    await resolveStart(first);
    await flush();

    expect(calls.start.map((req) => req.uploadId)).toEqual([first, second]);
    expect(startFor(second)).toMatchObject({
      replaceFileId: "drive-existing",
      conflictAction: "replace",
    });
  });

  it("falls back to a fresh upload when the previous job failed and Drive has no file", async () => {
    setUploadConflictMode("replace");
    listChildrenMock.mockResolvedValue([]);

    const ids = enqueueUploads([file("a.txt"), file("a.txt")], "folder-1");
    await flush();
    const first = ids[0] ?? "";
    const second = ids[1] ?? "";

    await rejectStart(first, {
      code: "network",
      message: "network: dropped",
    });
    await flush();

    expect(getUploadJob(first)?.status).toBe("failed");
    expect(listChildrenMock).toHaveBeenCalledTimes(2);
    expect(getUploadJob(second)).toMatchObject({
      status: "uploading",
    });
    expect(getUploadJob(second)?.conflictAction).toBeUndefined();
    expect(getUploadJob(second)?.replaceFileId).toBeUndefined();
    expect(startFor(second)?.replaceFileId).toBeUndefined();
    expect(startFor(second)?.conflictAction).toBeUndefined();
  });
});

describe("upload conflict preflight — pause/cancel/discard/reset safety", () => {
  it("keeps a paused job paused when a dialog decision arrives, then uploads on resume", async () => {
    setUploadConflictMode("ask");
    listChildrenMock.mockResolvedValue([entry("a.txt", { id: "drive-a" })]);

    const [id = ""] = enqueueUploads([file("a.txt")], "folder-1");
    await flush();
    expect(getUploadConflictSnapshot().pendingCount).toBe(1);

    await expect(pauseJob(id)).resolves.toBe(true);
    expect(getUploadJob(id)?.status).toBe("paused");

    expect(resolveUploadConflict(id, "keepBoth")).toBe(true);
    await flush();
    expect(getUploadJob(id)).toMatchObject({
      status: "paused",
      conflictAction: "keepBoth",
      effectiveFileName: "a (1).txt",
    });
    expect(calls.start).toHaveLength(0);

    await expect(resumeJob(id)).resolves.toBe(true);
    await flush();
    expect(getUploadJob(id)?.status).toBe("uploading");
    expect(startFor(id)).toMatchObject({
      effectiveFileName: "a (1).txt",
      conflictAction: "keepBoth",
    });
  });

  it("keeps a paused job paused on skip resolution and skips it on resume without uploading", async () => {
    setUploadConflictMode("ask");
    listChildrenMock.mockResolvedValue([entry("a.txt", { id: "drive-a" })]);

    const [id = ""] = enqueueUploads([file("a.txt")], "folder-1");
    await flush();
    await pauseJob(id);
    expect(resolveUploadConflict(id, "skip")).toBe(true);
    await flush();

    expect(getUploadJob(id)?.status).toBe("paused");
    expect(calls.start).toHaveLength(0);

    await expect(resumeJob(id)).resolves.toBe(true);
    await flush();
    expect(getUploadJob(id)?.status).toBe("skipped");
    expect(calls.start).toHaveLength(0);
  });

  it("cancelling a job waiting on the dialog withdraws it and never uploads it", async () => {
    setUploadConflictMode("ask");
    listChildrenMock.mockResolvedValue([entry("a.txt", { id: "drive-a" })]);

    const ids = enqueueUploads([file("a.txt"), file("a.txt")], "folder-1");
    await flush();
    const first = ids[0] ?? "";
    const second = ids[1] ?? "";
    expect(getUploadConflictSnapshot().activeBatch?.items).toHaveLength(2);

    await expect(cancelJob(first)).resolves.toBe(true);
    expect(getUploadJob(first)?.status).toBe("cancelled");
    const snap = getUploadConflictSnapshot();
    expect(snap.activeBatch?.currentUploadId).toBe(second);
    expect(snap.pendingCount).toBe(1);

    expect(resolveUploadConflict(second, "skip")).toBe(true);
    await flush();
    expect(getUploadJob(second)?.status).toBe("skipped");
    expect(getUploadJob(first)?.status).toBe("cancelled");
    expect(calls.start).toHaveLength(0);
    expect(getUploadConflictSnapshot().activeBatch).toBeNull();
  });

  it("cancelling while the Drive lookup is still pending makes the late result a no-op", async () => {
    setUploadConflictMode("ask");
    let resolveLookup: ((entries: DriveLookupEntry[]) => void) | undefined;
    listChildrenMock.mockReturnValue(
      new Promise<DriveLookupEntry[]>((resolve) => {
        resolveLookup = resolve;
      }),
    );

    const [id = ""] = enqueueUploads([file("a.txt")], "folder-1");
    expect(getUploadJob(id)?.status).toBe("queued");
    await expect(cancelJob(id)).resolves.toBe(true);
    expect(getUploadJob(id)?.status).toBe("cancelled");

    resolveLookup?.([entry("a.txt", { id: "drive-a" })]);
    await flush();

    expect(getUploadJob(id)?.status).toBe("cancelled");
    expect(calls.start).toHaveLength(0);
    expect(getUploadConflictSnapshot().activeBatch).toBeNull();
  });

  it("discardAllUploads resolves pending prompts and drops jobs without uploading", async () => {
    setUploadConflictMode("ask");
    listChildrenMock.mockResolvedValue([entry("a.txt", { id: "drive-a" })]);

    enqueueUploads([file("a.txt")], "folder-1");
    await flush();
    expect(getPendingConflictCount()).toBe(1);

    discardAllUploads();
    await flush();

    expect(getUploadJobs()).toEqual([]);
    expect(getPendingConflictCount()).toBe(0);
    expect(getUploadConflictSnapshot().activeBatch).toBeNull();
    expect(calls.start).toHaveLength(0);
  });

  it("clearFinishedJobs leaves pending preflight state intact for live jobs", async () => {
    setUploadConflictMode("ask");
    listChildrenMock.mockResolvedValue([entry("a.txt", { id: "drive-a" })]);

    const [id = ""] = enqueueUploads([file("a.txt")], "folder-1");
    await flush();
    clearFinishedJobs();
    expect(getUploadJob(id)?.status).toBe("queued");
    expect(getPendingConflictCount()).toBe(1);
  });
});

describe("upload conflict preflight — merged folder parent", () => {
  it("detects file conflicts inside a reused folder parent and keeps per-file parents", async () => {
    setUploadConflictMode("replace");
    listChildrenMock.mockResolvedValue([
      entry("song.mp3", { id: "existing-song" }),
    ]);

    const ids = enqueueUploads(
      [
        file("song.mp3", {
          parentId: "merged-folder-id",
          relativePath: "Album/song.mp3",
          folderName: "Album",
        }),
        file("new.mp3", {
          parentId: "merged-folder-id",
          relativePath: "Album/new.mp3",
          folderName: "Album",
        }),
      ],
      "root-folder-id",
    );
    await flush();

    expect(listChildrenMock).toHaveBeenCalledTimes(1);
    expect(listChildrenMock.mock.calls[0]?.[1]).toBe("merged-folder-id");
    expect(getUploadJob(ids[0] ?? "")).toMatchObject({
      parentId: "merged-folder-id",
      conflictAction: "replace",
      replaceFileId: "existing-song",
    });
    expect(getUploadJob(ids[1] ?? "")?.parentId).toBe("merged-folder-id");
    expect(startFor(ids[0] ?? "")).toMatchObject({
      parentId: "merged-folder-id",
      replaceFileId: "existing-song",
    });
    expect(startFor(ids[1] ?? "")?.replaceFileId).toBeUndefined();
  });
});
