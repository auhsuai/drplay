// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import {
  applyChoiceToAllRemaining,
  dismissActiveBatch,
  getPendingConflictCount,
  getUploadConflictSnapshot,
  resolveUploadConflict,
} from "../uploadConflictCoordinator";
import {
  enqueueUploads,
  getUploadJob,
  resetUploadsForTests,
} from "../uploadQueue";
import { resetUploadSessionPersistForTests } from "../uploadSessionPersist";
import { setUploadConflictMode, setUploadStreams } from "../uploadSettings";
import { DEFAULT_USER_EMAIL } from "../storageKeys";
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

describe("upload conflict preflight — no conflict / modes", () => {
  it("uploads a non-conflicting file unchanged after one shared lookup per parent", async () => {
    listChildrenMock.mockResolvedValue([
      entry("other.mp3", { id: "other-id" }),
    ]);

    const ids = enqueueUploads([file("a.mp3"), file("b.mp3")], "folder-1");
    await flush();

    expect(listChildrenMock).toHaveBeenCalledTimes(1);
    expect(listChildrenMock.mock.calls[0]?.[0]).toBe("token-1");
    expect(listChildrenMock.mock.calls[0]?.[1]).toBe("folder-1");
    expect(calls.start.map((req) => req.uploadId)).toEqual(ids);
    expect(startFor(ids[0] ?? "")).toMatchObject({
      fileName: "a.mp3",
      parentId: "folder-1",
    });
    expect(startFor(ids[0] ?? "")?.replaceFileId).toBeUndefined();
    expect(startFor(ids[0] ?? "")?.effectiveFileName).toBeUndefined();
    expect(startFor(ids[0] ?? "")?.conflictAction).toBeUndefined();
    expect(getUploadJob(ids[0] ?? "")?.status).toBe("uploading");
    expect(getUploadConflictSnapshot().activeBatch).toBeNull();
  });

  it("skip mode marks the conflicting job skipped without Rust or an error", async () => {
    setUploadConflictMode("skip");
    listChildrenMock.mockResolvedValue([entry("a.mp3", { id: "d1" })]);

    const ids = enqueueUploads([file("a.mp3"), file("b.mp3")], "folder-1");
    await flush();

    expect(getUploadJob(ids[0] ?? "")).toMatchObject({
      status: "skipped",
      error: undefined,
    });
    expect(calls.start.map((req) => req.uploadId)).toEqual([ids[1]]);
    // The skipped entry's row is dropped; the live entry keeps its durable row.
    expect(
      await db.uploadSessions.get([DEFAULT_USER_EMAIL, ids[0] ?? ""]),
    ).toBeUndefined();
    expect(
      await db.uploadSessions.get([DEFAULT_USER_EMAIL, ids[1] ?? ""]),
    ).toMatchObject({ status: "uploading" });
  });

  it("an already-resolved skip job skips immediately without lookup or invoke", async () => {
    listChildrenMock.mockResolvedValue([entry("a.mp3", { id: "d1" })]);

    enqueueUploads(
      [
        file("a.mp3", {
          uploadId: "up-skip",
          conflictAction: "skip",
        }),
      ],
      "folder-1",
    );
    expect(getUploadJob("up-skip")?.status).toBe("skipped");
    await flush();

    expect(listChildrenMock).not.toHaveBeenCalled();
    expect(calls.start).toHaveLength(0);
    expect(getUploadJob("up-skip")?.error).toBeUndefined();
  });

  it("replace mode picks the deterministic Drive candidate and sends replaceFileId", async () => {
    setUploadConflictMode("replace");
    listChildrenMock.mockResolvedValue([
      entry("a.mp3", {
        id: "older",
        modifiedTime: "2024-01-01T00:00:00Z",
      }),
      entry("a.mp3", {
        id: "newer",
        modifiedTime: "2025-01-01T00:00:00Z",
        md5Checksum: "abc123",
      }),
    ]);

    const [id = ""] = enqueueUploads([file("a.mp3")], "folder-1");
    await flush();

    expect(getUploadJob(id)).toMatchObject({
      conflictAction: "replace",
      replaceFileId: "newer",
      fileName: "a.mp3",
    });
    expect(getUploadJob(id)?.effectiveFileName).toBeUndefined();
    expect(startFor(id)).toMatchObject({
      fileName: "a.mp3",
      conflictAction: "replace",
      replaceFileId: "newer",
    });
    expect(startFor(id)?.clientGeneratedId).toBeUndefined();
    // Automatic modes never hash, even when sizes/md5 would allow it.
    expect(calls.hash).toEqual([]);

    await resolveStart(id);
    expect(getUploadJob(id)?.status).toBe("succeeded");
  });

  it("keepBoth mode increments an existing (n) suffix and avoids names already in the batch", async () => {
    setUploadConflictMode("keepBoth");
    listChildrenMock.mockResolvedValue([entry("report (1).txt", { id: "d1" })]);

    const [id = ""] = enqueueUploads([file("report (1).txt")], "folder-1");
    await flush();

    expect(getUploadJob(id)).toMatchObject({
      fileName: "report (1).txt",
      effectiveFileName: "report (2).txt",
      conflictAction: "keepBoth",
    });
    expect(startFor(id)).toMatchObject({
      fileName: "report (1).txt",
      effectiveFileName: "report (2).txt",
      conflictAction: "keepBoth",
    });
  });

  it("keepBoth reserves Drive names and names assigned to earlier jobs in the same batch", async () => {
    setUploadConflictMode("keepBoth");
    listChildrenMock.mockResolvedValue([entry("a.txt", { id: "d1" })]);

    const ids = enqueueUploads([file("a.txt"), file("a.txt")], "folder-1");
    await flush();

    expect(getUploadJob(ids[0] ?? "")?.effectiveFileName).toBe("a (1).txt");
    expect(getUploadJob(ids[1] ?? "")?.effectiveFileName).toBe("a (2).txt");
    expect(calls.start.map((req) => req.effectiveFileName)).toEqual([
      "a (1).txt",
      "a (2).txt",
    ]);
    expect(calls.hash).toEqual([]);
  });

  it("detects same-batch duplicates even when Drive is empty", async () => {
    setUploadConflictMode("keepBoth");
    listChildrenMock.mockResolvedValue([]);

    const ids = enqueueUploads([file("a.txt"), file("a.txt")], "folder-1");
    await flush();

    expect(getUploadJob(ids[0] ?? "")?.effectiveFileName).toBeUndefined();
    expect(getUploadJob(ids[0] ?? "")?.conflictAction).toBeUndefined();
    expect(getUploadJob(ids[1] ?? "")).toMatchObject({
      effectiveFileName: "a (1).txt",
      conflictAction: "keepBoth",
    });
    expect(calls.start).toHaveLength(2);
    expect(calls.start[0]?.fileName).toBe("a.txt");
    expect(calls.start[0]?.effectiveFileName).toBeUndefined();
    expect(calls.start[1]?.effectiveFileName).toBe("a (1).txt");
  });
});

