// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import type { DriveLookupEntry } from "../uploadDriveLookup";
import {
  applyChoiceToAllRemaining,
  dismissActiveBatch,
  getPendingConflictCount,
  getUploadConflictSnapshot,
  resolveUploadConflict,
} from "../uploadConflictCoordinator";
import {
  cancelJob,
  clearFinishedJobs,
  discardAllUploads,
  enqueueUploads,
  getUploadJob,
  getUploadJobs,
  pauseJob,
  resetUploadsForTests,
  resumeJob,
  type UploadFileInput,
} from "../uploadQueue";
import { resetUploadSessionPersistForTests } from "../uploadSessionPersist";
import { setUploadConflictMode, setUploadStreams } from "../uploadSettings";

// Slice 4b: duplicate detection wired into the queue preflight.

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

const SIZE = 2048;

function file(
  name: string,
  overrides: Partial<UploadFileInput> = {},
): UploadFileInput {
  return {
    filePath: `C:\\music\\${name}`,
    fileName: name,
    mimeType: "audio/mpeg",
    totalSize: SIZE,
    ...overrides,
  };
}

function entry(
  name: string,
  overrides: Partial<DriveLookupEntry> = {},
): DriveLookupEntry {
  return {
    id: `drive-${name}`,
    name,
    mimeType: "audio/mpeg",
    size: SIZE,
    modifiedTime: "2025-01-01T00:00:00Z",
    ...overrides,
  };
}

async function flush(rounds = 8): Promise<void> {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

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
    expect(await db.uploadSessions.count()).toBe(0);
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

describe("upload conflict preflight — identical detection", () => {
  it("hashes only in ask mode with a same-name same-size md5 candidate and marks identical", async () => {
    setUploadConflictMode("ask");
    listChildrenMock.mockResolvedValue([
      entry("a.txt", { id: "drive-a", md5Checksum: "abc123" }),
    ]);
    hashHandlerMock.mockResolvedValue("ABC123");

    const [id = ""] = enqueueUploads([file("a.txt")], "folder-1");
    await flush();

    expect(calls.register).toEqual(["C:\\music\\a.txt"]);
    expect(calls.hash).toEqual(["C:\\music\\a.txt"]);
    const item = getUploadConflictSnapshot().activeBatch?.items[0];
    expect(item?.identical).toBe(true);
    expect(getUploadJob(id)?.status).toBe("queued");

    expect(resolveUploadConflict(id, "replace")).toBe(true);
    await flush();
    expect(startFor(id)).toMatchObject({
      replaceFileId: "drive-a",
      conflictAction: "replace",
    });
  });

  it("releases a non-conflicting job while an earlier conflict in the same parent is still hashing", async () => {
    setUploadConflictMode("ask");
    listChildrenMock.mockResolvedValue([
      entry("a.txt", { id: "drive-a", md5Checksum: "abc123" }),
    ]);
    let resolveHash: ((digest: string) => void) | undefined;
    hashHandlerMock.mockReturnValueOnce(
      new Promise<string>((resolve) => {
        resolveHash = resolve;
      }),
    );

    const ids = enqueueUploads([file("a.txt"), file("b.txt")], "folder-1");
    await flush();
    const conflict = ids[0] ?? "";
    const plain = ids[1] ?? "";

    expect(calls.hash).toEqual(["C:\\music\\a.txt"]);
    expect(calls.start.map((req) => req.uploadId)).toEqual([plain]);
    expect(getUploadJob(plain)?.status).toBe("uploading");
    expect(getUploadJob(conflict)?.status).toBe("queued");
    // The dialog waits for the hash so its identical label is complete.
    expect(getUploadConflictSnapshot().activeBatch).toBeNull();

    resolveHash?.("ABC123");
    await flush();

    const snap = getUploadConflictSnapshot();
    expect(snap.activeBatch?.items.map((it) => it.uploadId)).toEqual([
      conflict,
    ]);
    expect(snap.activeBatch?.items[0]).toMatchObject({ identical: true });
  });

  it("treats hash failure as identical=false without failing the job", async () => {
    setUploadConflictMode("ask");
    listChildrenMock.mockResolvedValue([
      entry("a.txt", { id: "drive-a", md5Checksum: "abc123" }),
    ]);
    hashHandlerMock.mockRejectedValue(new Error("disk failure"));

    const [id = ""] = enqueueUploads([file("a.txt")], "folder-1");
    await flush();

    expect(getUploadConflictSnapshot().activeBatch?.items[0]?.identical).toBe(
      false,
    );
    expect(getUploadJob(id)?.status).toBe("queued");
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", source: "uploadConflictFlow" }),
    );

    expect(dismissActiveBatch()).toBe(true);
    await flush();
    expect(getUploadJob(id)?.status).toBe("skipped");
  });

  it("does not hash when the Drive candidate size differs or md5 is absent", async () => {
    setUploadConflictMode("ask");
    listChildrenMock.mockResolvedValue([
      entry("a.txt", { id: "drive-a", size: SIZE * 2, md5Checksum: "abc123" }),
      entry("b.txt", { id: "drive-b" }),
    ]);

    const ids = enqueueUploads([file("a.txt"), file("b.txt")], "folder-1");
    await flush();

    expect(calls.hash).toEqual([]);
    const snap = getUploadConflictSnapshot();
    expect(snap.activeBatch?.items.map((it) => it.identical)).toEqual([
      false,
      false,
    ]);
    expect(ids).toHaveLength(2);
  });
});

