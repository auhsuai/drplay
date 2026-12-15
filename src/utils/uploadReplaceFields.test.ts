// @vitest-environment jsdom
// Slice 2: conflict-resolution fields (`replaceFileId`, `effectiveFileName`,
// `conflictAction`) travel end-to-end through the queue job, the request sent
// to Rust, the persisted session row, restore, resume and retry. No duplicate
// detection is wired up yet — this suite pins the plumbing only.
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, type UploadSessionRow } from "../db/db";
import { DEFAULT_USER_EMAIL } from "./storageKeys";
import {
  buildUploadRequest,
  type UploadFileInput,
  type UploadJob,
} from "./uploadJobTypes";
import {
  enqueueUploads,
  getUploadJobs,
  resetUploadsForTests,
  resumeJob,
} from "./uploadQueue";
import { restorePendingUploads } from "./uploadRestore";
import { resetUploadSessionPersistForTests } from "./uploadSessionPersist";
import { setUploadStreams } from "./uploadSettings";
import { retryInput } from "../ui/MainContent/components/upload/uploadPanelModel";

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

const PATH_A = "C:\\music\\a.mp3";
const SIZE = 2048;
const CHUNK = 8 * 1024 * 1024;
const SESSION_URI = "https://upload.example/session/SECRET-A";
const REPLACE_ID = "drive-file-old";
const EFFECTIVE_NAME = "a (1).mp3";

function file(overrides: Partial<UploadFileInput> = {}): UploadFileInput {
  return {
    filePath: PATH_A,
    fileName: "a.mp3",
    mimeType: "audio/mpeg",
    totalSize: SIZE,
    ...overrides,
  };
}

