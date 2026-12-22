// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, type UploadSessionRow } from "../../db/db";
import { DEFAULT_USER_EMAIL } from "../storageKeys";
import { resetUploadSessionPersistForTests } from "../uploadSessionPersist";
import {
  cancelJob,
  clearFinishedJobs,
  discardAllUploads,
  enqueueUploads,
  getUploadJob,
  getUploadJobs,
  markSkippedJobForTests,
  pauseJob,
  resetUploadsForTests,
  resumeJob,
  subscribeUploads,
} from "./index";
import { setUploadStreams } from "../uploadSettings";
import { file, settle, statuses, uploadingCount } from "./testUtils";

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
      register: [] as string[],
      start: [] as Record<string, unknown>[],
      control: [] as Array<{ command: string; uploadId: string }>,
      /** Jobs already `uploading` when each start command was dispatched. */
      concurrentAtStart: [] as number[],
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
vi.mock("../errorLog", () => ({
  captureError: vi.fn(() => Promise.resolve()),
}));
vi.mock("../uploadDriveLookup", () => ({
  listDriveChildEntries: vi.fn(() => Promise.resolve([])),
}));
async function resolveStart(id: string): Promise<void> {
  const deferred = calls.deferred.get(id);
  if (!deferred) throw new Error(`no pending start for ${id}`);
  deferred.resolve({ fileId: `drive-${id}`, name: id, size: 1024 });
  await settle();
}
async function rejectStart(id: string, error: unknown): Promise<void> {
  const deferred = calls.deferred.get(id);
  if (!deferred) throw new Error(`no pending start for ${id}`);
  deferred.reject(error);
  await settle();
}
beforeEach(async () => {
  localStorage.clear();
  resetUploadSessionPersistForTests();
  await db.uploadSessions.clear();
  calls.register.length = 0;
  calls.start.length = 0;
  calls.control.length = 0;
  calls.concurrentAtStart.length = 0;
  calls.deferred.clear();
  MockChannel.instances.length = 0;
  invokeMock.mockReset();
  getValidTokenMock.mockReset();
  getValidTokenMock.mockResolvedValue("token-1");
  invokeMock.mockImplementation(
    (command: string, args?: Record<string, unknown>) => {
      if (command === "register_upload_path") {
        calls.register.push((args as { path: string }).path);
        return Promise.resolve();
      }
      if (command === "start_file_upload") {
        const request = (args as { request: Record<string, unknown> }).request;
        const uploadId = String(request.uploadId);
        calls.start.push(request);
        // Sampled at the exact dispatch point: this is where an unbounded
        // `Promise.all` would overshoot the stream limit.
        calls.concurrentAtStart.push(
          getUploadJobs().filter((job) => job.status === "uploading").length,
        );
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

describe("uploadQueue — controls", () => {
  it("cancels the running upload and frees its slot", async () => {
    setUploadStreams(1);
    const ids = enqueueUploads([file("a.mp3"), file("b.mp3")], "folder-1");
    await settle();
    expect(uploadingCount()).toBe(1);

    await cancelJob(ids[0] ?? "");
    expect(calls.control).toEqual([
      { command: "cancel_upload", uploadId: ids[0] },
    ]);
    expect(getUploadJobs()[0]?.status).toBe("cancelled");

    // Rust settles the cancelled command with the `cancelled` code; the slot
    // must go to the next queued file.
    await rejectStart(ids[0] ?? "", {
      code: "cancelled",
      message: "cancelled: the upload was cancelled",
    });

    expect(getUploadJobs()[0]?.status).toBe("cancelled");
    expect(getUploadJobs()[1]?.status).toBe("uploading");
    expect(uploadingCount()).toBe(1);
  });

  it("pauses and resumes through the Rust control commands", async () => {
    setUploadStreams(4);
    const ids = enqueueUploads([file("a.mp3")], "folder-1");
    await settle();

    await expect(pauseJob(ids[0] ?? "")).resolves.toBe(true);
    expect(calls.control).toEqual([
      { command: "pause_upload", uploadId: ids[0] },
    ]);
    expect(getUploadJobs()[0]?.status).toBe("paused");

    await expect(resumeJob(ids[0] ?? "")).resolves.toBe(true);
    expect(calls.control).toEqual([
      { command: "pause_upload", uploadId: ids[0] },
      { command: "resume_upload", uploadId: ids[0] },
    ]);
    expect(getUploadJobs()[0]?.status).toBe("uploading");
  });

  it("pauses a queued job without touching Rust and resumes it by dispatching it", async () => {
    setUploadStreams(1);
    const ids = enqueueUploads([file("a.mp3"), file("b.mp3")], "folder-1");
    await settle();
    const first = ids[0] ?? "";
    const second = ids[1] ?? "";
    expect(getUploadJobs()[1]?.status).toBe("queued");

    await expect(pauseJob(second)).resolves.toBe(true);
    expect(getUploadJobs()[1]?.status).toBe("paused");
    // A queued job has no worker yet: pausing is queue state only.
    expect(calls.control).toEqual([]);

    // Finishing the first job must NOT start the paused second job.
    await resolveStart(first);
    expect(getUploadJobs()[1]?.status).toBe("paused");
    expect(calls.start).toHaveLength(1);

    await expect(resumeJob(second)).resolves.toBe(true);
    await settle();
    // No live worker to resume: it goes back through start_file_upload.
    expect(calls.control).toEqual([]);
    expect(calls.start.map((request) => request.uploadId)).toEqual([
      first,
      second,
    ]);
    expect(getUploadJobs()[1]?.status).toBe("uploading");
  });

  it("restores a paused job without an engine worker by dispatching it with its session", async () => {
    setUploadStreams(1);
    const SESSION_URI = "https://upload.example/session/SECRET-restored";
    enqueueUploads(
      [
        {
          ...file("a.mp3", 2048),
          uploadId: "up-restored",
          resumeSessionUri: SESSION_URI,
          clientGeneratedId: "drive-file-1",
          uploaded: 1024,
          startPaused: true,
        },
      ],
      "folder-1",
    );
    await settle();
    // Restored paused: no engine call until the user resumes it.
    expect(getUploadJobs()[0]?.status).toBe("paused");
    expect(calls.start).toHaveLength(0);

    await expect(resumeJob("up-restored")).resolves.toBe(true);
    await settle();
    expect(calls.control).toEqual([]);
    expect(calls.start).toHaveLength(1);
    expect(calls.start[0]).toMatchObject({
      uploadId: "up-restored",
      resumeSessionUri: SESSION_URI,
      clientGeneratedId: "drive-file-1",
    });
    expect(getUploadJobs()[0]?.status).toBe("uploading");
  });

  it("ignores pause/resume/cancel for terminal or unknown jobs", async () => {
    setUploadStreams(1);
    enqueueUploads([file("a.mp3")], "folder-1");
    await settle();

    await expect(pauseJob("does-not-exist")).resolves.toBe(false);
    await expect(resumeJob("does-not-exist")).resolves.toBe(false);
    await expect(cancelJob("does-not-exist")).resolves.toBe(false);

    await rejectStart(getUploadJobs()[0]?.id ?? "", {
      code: "io",
      message: "io: reading the upload source failed",
    });
    // A failed job is not pausable/resumable/cancellable any more.
    await expect(cancelJob(getUploadJobs()[0]?.id ?? "")).resolves.toBe(false);
    expect(calls.control).toHaveLength(0);
  });
});

describe("uploadQueue - clearFinishedJobs (P10)", () => {
  /** Builds one queue holding every status at once: 3 files in flight, then one
   *  of them uploaded, one failed, one cancelled, one paused, and the rest
   *  spread over `uploading`/`queued`. */
  async function seedEveryStatus(): Promise<void> {
    setUploadStreams(3);
    const ids = enqueueUploads(
      Array.from({ length: 7 }, (_unused, index) =>
        file(`f${String(index)}.mp3`),
      ),
      "folder-1",
    );
    await settle();
    // 0,1,2 uploading — 3..6 queued.
    await resolveStart(ids[0] ?? ""); // 0 succeeded, 3 takes the slot
    await rejectStart(ids[1] ?? "", {
      code: "network",
      message: "network: a network error occurred", // 1 failed, 4 takes the slot
    });
    await cancelJob(ids[2] ?? ""); // 2 cancelled (its slot frees when it settles)
    await pauseJob(ids[3] ?? ""); // 3 paused (keeps its slot)
    expect(statuses()).toEqual([
      "succeeded",
      "failed",
      "cancelled",
      "paused",
      "uploading",
      "queued",
      "queued",
    ]);
  }

  it("drops the finished jobs and keeps every job that still has work", async () => {
    await seedEveryStatus();

    clearFinishedJobs();

    // The failed row survives because it is the only route back to a retry; the
    // paused/uploading/queued rows survive because their bytes are still owed.
    const remaining = getUploadJobs();
    expect(remaining.length).toBe(5);
    expect(remaining.map((job) => job.status)).toEqual([
      "failed",
      "paused",
      "uploading",
      "queued",
      "queued",
    ]);
    expect(statuses()).not.toContain("succeeded");
    expect(statuses()).not.toContain("cancelled");
    // Order survived for the rows that stayed: enqueue order, not Map order.
    expect(remaining.map((job) => job.fileName)).toEqual([
      "f1.mp3",
      "f3.mp3",
      "f4.mp3",
      "f5.mp3",
      "f6.mp3",
    ]);
  });

  it("empties the queue once every finished job is cleared", async () => {
    setUploadStreams(1);
    const ids = enqueueUploads([file("a.mp3"), file("b.mp3")], "folder-1");
    await settle();
    await resolveStart(ids[0] ?? "");
    await resolveStart(ids[1] ?? "");
    expect(statuses()).toEqual(["succeeded", "succeeded"]);

    clearFinishedJobs();

    expect(getUploadJobs()).toEqual([]);
  });

  it("notifies once, and not at all when nothing is finished", async () => {
    await seedEveryStatus();
    const listener = vi.fn();
    subscribeUploads(listener);

    clearFinishedJobs();
    expect(listener).toHaveBeenCalledTimes(1);

    // Idempotent: the second call has nothing to remove, so it must stay quiet.
    clearFinishedJobs();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("is a no-op on an empty queue and on a queue with only live jobs", async () => {
    const listener = vi.fn();
    subscribeUploads(listener);

    clearFinishedJobs();
    expect(listener).not.toHaveBeenCalled();

    setUploadStreams(1);
    enqueueUploads([file("a.mp3")], "folder-1");
    await settle();
    listener.mockClear();

    clearFinishedJobs();
    expect(listener).not.toHaveBeenCalled();
    expect(getUploadJobs()).toHaveLength(1);
    expect(getUploadJobs()[0]?.status).toBe("uploading");
  });

  it("keeps a skipped job out of the pool and drops it with the finished history", async () => {
    setUploadStreams(1);
    const ids = enqueueUploads([file("a.mp3"), file("b.mp3")], "folder-1");
    await settle();
    const first = ids[0] ?? "";
    const skippedId = ids[1] ?? "";
    expect(getUploadJob(skippedId)?.status).toBe("queued");

    expect(markSkippedJobForTests(skippedId)).toBe(true);
    expect(getUploadJob(skippedId)?.status).toBe("skipped");
    // Skipped is terminal: no control may touch it, and it holds no slot.
    await expect(cancelJob(skippedId)).resolves.toBe(false);
    await expect(pauseJob(skippedId)).resolves.toBe(false);
    await expect(resumeJob(skippedId)).resolves.toBe(false);

    await resolveStart(first);
    await settle();
    expect(calls.start.map((request) => request.uploadId)).toEqual([first]);

    clearFinishedJobs();
    expect(getUploadJobs()).toEqual([]);
  });
});

describe("uploadQueue - discardAllUploads (logout)", () => {
  function sessionRow(): UploadSessionRow {
    return {
      uploadId: "up-left-behind",
      userEmail: DEFAULT_USER_EMAIL,
      filePath: "C:\\music\\left.mp3",
      parentId: "folder-1",
      fileName: "left.mp3",
      mimeType: "audio/mpeg",
      totalSize: 2048,
      chunkSize: 8 * 1024 * 1024,
      sessionUri: "https://upload.example/session/SECRET",
      uploadedBytes: 512,
      status: "paused",
      updatedAt: Date.now(),
    };
  }

  it("empties the queue, notifies once, and leaves Rust and Dexie alone", async () => {
    setUploadStreams(2);
    enqueueUploads([file("a.mp3"), file("b.mp3"), file("c.mp3")], "folder-1");
    await settle();
    expect(getUploadJobs()).toHaveLength(3);
    // A row on disk stands in for the wipe logout cleanup still owes.
    await db.uploadSessions.put(sessionRow());
    const controlCommandsBefore = calls.control.length;

    const listener = vi.fn();
    subscribeUploads(listener);

    discardAllUploads();

    expect(getUploadJobs()).toEqual([]);
    expect(listener).toHaveBeenCalledTimes(1);
    // Nothing was sent to the engine: dropping memory is not a cancellation.
    expect(calls.control).toHaveLength(controlCommandsBefore);
    expect(
      await db.uploadSessions.get([DEFAULT_USER_EMAIL, "up-left-behind"]),
    ).toBeDefined();
  });

  it("is a no-op on an empty queue (no notify)", () => {
    const listener = vi.fn();
    subscribeUploads(listener);

    discardAllUploads();

    expect(listener).not.toHaveBeenCalled();
    expect(getUploadJobs()).toEqual([]);
  });
});

describe("uploadQueue - path scope + token", () => {
  it("registers a file path once, even across enqueues", async () => {
    // 4 streams so all three jobs are in flight at once: the dedupe has to
    // hold for concurrent uploads of the same path, not just sequential ones.
    // Distinct file names sidestep the Slice 4b same-batch conflict dialog.
    setUploadStreams(4);
    const shared = file("a.mp3");
    enqueueUploads(
      [
        { ...shared, fileName: "a-copy.mp3" },
        { ...shared, fileName: "b-copy.mp3" },
      ],
      "folder-1",
    );
    await settle();
    enqueueUploads([{ ...shared, fileName: "c-copy.mp3" }], "folder-2");
    await settle();

    expect(calls.register).toEqual([shared.filePath]);
    expect(calls.start).toHaveLength(3);
  });

  it("fails the job with `auth` when no token is available, then continues", async () => {
    setUploadStreams(1);
    // First call is the conflict preflight lookup token; the upload attempt
    // itself then gets no token.
    getValidTokenMock
      .mockResolvedValueOnce("token-1")
      .mockResolvedValueOnce(null);
    const ids = enqueueUploads([file("a.mp3"), file("b.mp3")], "folder-1");
    await settle();

    expect(getUploadJobs()[0]?.status).toBe("failed");
    expect(getUploadJobs()[0]?.error?.code).toBe("auth");

    await resolveStart(ids[1] ?? "");
    expect(getUploadJobs()[1]?.status).toBe("succeeded");
  });

  it("fails the job with `auth` when the token call throws, then continues", async () => {
    setUploadStreams(1);
    getValidTokenMock
      .mockResolvedValueOnce("token-1")
      .mockRejectedValueOnce(new Error("refresh exploded"));
    const ids = enqueueUploads([file("a.mp3"), file("b.mp3")], "folder-1");
    await settle();

    expect(getUploadJobs()[0]?.status).toBe("failed");
    expect(getUploadJobs()[0]?.error?.code).toBe("auth");

    await resolveStart(ids[1] ?? "");
    expect(getUploadJobs()[1]?.status).toBe("succeeded");
  });
});
