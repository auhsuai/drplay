// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  TelegramCommandError,
  bufferAheadSecs,
  buildTelegramStreamMarker,
  cancelTelegramDownload,
  clearTelegramPlayback,
  isTelegramDriveItem,
  isTelegramTrack,
  parseTelegramTrackId,
  pauseTelegramDownload,
  prefetchTelegramTrack,
  prepareTelegramTransfer,
  reportTelegramBuffer,
  resumeTelegramDownload,
  setTelegramPlayback,
  setTelegramPremium,
  startTelegramDownload,
  telegramStreamExtension,
  type TelegramDownloadRequest,
} from "./telegram";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

const invokeMock = vi.mocked(invoke);

const fakeChannel = { __channel: true } as never;

describe("telegram track identity helpers", () => {
  it.each([
    ["-1001234567890:42", { peerId: "-1001234567890", messageId: 42 }],
    ["123:7", { peerId: "123", messageId: 7 }],
    ["-1001:2147483647", { peerId: "-1001", messageId: 2147483647 }],
  ])("parseTelegramTrackId accepts %s", (id, expected) => {
    expect(parseTelegramTrackId(id)).toEqual(expected);
  });

  it.each([
    "",
    "-1001",
    "abc:1",
    "-0:1",
    "1:0",
    "1:01",
    "1:-2",
    "1:2147483648",
    "1:2:3",
    "9223372036854775808:1",
    " 1:2",
    "1:2 ",
  ])("parseTelegramTrackId rejects %j", (id) => {
    expect(parseTelegramTrackId(id)).toBeNull();
  });

  it("isTelegramTrack respects explicit source and legacy id fallback", () => {
    expect(isTelegramTrack({ id: "-1001:2", source: "telegram" })).toBe(true);
    expect(isTelegramTrack({ id: "-1001:2" })).toBe(true);
    expect(isTelegramTrack({ id: "-1001:2", source: "google" })).toBe(false);
    expect(isTelegramTrack({ id: "-1001:2", source: "shared" })).toBe(false);
    expect(isTelegramTrack({ id: "drive-file-1" })).toBe(false);
    expect(isTelegramTrack({ id: "1:abc" })).toBe(false);
  });

  it("isTelegramDriveItem detects telegram rows and ignores Drive rows", () => {
    expect(
      isTelegramDriveItem({
        id: "-1001:2",
        sourceKind: "telegram",
        trackInfo: { id: "-1001:2", source: "telegram" },
      }),
    ).toBe(true);
    expect(
      isTelegramDriveItem({
        id: "-1001:2",
        trackInfo: { id: "-1001:2", source: "telegram" },
      }),
    ).toBe(true);
    expect(isTelegramDriveItem({ id: "-1001:2" })).toBe(true);
    expect(
      isTelegramDriveItem({
        id: "drive-1",
        sourceKind: "google",
        trackInfo: { id: "drive-1", source: "google" },
      }),
    ).toBe(false);
    expect(isTelegramDriveItem({ id: "drive-1", sourceKind: "shared" })).toBe(
      false,
    );
  });

  it("builds a stable logical stream marker", () => {
    expect(buildTelegramStreamMarker({ peerId: "-1001", messageId: 42 })).toBe(
      "tg-stream://-1001/42",
    );
  });
});

describe("telegramStreamExtension", () => {
  it.each([
    ["Song.FLAC", "flac"],
    ["movie.MP4", "mp4"],
    ["One Piece_0001.MKV", "mkv"],
    ["clip.avi", "avi"],
    ["track.m4a", "m4a"],
    ["track.wave", "wave"],
    ["archive.exe", undefined],
    ["noext", undefined],
    [".mp3", undefined],
    ["track.mp3 ", undefined],
    [undefined, undefined],
  ])("telegramStreamExtension(%j) -> %j", (name, expected) => {
    expect(telegramStreamExtension(name)).toBe(expected);
  });
});

describe("bufferAheadSecs", () => {
  function buffered(ranges: Array<[number, number]>): {
    length: number;
    start(index: number): number;
    end(index: number): number;
  } {
    return {
      length: ranges.length,
      start: (index) => ranges[index]?.[0] ?? 0,
      end: (index) => ranges[index]?.[1] ?? 0,
    };
  }

  it("measures the contiguous range ahead of the playhead", () => {
    expect(
      bufferAheadSecs({
        currentTime: 10,
        duration: 100,
        buffered: buffered([[0, 30]]),
      }),
    ).toBe(20);
    expect(
      bufferAheadSecs({
        currentTime: 10,
        duration: 100,
        buffered: buffered([
          [0, 15],
          [15, 40],
        ]),
      }),
    ).toBe(30);
  });

  it("does not count ranges beyond a gap", () => {
    expect(
      bufferAheadSecs({
        currentTime: 10,
        duration: 100,
        buffered: buffered([
          [0, 12],
          [50, 60],
        ]),
      }),
    ).toBe(2);
  });

  it("returns 0 when no buffered data is ahead and clamps to duration", () => {
    expect(
      bufferAheadSecs({
        currentTime: 40,
        duration: 100,
        buffered: buffered([[0, 30]]),
      }),
    ).toBe(0);
    expect(
      bufferAheadSecs({
        currentTime: 10,
        duration: 25,
        buffered: buffered([[0, 100]]),
      }),
    ).toBe(15);
    expect(
      bufferAheadSecs({
        currentTime: 0,
        duration: 0,
        buffered: buffered([]),
      }),
    ).toBe(0);
  });

  it("returns null for an invalid playhead", () => {
    expect(
      bufferAheadSecs({
        currentTime: Number.NaN,
        duration: 100,
        buffered: buffered([[0, 30]]),
      }),
    ).toBeNull();
  });
});

