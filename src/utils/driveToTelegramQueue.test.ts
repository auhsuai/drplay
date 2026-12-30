// @vitest-environment jsdom
import "fake-indexeddb/auto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { db } from "../db/db";
import { useAuthStore } from "../store/authStore";
import {
  cancelJob,
  enqueueDriveToTelegramCopies,
  getUploadJob,
  getUploadJobs,
  pauseJob,
  resetUploadsForTests,
  resumeJob,
  retryJob,
  type DriveToTelegramInput,
} from "./uploadQueue";
import { restorePendingUploads } from "./uploadRestore";
import { setUploadStreams } from "./uploadSettings";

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
    startCalls: [] as Array<{
      request: Record<string, unknown>;
      channel: MockChannel;
      resolve: (value: unknown) => void;
      reject: (error: unknown) => void;
    }>,
    controls: [] as Array<{ command: string; args: Record<string, unknown> }>,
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

function input(over: Partial<DriveToTelegramInput> = {}): DriveToTelegramInput {
  return {
    driveFileId: "drive-file-1",
    resourceKey: "rk-1",
    fileName: "song.flac",
    mimeType: "audio/flac",
    totalSize: 1000,
    target: { peerId: "self", targetName: "Saved Messages" },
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

function latestStartCall(id: string) {
  return [...mocks.startCalls]
    .reverse()
    .find((call) => call.request.copyId === id);
}

async function resolveStart(id: string, value: unknown): Promise<void> {
  const call = latestStartCall(id);
  if (!call) throw new Error(`no pending start for ${id}`);
  call.resolve(value);
  await settle();
}

async function rejectStart(id: string, error: unknown): Promise<void> {
  const call = latestStartCall(id);
  if (!call) throw new Error(`no pending start for ${id}`);
  call.reject(error);
  await settle();
}

function completedOutcome(id: string, over: Record<string, unknown> = {}) {
  return {
    status: "completed",
    copyId: id,
    messageId: 55,
    fileName: "song.flac",
    size: 1000,
    peerId: "self",
    topicId: null,
    ...over,
  };
}

beforeEach(async () => {
  localStorage.clear();
  mocks.startCalls.length = 0;
  mocks.controls.length = 0;
  mocks.MockChannel.instances.length = 0;
  mocks.invokeMock.mockReset();
  mocks.tokenMock.mockReset();
  mocks.tokenMock.mockResolvedValue("google-token");
  resetUploadsForTests();
  await db.uploadSessions.clear();
  useAuthStore.setState({
    googleConnected: true,
    googleProfile: { name: "G", email: "g@example.com", picture: "" },
    activeAccountId: "g@example.com",
  });
  setUploadStreams(4);

  mocks.invokeMock.mockImplementation((command: string, args: unknown) => {
    const a = (args ?? {}) as Record<string, unknown>;
    if (command === "drive_telegram_copy_start") {
      const request = a.request as Record<string, unknown>;
      const channel = a.onProgress as InstanceType<typeof mocks.MockChannel>;
      return new Promise((resolve, reject) => {
        mocks.startCalls.push({ request, channel, resolve, reject });
      });
    }
    if (
      command === "drive_telegram_copy_pause" ||
      command === "drive_telegram_copy_resume" ||
      command === "drive_telegram_copy_cancel"
    ) {
      mocks.controls.push({ command, args: a });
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

describe("drive -> telegram copy queue — execution", () => {
  it("persists the row, starts with the backend payload and streams progress to success", async () => {
    const [id] = enqueueDriveToTelegramCopies([input()], "folder-1");
    expect(id).toBeTruthy();
    await settle();

    const rows = await db.uploadSessions.toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      uploadId: id,
      kind: "driveToTelegram",
      driveFileId: "drive-file-1",
      driveResourceKey: "rk-1",
      telegramPeerId: "self",
      telegramTargetName: "Saved Messages",
      telegramAccountId: "g@example.com",
      fileName: "song.flac",
      status: "uploading",
    });

    const call = startCall(id ?? "");
    expect(call?.request).toEqual({
      copyId: id,
      accountId: "g@example.com",
      fileId: "drive-file-1",
      resourceKey: "rk-1",
      peerId: "self",
      topicId: null,
      token: "google-token",
    });

    call?.channel.onmessage({
      stage: "uploading",
      copyId: id,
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
      speedBytesPerSec: 200,
    });
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10_000);
    call?.channel.onmessage({
      stage: "uploading",
      copyId: id,
      uploaded: 500,
      total: 1000,
      percent: 50,
      speedBytesPerSec: 200,
      paused: false,
    });
    await settle();
    nowSpy.mockRestore();
    expect((await db.uploadSessions.toArray())[0]).toMatchObject({
      uploadedBytes: 500,
      totalSize: 1000,
    });

    call?.channel.onmessage({
      stage: "sending",
      copyId: id,
      total: 1000,
    });
    expect(getUploadJob(id ?? "")).toMatchObject({
      status: "uploading",
      uploaded: 1000,
      total: 1000,
    });

    await resolveStart(id ?? "", completedOutcome(id ?? ""));
    expect(getUploadJob(id ?? "")).toMatchObject({
      status: "succeeded",
      uploaded: 1000,
    });
    await settle();
    expect(await db.uploadSessions.count()).toBe(0);
  });

  it("passes a group topic target through to the start request", async () => {
    const [id] = enqueueDriveToTelegramCopies(
      [
        input({
          target: {
            peerId: "-1001",
            topicId: 77,
            targetName: "Music · Chill",
          },
        }),
      ],
      "folder-1",
    );
    await settle();

    expect(startCall(id ?? "")?.request).toMatchObject({
      peerId: "-1001",
      topicId: 77,
    });
    expect(getUploadJob(id ?? "")?.driveToTelegram).toMatchObject({
      targetName: "Music · Chill",
      topicId: 77,
    });
  });

  it("accepts files over 2 GiB and lets the backend split them", async () => {
    const size = 3 * 1024 * 1024 * 1024;
    const [id] = enqueueDriveToTelegramCopies(
      [input({ totalSize: size })],
      "folder-1",
    );
    await settle();

    expect(mocks.startCalls).toHaveLength(1);
    expect(getUploadJob(id ?? "")).toMatchObject({
      status: "uploading",
      totalSize: size,
    });
    expect(startCall(id ?? "")?.request).toMatchObject({
      copyId: id,
      fileId: "drive-file-1",
    });
  });

  it("stores split part progress on the job and its snapshot", async () => {
    const [id] = enqueueDriveToTelegramCopies([input()], "folder-1");
    await settle();
    const call = startCall(id ?? "");

    call?.channel.onmessage({
      stage: "uploading",
      copyId: id,
      uploaded: 600,
      total: 1000,
      percent: 60,
      speedBytesPerSec: 100,
      paused: false,
      partIndex: 2,
      partCount: 5,
    });

    expect(getUploadJob(id ?? "")).toMatchObject({
      uploaded: 600,
      total: 1000,
      partIndex: 2,
      partCount: 5,
    });
    await resolveStart(
      id ?? "",
      completedOutcome(id ?? "", {
        size: 1000,
        manifestMessageId: 55,
        partMessageIds: [51, 52, 53, 54, 55],
      }),
    );
    expect(getUploadJob(id ?? "")?.status).toBe("succeeded");
  });

  it("skips duplicate file + target rows in the same batch and existing queue", async () => {
    const [first] = enqueueDriveToTelegramCopies([input()], "folder-1");
    await settle();
    enqueueDriveToTelegramCopies(
      [input({ driveFileId: "drive-file-2", fileName: "b.flac" })],
      "folder-1",
    );
    const ids = enqueueDriveToTelegramCopies(
      [
        input(),
        input({ driveFileId: "drive-file-2", fileName: "b.flac" }),
        input({ driveFileId: "drive-file-3", fileName: "c.flac" }),
        input({ driveFileId: "drive-file-3", fileName: "c.flac" }),
      ],
      "folder-1",
    );
    await settle();

    expect(ids).toHaveLength(1);
    expect(first).toBeTruthy();
    expect(getUploadJobs()).toHaveLength(3);
  });

  it("fails with auth without starting when no Google token is available", async () => {
    mocks.tokenMock.mockResolvedValue(null);
    const [id] = enqueueDriveToTelegramCopies([input()], "folder-1");
    await settle();

    expect(mocks.startCalls).toHaveLength(0);
    expect(getUploadJob(id ?? "")).toMatchObject({
      status: "failed",
      error: { code: "auth" },
    });
  });

  it("maps backend failures onto the localized error codes", async () => {
    const [a, b] = enqueueDriveToTelegramCopies(
      [
        input({ driveFileId: "drive-a", fileName: "a.flac" }),
        input({ driveFileId: "drive-b", fileName: "b.flac" }),
      ],
      "folder-1",
    );
    await settle();
    await rejectStart(a ?? "", {
      code: "source_not_downloadable",
      message: "source_not_downloadable: canDownload false",
      retryAfterSecs: null,
    });
    await rejectStart(b ?? "", {
      code: "flood_wait",
      message: "flood_wait: wait 30",
      retryAfterSecs: 30,
    });

    expect(getUploadJob(a ?? "")).toMatchObject({
      status: "failed",
      error: { code: "not_downloadable" },
    });
    expect(getUploadJob(b ?? "")).toMatchObject({
      status: "failed",
      error: { code: "flood_wait", retryAfterSecs: 30 },
    });
  });

  it("maps source_changed to its own error code", async () => {
    const [id] = enqueueDriveToTelegramCopies([input()], "folder-1");
    await settle();
    await rejectStart(id ?? "", {
      code: "source_changed",
      message: "source_changed: the source file changed during the copy",
      retryAfterSecs: null,
    });

    const failed = getUploadJob(id ?? "");
    expect(failed).toMatchObject({
      status: "failed",
      error: { code: "source_changed" },
    });
    if (!failed) throw new Error("job missing after failure");
    await retryJob(failed);
    await settle();
    expect(
      mocks.startCalls.filter((call) => call.request.copyId === id),
    ).toHaveLength(2);
  });
});

describe("drive -> telegram copy queue — controls and retry", () => {
  it("routes pause/resume/cancel to drive_telegram_copy_* with copyId", async () => {
    const [id] = enqueueDriveToTelegramCopies([input()], "folder-1");
    await settle();
    expect(getUploadJob(id ?? "")?.status).toBe("uploading");

    await expect(pauseJob(id ?? "")).resolves.toBe(true);
    expect(mocks.controls[mocks.controls.length - 1]).toEqual({
      command: "drive_telegram_copy_pause",
      args: { copyId: id },
    });
    expect(getUploadJob(id ?? "")?.status).toBe("paused");

    await expect(resumeJob(id ?? "")).resolves.toBe(true);
    expect(mocks.controls[mocks.controls.length - 1]).toEqual({
      command: "drive_telegram_copy_resume",
      args: { copyId: id },
    });
    expect(getUploadJob(id ?? "")?.status).toBe("uploading");

    await expect(cancelJob(id ?? "")).resolves.toBe(true);
    expect(mocks.controls[mocks.controls.length - 1]).toEqual({
      command: "drive_telegram_copy_cancel",
      args: { copyId: id },
    });
    expect(getUploadJob(id ?? "")?.status).toBe("cancelled");
  });

  it("retries under the same copy id and target so Rust can answer idempotently", async () => {
    const [id] = enqueueDriveToTelegramCopies(
      [
        input({
          target: {
            peerId: "-1001",
            topicId: 77,
            targetName: "Music · Chill",
          },
        }),
      ],
      "folder-1",
    );
    await settle();
    await rejectStart(id ?? "", {
      code: "telegram_network",
      message: "telegram_network: dropped",
      retryAfterSecs: null,
    });
    const failed = getUploadJob(id ?? "");
    if (!failed) throw new Error("job missing after failure");
    expect(failed.status).toBe("failed");

    await retryJob(failed);
    await settle();
    const calls = mocks.startCalls.filter((call) => call.request.copyId === id);
    expect(calls).toHaveLength(2);
    expect(calls[1]?.request).toEqual(calls[0]?.request);

    await resolveStart(id ?? "", completedOutcome(id ?? ""));
    expect(getUploadJob(id ?? "")?.status).toBe("succeeded");
  });
});

describe("drive -> telegram copy queue — restore after restart", () => {
  it("restores a persisted row without probing the filesystem and resumes with the same id", async () => {
    mocks.tokenMock.mockResolvedValue("google-token");
    await db.uploadSessions.put({
      uploadId: "drive-copy-1",
      userEmail: "g@example.com",
      filePath: "",
      parentId: "folder-1",
      fileName: "song.flac",
      mimeType: "audio/flac",
      totalSize: 1000,
      chunkSize: 0,
      kind: "driveToTelegram",
      driveFileId: "drive-file-1",
      driveResourceKey: "rk-1",
      telegramPeerId: "-1001",
      telegramTopicId: 77,
      telegramTargetName: "Music · Chill",
      telegramAccountId: "g@example.com",
      uploadedBytes: 250,
      status: "paused",
      updatedAt: Date.now(),
    });

    await expect(restorePendingUploads()).resolves.toBe(1);
    await settle();

    expect(getUploadJob("drive-copy-1")).toMatchObject({
      id: "drive-copy-1",
      kind: "driveToTelegram",
      status: "paused",
      uploaded: 250,
      driveToTelegram: {
        driveFileId: "drive-file-1",
        resourceKey: "rk-1",
        peerId: "-1001",
        topicId: 77,
        targetName: "Music · Chill",
        accountId: "g@example.com",
      },
    });
    const commands = mocks.invokeMock.mock.calls.map(
      (call: unknown[]) => call[0],
    );
    expect(commands).not.toContain("plugin:fs|stat");
    expect(commands).not.toContain("register_upload_path");
    expect(mocks.startCalls).toHaveLength(0);

    await expect(resumeJob("drive-copy-1")).resolves.toBe(true);
    await settle();
    expect(startCall("drive-copy-1")?.request).toMatchObject({
      copyId: "drive-copy-1",
      accountId: "g@example.com",
      fileId: "drive-file-1",
      resourceKey: "rk-1",
      peerId: "-1001",
      topicId: 77,
    });
  });

  it("restores a failed row with its copy error code intact", async () => {
    await db.uploadSessions.put({
      uploadId: "drive-copy-2",
      userEmail: "g@example.com",
      filePath: "",
      parentId: "",
      fileName: "song.flac",
      mimeType: "audio/flac",
      totalSize: 1000,
      chunkSize: 0,
      kind: "driveToTelegram",
      driveFileId: "drive-file-2",
      telegramPeerId: "self",
      telegramTargetName: "Saved Messages",
      telegramAccountId: "g@example.com",
      uploadedBytes: 0,
      status: "failed",
      errorCode: "not_downloadable",
      errorMessage: "source_not_downloadable: cannot download",
      updatedAt: Date.now(),
    });

    await expect(restorePendingUploads()).resolves.toBe(1);
    await settle();
    expect(getUploadJob("drive-copy-2")).toMatchObject({
      status: "failed",
      error: { code: "not_downloadable" },
    });
    expect(mocks.startCalls).toHaveLength(0);
  });
});
