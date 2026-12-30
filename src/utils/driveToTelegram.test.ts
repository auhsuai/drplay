import { beforeEach, describe, expect, it, vi } from "vitest";

import {
  DRIVE_TO_TELEGRAM_COMMANDS,
  cancelDriveToTelegramCopy,
  clearDriveToTelegramCopySessions,
  driveToTelegramErrorToJobError,
  driveToTelegramFileInputForItem,
  isDriveToTelegramFolderItem,
  normalizeDriveTelegramProgress,
  pauseDriveToTelegramCopy,
  resumeDriveToTelegramCopy,
  startDriveToTelegramCopy,
} from "./driveToTelegram";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

beforeEach(() => {
  invokeMock.mockReset();
});

describe("driveToTelegram API wrappers", () => {
  it("startDriveToTelegramCopy sends the camelCase request and normalizes the outcome", async () => {
    invokeMock.mockResolvedValueOnce({
      status: "completed",
      copyId: "copy-1",
      messageId: 42,
      fileName: "song.flac",
      size: 1000,
      peerId: "self",
      topicId: null,
    });
    const channel = { onmessage: vi.fn() };

    const outcome = await startDriveToTelegramCopy(
      {
        copyId: "copy-1",
        accountId: "g@example.com",
        fileId: "drive-1",
        resourceKey: "rk-1",
        peerId: "self",
        token: "tok",
      },
      channel as never,
    );

    expect(invokeMock).toHaveBeenCalledWith(DRIVE_TO_TELEGRAM_COMMANDS.start, {
      request: {
        copyId: "copy-1",
        accountId: "g@example.com",
        fileId: "drive-1",
        resourceKey: "rk-1",
        peerId: "self",
        topicId: null,
        token: "tok",
      },
      onProgress: channel,
    });
    expect(outcome).toEqual({
      status: "completed",
      copyId: "copy-1",
      messageId: 42,
      fileName: "song.flac",
      size: 1000,
      peerId: "self",
      topicId: null,
    });
  });

  it("normalizes split outcome ids while keeping the manifest message id", async () => {
    invokeMock.mockResolvedValueOnce({
      status: "completed",
      copyId: "copy-split",
      messageId: 104,
      fileName: "movie.mkv",
      size: 3_000_000_000,
      peerId: "self",
      topicId: null,
      manifestMessageId: 104,
      partMessageIds: [101, 102, 103],
    });
    const outcome = await startDriveToTelegramCopy(
      {
        copyId: "copy-split",
        accountId: "g@example.com",
        fileId: "drive-split",
        peerId: "self",
        token: "tok",
      },
      { onmessage: vi.fn() } as never,
    );
    expect(outcome).toMatchObject({
      messageId: 104,
      manifestMessageId: 104,
      partMessageIds: [101, 102, 103],
    });
  });

  it("rejects with a structured error when the outcome is malformed", async () => {
    invokeMock.mockResolvedValueOnce({ status: "something-else" });
    await expect(
      startDriveToTelegramCopy(
        {
          copyId: "copy-1",
          accountId: "g@example.com",
          fileId: "drive-1",
          peerId: "self",
          token: "tok",
        },
        { onmessage: vi.fn() } as never,
      ),
    ).rejects.toMatchObject({
      name: "DriveTelegramCopyCommandError",
      code: "invalid_response",
    });
  });

  it("pause/resume/cancel/clear invoke the Drive -> Telegram commands", async () => {
    invokeMock.mockResolvedValue(true);

    await expect(pauseDriveToTelegramCopy("copy-1")).resolves.toBe(true);
    expect(invokeMock).toHaveBeenLastCalledWith(
      DRIVE_TO_TELEGRAM_COMMANDS.pause,
      { copyId: "copy-1" },
    );
    await expect(resumeDriveToTelegramCopy("copy-1")).resolves.toBe(true);
    expect(invokeMock).toHaveBeenLastCalledWith(
      DRIVE_TO_TELEGRAM_COMMANDS.resume,
      { copyId: "copy-1" },
    );
    await expect(cancelDriveToTelegramCopy("copy-1")).resolves.toBe(true);
    expect(invokeMock).toHaveBeenLastCalledWith(
      DRIVE_TO_TELEGRAM_COMMANDS.cancel,
      { copyId: "copy-1" },
    );

    invokeMock.mockResolvedValueOnce(undefined);
    await clearDriveToTelegramCopySessions("g@example.com");
    expect(invokeMock).toHaveBeenLastCalledWith(
      DRIVE_TO_TELEGRAM_COMMANDS.clearSessions,
      { accountId: "g@example.com" },
    );

    invokeMock.mockResolvedValueOnce(undefined);
    await clearDriveToTelegramCopySessions();
    expect(invokeMock).toHaveBeenLastCalledWith(
      DRIVE_TO_TELEGRAM_COMMANDS.clearSessions,
      { accountId: null },
    );
  });
});

