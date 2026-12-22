// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { DEFAULT_USER_EMAIL } from "./storageKeys";
import {
  discardAllUploads,
  enqueueUploads,
  getUploadJob,
  resetUploadsForTests,
  type UploadFileInput,
} from "./uploadQueue";
import {
  UPLOAD_SESSION_PERSIST_MS,
  noteUploadProgress,
  noteUploadSession,
  resetUploadSessionPersistForTests,
} from "./uploadSessionPersist";
import { setUploadStreams } from "./uploadSettings";

// P12d: the persistence layer writes the resumable session URI, which is a WRITE
// CREDENTIAL for one Drive file. Logout wipes that row, but the engine's last
// events can still arrive afterwards carrying the dead job object — so the write
// path must ask the queue "is this job still alive?" before touching Dexie.
// These tests pin both halves: a live job still persists exactly as before
// (put on the session stage, throttled patch on progress), and a job dropped by
// `discardAllUploads()` writes nothing at all.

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

const URI = "https://upload.example/session/SECRET-A";
const PARENT = "folder-1";

function file(name: string, totalSize = 2048): UploadFileInput {
  return {
    filePath: `C:\\music\\${name}`,
    fileName: name,
    mimeType: "audio/mpeg",
    totalSize,
  };
}

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

/** Queues one job and returns it as the engine would see it (its id is stable,
 *  the object itself is a snapshot — the guard keys on the id). */
async function enqueueOne(name: string, totalSize = 2048): Promise<string> {
  const [id] = enqueueUploads([file(name, totalSize)], PARENT);
  if (id === undefined) throw new Error("enqueueUploads returned no id");
  await flush();
  return id;
}

function rowKey(uploadId: string): [string, string] {
  return [DEFAULT_USER_EMAIL, uploadId];
}

beforeEach(async () => {
  localStorage.clear();
  setUploadStreams(1);
  resetUploadsForTests();
  resetUploadSessionPersistForTests();
  await db.uploadSessions.clear();
  invokeMock.mockReset();
  getValidTokenMock.mockReset();
  getValidTokenMock.mockResolvedValue("token-1");
  invokeMock.mockImplementation((command: string) => {
    if (command === "register_upload_path") return Promise.resolve();
    // The engine call never settles: these jobs stay "in flight" so no terminal
    // transition can race the assertions.
    if (command === "start_file_upload") return new Promise(() => undefined);
    return Promise.resolve(null);
  });
});

afterEach(() => {
  resetUploadsForTests();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("uploadSessionPersist — live job keeps the old behavior", () => {
  it("writes the session row for a job that is still in the queue", async () => {
    const id = await enqueueOne("a.mp3");
    const job = getUploadJob(id);
    if (!job) throw new Error("job disappeared");

    noteUploadSession(job, URI, 2048);
    await flush();

    expect(await db.uploadSessions.get(rowKey(id))).toMatchObject({
      uploadId: id,
      sessionUri: URI,
      uploadedBytes: 0,
      status: "uploading",
    });
    expect(await db.uploadSessions.count()).toBe(1);
  });

  it("writes the byte counter on a progress tick past the throttle window", async () => {
    const id = await enqueueOne("a.mp3");
    const job = getUploadJob(id);
    if (!job) throw new Error("job disappeared");
    noteUploadSession(job, URI, 2048);
    await flush();

    const nowSpy = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.now() + UPLOAD_SESSION_PERSIST_MS + 1);
    job.uploaded = 1024;
    noteUploadProgress(job);
    await flush();
    nowSpy.mockRestore();

    expect((await db.uploadSessions.get(rowKey(id)))?.uploadedBytes).toBe(1024);
  });
});

describe("uploadSessionPersist — a job dropped by logout writes nothing", () => {
  it("does not re-create the row for a discarded job (put)", async () => {
    // Background: the same upload had a row before logout, and the logout wipe
    // removed it. The engine's `session` event then arrives late.
    const id = await enqueueOne("a.mp3");
    const job = getUploadJob(id);
    if (!job) throw new Error("job disappeared");
    noteUploadSession(job, URI, 2048);
    await flush();
    expect(await db.uploadSessions.count()).toBe(1);

    await db.uploadSessions.clear();
    discardAllUploads();
    noteUploadSession(job, URI, 2048);
    await flush();

    expect(await db.uploadSessions.count()).toBe(0);
    expect(await db.uploadSessions.get(rowKey(id))).toBeUndefined();
  });

  it("does not patch progress for a discarded job (patch)", async () => {
    const id = await enqueueOne("a.mp3");
    const job = getUploadJob(id);
    if (!job) throw new Error("job disappeared");
    noteUploadSession(job, URI, 2048);
    await flush();

    // Logout: row gone, job gone.
    await db.uploadSessions.clear();
    discardAllUploads();

    const updateSpy = vi.spyOn(db.uploadSessions, "update");
    const nowSpy = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.now() + 2 * UPLOAD_SESSION_PERSIST_MS);
    job.uploaded = 2048;
    noteUploadProgress(job);
    await flush();
    nowSpy.mockRestore();

    // Past the throttle window, so the ONLY thing that stops this write is the
    // liveness guard — without it the patch would still hit Dexie.
    expect(updateSpy).not.toHaveBeenCalled();
    expect(await db.uploadSessions.count()).toBe(0);
  });

  it("still writes for the NEXT job enrolled after the discard", async () => {
    // The guard keys on the live queue, not on a sticky "logged out" flag: a
    // fresh job (the next account) persists normally.
    const oldId = await enqueueOne("a.mp3");
    const oldJob = getUploadJob(oldId);
    if (!oldJob) throw new Error("job disappeared");
    discardAllUploads();
    // Logout cleanup wipes the old account's rows; durable enqueue rows are
    // gone with it, and the guard must not block the next account's job.
    await db.uploadSessions.clear();

    const newId = await enqueueOne("b.mp3");
    const newJob = getUploadJob(newId);
    if (!newJob) throw new Error("job disappeared");
    noteUploadSession(newJob, URI, 2048);
    await flush();

    expect(await db.uploadSessions.get(rowKey(newId))).toMatchObject({
      sessionUri: URI,
    });
    expect(await db.uploadSessions.get(rowKey(oldId))).toBeUndefined();
  });
});
