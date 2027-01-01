// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MouseEvent } from "react";
import type { Track } from "../types";
import { useMenuDownload, type FileDownloadResult } from "./useMenuDownload";
import type { FileDownloadProgressEvent } from "../utils/fileDownload";
import {
  mockedInvoke,
  mockedGetValidToken,
  mockedFetchWithAuth,
  mockedGetEffectiveDownloadPath,
  mockedGetCustomDownloadPath,
  mockedJoin,
  mockedOpen,
  t,
  makeTrack,
  metadataResponse,
  runDownload,
  flushChain,
} from "./useMenuDownload.testUtils";

const { MockChannel } = vi.hoisted(() => {
  class MockChannel {
    static instances: MockChannel[] = [];
    onmessage: (event: FileDownloadProgressEvent) => void;
    constructor(onmessage: (event: FileDownloadProgressEvent) => void) {
      this.onmessage = onmessage;
      MockChannel.instances.push(this);
    }
  }
  return { MockChannel };
});

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
  Channel: MockChannel,
}));

vi.mock("@tauri-apps/api/path", () => ({
  join: vi.fn(),
}));

vi.mock("@tauri-apps/plugin-dialog", () => ({
  open: vi.fn(),
  save: vi.fn(),
}));

vi.mock("../utils/apiClient", () => ({
  getValidToken: vi.fn(),
  fetchWithAuth: vi.fn(),
}));

vi.mock("../utils/downloadPath", () => ({
  getEffectiveDownloadPath: vi.fn(),
  getCustomDownloadPath: vi.fn(),
}));

// Minimal TFunction backed by the real en resources: the hook no longer
// passes fallbacks to t(), so a real resource lookup keeps the asserted
// UI strings in sync with the shipped copy.
// The hook awaits a chain (token -> metadata -> free space -> join ->
// start) before the Rust command is invoked; one microtask tick is not
// enough to drain it. Drain generously inside act.
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  MockChannel.instances = [];
  mockedGetValidToken.mockResolvedValue("test-token");
  mockedFetchWithAuth.mockResolvedValue(metadataResponse());
  mockedGetEffectiveDownloadPath.mockResolvedValue("C:\\Downloads");
  mockedGetCustomDownloadPath.mockReturnValue(null);
  mockedOpen.mockResolvedValue("C:\\Music");
  // Windows-style separator, matching the pre-upgrade behavior the existing
  // assertions were written against.
  mockedJoin.mockImplementation((dir: string, file: string) =>
    Promise.resolve(`${dir}\\${file}`),
  );
  mockedInvoke.mockImplementation((cmd: string) => {
    if (cmd === "file_download_free_space")
      return Promise.resolve(1_000_000_000);
    if (cmd === "start_file_download") {
      return Promise.resolve({
        path: "C:\\Downloads\\Test Song - Test Artist.mp3",
        size: 12345,
        resumed: false,
      });
    }
    return Promise.resolve(undefined);
  });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

function telegramPayloadError(
  code: string,
  extra: Record<string, unknown> = {},
): Error {
  return Object.assign(new Error(code), { code, ...extra });
}

function telegramTrack(overrides: Partial<Track> = {}): Track {
  return makeTrack({
    id: "-1001:42",
    source: "telegram",
    title: "TG Song",
    artist: "TG Artist",
    originalName: "tg-song.flac",
    streamUrl: "tg-stream://-1001/42",
    size: 12345,
    parentName: "TG Folder",
    ...overrides,
  });
}

function telegramStartCall(): {
  request: Record<string, unknown>;
  channel: InstanceType<typeof MockChannel>;
} {
  const call = mockedInvoke.mock.calls.find(
    (c) => c[0] === "telegram_start_download",
  );
  expect(call).toBeDefined();
  if (!call) throw new Error("expected a telegram_start_download call");
  const args = call[1] as {
    request: Record<string, unknown>;
    onProgress: InstanceType<typeof MockChannel>;
  };
  return { request: args.request, channel: args.onProgress };
}

