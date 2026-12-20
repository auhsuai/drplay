// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import { dismissActiveBatch, getUploadConflictSnapshot, resolveUploadConflict } from "../uploadConflictCoordinator";
import { enqueueUploads, getUploadJob, resetUploadsForTests } from "../uploadQueue";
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