describe("upload conflict preflight — idempotency, retry and resume", () => {
  it("does not treat a Drive entry with the job's own fileId as a conflict", async () => {
    setUploadConflictMode("skip");
    listChildrenMock.mockResolvedValue([entry("a.mp3", { id: "self-id" })]);

    const [id = ""] = enqueueUploads(
      [file("a.mp3", { clientGeneratedId: "self-id" })],
      "folder-1",
    );
    await flush();

    expect(getUploadJob(id)?.status).toBe("uploading");
    expect(startFor(id)).toMatchObject({
      fileName: "a.mp3",
      clientGeneratedId: "self-id",
    });
    expect(startFor(id)?.replaceFileId).toBeUndefined();
    expect(calls.start).toHaveLength(1);
  });

  it("still conflicts with another same-name entry when the self entry is excluded", async () => {
    setUploadConflictMode("skip");
    listChildrenMock.mockResolvedValue([
      entry("a.mp3", { id: "self-id" }),
      entry("a.mp3", { id: "other-id" }),
    ]);

    const [id = ""] = enqueueUploads(
      [file("a.mp3", { clientGeneratedId: "self-id" })],
      "folder-1",
    );
    await flush();

    expect(getUploadJob(id)?.status).toBe("skipped");
    expect(calls.start).toHaveLength(0);
  });

  it("bypasses preflight completely for a resumeSessionUri job", async () => {
    setUploadConflictMode("skip");
    listChildrenMock.mockResolvedValue([entry("a.mp3", { id: "d1" })]);

    const [id = ""] = enqueueUploads(
      [
        file("a.mp3", {
          resumeSessionUri: "https://upload.example/session/SECRET",
        }),
      ],
      "folder-1",
    );
    await flush();

    expect(listChildrenMock).not.toHaveBeenCalled();
    expect(getUploadJob(id)?.status).toBe("uploading");
    expect(startFor(id)?.resumeSessionUri).toBe(
      "https://upload.example/session/SECRET",
    );
    expect(getUploadJob(id)?.conflictAction).toBeUndefined();
  });

  it("does not detect again when conflict fields are already resolved", async () => {
    setUploadConflictMode("ask");
    listChildrenMock.mockResolvedValue([entry("a.mp3", { id: "d1" })]);

    const [replaceId = "", keepId = ""] = enqueueUploads(
      [
        file("a.mp3", {
          uploadId: "up-replace",
          conflictAction: "replace",
          replaceFileId: "old-id",
        }),
        file("b.mp3", {
          uploadId: "up-keep",
          conflictAction: "keepBoth",
          effectiveFileName: "b (1).mp3",
        }),
      ],
      "folder-1",
    );
    await flush();

    expect(listChildrenMock).not.toHaveBeenCalled();
    expect(replaceId).toBe("up-replace");
    expect(keepId).toBe("up-keep");
    expect(startFor("up-replace")).toMatchObject({
      conflictAction: "replace",
      replaceFileId: "old-id",
    });
    expect(startFor("up-keep")).toMatchObject({
      conflictAction: "keepBoth",
      effectiveFileName: "b (1).mp3",
    });
    expect(getUploadConflictSnapshot().activeBatch).toBeNull();
  });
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

describe("upload conflict preflight — lookup/token errors", () => {
  it("fails the affected jobs with auth when no token is available", async () => {
    getValidTokenMock.mockResolvedValue(null);

    const ids = enqueueUploads([file("a.mp3"), file("b.mp3")], "folder-1");
    await flush();

    expect(listChildrenMock).not.toHaveBeenCalled();
    expect(calls.start).toHaveLength(0);
    for (const id of ids) {
      const job = getUploadJob(id);
      expect(job?.status).toBe("failed");
      expect(job?.error?.code).toBe("auth");
    }
  });

  it("fails only the jobs of a parent whose lookup fails; other parents still upload", async () => {
    listChildrenMock.mockImplementation((_token: string, parentId: string) =>
      parentId === "f1"
        ? Promise.reject(new Error("Failed to list drive children (500)"))
        : Promise.resolve([]),
    );

    enqueueUploads(
      [
        file("a.mp3", { parentId: "f1", uploadId: "u1" }),
        file("b.mp3", { parentId: "f1", uploadId: "u2" }),
        file("c.mp3", { parentId: "f2", uploadId: "u3" }),
      ],
      "root",
    );
    await flush();

    for (const id of ["u1", "u2"]) {
      const job = getUploadJob(id);
      expect(job?.status).toBe("failed");
      expect(job?.error?.code).toBe("server");
      expect(job?.error?.message).toContain("Failed to list drive children");
    }
    expect(calls.start.map((req) => req.uploadId)).toEqual(["u3"]);
    expect(calls.start).toHaveLength(1);
    expect(getUploadJob("u3")?.status).toBe("uploading");
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", source: "uploadConflictFlow" }),
    );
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
