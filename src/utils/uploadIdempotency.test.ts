// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, type UploadSessionRow } from "../db/db";
import { DEFAULT_USER_EMAIL } from "./storageKeys";
import {
  enqueueUploads,
  getUploadJobs,
  pauseJob,
  resetUploadsForTests,
} from "./uploadQueue";
import { restorePendingUploads } from "./uploadRestore";
import { resetUploadSessionPersistForTests } from "./uploadSessionPersist";
import { setUploadStreams } from "./uploadSettings";

// Idempotency end-to-end (P6), the frontend half of "an upload cannot create a
// second file":
//
//   Rust mints the Drive id with `files.generateIds` and reports it on the
//   `stage:"session"` event → this side PERSISTS it on the session row →
//   a restart (or a retry) hands it back as `clientGeneratedId` on
//   `start_file_upload` → Drive answers 409 for a second creation with the same
//   id, so the retry reports the file that already exists.
//
// Break any arrow of that chain and the retry mints a fresh id, which is
// exactly the duplicate-file bug this suite exists to prevent.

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
const CHUNK = 8 * 1024 * 1024;
const SESSION_URI = "https://upload.example/session/SECRET-A";
const DRIVE_FILE_ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz";
const UPLOAD_ID = "up-a";

function row(overrides: Partial<UploadSessionRow> = {}): UploadSessionRow {
  return {
    uploadId: UPLOAD_ID,
    userEmail: DEFAULT_USER_EMAIL,
    filePath: PATH_A,
    parentId: "folder-1",
    fileName: "a.mp3",
    mimeType: "audio/mpeg",
    totalSize: 2048,
    chunkSize: CHUNK,
    sessionUri: SESSION_URI,
    uploadedBytes: 1024,
    status: "uploading",
    updatedAt: Date.now(),
    ...overrides,
  };
}

function newUpload(): void {
  enqueueUploads(
    [
      {
        uploadId: UPLOAD_ID,
        filePath: PATH_A,
        fileName: "a.mp3",
        mimeType: "audio/mpeg",
        totalSize: 2048,
      },
    ],
    "folder-1",
  );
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
  calls.start.length = 0;
  calls.sizes.clear();
  MockChannel.instances.length = 0;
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
          size: calls.sizes.get(path) ?? 0,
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
        // Never settles: the job stays in flight for the assertions.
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

describe("upload idempotency — fileId persisted from the session event", () => {
  it("stores the pre-generated file id on the session row", async () => {
    newUpload();
    await settle();

    MockChannel.instances[0]?.onmessage({
      stage: "session",
      uploadId: UPLOAD_ID,
      sessionUri: SESSION_URI,
      total: 2048,
      fileId: DRIVE_FILE_ID,
    });
    await settle();

    const stored = await db.uploadSessions.get([DEFAULT_USER_EMAIL, UPLOAD_ID]);
    expect(stored).toMatchObject({
      uploadId: UPLOAD_ID,
      sessionUri: SESSION_URI,
      fileId: DRIVE_FILE_ID,
    });
    // Unlike the session URI, a file id is not a credential: it may surface in
    // UI state, where the retry decision is made.
    expect(getUploadJobs()[0]?.fileId).toBe(DRIVE_FILE_ID);
  });

  it("leaves fileId absent when the engine cannot pre-generate one", async () => {
    newUpload();
    await settle();

    MockChannel.instances[0]?.onmessage({
      stage: "session",
      uploadId: UPLOAD_ID,
      sessionUri: SESSION_URI,
      total: 2048,
    });
    await settle();

    const stored = await db.uploadSessions.get([DEFAULT_USER_EMAIL, UPLOAD_ID]);
    expect(stored?.fileId).toBeUndefined();
  });
});

describe("upload idempotency — the id goes back to Rust on a retry", () => {
  it("sends the restored row's fileId as clientGeneratedId", async () => {
    calls.sizes.set(PATH_A, 2048);
    await db.uploadSessions.put(row({ fileId: DRIVE_FILE_ID }));

    await expect(restorePendingUploads()).resolves.toBe(1);
    await settle();

    expect(calls.start).toHaveLength(1);
    // The wire field is camelCase: `UploadRequest.client_generated_id` carries
    // `#[serde(rename_all = "camelCase")]`.
    expect(calls.start[0]).toMatchObject({
      uploadId: UPLOAD_ID,
      resumeSessionUri: SESSION_URI,
      clientGeneratedId: DRIVE_FILE_ID,
    });
  });

  it("omits the field entirely for a row that never learned an id", async () => {
    calls.sizes.set(PATH_A, 2048);
    await db.uploadSessions.put(row());

    await expect(restorePendingUploads()).resolves.toBe(1);
    await settle();

    expect(calls.start).toHaveLength(1);
    expect(calls.start[0]?.clientGeneratedId).toBeUndefined();
    // `undefined` disappears from the JSON Tauri sends, so Rust sees an absent
    // field and mints an id itself (`#[serde(default)] client_generated_id`).
    expect(JSON.stringify(calls.start[0])).not.toContain("clientGeneratedId");
  });

  it("keeps the restored id when a re-resumed session reports no fileId", async () => {
    // An engine that cannot mint ids must not ERASE the id the row already
    // owns: that would silently downgrade a resumable upload to a
    // non-idempotent one.
    calls.sizes.set(PATH_A, 2048);
    await db.uploadSessions.put(row({ fileId: DRIVE_FILE_ID }));

    await restorePendingUploads();
    await settle();

    MockChannel.instances[0]?.onmessage({
      stage: "session",
      uploadId: UPLOAD_ID,
      sessionUri: SESSION_URI,
      total: 2048,
    });
    await settle();

    const stored = await db.uploadSessions.get([DEFAULT_USER_EMAIL, UPLOAD_ID]);
    expect(stored?.fileId).toBe(DRIVE_FILE_ID);
  });

  it("keeps the id through a pause, so the next launch still owns it", async () => {
    calls.sizes.set(PATH_A, 2048);
    await db.uploadSessions.put(row({ fileId: DRIVE_FILE_ID }));

    await restorePendingUploads();
    await settle();
    await expect(pauseJob(UPLOAD_ID)).resolves.toBe(true);
    await settle();

    const stored = await db.uploadSessions.get([DEFAULT_USER_EMAIL, UPLOAD_ID]);
    expect(stored).toMatchObject({ status: "paused", fileId: DRIVE_FILE_ID });
  });
});
