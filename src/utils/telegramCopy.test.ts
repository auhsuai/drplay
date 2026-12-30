import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  TelegramCopyCommandError,
  clearTelegramCopySessions,
  inspectTelegramCopy,
  pauseTelegramCopy,
  resumeTelegramCopy,
  cancelTelegramCopy,
  startTelegramCopy,
} from "./telegramCopy";

const { invokeMock } = vi.hoisted(() => ({ invokeMock: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: invokeMock,
}));

const INFO = {
  fileName: "song.flac",
  mimeType: "audio/flac",
  size: 1000,
  md5: null,
  conflict: null,
  keepBothName: "song (1).flac",
};

beforeEach(() => {
  invokeMock.mockReset();
});

describe("telegramCopy API wrappers", () => {
  it("startTelegramCopy sends the camelCase request and returns the uploaded outcome", async () => {
    invokeMock.mockResolvedValueOnce({
      status: "uploaded",
      fileId: "drive-1",
      name: "song.flac",
      size: 1000,
      md5: "abc",
    });
    const channel = { onmessage: vi.fn() };

    const outcome = await startTelegramCopy(
      {
        copyId: "copy-1",
        accountId: "g@example.com",
        peerId: "-1001",
        messageId: 7,
        parentId: "folder-1",
        token: "tok",
        conflictAction: "replace",
        replaceFileId: "existing-1",
      },
      channel as never,
    );

    expect(invokeMock).toHaveBeenCalledWith("telegram_copy_start", {
      request: {
        copyId: "copy-1",
        accountId: "g@example.com",
        peerId: "-1001",
        messageId: 7,
        parentId: "folder-1",
        token: "tok",
        conflictAction: "replace",
        replaceFileId: "existing-1",
        effectiveFileName: null,
        chunkSize: 0,
      },
      onProgress: channel,
    });
    expect(outcome).toEqual({
      status: "uploaded",
      fileId: "drive-1",
      name: "song.flac",
      size: 1000,
      md5: "abc",
    });
  });

  it("normalizes structured TelegramCopyErrorDto rejections", async () => {
    invokeMock.mockRejectedValueOnce({
      code: "verification_failed",
      message: "verification_failed: md5 mismatch",
      retryAfterSecs: null,
    });

    await expect(
      startTelegramCopy(
        {
          copyId: "copy-1",
          accountId: "g@example.com",
          peerId: "-1001",
          messageId: 7,
          parentId: "folder-1",
          token: "tok",
        },
        { onmessage: vi.fn() } as never,
      ),
    ).rejects.toMatchObject({
      name: "TelegramCopyCommandError",
      code: "verification_failed",
      message: "verification_failed: md5 mismatch",
      retryAfterSecs: null,
    });
  });

  it("inspectTelegramCopy calls telegram_copy_inspect with the request object", async () => {
    invokeMock.mockResolvedValueOnce(INFO);

    const info = await inspectTelegramCopy({
      peerId: "-1001",
      messageId: 7,
      parentId: "folder-1",
      token: "tok",
    });

    expect(invokeMock).toHaveBeenCalledWith("telegram_copy_inspect", {
      request: {
        peerId: "-1001",
        messageId: 7,
        parentId: "folder-1",
        token: "tok",
      },
    });
    expect(info).toEqual(INFO);
  });

  it("pause/resume/cancel/clear invoke the copyId / accountId commands", async () => {
    invokeMock.mockResolvedValue(true);

    await expect(pauseTelegramCopy("copy-1")).resolves.toBe(true);
    expect(invokeMock).toHaveBeenLastCalledWith("telegram_copy_pause", {
      copyId: "copy-1",
    });
    await expect(resumeTelegramCopy("copy-1")).resolves.toBe(true);
    expect(invokeMock).toHaveBeenLastCalledWith("telegram_copy_resume", {
      copyId: "copy-1",
    });
    await expect(cancelTelegramCopy("copy-1")).resolves.toBe(true);
    expect(invokeMock).toHaveBeenLastCalledWith("telegram_copy_cancel", {
      copyId: "copy-1",
    });

    invokeMock.mockResolvedValueOnce(undefined);
    await expect(
      clearTelegramCopySessions("g@example.com"),
    ).resolves.toBeUndefined();
    expect(invokeMock).toHaveBeenLastCalledWith(
      "telegram_copy_clear_sessions",
      {
        accountId: "g@example.com",
      },
    );

    invokeMock.mockResolvedValueOnce(undefined);
    await clearTelegramCopySessions();
    expect(invokeMock).toHaveBeenLastCalledWith(
      "telegram_copy_clear_sessions",
      {
        accountId: null,
      },
    );
  });

  it("forwards manifestMessageId only when copying a split manifest", async () => {
    invokeMock.mockResolvedValueOnce({
      status: "uploaded",
      fileId: "drive-2",
      name: "movie.mkv",
      size: 3000,
      md5: "def",
    });
    const channel = { onmessage: vi.fn() };
    await startTelegramCopy(
      {
        copyId: "copy-m",
        accountId: "g@example.com",
        peerId: "-1001",
        messageId: 77,
        manifestMessageId: 77,
        parentId: "folder-1",
        token: "tok",
      },
      channel as never,
    );
    const startCall = (
      invokeMock.mock.calls as unknown as Array<
        [string, { request: Record<string, unknown>; onProgress: unknown }]
      >
    ).find((call) => call[0] === "telegram_copy_start");
    expect(startCall?.[1].request).toMatchObject({
      messageId: 77,
      manifestMessageId: 77,
    });
    expect(startCall?.[1].onProgress).toBe(channel);

    invokeMock.mockResolvedValueOnce(INFO);
    await inspectTelegramCopy({
      peerId: "-1001",
      messageId: 77,
      manifestMessageId: 77,
      parentId: "folder-1",
      token: "tok",
    });
    expect(invokeMock).toHaveBeenLastCalledWith("telegram_copy_inspect", {
      request: {
        peerId: "-1001",
        messageId: 77,
        manifestMessageId: 77,
        parentId: "folder-1",
        token: "tok",
      },
    });
  });

  it("is a typed Error subclass with code and retryAfterSecs", () => {
    const err = new TelegramCopyCommandError("rate_limited", "busy", 12);
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe("rate_limited");
    expect(err.retryAfterSecs).toBe(12);
  });
});