describe("upload conflict preflight — ask mode and coordinator", () => {
  it("resolves each conflict item with its own choice (skip / replace / keepBoth)", async () => {
    setUploadConflictMode("ask");
    listChildrenMock.mockResolvedValue([
      entry("a.txt", { id: "drive-a" }),
      entry("b.txt", { id: "drive-b" }),
      entry("c.txt", { id: "drive-c" }),
    ]);

    const ids = enqueueUploads(
      [file("a.txt"), file("b.txt"), file("c.txt")],
      "folder-1",
    );
    await flush();

    const a = ids[0] ?? "";
    const b = ids[1] ?? "";
    const c = ids[2] ?? "";
    expect(calls.start).toHaveLength(0);
    let snap = getUploadConflictSnapshot();
    expect(snap.activeBatch?.items.map((it) => it.uploadId)).toEqual([a, b, c]);
    expect(snap.pendingCount).toBe(3);

    expect(resolveUploadConflict(a, "skip")).toBe(true);
    await flush();
    expect(getUploadJob(a)?.status).toBe("skipped");
    snap = getUploadConflictSnapshot();
    expect(snap.activeBatch?.currentUploadId).toBe(b);

    expect(resolveUploadConflict(b, "replace")).toBe(true);
    await flush();
    expect(getUploadJob(b)).toMatchObject({
      conflictAction: "replace",
      replaceFileId: "drive-b",
    });
    expect(startFor(b)).toMatchObject({
      replaceFileId: "drive-b",
      conflictAction: "replace",
    });
    snap = getUploadConflictSnapshot();
    expect(snap.activeBatch?.currentUploadId).toBe(c);

    expect(resolveUploadConflict(c, "keepBoth")).toBe(true);
    await flush();
    expect(getUploadJob(c)).toMatchObject({
      conflictAction: "keepBoth",
      effectiveFileName: "c (1).txt",
    });
    expect(startFor(c)?.effectiveFileName).toBe("c (1).txt");
    expect(getUploadConflictSnapshot().activeBatch).toBeNull();
    expect(calls.start.map((req) => req.uploadId).sort()).toEqual(
      [b, c].sort(),
    );
  });

  it("lets non-conflicting jobs upload while conflicts wait, submits one prompt, and apply-all keepBoth", async () => {
    setUploadStreams(1);
    setUploadConflictMode("ask");
    listChildrenMock.mockResolvedValue([entry("a.txt", { id: "drive-a" })]);

    const ids = enqueueUploads(
      [file("a.txt"), file("b.txt"), file("a.txt")],
      "folder-1",
    );
    await flush();

    const first = ids[0] ?? "";
    const other = ids[1] ?? "";
    const last = ids[2] ?? "";
    // b.txt is non-conflicting: it takes the single stream slot immediately
    // while the two a.txt conflicts wait for a decision.
    expect(calls.start.map((req) => req.uploadId)).toEqual([other]);
    expect(getUploadJob(other)?.status).toBe("uploading");

    const snap = getUploadConflictSnapshot();
    expect(snap.activeBatch?.batchId).toBe(getUploadJob(first)?.batchId);
    expect(snap.activeBatch?.items.map((it) => it.uploadId)).toEqual([
      first,
      last,
    ]);
    expect(snap.activeBatch?.items[0]).toMatchObject({
      fileName: "a.txt",
      existingName: "a.txt",
      existingId: "drive-a",
      existingSize: SIZE,
      identical: false,
    });
    expect(getPendingConflictCount()).toBe(2);

    expect(applyChoiceToAllRemaining("keepBoth")).toBe(true);
    await flush();
    expect(getUploadJob(first)).toMatchObject({
      conflictAction: "keepBoth",
      effectiveFileName: "a (1).txt",
    });
    expect(getUploadJob(last)).toMatchObject({
      conflictAction: "keepBoth",
      effectiveFileName: "a (2).txt",
    });
    expect(getUploadConflictSnapshot().activeBatch).toBeNull();

    await resolveStart(other);
    await flush();
    expect(startFor(first)?.effectiveFileName).toBe("a (1).txt");
    expect(getUploadJob(last)?.status).toBe("queued");
    await resolveStart(first);
    await flush();
    expect(startFor(last)?.effectiveFileName).toBe("a (2).txt");
  });

  it("dismiss skips all remaining conflicts in the active batch", async () => {
    setUploadConflictMode("ask");
    listChildrenMock.mockResolvedValue([entry("a.txt", { id: "drive-a" })]);

    const ids = enqueueUploads([file("a.txt"), file("a.txt")], "folder-1");
    await flush();
    const snap = getUploadConflictSnapshot();
    expect(snap.activeBatch?.items).toHaveLength(2);

    expect(dismissActiveBatch()).toBe(true);
    await flush();

    for (const id of ids) {
      expect(getUploadJob(id)).toMatchObject({
        status: "skipped",
        error: undefined,
      });
    }
    expect(calls.start).toHaveLength(0);
    expect(getUploadConflictSnapshot().activeBatch).toBeNull();
  });

  it("queues a second batch behind the first one and activates it after resolution", async () => {
    setUploadConflictMode("ask");
    listChildrenMock.mockImplementation((_token: string, parentId: string) =>
      Promise.resolve([
        entry(parentId === "p1" ? "a.txt" : "b.txt", {
          id: parentId === "p1" ? "drive-a" : "drive-b",
        }),
      ]),
    );

    const [first = ""] = enqueueUploads([file("a.txt")], "p1");
    await flush();
    expect(getUploadConflictSnapshot().activeBatch?.items[0]?.uploadId).toBe(
      first,
    );

    const [second = ""] = enqueueUploads([file("b.txt")], "p2");
    await flush();
    let snap = getUploadConflictSnapshot();
    expect(snap.activeBatch?.items.map((it) => it.uploadId)).toEqual([first]);
    expect(snap.queuedBatchCount).toBe(1);
    expect(snap.pendingCount).toBe(2);

    expect(resolveUploadConflict(first, "skip")).toBe(true);
    await flush();
    expect(getUploadJob(first)?.status).toBe("skipped");
    snap = getUploadConflictSnapshot();
    expect(snap.activeBatch?.items.map((it) => it.uploadId)).toEqual([second]);
    expect(snap.queuedBatchCount).toBe(0);

    expect(resolveUploadConflict(second, "keepBoth")).toBe(true);
    await flush();
    expect(getUploadJob(second)?.effectiveFileName).toBe("b (1).txt");
    expect(getUploadConflictSnapshot().activeBatch).toBeNull();
  });
});
