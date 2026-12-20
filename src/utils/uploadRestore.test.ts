// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, type UploadSessionRow } from "../db/db";
import { captureError } from "./errorLog";
import { getUploadJobs, resetUploadsForTests, resumeJob } from "./uploadQueue";
import { restorePendingUploads } from "./uploadRestore";
import { resetUploadSessionPersistForTests } from "./uploadSessionPersist";
import { setUploadStreams } from "./uploadSettings";
import { DEFAULT_USER_EMAIL } from "./storageKeys";

const { invokeMock, getValidTokenMock, pruneFolderMapsMock, calls } =
  vi.hoisted(() => ({
    invokeMock: vi.fn(),
    getValidTokenMock: vi.fn(),
    pruneFolderMapsMock: vi.fn(() => Promise.resolve(0)),
    calls: {
      /** Paths whose register call must fail (`validate_path_for_scope` says the
       *  file is no longer there). */
      gone: new Set<string>(),
      /** path -> size `stat` reports; absent = 0. */
      sizes: new Map<string, number>(),
      /** Paths whose `stat` call blows up (transient, not "the file is gone"). */
      statFails: new Set<string>(),
      start: [] as Record<string, unknown>[],
    },
  }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
  Channel: class {
    onmessage: (event: unknown) => void;
    constructor(onmessage: (event: unknown) => void) {
      this.onmessage = onmessage;
    }
  },
}));
vi.mock("./tokenRefresh", () => ({ getValidToken: getValidTokenMock }));
vi.mock("./errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));
// P12d: the folder maps a folder upload leaves behind age out on this same boot
// pass; mocked so the assertion is "restore prunes", not a kv round-trip that
// uploadRestore does not own.
vi.mock("./uploadFolderMapStore", () => ({
  pruneExpiredFolderMaps: pruneFolderMapsMock,
}));

const PATH_A = "C:\\music\\a.mp3";
const PATH_B = "C:\\music\\b.flac";
const CHUNK = 8 * 1024 * 1024;

function row(overrides: Partial<UploadSessionRow> = {}): UploadSessionRow {
  return {
    uploadId: "up-a",
    userEmail: DEFAULT_USER_EMAIL,
    filePath: PATH_A,
    parentId: "folder-1",
    fileName: "a.mp3",
    mimeType: "audio/mpeg",
    totalSize: 2048,
    chunkSize: CHUNK,
    sessionUri: "https://upload.example/session/SECRET-A",
    uploadedBytes: 1024,
    status: "uploading",
    updatedAt: Date.now(),
    ...overrides,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

beforeEach(async () => {
  localStorage.clear();
  setUploadStreams(2);
  resetUploadsForTests();
  resetUploadSessionPersistForTests();
  calls.gone.clear();
  calls.sizes.clear();
  calls.statFails.clear();
  calls.start.length = 0;
  invokeMock.mockReset();
  getValidTokenMock.mockReset();
  getValidTokenMock.mockResolvedValue("token-1");
  pruneFolderMapsMock.mockClear();
  await db.uploadSessions.clear();

  invokeMock.mockImplementation(
    (command: string, args?: Record<string, unknown>) => {
      const rawPath = (args as { path?: unknown } | undefined)?.path;
      const path = typeof rawPath === "string" ? rawPath : "";
      if (command === "register_upload_path") {
        return calls.gone.has(path)
          ? Promise.reject(
              new Error(
                `cannot extend fs scope: "${path}" does not exist or is not accessible`,
              ),
            )
          : Promise.resolve();
      }
      if (command === "plugin:fs|stat") {
        return calls.statFails.has(path)
          ? Promise.reject(new Error("stat failed"))
          : Promise.resolve({ isFile: true, size: calls.sizes.get(path) ?? 0 });
      }
      if (command === "start_file_upload") {
        calls.start.push(
          (args as { request: Record<string, unknown> }).request,
        );
        // Never settles: the restored jobs stay "in flight" for the assertions.
        return new Promise(() => undefined);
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

describe("restorePendingUploads", () => {
  it("re-queues every live session with the URI it was persisted with", async () => {
    calls.sizes.set(PATH_A, 2048);
    calls.sizes.set(PATH_B, 4096);
    // Pinned timestamps: the restore walks newest-first, and two "now" values
    // could land in the same millisecond (or differ arbitrarily on a slow CI).
    const now = Date.now();
    await db.uploadSessions.bulkPut([
      row({ updatedAt: now }),
      row({
        uploadId: "up-b",
        filePath: PATH_B,
        fileName: "b.flac",
        mimeType: "audio/flac",
        totalSize: 4096,
        sessionUri: "https://upload.example/session/SECRET-B",
        updatedAt: now - 1_000,
      }),
    ]);

    await expect(restorePendingUploads()).resolves.toBe(2);
    await settle();

    expect(getUploadJobs().map((job) => job.id)).toEqual(["up-a", "up-b"]);
    expect(calls.start).toHaveLength(2);
    expect(calls.start[0]).toMatchObject({
      uploadId: "up-a",
      filePath: PATH_A,
      parentId: "folder-1",
      fileName: "a.mp3",
      mimeType: "audio/mpeg",
      totalSize: 2048,
      chunkSize: CHUNK,
      resumeSessionUri: "https://upload.example/session/SECRET-A",
    });
    expect(calls.start[1]).toMatchObject({
      uploadId: "up-b",
      resumeSessionUri: "https://upload.example/session/SECRET-B",
    });
    // The row survives the restore: only a real success may drop it.
    expect(await db.uploadSessions.count()).toBe(2);
  });

  it("drops a session whose source file is gone, without queueing it", async () => {
    calls.gone.add(PATH_A);
    await db.uploadSessions.put(row());

    await expect(restorePendingUploads()).resolves.toBe(0);
    await settle();

    expect(getUploadJobs()).toHaveLength(0);
    expect(calls.start).toHaveLength(0);
    expect(
      await db.uploadSessions.get([DEFAULT_USER_EMAIL, "up-a"]),
    ).toBeUndefined();
  });

  it("drops a session whose source file changed size", async () => {
    // A different size means a different byte range layout: the persisted
    // offset no longer identifies a point in this file.
    calls.sizes.set(PATH_A, 4096);
    await db.uploadSessions.put(row({ totalSize: 2048 }));

    await expect(restorePendingUploads()).resolves.toBe(0);
    await settle();

    expect(getUploadJobs()).toHaveLength(0);
    expect(
      await db.uploadSessions.get([DEFAULT_USER_EMAIL, "up-a"]),
    ).toBeUndefined();
  });

  it("keeps the row when the size cannot be read (transient failure)", async () => {
    calls.statFails.add(PATH_A);
    await db.uploadSessions.put(row());

    await expect(restorePendingUploads()).resolves.toBe(0);
    await settle();

    expect(getUploadJobs()).toHaveLength(0);
    // Not the same as "the file is gone": a probe failure must not throw away
    // a session that may still be resumable on the next launch.
    expect(
      await db.uploadSessions.get([DEFAULT_USER_EMAIL, "up-a"]),
    ).toMatchObject({ sessionUri: "https://upload.example/session/SECRET-A" });
    expect(captureError).toHaveBeenCalled();
  });

  it("is idempotent: a second call adds no duplicate job", async () => {
    calls.sizes.set(PATH_A, 2048);
    await db.uploadSessions.put(row());

    await expect(restorePendingUploads()).resolves.toBe(1);
    await settle();
    await expect(restorePendingUploads()).resolves.toBe(0);
    await settle();

    expect(getUploadJobs()).toHaveLength(1);
    expect(calls.start).toHaveLength(1);
  });

  it("prunes an expired session instead of restoring it", async () => {
    const eightDaysAgo = Date.now() - 8 * 24 * 60 * 60 * 1000;
    calls.sizes.set(PATH_A, 2048);
    await db.uploadSessions.put(row({ updatedAt: eightDaysAgo }));

    await expect(restorePendingUploads()).resolves.toBe(0);
    await settle();

    expect(getUploadJobs()).toHaveLength(0);
    expect(await db.uploadSessions.count()).toBe(0);
  });

  it("prunes the expired folder maps on the same boot pass (P12d)", async () => {
    // Folder maps are kv rows no session owns: without this call nothing would
    // ever collect an abandoned batch's map.
    await expect(restorePendingUploads()).resolves.toBe(0);
    await settle();

    expect(pruneFolderMapsMock).toHaveBeenCalledTimes(1);
  });

  it("keeps a paused session paused after restart without auto-resuming it", async () => {
    calls.sizes.set(PATH_A, 2048);
    await db.uploadSessions.put(
      row({ status: "paused", uploadedBytes: 1024, fileId: "drive-file-1" }),
    );

    await expect(restorePendingUploads()).resolves.toBe(1);
    await settle();

    const restored = getUploadJobs();
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({
      id: "up-a",
      status: "paused",
      uploaded: 1024,
      fileId: "drive-file-1",
    });
    // Booting the app must never send a byte for a job the user paused.
    expect(calls.start).toHaveLength(0);
    await settle();
    expect(calls.start).toHaveLength(0);
  });

  it("restores a persisted Telegram copy row and resumes it with the same copyId/accountId", async () => {
    invokeMock.mockImplementation(
      (command: string, args?: Record<string, unknown>) => {
        if (command === "telegram_copy_start") {
          calls.start.push(
            (args as { request: Record<string, unknown> }).request,
          );
          return new Promise(() => undefined);
        }
        return Promise.resolve(null);
      },
    );
    await db.uploadSessions.put(
      row({
        uploadId: "copy-1",
        kind: "telegramCopy",
        telegramPeerId: "-1001",
        telegramMessageId: 7,
        telegramAccountId: "g@example.com",
        filePath: "",
        parentId: "folder-1",
        fileName: "song.flac",
        mimeType: "audio/flac",
        totalSize: 2048,
        sessionUri: "copy-session",
        status: "paused",
      }),
    );

    await expect(restorePendingUploads()).resolves.toBe(1);
    await settle();
    expect(getUploadJobs()).toHaveLength(1);
    expect(getUploadJobs()[0]).toMatchObject({
      id: "copy-1",
      kind: "telegramCopy",
      status: "paused",
      copy: { peerId: "-1001", messageId: 7, accountId: "g@example.com" },
    });
    expect(calls.start).toHaveLength(0);

    await expect(resumeJob("copy-1")).resolves.toBe(true);
    await settle();
    expect(calls.start).toHaveLength(1);
    expect(calls.start[0]).toMatchObject({
      copyId: "copy-1",
      accountId: "g@example.com",
      peerId: "-1001",
      messageId: 7,
      parentId: "folder-1",
    });
    const commands = invokeMock.mock.calls.map((call: unknown[]) => call[0]);
    expect(commands).not.toContain("plugin:fs|stat");
    expect(commands).not.toContain("register_upload_path");
  });

  it("resumes a restored paused session through start_file_upload with its stored URI", async () => {
    calls.sizes.set(PATH_A, 2048);
    await db.uploadSessions.put(
      row({ status: "paused", uploadedBytes: 1024, fileId: "drive-file-1" }),
    );
    await restorePendingUploads();
    await settle();
    expect(calls.start).toHaveLength(0);

    await expect(resumeJob("up-a")).resolves.toBe(true);
    await settle();

    // After a restart Rust has no registered worker for this upload: resuming
    // must hand the persisted session back to start_file_upload (the engine
    // queries the server offset), never call resume_upload on a dead registry.
    expect(calls.start).toHaveLength(1);
    expect(calls.start[0]).toMatchObject({
      uploadId: "up-a",
      resumeSessionUri: "https://upload.example/session/SECRET-A",
      clientGeneratedId: "drive-file-1",
      chunkSize: CHUNK,
    });
    const commands = invokeMock.mock.calls.map((call: unknown[]) => {
      const command: unknown = call[0];
      return typeof command === "string" ? command : "";
    });
    expect(commands).not.toContain("resume_upload");
    expect(getUploadJobs()[0]?.status).toBe("uploading");
    await settle();
    expect(
      await db.uploadSessions.get([DEFAULT_USER_EMAIL, "up-a"]),
    ).toMatchObject({
      status: "uploading",
      sessionUri: "https://upload.example/session/SECRET-A",
    });
  });
});