describe("driveToTelegramErrorToJobError", () => {
  it.each([
    ["source_not_downloadable", "not_downloadable"],
    ["source_too_large", "copy_too_large"],
    ["source_changed", "source_changed"],
    ["empty_file", "empty_file"],
    ["drive_not_found", "drive_not_found"],
    ["drive_auth", "auth"],
    ["drive_rate_limited", "rate_limited"],
    ["drive_server", "server"],
    ["drive_network", "network"],
    ["drive_invalid_response", "invalid_response"],
    ["telegram_forbidden", "telegram_forbidden"],
    ["telegram_topic_invalid", "telegram_topic_invalid"],
    ["flood_wait", "flood_wait"],
    ["premium_flood_wait", "flood_wait"],
    ["telegram_network", "network"],
    ["telegram_auth", "telegram_auth"],
    ["telegram_rpc_error", "telegram_rejected"],
    ["telegram_target_unavailable", "telegram_target_unavailable"],
    ["message_id_unavailable", "copy_invalid_response"],
    ["cancelled", "cancelled"],
    ["not_configured", "telegram_auth"],
    ["server_error", "telegram_rejected"],
    ["something_new", "copy_failed"],
  ])("maps backend code %s to %s", (backendCode, expectedCode) => {
    const error = driveToTelegramErrorToJobError({
      code: backendCode,
      message: `${backendCode}: detail`,
      retryAfterSecs: backendCode === "flood_wait" ? 17 : null,
    });
    expect(error.code).toBe(expectedCode);
    expect(error.message).toBe(`${backendCode}: detail`);
    if (backendCode === "flood_wait") {
      expect(error.retryAfterSecs).toBe(17);
    }
  });

  it("normalizes string/Error rejections into copy_failed", () => {
    expect(driveToTelegramErrorToJobError(new Error("boom")).code).toBe(
      "copy_failed",
    );
    expect(driveToTelegramErrorToJobError("raw").code).toBe("copy_failed");
  });
});

describe("normalizeDriveTelegramProgress", () => {
  it("accepts the three backend stages and rejects malformed payloads", () => {
    expect(
      normalizeDriveTelegramProgress({
        stage: "uploading",
        copyId: "c1",
        uploaded: 10,
        total: 100,
        percent: 10,
        speedBytesPerSec: 5,
        paused: false,
      }),
    ).toEqual({
      stage: "uploading",
      copyId: "c1",
      uploaded: 10,
      total: 100,
      percent: 10,
      speedBytesPerSec: 5,
      paused: false,
    });
    expect(
      normalizeDriveTelegramProgress({
        stage: "sending",
        copyId: "c1",
        total: 100,
      }),
    ).toEqual({ stage: "sending", copyId: "c1", total: 100 });
    expect(
      normalizeDriveTelegramProgress({
        stage: "completed",
        copyId: "c1",
        messageId: 9,
      }),
    ).toEqual({ stage: "completed", copyId: "c1", messageId: 9 });
    expect(normalizeDriveTelegramProgress({ stage: "uploading" })).toBeNull();
    expect(normalizeDriveTelegramProgress({ stage: "weird" })).toBeNull();
    expect(normalizeDriveTelegramProgress("nope")).toBeNull();
  });

  it("keeps split part fields when the backend reports them", () => {
    expect(
      normalizeDriveTelegramProgress({
        stage: "uploading",
        copyId: "c1",
        uploaded: 600,
        total: 1500,
        percent: 40,
        speedBytesPerSec: 5,
        paused: false,
        partIndex: 2,
        partCount: 5,
      }),
    ).toEqual({
      stage: "uploading",
      copyId: "c1",
      uploaded: 600,
      total: 1500,
      percent: 40,
      speedBytesPerSec: 5,
      paused: false,
      partIndex: 2,
      partCount: 5,
    });
  });
});

