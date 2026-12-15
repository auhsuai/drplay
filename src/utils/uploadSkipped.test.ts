// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { subscribeUploads } from "./uploadEvents";
import { applyUploadProgress, markSkipped } from "./uploadJobState";
import { isTerminalStatus, type UploadJob } from "./uploadJobTypes";
import {
  discardAllUploads,
  enqueueUploads,
  getUploadJob,
  getUploadJobs,
  markSkippedJobForTests,
  resetUploadsForTests,
  type UploadFileInput,
} from "./uploadQueue";
import { restorePendingUploads } from "./uploadRestore";
import {
  noteUploadSession,
  resetUploadSessionPersistForTests,
} from "./uploadSessionPersist";
import { setUploadStreams } from "./uploadSettings";

// Slice 3: duplicate-name conflict resolution can mark a job as `skipped`.
// Skipped is terminal history — not a failure, not active, and not resumable.

const { MockChannel, invokeMock, getValidTokenMock } = vi.hoisted(() => {
  class MockChannel {
    onmessage: (event: unknown) => void;
    constructor(onmessage: (event: unknown) => void) {
      this.onmessage = onmessage;
    }
  }
  return {
    MockChannel,
    invokeMock: vi.fn(),
    getValidTokenMock: vi.fn(),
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

const URI = "https://upload.example/session/SECRET-SKIP";

function file(name: string, totalSize = 2048): UploadFileInput {
  return {
    filePath: `C:\\music\\${name}`,
    fileName: name,
    mimeType: "audio/mpeg",
    totalSize,
  };
}

function job(over: Partial<UploadJob> = {}): UploadJob {
  return {
    id: "job-1",
    filePath: "C:\\music\\a.mp3",
    parentId: "FOLDER-1",
    fileName: "a.mp3",
    mimeType: "audio/mpeg",
    totalSize: 2048,
    status: "uploading",
    uploaded: 0,
    total: 2048,
    batchId: "batch-1",
    relativePath: "a.mp3",
    ...over,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

beforeEach(async () => {
  localStorage.clear();
  resetUploadsForTests();
  resetUploadSessionPersistForTests();
  await db.uploadSessions.clear();
  setUploadStreams(1);
  invokeMock.mockReset();
  getValidTokenMock.mockReset();
  getValidTokenMock.mockResolvedValue("token-1");
  invokeMock.mockImplementation((command: string) => {
    if (command === "register_upload_path") return Promise.resolve();
    // Never settles: these jobs stay in flight unless the test marks them.
    if (command === "start_file_upload") return new Promise(() => undefined);
    return Promise.resolve(null);
  });
});

afterEach(() => {
  resetUploadsForTests();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("upload skipped status (Slice 3)", () => {
  it("treats skipped as terminal without changing existing statuses", () => {
    expect(isTerminalStatus("skipped")).toBe(true);
    expect(isTerminalStatus("succeeded")).toBe(true);
    expect(isTerminalStatus("failed")).toBe(true);
    expect(isTerminalStatus("cancelled")).toBe(true);
    expect(isTerminalStatus("queued")).toBe(false);
    expect(isTerminalStatus("uploading")).toBe(false);
    expect(isTerminalStatus("paused")).toBe(false);
  });

  it("markSkipped clears errors/pausal state and notifies immediately", () => {
    const subject = job({
      status: "paused",
      error: { code: "network", message: "network: dropped" },
      enginePaused: true,
      speedBytesPerSec: 100,
    });
    const listener = vi.fn();
    subscribeUploads(listener);

    markSkipped(subject);

    expect(subject.status).toBe("skipped");
    expect(subject.error).toBeUndefined();
    expect(subject.enginePaused).toBe(false);
    expect(subject.speedBytesPerSec).toBeUndefined();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("ignores late engine progress once a job is skipped", () => {
    const subject = job({ status: "skipped", uploaded: 0, total: 2048 });

    applyUploadProgress(subject, {
      stage: "uploading",
      uploadId: subject.id,
      uploaded: 1024,
      total: 2048,
      paused: false,
    });

    expect(subject.uploaded).toBe(0);
    expect(subject.speedBytesPerSec).toBeUndefined();
  });

  it("forgets the persisted session row and restore does not bring it back", async () => {
    const [id] = enqueueUploads([file("a.mp3")], "folder-1");
    const uploadId = id ?? "";
    await settle();
    const snapshot = getUploadJob(uploadId);
    if (!snapshot) throw new Error("job disappeared");
    noteUploadSession(snapshot, URI, 2048);
    await settle();
    expect(await db.uploadSessions.count()).toBe(1);

    expect(markSkippedJobForTests(uploadId)).toBe(true);
    await settle();
    expect(getUploadJob(uploadId)?.status).toBe("skipped");
    expect(await db.uploadSessions.count()).toBe(0);

    discardAllUploads();
    await expect(restorePendingUploads()).resolves.toBe(0);
    expect(getUploadJobs()).toEqual([]);
  });
});
