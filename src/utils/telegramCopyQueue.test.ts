// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { db } from "../db/db";
import { useAuthStore } from "../store/authStore";
import {
  cancelJob,
  enqueueTelegramCopies,
  getUploadJob,
  getUploadJobs,
  pauseJob,
  resetUploadsForTests,
  resumeJob,
  type TelegramCopyInput,
} from "./uploadQueue";
import {
  getUploadConflictSnapshot,
  resolveUploadConflict,
} from "./uploadConflictCoordinator";
import { setUploadConflictMode, setUploadStreams } from "./uploadSettings";

const mocks = vi.hoisted(() => {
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
    tokenMock: vi.fn(),
    inspectCalls: [] as Array<Record<string, unknown>>,
    startCalls: [] as Array<{
      request: Record<string, unknown>;
      channel: MockChannel;
      resolve: (value: unknown) => void;
      reject: (error: unknown) => void;
    }>,
    controls: [] as Array<{ command: string; args: Record<string, unknown> }>,
    inspectResults: new Map<string, unknown>(),
  };
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: mocks.invokeMock,
  Channel: mocks.MockChannel,
}));

vi.mock("./tokenRefresh", () => ({
  getValidToken: mocks.tokenMock,
}));

vi.mock("./errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));

function noConflictInfo(fileName = "song.flac") {
  return {
    fileName,
    mimeType: "audio/flac",
    size: 1000,
    md5: null,
    conflict: null,
    keepBothName: fileName.replace(/(\.[^.]+)$/, " (1)$1"),
  };
}

function conflictInfo(over: Partial<Record<string, unknown>> = {}) {
  const fileName = "song.flac";
  return {
    fileName,
    mimeType: "audio/flac",
    size: 1000,
    md5: "local-md5",
    conflict: {
      fileId: "existing-1",
      name: fileName,
      mimeType: "audio/flac",
      size: 1000,
      md5Checksum: "local-md5",
      modifiedTime: "2024-01-01T00:00:00.000Z",
      identical: true,
    },
    keepBothName: "song (1).flac",
    ...over,
  };
}

function copyInput(over: Partial<TelegramCopyInput> = {}): TelegramCopyInput {
  return {
    peerId: "-1001",
    messageId: 7,
    fileName: "song.flac",
    mimeType: "audio/flac",
    totalSize: 1000,
    ...over,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 12; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

function startCall(id: string) {
  return mocks.startCalls.find((call) => call.request.copyId === id);
}

async function resolveStart(id: string, value: unknown): Promise<void> {
  const call = startCall(id);
  if (!call) throw new Error(`no pending start for ${id}`);
  call.resolve(value);
  await settle();
}

async function rejectStart(id: string, error: unknown): Promise<void> {
  const call = startCall(id);
  if (!call) throw new Error(`no pending start for ${id}`);
  call.reject(error);
  await settle();
}

beforeEach(async () => {
  localStorage.clear();
  mocks.inspectCalls.length = 0;
  mocks.startCalls.length = 0;
  mocks.controls.length = 0;
  mocks.inspectResults.clear();
  mocks.MockChannel.instances.length = 0;
  mocks.invokeMock.mockReset();
  mocks.tokenMock.mockReset();
  mocks.tokenMock.mockResolvedValue("google-token");
  resetUploadsForTests();
  await db.uploadSessions.clear();
  useAuthStore.setState({
    googleConnected: true,
    googleProfile: { name: "G", email: "g@example.com", picture: "" },
    activeAccountId: "telegram:42",
  });
  setUploadConflictMode("ask");
  setUploadStreams(4);

  mocks.invokeMock.mockImplementation((command: string, args: unknown) => {
    const a = (args ?? {}) as Record<string, unknown>;
    if (command === "telegram_copy_inspect") {
      const request = a.request as Record<string, unknown>;
      mocks.inspectCalls.push(request);
      const key = `${String(request.peerId)}:${String(request.messageId)}`;
      const configured = mocks.inspectResults.get(key);
      return Promise.resolve(configured ?? noConflictInfo());
    }
    if (command === "telegram_copy_start") {
      const request = a.request as Record<string, unknown>;
      const channel = a.onProgress as InstanceType<typeof mocks.MockChannel>;
      return new Promise((resolve, reject) => {
        mocks.startCalls.push({ request, channel, resolve, reject });
      });
    }
    if (
      command === "telegram_copy_pause" ||
      command === "telegram_copy_resume" ||
      command === "telegram_copy_cancel"
    ) {
      mocks.controls.push({
        command,
        args: a,
      });
      return Promise.resolve(true);
    }
    return Promise.resolve(null);
  });
});

afterEach(async () => {
  resetUploadsForTests();
  await db.uploadSessions.clear();
  useAuthStore.setState({
    googleConnected: false,
    googleProfile: null,
    activeAccountId: null,
  });
});

describe("telegram copy queue â€” execution", () => {
  it("inspects then starts with the active Google email accountId and streams progress to the job", async () => {
    const [id] = enqueueTelegramCopies([copyInput()], "dest-folder");
    expect(id).toBeTruthy();
    await settle();

    expect(mocks.inspectCalls).toEqual([
      {
        peerId: "-1001",
        messageId: 7,
        parentId: "dest-folder",
        token: "google-token",
      },
    ]);
    const call = startCall(id ?? "");
    expect(call).toBeTruthy();
    expect(call?.request).toMatchObject({
      copyId: id,
      accountId: "g@example.com",
      peerId: "-1001",
      messageId: 7,
      parentId: "dest-folder",
      token: "google-token",
      conflictAction: "ask",
    });
    expect(getUploadJob(id ?? "")?.status).toBe("uploading");

    call?.channel.onmessage({
      stage: "session",
      uploadId: id,
      sessionUri: "session-uri-1",
      total: 1000,
      fileId: "client-id",
    });
    call?.channel.onmessage({
      stage: "uploading",
      uploadId: id,
      uploaded: 400,
      total: 1000,
      percent: 40,
      speedBytesPerSec: 200,
      paused: false,
    });
    expect(getUploadJob(id ?? "")).toMatchObject({
      status: "uploading",
      uploaded: 400,
      total: 1000,
      fileId: "client-id",
      speedBytesPerSec: 200,
    });

    await resolveStart(id ?? "", {
      status: "uploaded",
      fileId: "drive-file-1",
      name: "song.flac",
      size: 1000,
      md5: "abc",
    });
    expect(getUploadJob(id ?? "")).toMatchObject({
      status: "succeeded",
      fileId: "drive-file-1",
      uploaded: 1000,
    });
  });

  it("marks the job skipped when the start outcome is skipped", async () => {
    const [id] = enqueueTelegramCopies([copyInput()], "dest-folder");
    await settle();
    await resolveStart(id ?? "", {
      status: "skipped",
      reason: "duplicate-name",
    });
    expect(getUploadJob(id ?? "")?.status).toBe("skipped");
  });

  it("fails the job with verification_failed and invalid_response errors", async () => {
    const [a, b] = enqueueTelegramCopies(
      [
        copyInput({ messageId: 7, fileName: "a.flac" }),
        copyInput({ messageId: 8, fileName: "b.flac" }),
      ],
      "dest-folder",
    );
    await settle();
    await rejectStart(a ?? "", {
      code: "verification_failed",
      message: "verification_failed: md5 mismatch",
      retryAfterSecs: null,
    });
    await rejectStart(b ?? "", {
      code: "invalid_response",
      message: "invalid_response: bad body",
      retryAfterSecs: null,
    });

    expect(getUploadJob(a ?? "")).toMatchObject({
      status: "failed",
      error: { code: "verification_failed" },
    });
    expect(getUploadJob(b ?? "")).toMatchObject({
      status: "failed",
      error: { code: "invalid_response" },
    });
  });

  it("fails jobs with auth without inspecting when no Google token is available", async () => {
    mocks.tokenMock.mockResolvedValue(null);
    const [id] = enqueueTelegramCopies([copyInput()], "dest-folder");
    await settle();

    expect(mocks.inspectCalls).toHaveLength(0);
    expect(mocks.startCalls).toHaveLength(0);
    expect(getUploadJob(id ?? "")).toMatchObject({
      status: "failed",
      error: { code: "auth" },
    });
  });
});

describe("telegram copy queue â€” conflict modes", () => {
  it("skip mode marks a conflicting copy skipped without starting", async () => {
    setUploadConflictMode("skip");
    mocks.inspectResults.set("-1001:7", conflictInfo());
    const [id] = enqueueTelegramCopies([copyInput()], "dest-folder");
    await settle();

    expect(getUploadJob(id ?? "")?.status).toBe("skipped");
    expect(mocks.startCalls).toHaveLength(0);
  });

  it("replace mode passes replace + replaceFileId to start", async () => {
    setUploadConflictMode("replace");
    mocks.inspectResults.set("-1001:7", conflictInfo());
    const [id] = enqueueTelegramCopies([copyInput()], "dest-folder");
    await settle();

    expect(startCall(id ?? "")?.request).toMatchObject({
      conflictAction: "replace",
      replaceFileId: "existing-1",
    });
  });

  it("keepBoth mode passes keepBoth + backend keepBothName", async () => {
    setUploadConflictMode("keepBoth");
    mocks.inspectResults.set("-1001:7", conflictInfo());
    const [id] = enqueueTelegramCopies([copyInput()], "dest-folder");
    await settle();

    expect(startCall(id ?? "")?.request).toMatchObject({
      conflictAction: "keepBoth",
      effectiveFileName: "song (1).flac",
    });
  });

  it("ask mode submits the existing conflict coordinator prompt and applies the choice", async () => {
    mocks.inspectResults.set("-1001:7", conflictInfo());
    const [id] = enqueueTelegramCopies([copyInput()], "dest-folder");
    await settle();

    const snapshot = getUploadConflictSnapshot();
    expect(snapshot.activeBatch?.items).toEqual([
      expect.objectContaining({
        uploadId: id,
        fileName: "song.flac",
        existingName: "song.flac",
        existingId: "existing-1",
        existingSize: 1000,
        identical: true,
      }),
    ]);
    expect(mocks.startCalls).toHaveLength(0);

    resolveUploadConflict(id ?? "", "keepBoth");
    await settle();

    expect(startCall(id ?? "")?.request).toMatchObject({
      conflictAction: "keepBoth",
      effectiveFileName: "song (1).flac",
    });
  });

  it("ask mode replace applies the existing Drive file id", async () => {
    mocks.inspectResults.set("-1001:7", conflictInfo());
    const [id] = enqueueTelegramCopies([copyInput()], "dest-folder");
    await settle();
    expect(getUploadConflictSnapshot().activeBatch).not.toBeNull();

    resolveUploadConflict(id ?? "", "replace");
    await settle();
    expect(startCall(id ?? "")?.request).toMatchObject({
      conflictAction: "replace",
      replaceFileId: "existing-1",
    });
  });

  it("serializes same-name copies in one batch so the later one is inspected after the earlier settles", async () => {
    const [a, b] = enqueueTelegramCopies(
      [copyInput({ messageId: 7 }), copyInput({ messageId: 8 })],
      "dest-folder",
    );
    await settle();
    expect(mocks.inspectCalls).toHaveLength(1);
    expect(startCall(a ?? "")).toBeTruthy();
    expect(startCall(b ?? "")).toBeUndefined();

    await resolveStart(a ?? "", {
      status: "uploaded",
      fileId: "drive-a",
      name: "song.flac",
      size: 1000,
      md5: "abc",
    });
    expect(mocks.inspectCalls).toHaveLength(2);
    expect(startCall(b ?? "")).toBeTruthy();
  });

  it("bounds concurrent copy starts by the upload stream setting", async () => {
    setUploadStreams(1);
    const [a, b] = enqueueTelegramCopies(
      [
        copyInput({ messageId: 7, fileName: "a.flac" }),
        copyInput({ messageId: 8, fileName: "b.flac" }),
      ],
      "dest-folder",
    );
    await settle();
    expect(mocks.startCalls).toHaveLength(1);
    expect(startCall(a ?? "")).toBeTruthy();
    expect(startCall(b ?? "")).toBeUndefined();

    await resolveStart(a ?? "", {
      status: "uploaded",
      fileId: "drive-a",
      name: "a.flac",
      size: 1000,
      md5: "abc",
    });
    expect(mocks.startCalls).toHaveLength(2);
    expect(startCall(b ?? "")).toBeTruthy();
  });
});

describe("telegram copy queue â€” pause / resume / cancel", () => {
  it("routes pause/resume/cancel to telegram_copy_* with copyId and updates status", async () => {
    const [id] = enqueueTelegramCopies([copyInput()], "dest-folder");
    await settle();
    expect(getUploadJob(id ?? "")?.status).toBe("uploading");

    await expect(pauseJob(id ?? "")).resolves.toBe(true);
    expect(mocks.controls[mocks.controls.length - 1]).toEqual({
      command: "telegram_copy_pause",
      args: { copyId: id },
    });
    expect(getUploadJob(id ?? "")?.status).toBe("paused");

    await expect(resumeJob(id ?? "")).resolves.toBe(true);
    expect(mocks.controls[mocks.controls.length - 1]).toEqual({
      command: "telegram_copy_resume",
      args: { copyId: id },
    });
    expect(getUploadJob(id ?? "")?.status).toBe("uploading");

    await expect(cancelJob(id ?? "")).resolves.toBe(true);
    expect(mocks.controls[mocks.controls.length - 1]).toEqual({
      command: "telegram_copy_cancel",
      args: { copyId: id },
    });
    expect(getUploadJob(id ?? "")?.status).toBe("cancelled");

    await resolveStart(id ?? "", { status: "skipped", reason: "cancelled" });
    expect(getUploadJob(id ?? "")?.status).toBe("cancelled");
  });

  it("cancelling a queued copy before preflight resolves never starts it", async () => {
    mocks.inspectResults.set("-1001:7", conflictInfo());
    const [id] = enqueueTelegramCopies([copyInput()], "dest-folder");
    await settle();
    expect(getUploadJob(id ?? "")?.status).toBe("queued");
    expect(getUploadConflictSnapshot().activeBatch).not.toBeNull();

    await expect(cancelJob(id ?? "")).resolves.toBe(true);
    expect(getUploadJob(id ?? "")?.status).toBe("cancelled");
    expect(getUploadJobs().map((j) => j.status)).toEqual(["cancelled"]);
    expect(mocks.startCalls).toHaveLength(0);
  });
});