describe("driveToTelegramFileInputForItem", () => {
  const base = {
    id: "drive-1",
    title: "song",
    isFolder: false,
    size: 2048,
    parentId: "folder-1",
    sourceKind: "shared" as const,
    resourceKey: "rk-shared",
    trackInfo: {
      id: "drive-1",
      title: "song",
      artist: "",
      streamUrl: "",
      originalName: "song.flac",
      source: "shared" as const,
    },
  };

  it("maps a shared Drive media file with its resource key and inferred mime type", () => {
    expect(driveToTelegramFileInputForItem(base)).toEqual({
      driveFileId: "drive-1",
      resourceKey: "rk-shared",
      fileName: "song.flac",
      mimeType: "audio/flac",
      totalSize: 2048,
      parentId: "folder-1",
    });
  });

  it("ignores folders, Telegram rows and non-media files", () => {
    expect(
      driveToTelegramFileInputForItem({ ...base, isFolder: true }),
    ).toBeNull();
    expect(
      driveToTelegramFileInputForItem({
        ...base,
        sourceKind: "telegram",
        trackInfo: { ...base.trackInfo, source: "telegram" },
      }),
    ).toBeNull();
    expect(
      driveToTelegramFileInputForItem({
        ...base,
        title: "notes",
        trackInfo: { ...base.trackInfo, originalName: "notes.txt" },
      }),
    ).toBeNull();
  });

  it("ignores synthetic HHPanda episode and show-folder items", () => {
    expect(
      driveToTelegramFileInputForItem({
        ...base,
        id: "hhpanda:tien-nghich:tap-1",
        sourceKind: "hhpanda",
        trackInfo: {
          ...base.trackInfo,
          id: "hhpanda:tien-nghich:tap-1",
          source: "hhpanda",
          originalName: "Tập 1.mp4",
        },
      }),
    ).toBeNull();
    expect(
      driveToTelegramFileInputForItem({
        ...base,
        id: "hhpanda-show:tien-nghich",
        sourceKind: "hhpanda",
        trackInfo: undefined,
      }),
    ).toBeNull();
  });
});

describe("isDriveToTelegramFolderItem", () => {
  it("accepts a real Drive folder", () => {
    expect(
      isDriveToTelegramFolderItem({
        id: "folder-1",
        isFolder: true,
        sourceKind: "google",
      }),
    ).toBe(true);
  });

  it("rejects Telegram and synthetic HHPanda folders", () => {
    expect(
      isDriveToTelegramFolderItem({
        id: "telegram--1001",
        isFolder: true,
        sourceKind: "telegram",
      }),
    ).toBe(false);
    expect(
      isDriveToTelegramFolderItem({
        id: "hhpanda-show:tien-nghich",
        isFolder: true,
        sourceKind: "hhpanda",
      }),
    ).toBe(false);
    expect(
      isDriveToTelegramFolderItem({
        id: "hhpanda",
        isFolder: true,
        sourceKind: "google",
      }),
    ).toBe(false);
  });
});
