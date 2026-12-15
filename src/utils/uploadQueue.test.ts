// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db, type UploadSessionRow } from "../db/db";
import { DEFAULT_USER_EMAIL } from "./storageKeys";
import {
  UPLOAD_SESSION_PERSIST_MS,
  resetUploadSessionPersistForTests,
} from "./uploadSessionPersist";
import {
  MAX_UPLOAD_FILE_BYTES,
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
  type UploadFileInput,
  type UploadJob,
} from "./uploadQueue";
import { setUploadStreams } from "./uploadSettings";
import { UPLOAD_EVENT_COALESCE_MS } from "./uploadEvents";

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

// The queue reads the token from the single refresh entry point; mocked so the
// tests never touch the keyring or the network.
vi.mock("./tokenRefresh", () => ({ getValidToken: getValidTokenMock }));

vi.mock("./errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));
// Slice 4b: queue preflight performs a Drive child lookup; these tests only
// exercise the pool, so every folder is empty.
vi.mock("./uploadDriveLookup", () => ({
  listDriveChildEntries: vi.fn(() => Promise.resolve([])),
}));

function file(name: string, totalSize = 1024): UploadFileInput {
  return {
    filePath: `C:\\music\\${name}`,
    fileName: name,
    mimeType: "audio/mpeg",
    totalSize,
  };
}

/** Lets every microtask/macrotask queued by the pump settle without waiting on
 *  the coalesce timer (the uploads under test never resolve by themselves). */
async function settle(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function statuses(): string[] {
  return getUploadJobs().map((job: UploadJob) => job.status);
}

function uploadingCount(): number {
  return getUploadJobs().filter((job) => job.status === "uploading").length;
}

/** Resolves the in-flight `start_file_upload` for one upload id. */
async function resolveStart(id: string): Promise<void> {
  const deferred = calls.deferred.get(id);
  if (!deferred) throw new Error(`no pending start for ${id}`);
  deferred.resolve({ fileId: `drive-${id}`, name: id, size: 1024 });
  await settle();
}

/** Rejects the in-flight `start_file_upload` for one upload id. */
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

describe("uploadQueue — bounded worker pool", () => {
  it("never runs more than `streams` uploads at once", async () => {
    setUploadStreams(2);
    const ids = enqueueUploads(
      Array.from({ length: 10 }, (_, i) => file(`f${String(i)}.mp3`)),
      "folder-1",
    );
    expect(ids).toHaveLength(10);

    let maxUploading = 0;
    const sample = (): void => {
      maxUploading = Math.max(maxUploading, uploadingCount());
    };

    await settle();
    sample();
    expect(uploadingCount()).toBe(2);
    // Only two start commands left the queue: the pool did not promise.all().
    expect(calls.start).toHaveLength(2);

    // Drain one at a time; the pool must keep refilling exactly one slot.
    for (const id of ids.slice(0, 8)) {
      await resolveStart(id);
      sample();
      expect(uploadingCount()).toBeLessThanOrEqual(2);
    }

    expect(maxUploading).toBe(2);
    // Strongest form of the invariant: sampled at every single dispatch, the
    // number of jobs already uploading never exceeded the stream count.
    expect(Math.max(...calls.concurrentAtStart)).toBe(2);
    expect(calls.start).toHaveLength(10);
    expect(statuses().filter((s) => s === "succeeded")).toHaveLength(8);
    // The last two took the freed slots; nothing was ever starved.
    expect(statuses().filter((s) => s === "uploading")).toHaveLength(2);
  });

  it("applies a streams change to the next dispatch, not the running ones", async () => {
    setUploadStreams(1);
    const ids = enqueueUploads(
      [file("a.mp3"), file("b.mp3"), file("c.mp3"), file("d.mp3")],
      "folder-1",
    );
    await settle();
    expect(uploadingCount()).toBe(1);

    // Raising the limit while one upload is running must take effect at the
    // next pump, without touching the in-flight job.
    setUploadStreams(3);
    await resolveStart(ids[0] ?? "");

    expect(uploadingCount()).toBe(3);
    expect(getUploadJobs()[0]?.status).toBe("succeeded");
  });

  it("keeps the queue alive when one file fails", async () => {
    setUploadStreams(2);
    const ids = enqueueUploads(
      [file("a.mp3"), file("b.mp3"), file("c.mp3")],
      "folder-1",
    );
    await settle();

    await rejectStart(ids[0] ?? "", {
      code: "network",
      message: "network: a network error occurred",
    });
    await resolveStart(ids[1] ?? "");
    await settle();
    await resolveStart(ids[2] ?? "");

    const jobs = getUploadJobs();
    expect(jobs[0]?.status).toBe("failed");
    expect(jobs[0]?.error?.code).toBe("network");
    expect(jobs[1]?.status).toBe("succeeded");
    expect(jobs[2]?.status).toBe("succeeded");
  });
});

describe("uploadQueue — pre-flight validation", () => {
  it("fails an empty file without ever invoking Rust", async () => {
    enqueueUploads([file("empty.mp3", 0)], "folder-1");
    await settle();

    const job = getUploadJobs()[0];
    expect(job?.status).toBe("failed");
    expect(job?.error?.code).toBe("empty_file");
    expect(calls.start).toHaveLength(0);
  });

  it("fails an over-limit file without ever invoking Rust", async () => {
    enqueueUploads([file("huge.flac", MAX_UPLOAD_FILE_BYTES + 1)], "folder-1");
    await settle();

    const job = getUploadJobs()[0];
    expect(job?.status).toBe("failed");
    expect(job?.error?.code).toBe("too_large");
    expect(calls.start).toHaveLength(0);
  });

  it("still accepts a file exactly at the limit", async () => {
    enqueueUploads([file("edge.flac", MAX_UPLOAD_FILE_BYTES)], "folder-1");
    await settle();
    expect(getUploadJobs()[0]?.status).toBe("uploading");
    expect(calls.start).toHaveLength(1);
  });
});

describe("uploadQueue — per-file parent folder (P12b)", () => {
  it("lets one file override the batch parent", async () => {
    setUploadStreams(2);
    enqueueUploads(
      [{ ...file("a.mp3"), parentId: "f1" }, file("b.mp3")],
      "root",
    );
    await settle();

    const jobs = getUploadJobs();
    expect(jobs[0]?.parentId).toBe("f1");
    // No override = the old behaviour, unchanged: the batch parent.
    expect(jobs[1]?.parentId).toBe("root");
  });

  it("hands each file's own parent to start_file_upload", async () => {
    setUploadStreams(2);
    enqueueUploads(
      [{ ...file("a.mp3"), parentId: "f1" }, file("b.mp3")],
      "root",
    );
    await settle();

    expect(calls.start.map((request) => request.parentId)).toEqual([
      "f1",
      "root",
    ]);
  });

  it("keeps the override on the job the UI reads back", () => {
    // The override is a plain folder id, not a credential; it survives in the
    // snapshot a retry reads back.
    enqueueUploads(
      [{ ...file("a.mp3"), parentId: "f1", uploadId: "up-1" }],
      "root",
    );
    expect(getUploadJob("up-1")?.parentId).toBe("f1");
  });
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

// Logout teardown (P11): the next account must not see the previous one's rows
// in the panel or its badge. Discarding is MEMORY ONLY — the engine still owns
// the running transfer, and the Dexie row is the logout cleanup's wipe — so this
// must not issue a cancel/pause command and must not delete the session row.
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

describe("uploadQueue — progress plumbing", () => {
  it("sends the request fields Rust expects and one channel per job", async () => {
    setUploadStreams(2);
    enqueueUploads([file("a.mp3", 2048), file("b.mp3")], "folder-1");
    await settle();

    expect(calls.start[0]).toMatchObject({
      filePath: "C:\\music\\a.mp3",
      parentId: "folder-1",
      fileName: "a.mp3",
      mimeType: "audio/mpeg",
      totalSize: 2048,
      token: "token-1",
    });
    expect(calls.start[0]?.chunkSize).toBeGreaterThan(0);
    // One channel instance per job: a stale event can never cross files.
    expect(MockChannel.instances).toHaveLength(2);
    expect(MockChannel.instances[0]).not.toBe(MockChannel.instances[1]);
  });

  it("folds channel events into the job and coalesces the notify", async () => {
    setUploadStreams(1);
    const listener = vi.fn();
    subscribeUploads(listener);
    enqueueUploads([file("a.mp3", 2048)], "folder-1");
    await settle();
    listener.mockClear();

    const channel = MockChannel.instances[0];
    const id = getUploadJobs()[0]?.id ?? "";
    for (const uploaded of [256, 512, 1024, 1536]) {
      channel?.onmessage({
        stage: "uploading",
        uploadId: id,
        uploaded,
        total: 2048,
        percent: Math.floor((uploaded * 100) / 2048),
        speedBytesPerSec: 1024,
        paused: false,
      });
    }

    const job = getUploadJobs()[0];
    expect(job?.uploaded).toBe(1536);
    expect(job?.total).toBe(2048);
    expect(job?.speedBytesPerSec).toBe(1024);
    // Four channel events, zero immediate notifies: the burst is coalesced.
    expect(listener).not.toHaveBeenCalled();

    await new Promise((resolve) =>
      setTimeout(resolve, UPLOAD_EVENT_COALESCE_MS + 50),
    );
    // ... and the coalesced tick still arrives exactly once.
    expect(listener).toHaveBeenCalledTimes(1);
  });
});

describe("uploadQueue — resumable session persistence (P5b)", () => {
  const SESSION_URI = "https://upload.example/session/SECRET-abc";

  /** Sends the engine's `session` stage on the channel of the Nth dispatched
   *  job: the URI the row must persist so a restart can resume. */
  function emitSession(index: number, total = 2048): string {
    const job = getUploadJobs()[index];
    const id = job?.id ?? "";
    MockChannel.instances[index]?.onmessage({
      stage: "session",
      uploadId: id,
      sessionUri: SESSION_URI,
      total,
    });
    return id;
  }

  function emitProgress(index: number, uploaded: number, total = 2048): void {
    const id = getUploadJobs()[index]?.id ?? "";
    MockChannel.instances[index]?.onmessage({
      stage: "uploading",
      uploadId: id,
      uploaded,
      total,
      paused: false,
    });
  }

  it("persists the session URI the engine hands back", async () => {
    setUploadStreams(1);
    const ids = enqueueUploads([file("a.mp3", 2048)], "folder-1");
    await settle();

    emitSession(0);
    await settle();

    const stored = await db.uploadSessions.get([
      DEFAULT_USER_EMAIL,
      ids[0] ?? "",
    ]);
    expect(stored).toMatchObject({
      uploadId: ids[0],
      userEmail: DEFAULT_USER_EMAIL,
      filePath: "C:\\music\\a.mp3",
      parentId: "folder-1",
      fileName: "a.mp3",
      mimeType: "audio/mpeg",
      totalSize: 2048,
      sessionUri: SESSION_URI,
      uploadedBytes: 0,
      status: "uploading",
    });
    // The URI is a write credential: it must never surface in UI state.
    const job = getUploadJobs()[0];
    expect(job).not.toHaveProperty("sessionUri");
    expect(job).not.toHaveProperty("resumeSessionUri");
  });

  it("writes progress at most once per persist window", async () => {
    setUploadStreams(1);
    let clock = 1_700_000_000_000;
    vi.spyOn(Date, "now").mockImplementation(() => clock);
    const updateSpy = vi.spyOn(db.uploadSessions, "update");

    const ids = enqueueUploads([file("a.mp3", 2048)], "folder-1");
    await settle();
    emitSession(0);
    await settle();

    emitProgress(0, 256);
    clock += 1_000;
    emitProgress(0, 512);
    clock += 2_000;
    emitProgress(0, 1024);
    clock += 1_000;
    emitProgress(0, 1536);
    await settle();

    // Four progress events inside one window, zero Dexie writes.
    expect(updateSpy).not.toHaveBeenCalled();
    expect(
      (await db.uploadSessions.get([DEFAULT_USER_EMAIL, ids[0] ?? ""]))
        ?.uploadedBytes,
    ).toBe(0);

    // The next event after the window lands exactly one write, with the
    // counters the job holds at that moment.
    clock += UPLOAD_SESSION_PERSIST_MS;
    emitProgress(0, 1792);
    await settle();

    expect(updateSpy).toHaveBeenCalledTimes(1);
    expect(
      (await db.uploadSessions.get([DEFAULT_USER_EMAIL, ids[0] ?? ""]))
        ?.uploadedBytes,
    ).toBe(1792);
  });

  it("forgets the row once the file is accepted", async () => {
    setUploadStreams(1);
    const ids = enqueueUploads([file("a.mp3", 2048)], "folder-1");
    await settle();
    emitSession(0);
    await settle();

    await resolveStart(ids[0] ?? "");
    await settle();

    expect(
      await db.uploadSessions.get([DEFAULT_USER_EMAIL, ids[0] ?? ""]),
    ).toBeUndefined();
  });

  it("marks the row paused on pause and uploading again on resume", async () => {
    setUploadStreams(1);
    enqueueUploads([file("a.mp3", 2048)], "folder-1");
    await settle();
    const id = emitSession(0);
    await settle();
    emitProgress(0, 1536);
    await settle();

    await pauseJob(id);
    await settle();
    // Pause flushes the byte counter immediately instead of waiting for the
    // next progress window: a crashed app must not lose 5 s of progress.
    expect(await db.uploadSessions.get([DEFAULT_USER_EMAIL, id])).toMatchObject(
      { status: "paused", uploadedBytes: 1536 },
    );

    await resumeJob(id);
    await settle();
    expect(await db.uploadSessions.get([DEFAULT_USER_EMAIL, id])).toMatchObject(
      { status: "uploading" },
    );
  });

  it("marks the row failed when the engine gives up", async () => {
    setUploadStreams(1);
    const ids = enqueueUploads([file("a.mp3", 2048)], "folder-1");
    await settle();
    emitSession(0);
    await settle();

    await rejectStart(ids[0] ?? "", {
      code: "network",
      message: "network: a network error occurred",
    });

    expect(
      await db.uploadSessions.get([DEFAULT_USER_EMAIL, ids[0] ?? ""]),
    ).toMatchObject({ status: "failed" });
  });

  it("sends the restored session URI back to Rust on start", async () => {
    setUploadStreams(1);
    enqueueUploads(
      [{ ...file("a.mp3", 2048), resumeSessionUri: SESSION_URI }],
      "folder-1",
    );
    await settle();

    expect(calls.start[0]?.resumeSessionUri).toBe(SESSION_URI);
    // Nothing to persist yet: the row already exists from the restore.
    expect(await db.uploadSessions.count()).toBe(0);
  });

  it("omits resumeSessionUri for a brand-new upload", async () => {
    setUploadStreams(1);
    enqueueUploads([file("a.mp3", 2048)], "folder-1");
    await settle();

    expect(calls.start[0]?.resumeSessionUri).toBeUndefined();
  });
});