function row(overrides: Partial<UploadSessionRow> = {}): UploadSessionRow {
  return {
    uploadId: "up-a",
    userEmail: DEFAULT_USER_EMAIL,
    filePath: PATH_A,
    parentId: "folder-1",
    fileName: "a.mp3",
    mimeType: "audio/mpeg",
    totalSize: SIZE,
    chunkSize: CHUNK,
    sessionUri: SESSION_URI,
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
  setUploadStreams(1);
  resetUploadsForTests();
  resetUploadSessionPersistForTests();
  MockChannel.instances.length = 0;
  calls.start.length = 0;
  calls.sizes.clear();
  invokeMock.mockReset();
  getValidTokenMock.mockReset();
  getValidTokenMock.mockResolvedValue("token-1");
  await db.uploadSessions.clear();
  invokeMock.mockImplementation(
    (command: string, args?: Record<string, unknown>) => {
      const rawPath = (args as { path?: unknown } | undefined)?.path;
      const path = typeof rawPath === "string" ? rawPath : "";
      if (command === "register_upload_path") return Promise.resolve();
      if (command === "plugin:fs|stat") {
        return Promise.resolve({
          isFile: true,
          size: calls.sizes.get(path) ?? SIZE,
        });
      }
      if (
        command === "pause_upload" ||
        command === "resume_upload" ||
        command === "cancel_upload"
      ) {
        return Promise.resolve(true);
      }
      if (command === "start_file_upload") {
        calls.start.push(
          (args as { request: Record<string, unknown> }).request,
        );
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

describe("conflict-resolution job fields", () => {
  it("copies replaceFileId, effectiveFileName and conflictAction onto the job snapshot", () => {
    enqueueUploads(
      [
        file({
          replaceFileId: REPLACE_ID,
          effectiveFileName: EFFECTIVE_NAME,
          conflictAction: "replace",
        }),
      ],
      "folder-1",
    );
    const [job] = getUploadJobs();
    expect(job).toMatchObject({
      replaceFileId: REPLACE_ID,
      effectiveFileName: EFFECTIVE_NAME,
      conflictAction: "replace",
    });
    // The replace target must never become the idempotency id.
    expect(job?.fileId).toBeUndefined();
  });

  it("sends replace fields to Rust and never maps replaceFileId to clientGeneratedId", () => {
    const base: UploadJob = {
      id: "up-1",
      filePath: PATH_A,
      parentId: "folder-1",
      fileName: "a.mp3",
      mimeType: "audio/mpeg",
      totalSize: SIZE,
      status: "queued",
      uploaded: 0,
      total: SIZE,
      batchId: "b1",
      relativePath: "a.mp3",
      fileId: "stale-idempotency-id",
      replaceFileId: REPLACE_ID,
      effectiveFileName: EFFECTIVE_NAME,
      conflictAction: "replace",
    };
    const request = buildUploadRequest(base, "tok", CHUNK);
    expect(request).toMatchObject({
      replaceFileId: REPLACE_ID,
      effectiveFileName: EFFECTIVE_NAME,
      conflictAction: "replace",
      fileName: "a.mp3",
    });
    expect(request.clientGeneratedId).toBeUndefined();

    // A normal upload still carries its idempotency id exactly as before.
    const normal = buildUploadRequest(
      { ...base, replaceFileId: undefined, fileId: "pre-gen" },
      "tok",
      CHUNK,
    );
    expect(normal.clientGeneratedId).toBe("pre-gen");
    expect(normal.replaceFileId).toBeUndefined();
  });

  it("sends replace fields on start_file_upload from the queue", async () => {
    enqueueUploads(
      [
        file({
          replaceFileId: REPLACE_ID,
          effectiveFileName: EFFECTIVE_NAME,
          conflictAction: "replace",
        }),
      ],
      "folder-1",
    );
    await settle();

    expect(calls.start).toHaveLength(1);
    expect(calls.start[0]).toMatchObject({
      replaceFileId: REPLACE_ID,
      effectiveFileName: EFFECTIVE_NAME,
      conflictAction: "replace",
      fileName: "a.mp3",
    });
    expect(calls.start[0]?.clientGeneratedId).toBeUndefined();
  });

  it("persists the fields in the uploadSessions row and restores them", async () => {
    const [id] = enqueueUploads(
      [
        file({
          replaceFileId: REPLACE_ID,
          effectiveFileName: EFFECTIVE_NAME,
          conflictAction: "replace",
        }),
      ],
      "folder-1",
    );
    await settle();
    MockChannel.instances[0]?.onmessage({
      stage: "session",
      uploadId: id ?? "",
      sessionUri: SESSION_URI,
      total: SIZE,
    });
    await settle();

    const stored = await db.uploadSessions.get([DEFAULT_USER_EMAIL, id ?? ""]);
    expect(stored).toMatchObject({
      uploadId: id,
      replaceFileId: REPLACE_ID,
      effectiveFileName: EFFECTIVE_NAME,
      conflictAction: "replace",
    });

    resetUploadsForTests();
    resetUploadSessionPersistForTests();
    MockChannel.instances.length = 0;
    calls.start.length = 0;

    await expect(restorePendingUploads()).resolves.toBe(1);
    await settle();

    const [restored] = getUploadJobs();
    expect(restored).toMatchObject({
      id,
      replaceFileId: REPLACE_ID,
      effectiveFileName: EFFECTIVE_NAME,
      conflictAction: "replace",
    });
    expect(calls.start).toHaveLength(1);
    expect(calls.start[0]).toMatchObject({
      replaceFileId: REPLACE_ID,
      effectiveFileName: EFFECTIVE_NAME,
      conflictAction: "replace",
      resumeSessionUri: SESSION_URI,
    });
    expect(calls.start[0]?.clientGeneratedId).toBeUndefined();
  });

  it("keeps replace fields through a restored paused session and resume", async () => {
    calls.sizes.set(PATH_A, SIZE);
    await db.uploadSessions.put(
      row({
        status: "paused",
        replaceFileId: REPLACE_ID,
        effectiveFileName: EFFECTIVE_NAME,
        conflictAction: "replace",
      }),
    );
    await expect(restorePendingUploads()).resolves.toBe(1);
    await settle();
    expect(calls.start).toHaveLength(0);

    await expect(resumeJob("up-a")).resolves.toBe(true);
    await settle();
    expect(calls.start).toHaveLength(1);
    expect(calls.start[0]).toMatchObject({
      uploadId: "up-a",
      replaceFileId: REPLACE_ID,
      effectiveFileName: EFFECTIVE_NAME,
      conflictAction: "replace",
      resumeSessionUri: SESSION_URI,
    });
    expect(calls.start[0]?.clientGeneratedId).toBeUndefined();
  });

  it("restarts from zero with the same replace target on retry", async () => {
    const job: UploadJob = {
      id: "up-old",
      filePath: PATH_A,
      parentId: "folder-1",
      fileName: "a.mp3",
      mimeType: "audio/mpeg",
      totalSize: SIZE,
      status: "failed",
      uploaded: 0,
      total: SIZE,
      batchId: "b1",
      relativePath: "a.mp3",
      replaceFileId: REPLACE_ID,
      effectiveFileName: EFFECTIVE_NAME,
      conflictAction: "replace",
    };
    const input = retryInput(job);
    expect(input).toMatchObject({
      replaceFileId: REPLACE_ID,
      effectiveFileName: EFFECTIVE_NAME,
      conflictAction: "replace",
      fileName: "a.mp3",
    });
    expect(input.clientGeneratedId).toBeUndefined();

    enqueueUploads([input], job.parentId);
    await settle();

    expect(calls.start).toHaveLength(1);
    expect(calls.start[0]).toMatchObject({
      replaceFileId: REPLACE_ID,
      effectiveFileName: EFFECTIVE_NAME,
      conflictAction: "replace",
    });
    // Retry restarts from byte 0 (no session URI) but still PATCHes the old id.
    expect(calls.start[0]?.resumeSessionUri).toBeUndefined();
    expect(calls.start[0]?.clientGeneratedId).toBeUndefined();
  });

  it("keeps backward compatibility for old rows without the new fields", async () => {
    calls.sizes.set(PATH_A, SIZE);
    await db.uploadSessions.put(row());
    await expect(restorePendingUploads()).resolves.toBe(1);
    await settle();

    const [restored] = getUploadJobs();
    expect(restored?.replaceFileId).toBeUndefined();
    expect(restored?.effectiveFileName).toBeUndefined();
    expect(restored?.conflictAction).toBeUndefined();
    expect(calls.start[0]?.replaceFileId).toBeUndefined();
    expect(calls.start[0]?.effectiveFileName).toBeUndefined();
    expect(calls.start[0]?.conflictAction).toBeUndefined();
  });
});