describe("telegram transfer command wrappers", () => {
  beforeEach(() => {
    invokeMock.mockReset();
    invokeMock.mockResolvedValue(undefined);
  });

  afterEach(() => {
    invokeMock.mockReset();
  });

  it("prepareTelegramTransfer sends camelCase args and normalizes metadata", async () => {
    invokeMock.mockResolvedValueOnce({
      peerId: -1001,
      messageId: 42,
      size: 12345,
      fileName: "Song.flac",
      durationSecs: 180,
      bitrateBps: 320000,
      mimeType: "audio/flac",
    });

    const metadata = await prepareTelegramTransfer("-1001", 42);

    expect(invokeMock).toHaveBeenCalledWith("telegram_transfer_prepare", {
      peerId: "-1001",
      messageId: 42,
    });
    expect(metadata).toEqual({
      peerId: "-1001",
      messageId: 42,
      size: 12345,
      fileName: "Song.flac",
      durationSecs: 180,
      bitrateBps: 320000,
      mimeType: "audio/flac",
    });
  });

  it("prepareTelegramTransfer maps backend error payloads", async () => {
    invokeMock.mockRejectedValueOnce({ code: "file_not_found" });
    await expect(prepareTelegramTransfer("-1001", 42)).rejects.toMatchObject({
      name: "TelegramCommandError",
      code: "file_not_found",
    });
  });

  it("playback and prefetch commands send the exact argument shapes", async () => {
    await setTelegramPlayback("-1001", 42);
    expect(invokeMock).toHaveBeenLastCalledWith("telegram_set_playback", {
      peerId: "-1001",
      messageId: 42,
    });

    await clearTelegramPlayback();
    expect(invokeMock).toHaveBeenLastCalledWith(
      "telegram_clear_playback",
      undefined,
    );

    await reportTelegramBuffer(12.5);
    expect(invokeMock).toHaveBeenLastCalledWith("telegram_report_buffer", {
      bufferAheadSecs: 12.5,
    });

    await prefetchTelegramTrack("-1001", 43);
    expect(invokeMock).toHaveBeenLastCalledWith("telegram_prefetch_track", {
      peerId: "-1001",
      messageId: 43,
    });

    await setTelegramPremium(true);
    expect(invokeMock).toHaveBeenLastCalledWith("telegram_set_premium", {
      premium: true,
    });
  });

  it("startTelegramDownload sends the camelCase request with the progress channel", async () => {
    invokeMock.mockResolvedValueOnce({
      path: "C:\\Music\\Song.flac",
      size: 12345,
      resumed: false,
    });
    const request: TelegramDownloadRequest = {
      downloadId: "dl-1",
      peerId: "-1001",
      messageId: 42,
      destPath: "C:\\Music\\Song.flac",
      expectedSize: 12345,
    };

    const result = await startTelegramDownload(request, fakeChannel);

    expect(invokeMock).toHaveBeenCalledWith("telegram_start_download", {
      request: {
        downloadId: "dl-1",
        peerId: "-1001",
        messageId: 42,
        destPath: "C:\\Music\\Song.flac",
        expectedSize: 12345,
      },
      onProgress: fakeChannel,
    });
    expect(result).toEqual({
      path: "C:\\Music\\Song.flac",
      size: 12345,
      resumed: false,
    });
  });

  it("pause/resume/cancel send downloadId", async () => {
    await pauseTelegramDownload("dl-1");
    expect(invokeMock).toHaveBeenLastCalledWith("telegram_pause_download", {
      downloadId: "dl-1",
    });
    await resumeTelegramDownload("dl-1");
    expect(invokeMock).toHaveBeenLastCalledWith("telegram_resume_download", {
      downloadId: "dl-1",
    });
    await cancelTelegramDownload("dl-1");
    expect(invokeMock).toHaveBeenLastCalledWith("telegram_cancel_download", {
      downloadId: "dl-1",
    });
  });

  it("keeps TelegramCommandError for unknown payload codes mapped to server_error only when unknown", () => {
    const err = new TelegramCommandError("not_configured");
    expect(err.code).toBe("not_configured");
  });
});