function mockTelegramInvoke(
  overrides: Partial<Record<string, () => Promise<unknown>>> = {},
): void {
  mockedInvoke.mockImplementation((cmd: string) => {
    const override = overrides[cmd];
    if (override) return override();
    if (cmd === "register_download_path") return Promise.resolve(undefined);
    if (cmd === "file_download_free_space")
      return Promise.resolve(1_000_000_000);
    if (cmd === "telegram_prepare_manifest") {
      return Promise.resolve({
        peerId: "-1001",
        messageId: 77,
        originalName: "movie.mkv",
        totalSize: 12345,
        mimeType: "video/x-matroska",
        partCount: 2,
      });
    }
    if (cmd === "telegram_transfer_prepare") {
      return Promise.resolve({
        peerId: "-1001",
        messageId: 42,
        size: 12345,
        fileName: "tg-song.flac",
        durationSecs: 180,
        bitrateBps: 320000,
        mimeType: "audio/flac",
      });
    }
    if (cmd === "telegram_start_download") {
      return Promise.resolve({
        path: "C:\\Music\\TG Song - TG Artist.flac",
        size: 12345,
        resumed: false,
      });
    }
    return Promise.resolve(undefined);
  });
}

describe("useMenuDownload Telegram flow", () => {
  it("asks via native folder dialog, registers it, and starts telegram_start_download with camelCase payload", async () => {
    mockTelegramInvoke();

    const result = await runDownload(telegramTrack());

    expect(mockedOpen).toHaveBeenCalledWith({
      directory: true,
      multiple: false,
      title: "Choose where to save",
    });
    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(mockedFetchWithAuth).not.toHaveBeenCalled();
    expect(mockedGetEffectiveDownloadPath).not.toHaveBeenCalled();
    expect(mockedGetCustomDownloadPath).not.toHaveBeenCalled();
    expect(mockedInvoke.mock.calls).toContainEqual([
      "register_download_path",
      { path: "C:\\Music" },
    ]);
    expect(mockedInvoke.mock.calls.map((c) => c[0])).not.toContain(
      "start_file_download",
    );

    const { request, channel } = telegramStartCall();
    expect(request).toMatchObject({
      peerId: "-1001",
      messageId: 42,
      destPath: "C:\\Music\\TG Song - TG Artist.flac",
      expectedSize: 12345,
    });
    expect(typeof request.downloadId).toBe("string");
    expect(request.downloadId).not.toBe("");
    expect("fileId" in request).toBe(false);
    expect("token" in request).toBe(false);
    expect("md5" in request).toBe(false);
    expect(channel).toBeInstanceOf(MockChannel);

    const registerIdx = mockedInvoke.mock.calls.findIndex(
      (c) => c[0] === "register_download_path",
    );
    const startIdx = mockedInvoke.mock.calls.findIndex(
      (c) => c[0] === "telegram_start_download",
    );
    expect(registerIdx).toBeGreaterThanOrEqual(0);
    expect(startIdx).toBeGreaterThan(registerIdx);
    expect(result.current.downloadMessage).toContain(
      "Saved to: C:\\Music\\TG Song - TG Artist.flac",
    );
    expect(result.current.downloadMessageKind).toBe("success");
  });

  it("reports a destination error, not unknown, when registering the chosen folder fails", async () => {
    mockTelegramInvoke({
      register_download_path: () =>
        Promise.reject(
          new Error(
            'cannot extend fs scope: system directory not allowed: "C:\\Windows"',
          ),
        ),
    });

    const result = await runDownload(telegramTrack());

    expect(result.current.downloadMessage).toBe(
      "The destination folder can't be used. Choose another folder and try again.",
    );
    expect(result.current.downloadMessageKind).toBe("error");
    expect(
      mockedInvoke.mock.calls.some((c) => c[0] === "telegram_start_download"),
    ).toBe(false);
  });

  it("treats a legacy Telegram id without source as Telegram too", async () => {
    mockTelegramInvoke();

    await runDownload(
      makeTrack({
        id: "-1001:42",
        title: "Legacy TG",
        artist: "Artist",
        originalName: "legacy.mp3",
      }),
    );

    expect(mockedOpen).toHaveBeenCalledTimes(1);
    expect(telegramStartCall().request.peerId).toBe("-1001");
  });

  it("cancelling the native dialog cancels silently and never falls back to the default Downloads folder", async () => {
    mockTelegramInvoke();
    mockedOpen.mockResolvedValue(null);

    const result = await runDownload(telegramTrack());

    expect(mockedGetEffectiveDownloadPath).not.toHaveBeenCalled();
    expect(mockedJoin).not.toHaveBeenCalled();
    expect(
      mockedInvoke.mock.calls.some((c) => c[0] === "register_download_path"),
    ).toBe(false);
    expect(
      mockedInvoke.mock.calls.some((c) => c[0] === "telegram_start_download"),
    ).toBe(false);
    expect(
      mockedInvoke.mock.calls.some((c) => c[0] === "start_file_download"),
    ).toBe(false);
    expect(result.current.downloadMessage).toBeNull();
    expect(result.current.isDownloadingFile).toBe(false);
    expect(result.current.showDownloadDialog).toBe(false);
  });

  it("reports Channel progress into downloadProgress state", async () => {
    mockTelegramInvoke({
      telegram_start_download: () => new Promise(() => {}),
    });
    const { result } = renderHook(() => useMenuDownload(t));
    act(() => {
      result.current.handleDownloadClick(
        { stopPropagation: () => {} } as unknown as MouseEvent,
        telegramTrack(),
        () => {},
      );
    });
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = result.current.executeDownload();
    });
    await flushChain();

    const channel = MockChannel.instances[0];
    expect(channel).toBeDefined();
    act(() => {
      channel?.onmessage({
        stage: "downloading",
        downloadId: "dl-tg",
        downloaded: 6172,
        total: 12345,
        percent: 50,
        speedBytesPerSec: 2048,
        paused: false,
      });
    });
    expect(result.current.downloadProgress).toMatchObject({
      downloaded: 6172,
      total: 12345,
      percent: 50,
      speedBytesPerSec: 2048,
      stage: "downloading",
      paused: false,
    });
    void pending;
  });

  it("routes pause/resume/cancel through the Telegram commands with the same downloadId", async () => {
    let rejectStart: (err: unknown) => void = () => {};
    mockTelegramInvoke({
      telegram_start_download: () =>
        new Promise<FileDownloadResult>((_resolve, reject) => {
          rejectStart = reject;
        }),
    });
    const { result } = renderHook(() => useMenuDownload(t));
    act(() => {
      result.current.handleDownloadClick(
        { stopPropagation: () => {} } as unknown as MouseEvent,
        telegramTrack(),
        () => {},
      );
    });
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = result.current.executeDownload();
    });
    await flushChain();

    const { request } = telegramStartCall();
    await act(async () => {
      await result.current.pauseDownload();
    });
    expect(mockedInvoke.mock.calls).toContainEqual([
      "telegram_pause_download",
      { downloadId: request.downloadId },
    ]);
    expect(
      mockedInvoke.mock.calls.some((c) => c[0] === "pause_file_download"),
    ).toBe(false);
    expect(result.current.downloadPaused).toBe(true);

    await act(async () => {
      await result.current.resumeDownload();
    });
    expect(mockedInvoke.mock.calls).toContainEqual([
      "telegram_resume_download",
      { downloadId: request.downloadId },
    ]);
    expect(result.current.downloadPaused).toBe(false);

    await act(async () => {
      await result.current.cancelDownload();
    });
    expect(mockedInvoke.mock.calls).toContainEqual([
      "telegram_cancel_download",
      { downloadId: request.downloadId },
    ]);
    expect(
      mockedInvoke.mock.calls.some((c) => c[0] === "cancel_file_download"),
    ).toBe(false);

    await act(async () => {
      rejectStart({ code: "cancelled" });
      await pending;
    });
    expect(result.current.downloadMessage).toBeNull();
  });

  it("cancels an in-flight Telegram download on unmount through telegram_cancel_download", async () => {
    mockTelegramInvoke({
      telegram_start_download: () => new Promise(() => {}),
    });
    const { result, unmount } = renderHook(() => useMenuDownload(t));
    act(() => {
      result.current.handleDownloadClick(
        { stopPropagation: () => {} } as unknown as MouseEvent,
        telegramTrack(),
        () => {},
      );
    });
    act(() => {
      void result.current.executeDownload();
    });
    await flushChain();

    const { request } = telegramStartCall();
    unmount();

    expect(mockedInvoke.mock.calls).toContainEqual([
      "telegram_cancel_download",
      { downloadId: request.downloadId },
    ]);
    expect(
      mockedInvoke.mock.calls.some((c) => c[0] === "cancel_file_download"),
    ).toBe(false);
  });

  it.each([
    [
      "flood_wait",
      "Telegram is limiting downloads right now. Try again in a moment.",
    ],
    [
      "not_configured",
      "Telegram isn't connected. Connect it in Settings and try again.",
    ],
    ["file_not_found", "This file is no longer available in Telegram."],
    [
      "transfer_failed",
      "Couldn't transfer this file from Telegram. Please try again.",
    ],
  ] as const)(
    "maps Telegram error %s to a localised error message",
    async (code, expectedMessage) => {
      mockTelegramInvoke({
        telegram_start_download: () =>
          Promise.reject(telegramPayloadError(code, { retryAfterSecs: 5 })),
      });

      const result = await runDownload(telegramTrack());

      expect(result.current.downloadMessage).toBe(expectedMessage);
      expect(result.current.downloadMessageKind).toBe("error");
      expect(result.current.downloadMessage).not.toContain("[object Object]");
    },
  );

  it("maps Telegram transfer prepare failures without starting the download", async () => {
    mockTelegramInvoke({
      telegram_transfer_prepare: () =>
        Promise.reject(telegramPayloadError("not_configured")),
    });

    const result = await runDownload(telegramTrack());

    expect(result.current.downloadMessage).toBe(
      "Telegram isn't connected. Connect it in Settings and try again.",
    );
    expect(
      mockedInvoke.mock.calls.some((c) => c[0] === "telegram_start_download"),
    ).toBe(false);
  });

  it("keeps user cancel silent when telegram_start_download rejects with cancelled", async () => {
    mockTelegramInvoke({
      telegram_start_download: () =>
        Promise.reject(telegramPayloadError("cancelled")),
    });

    const result = await runDownload(telegramTrack());

    expect(result.current.downloadMessage).toBeNull();
  });

  it("downloads a split-copy manifest as one original-named file through telegram_prepare_manifest", async () => {
    mockTelegramInvoke({
      telegram_prepare_manifest: () =>
        Promise.resolve({
          peerId: "-1001",
          messageId: 77,
          originalName: "movie.mkv",
          totalSize: 12345,
          mimeType: "video/x-matroska",
          partCount: 2,
        }),
      telegram_start_download: () =>
        Promise.resolve({
          path: "C:\\Music\\movie.mkv",
          size: 12345,
          resumed: false,
        }),
    });
    const manifestTrack = makeTrack({
      id: "tgmanifest:-1001:77",
      source: "telegram",
      title: "movie.mkv",
      artist: "",
      originalName: "movie.mkv",
      streamUrl: "tg-stream://-1001/77",
      size: 12345,
      telegramManifest: {
        peerId: "-1001",
        messageId: 77,
        status: "ok",
        partCount: 2,
        okCount: 2,
        missingCount: 0,
        corruptCount: 0,
        parts: [
          { messageId: 50, size: 100 },
          { messageId: 51, size: 200 },
        ],
      },
    });

    const result = await runDownload(manifestTrack);

    expect(mockedInvoke.mock.calls).toContainEqual([
      "telegram_prepare_manifest",
      { peerId: "-1001", manifestMessageId: 77 },
    ]);
    expect(mockedOpen).toHaveBeenCalledTimes(1);
    expect(mockedJoin).toHaveBeenCalledWith("C:\\Music", "movie.mkv");
    const { request } = telegramStartCall();
    expect(request).toMatchObject({
      peerId: "-1001",
      messageId: 77,
      manifestMessageId: 77,
      destPath: "C:\\Music\\movie.mkv",
      expectedSize: 12345,
    });
    expect(result.current.downloadMessage).toBe(
      "Saved to: C:\\Music\\movie.mkv",
    );
    expect(result.current.downloadMessageKind).toBe("success");
  });

  it("reports manifest validation failures before opening the folder dialog", async () => {
    mockTelegramInvoke({
      telegram_prepare_manifest: () =>
        Promise.reject(telegramPayloadError("manifest_incomplete")),
    });
    const manifestTrack = makeTrack({
      id: "tgmanifest:-1001:77",
      source: "telegram",
      title: "movie.mkv",
      originalName: "movie.mkv",
      telegramManifest: {
        peerId: "-1001",
        messageId: 77,
        status: "incomplete",
        partCount: 2,
        okCount: 1,
        missingCount: 1,
        corruptCount: 0,
      },
    });

    const result = await runDownload(manifestTrack);

    expect(mockedOpen).not.toHaveBeenCalled();
    expect(
      mockedInvoke.mock.calls.some((c) => c[0] === "telegram_start_download"),
    ).toBe(false);
    expect(result.current.downloadMessage).toBe(
      "one or more manifest parts are missing or corrupted",
    );
    expect(result.current.downloadMessageKind).toBe("error");
  });
});
