// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { captureError } from "./errorLog";
import { DEFAULT_USER_EMAIL } from "./storageKeys";
import {
  getUploadJob,
  getUploadJobs,
  enqueueTelegramCopies,
  enqueueUploads,
  pauseJob,
  resetUploadsForTests,
  retryJob,
} from "./uploadQueue";
import { restorePendingUploads } from "./uploadRestore";
import { resetUploadSessionPersistForTests } from "./uploadSessionPersist";
import { setUploadStreams } from "./uploadSettings";
import { file, settle } from "./uploadQueue.testUtils";

const { MockChannel, invokeMock, getValidTokenMock, calls } = vi.hoisted(() => {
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
    calls: {
      start: [] as Record<string, unknown>[],
      sizes: new Map<string, number>(),
      deferred: new Map<
        string,
        { resolve: (value: unknown) => void; reject: (error: unknown) => void }
      >(),
    },
  };
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  Channel: MockChannel,
}));
vi.mock("./tokenRefresh", () => ({ getValidToken: getValidTokenMock }));
vi.mock("./errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));
vi.mock("./uploadDriveLookup", () => ({
  listDriveChildEntries: vi.fn(() => Promise.resolve([])),
}));

const URI_A = "https://upload.example/session/SECRET-A";
const DRIVE_ID = "drive-file-1";
const PATH_A = "C:\\music\\a.flac";

async function resolveStart(
  id: string,
  result?: Record<string, unknown>,
): Promise<void> {
  const deferred = calls.deferred.get(id);
  if (!deferred) throw new Error(`no pending start for ${id}`);
  deferred.resolve(result ?? { fileId: DRIVE_ID, name: "a.flac", size: 2048 });
  await settle();
}

async function rejectStart(id: string, error: unknown): Promise<void> {
  const deferred = calls.deferred.get(id);
  if (!deferred) throw new Error(`no pending start for ${id}`);
  deferred.reject(error);
  await settle();
}

/** Simulates an app reload / hot-reload: memory is gone, IndexedDB survives. */
function restartMemory(): void {
  resetUploadsForTests();
  resetUploadSessionPersistForTests();
  MockChannel.instances.length = 0;
  calls.start.length = 0;
  calls.deferred.clear();
}

beforeEach(async () => {
  localStorage.clear();
  setUploadStreams(1);
  restartMemory();
  calls.sizes.clear();
  invokeMock.mockReset();
  getValidTokenMock.mockReset();
  getValidTokenMock.mockResolvedValue("token-1");
  vi.mocked(captureError).mockClear();
  await db.uploadSessions.clear();

  invokeMock.mockImplementation(
    (command: string, args?: Record<string, unknown>) => {
      const rawPath = (args as { path?: unknown } | undefined)?.path;
      const path = typeof rawPath === "string" ? rawPath : "";
      if (command === "register_upload_path") return Promise.resolve();
      if (command === "plugin:fs|stat") {
        return Promise.resolve({
          isFile: true,
          size: calls.sizes.get(path) ?? 0,
        });
      }
      if (command === "start_file_upload") {
        const request = (args as { request: Record<string, unknown> }).request;
        const uploadId = String(request.uploadId);
        calls.start.push(request);
        return new Promise((resolve, reject) => {
          calls.deferred.set(uploadId, { resolve, reject });
        });
      }
      if (command === "telegram_copy_inspect") {
        return Promise.resolve({
          fileName: "song.flac",
          mimeType: "audio/flac",
          size: 2048,
          md5: null,
          conflict: null,
          keepBothName: "",
        });
      }
      if (command === "telegram_copy_start") {
        const request = (args as { request: Record<string, unknown> }).request;
        const copyId = String(request.copyId);
        calls.start.push(request);
        return new Promise((resolve, reject) => {
          calls.deferred.set(copyId, { resolve, reject });
        });
      }
      return Promise.resolve(true);
    },
  );
});

afterEach(() => {
  resetUploadsForTests();
  resetUploadSessionPersistForTests();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("durable upload queue — persistence at enqueue", () => {
  it("persists every queued/waiting entry at enqueue before any engine session exists", async () => {
    const ids = enqueueUploads(
      [file("a.mp3", 2048), file("b.mp3", 2048), file("c.mp3", 2048)],
      "folder-1",
    );
    await settle();

    const rows = await db.uploadSessions.toArray();
    expect(rows).toHaveLength(3);
    const byId = new Map(rows.map((row) => [row.uploadId, row]));
    expect(byId.get(ids[0] ?? "")).toMatchObject({
      fileName: "a.mp3",
      status: "uploading",
    });
    expect(byId.get(ids[1] ?? "")).toMatchObject({
      fileName: "b.mp3",
      status: "queued",
    });
    expect(byId.get(ids[2] ?? "")).toMatchObject({
      fileName: "c.mp3",
      status: "queued",
    });
    // Waiting entries have no session URI yet and must not invent one.
    expect(byId.get(ids[2] ?? "")?.sessionUri).toBeUndefined();
  });

  it("restores the full queue after reload: waiting stays queued and mid-upload resumes with its session", async () => {
    calls.sizes.set("C:\\music\\a.mp3", 2048);
    calls.sizes.set("C:\\music\\b.mp3", 2048);
    calls.sizes.set("C:\\music\\c.mp3", 2048);
    const ids = enqueueUploads(
      [file("a.mp3", 2048), file("b.mp3", 2048), file("c.mp3", 2048)],
      "folder-1",
    );
    await settle();
    MockChannel.instances[0]?.onmessage({
      stage: "session",
      uploadId: ids[0],
      sessionUri: URI_A,
      total: 2048,
      fileId: DRIVE_ID,
    });
    await settle();

    restartMemory();
    await expect(restorePendingUploads()).resolves.toBe(3);
    await settle();

    const jobs = getUploadJobs();
    expect(jobs).toHaveLength(3);
    const byId = new Map(jobs.map((job) => [job.id, job]));
    expect(byId.get(ids[0] ?? "")?.status).toBe("uploading");
    expect(byId.get(ids[0] ?? "")?.fileName).toBe("a.mp3");
    // The two files that were merely waiting are restored, still waiting for a stream.
    expect(byId.get(ids[1] ?? "")?.status).toBe("queued");
    expect(byId.get(ids[2] ?? "")?.status).toBe("queued");
    expect(calls.start).toHaveLength(1);
    expect(calls.start[0]).toMatchObject({
      uploadId: ids[0],
      resumeSessionUri: URI_A,
      clientGeneratedId: DRIVE_ID,
    });
  });

  it("keeps a paused waiting entry paused across reload", async () => {
    calls.sizes.set("C:\\music\\a.mp3", 2048);
    calls.sizes.set("C:\\music\\b.mp3", 2048);
    const ids = enqueueUploads(
      [file("a.mp3", 2048), file("b.mp3", 2048)],
      "folder-1",
    );
    await settle();
    await expect(pauseJob(ids[1] ?? "")).resolves.toBe(true);
    await settle();
    expect(
      await db.uploadSessions.get([DEFAULT_USER_EMAIL, ids[1] ?? ""]),
    ).toMatchObject({ status: "paused" });

    restartMemory();
    await expect(restorePendingUploads()).resolves.toBe(2);
    await settle();
    expect(getUploadJob(ids[1] ?? "")?.status).toBe("paused");
    expect(calls.start.map((request) => request.uploadId)).not.toContain(
      ids[1],
    );
  });

  it("persists waiting Telegram copy entries at enqueue too", async () => {
    enqueueTelegramCopies(
      [
        { peerId: "-1001", messageId: 1, fileName: "a.flac", totalSize: 2048 },
        { peerId: "-1001", messageId: 2, fileName: "b.flac", totalSize: 2048 },
      ],
      "folder-1",
    );
    await settle();
    const rows = await db.uploadSessions.toArray();
    expect(rows).toHaveLength(2);
    expect(rows.some((row) => row.kind === "telegramCopy")).toBe(true);
  });
});

describe("durable upload queue — failed entries and working retry", () => {
  it("restores a failed entry with its reason and retries the same id/session against a transient failure", async () => {
    setUploadStreams(1);
    const ids = enqueueUploads([file("a.flac", 2048)], "folder-1");
    await settle();
    const id = ids[0] ?? "";
    MockChannel.instances[0]?.onmessage({
      stage: "session",
      uploadId: id,
      sessionUri: URI_A,
      total: 2048,
      fileId: DRIVE_ID,
    });
    await settle();

    await rejectStart(id, {
      code: "server",
      message: "server: the server answered with HTTP 503 — backend error",
    });

    const failedJob = getUploadJob(id);
    expect(failedJob).toMatchObject({
      status: "failed",
      error: { code: "server" },
    });
    const failedRow = await db.uploadSessions.get([DEFAULT_USER_EMAIL, id]);
    expect(failedRow).toMatchObject({
      status: "failed",
      sessionUri: URI_A,
      fileId: DRIVE_ID,
      errorCode: "server",
    });
    // Log carries the concrete status/reason, never the session URI.
    const logged = JSON.stringify(vi.mocked(captureError).mock.calls);
    expect(logged).toContain("HTTP 503");
    expect(logged).not.toContain("SECRET-A");

    // Reload: the failed entry must come back with its error, not vanish.
    restartMemory();
    calls.sizes.set(PATH_A, 2048);
    await expect(restorePendingUploads()).resolves.toBe(1);
    await settle();
    expect(calls.start).toHaveLength(0);
    const restored = getUploadJob(id);
    expect(restored).toMatchObject({
      id,
      status: "failed",
      error: { code: "server" },
    });
    expect(restored?.error?.message).toContain("HTTP 503");

    // Retry uses the stored session URI + same queue id against the same Drive file.
    if (!restored) throw new Error("failed job was not restored");
    await retryJob(restored);
    await settle();
    expect(calls.start).toHaveLength(1);
    expect(calls.start[0]).toMatchObject({
      uploadId: id,
      resumeSessionUri: URI_A,
      clientGeneratedId: DRIVE_ID,
    });
    await resolveStart(id, { fileId: DRIVE_ID, name: "a.flac", size: 2048 });
    expect(getUploadJob(id)?.status).toBe("succeeded");
    expect(
      await db.uploadSessions.get([DEFAULT_USER_EMAIL, id]),
    ).toBeUndefined();
  });

  it("persists a failure that happened before any session existed (auth) and restores it", async () => {
    getValidTokenMock
      .mockResolvedValueOnce("token-preflight")
      .mockResolvedValueOnce(null);
    const ids = enqueueUploads([file("a.mp3", 2048)], "folder-1");
    await settle();
    const id = ids[0] ?? "";
    expect(getUploadJob(id)).toMatchObject({
      status: "failed",
      error: { code: "auth" },
    });
    expect(await db.uploadSessions.get([DEFAULT_USER_EMAIL, id])).toMatchObject(
      { status: "failed", errorCode: "auth" },
    );

    restartMemory();
    calls.sizes.set("C:\\music\\a.mp3", 2048);
    await expect(restorePendingUploads()).resolves.toBe(1);
    await settle();
    expect(getUploadJob(id)).toMatchObject({
      id,
      status: "failed",
      error: { code: "auth" },
    });
  });

  it("restores a mixed crash state (uploading + waiting + failed) and adopts a completed server session", async () => {
    calls.sizes.set("C:\\music\\a.mp3", 2048);
    calls.sizes.set("C:\\music\\b.mp3", 2048);
    calls.sizes.set("C:\\music\\c.mp3", 2048);
    const now = Date.now();
    await db.uploadSessions.bulkPut([
      {
        uploadId: "up-a",
        userEmail: DEFAULT_USER_EMAIL,
        filePath: "C:\\music\\a.mp3",
        parentId: "folder-1",
        fileName: "a.mp3",
        mimeType: "audio/mpeg",
        totalSize: 2048,
        chunkSize: 8 * 1024 * 1024,
        sessionUri: URI_A,
        fileId: DRIVE_ID,
        uploadedBytes: 1024,
        status: "uploading",
        updatedAt: now,
      },
      {
        uploadId: "up-b",
        userEmail: DEFAULT_USER_EMAIL,
        filePath: "C:\\music\\b.mp3",
        parentId: "folder-1",
        fileName: "b.mp3",
        mimeType: "audio/mpeg",
        totalSize: 2048,
        chunkSize: 8 * 1024 * 1024,
        uploadedBytes: 0,
        status: "queued",
        updatedAt: now - 1000,
      },
      {
        uploadId: "up-c",
        userEmail: DEFAULT_USER_EMAIL,
        filePath: "C:\\music\\c.mp3",
        parentId: "folder-1",
        fileName: "c.mp3",
        mimeType: "audio/mpeg",
        totalSize: 2048,
        chunkSize: 8 * 1024 * 1024,
        sessionUri: URI_A,
        fileId: DRIVE_ID,
        uploadedBytes: 512,
        status: "failed",
        errorCode: "server",
        errorMessage:
          "server: the server answered with HTTP 503 — backend error",
        updatedAt: now - 2000,
      },
    ]);

    await expect(restorePendingUploads()).resolves.toBe(3);
    await settle();
    expect(getUploadJobs()).toHaveLength(3);
    expect(getUploadJob("up-a")?.status).toBe("uploading");
    expect(getUploadJob("up-b")?.status).toBe("queued");
    expect(getUploadJob("up-c")).toMatchObject({
      status: "failed",
      error: { code: "server" },
    });

    // Crash after server success: the resumed status query reports the file.
    await resolveStart("up-a", { fileId: DRIVE_ID, name: "a.mp3", size: 2048 });
    expect(getUploadJob("up-a")?.status).toBe("succeeded");
    expect(
      await db.uploadSessions.get([DEFAULT_USER_EMAIL, "up-a"]),
    ).toBeUndefined();
    expect(calls.start.filter((r) => r.uploadId === "up-a")).toHaveLength(1);

    // The waiting entry takes the freed stream slot, then frees it for the retry.
    await resolveStart("up-b", {
      fileId: "drive-b",
      name: "b.mp3",
      size: 2048,
    });
    expect(getUploadJob("up-b")?.status).toBe("succeeded");

    // Retry of the failed entry resumes the same id/session against the mock.
    const failedCopy = getUploadJob("up-c");
    if (!failedCopy) throw new Error("failed copy job was not restored");
    await retryJob(failedCopy);
    await settle();
    const retry = calls.start.find((r) => r.uploadId === "up-c");
    expect(retry).toMatchObject({
      resumeSessionUri: URI_A,
      clientGeneratedId: DRIVE_ID,
    });
    await resolveStart("up-c", { fileId: DRIVE_ID, name: "c.mp3", size: 2048 });
    expect(getUploadJob("up-c")?.status).toBe("succeeded");
  });

  it("drops an expired session URI on failure so retry starts a fresh session with the same file id", async () => {
    const ids = enqueueUploads([file("a.flac", 2048)], "folder-1");
    await settle();
    const id = ids[0] ?? "";
    MockChannel.instances[0]?.onmessage({
      stage: "session",
      uploadId: id,
      sessionUri: URI_A,
      total: 2048,
      fileId: DRIVE_ID,
    });
    await settle();
    await rejectStart(id, {
      code: "session_expired",
      message:
        "session_expired: the upload session expired before the file was complete",
    });

    const row = await db.uploadSessions.get([DEFAULT_USER_EMAIL, id]);
    expect(row).toMatchObject({
      status: "failed",
      errorCode: "session_expired",
    });
    expect(row?.sessionUri).toBeUndefined();

    const failedJob = getUploadJob(id);
    if (!failedJob) throw new Error("failed job disappeared");
    await retryJob(failedJob);
    await settle();
    expect(calls.start).toHaveLength(2);
    expect(calls.start[1]).toMatchObject({
      uploadId: id,
      clientGeneratedId: DRIVE_ID,
    });
    expect(calls.start[1]?.resumeSessionUri).toBeUndefined();
  });
});
