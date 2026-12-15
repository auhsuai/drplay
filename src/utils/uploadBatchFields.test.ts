// @vitest-environment jsdom
// P9 job model: `batchId` (one pick = one batch), `folderName` and
// `relativePath` are prepared for the folder-upload UI but nothing renders them
// yet. What matters here is that they are minted once per pick, defaulted
// sanely, and survive a persist -> restart -> restore round trip.
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { DEFAULT_USER_EMAIL } from "./storageKeys";
import { resetUploadSessionPersistForTests } from "./uploadSessionPersist";
import {
  enqueueUploads,
  getUploadJobs,
  resetUploadsForTests,
  type UploadFileInput,
} from "./uploadQueue";
import { restorePendingUploads } from "./uploadRestore";
import { setUploadStreams } from "./uploadSettings";

const { MockChannel, invokeMock, getValidTokenMock } = vi.hoisted(() => {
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

const SESSION_URI = "https://upload.example/session/SECRET-A";
const SIZE = 2048;

function file(name: string, totalSize = SIZE): UploadFileInput {
  return {
    filePath: `C:\\music\\${name}`,
    fileName: name,
    mimeType: "audio/mpeg",
    totalSize,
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
  invokeMock.mockReset();
  getValidTokenMock.mockReset();
  getValidTokenMock.mockResolvedValue("token-1");
  await db.uploadSessions.clear();
  invokeMock.mockImplementation(
    (command: string, args?: Record<string, unknown>) => {
      if (command === "register_upload_path") return Promise.resolve();
      if (command === "plugin:fs|stat")
        return Promise.resolve({ isFile: true, size: SIZE });
      if (command === "start_file_upload") {
        // Never settles: the job stays "uploading" for the assertions.
        void args;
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

describe("upload job batch fields (P9)", () => {
  it("puts every file of ONE call in the same batch, and mints a new one per call", () => {
    enqueueUploads([file("a.mp3"), file("b.mp3"), file("c.mp3")], "folder-1");
    const first = getUploadJobs();
    expect(first).toHaveLength(3);
    // 3 files selected in one pick = 1 batch, not 3.
    expect(new Set(first.map((job) => job.batchId)).size).toBe(1);

    enqueueUploads([file("d.mp3")], "folder-1");
    const jobs = getUploadJobs();
    expect(jobs).toHaveLength(4);
    expect(jobs[3]?.batchId).toBeDefined();
    // A second pick is a second batch.
    expect(jobs[3]?.batchId).not.toBe(jobs[0]?.batchId);
  });

  it("defaults relativePath to the file name and leaves folderName undefined", () => {
    enqueueUploads([file("a.mp3")], "folder-1");
    const [job] = getUploadJobs();
    expect(job?.relativePath).toBe("a.mp3");
    expect(job?.folderName).toBeUndefined();
  });

  it("keeps a caller-supplied batch and folder shape (future folder upload)", () => {
    enqueueUploads(
      [
        {
          ...file("a.mp3"),
          batchId: "batch-folder",
          folderName: "Album",
          relativePath: "Album/a.mp3",
        },
      ],
      "folder-1",
    );
    const [job] = getUploadJobs();
    expect(job?.batchId).toBe("batch-folder");
    expect(job?.folderName).toBe("Album");
    expect(job?.relativePath).toBe("Album/a.mp3");
  });

  it("persists the three fields and restores them after a restart", async () => {
    const [id] = enqueueUploads(
      [
        {
          ...file("a.mp3"),
          batchId: "batch-folder",
          folderName: "Album",
          relativePath: "Album/a.mp3",
        },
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
      batchId: "batch-folder",
      folderName: "Album",
      relativePath: "Album/a.mp3",
    });

    // Simulate a restart: the in-memory queue is gone, the row is not.
    resetUploadsForTests();
    resetUploadSessionPersistForTests();
    MockChannel.instances.length = 0;
    expect(getUploadJobs()).toHaveLength(0);

    await expect(restorePendingUploads()).resolves.toBe(1);
    await settle();

    const [restored] = getUploadJobs();
    expect(restored?.id).toBe(id);
    expect(restored?.batchId).toBe("batch-folder");
    expect(restored?.folderName).toBe("Album");
    expect(restored?.relativePath).toBe("Album/a.mp3");
  });
});
