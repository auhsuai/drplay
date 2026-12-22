// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../../db/db";
import { resetUploadSessionPersistForTests } from "../uploadSessionPersist";
import {
  MAX_UPLOAD_FILE_BYTES,
  enqueueUploads,
  getUploadJob,
  getUploadJobs,
  resetUploadsForTests,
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
