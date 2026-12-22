// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { DEFAULT_USER_EMAIL } from "./storageKeys";
import {
  UPLOAD_SESSION_PERSIST_MS,
  resetUploadSessionPersistForTests,
} from "./uploadSessionPersist";
import {
  enqueueUploads,
  getUploadJobs,
  pauseJob,
  resetUploadsForTests,
  resumeJob,
  subscribeUploads,
} from "./uploadQueue";
import { setUploadStreams } from "./uploadSettings";
import { UPLOAD_EVENT_COALESCE_MS } from "./uploadEvents";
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
vi.mock("./tokenRefresh", () => ({ getValidToken: getValidTokenMock }));
vi.mock("./errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));
vi.mock("./uploadDriveLookup", () => ({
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
    // Durable queue: the restored entry keeps its persisted row/session.
    expect(await db.uploadSessions.count()).toBe(1);
    expect(await db.uploadSessions.toArray()).toEqual([
      expect.objectContaining({ sessionUri: SESSION_URI, status: "uploading" }),
    ]);
  });

  it("omits resumeSessionUri for a brand-new upload", async () => {
    setUploadStreams(1);
    enqueueUploads([file("a.mp3", 2048)], "folder-1");
    await settle();

    expect(calls.start[0]?.resumeSessionUri).toBeUndefined();
  });
});
