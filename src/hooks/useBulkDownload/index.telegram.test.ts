// @vitest-environment jsdom
import { MockChannel, startBehavior, listStub, metadataStub, metadataState, mockedInvoke, mockedGetValidToken, mockedGetEffectiveDownloadPath, mockedGetCustomDownloadPath, mockedJoin, t, setupListings, looseItem } from "./useBulkDownloadTestUtils";
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriveItem } from "../../types";
import { useBulkDownload } from "./index";

beforeEach(() => {
  vi.clearAllMocks();
  MockChannel.instances.length = 0;
  startBehavior.clear();
  metadataStub.clear();
  listStub.entries.clear();
  setupListings();
  listStub.abortable = false;
  metadataState.abortable = false;
  mockedGetValidToken.mockResolvedValue("tok");
  mockedGetEffectiveDownloadPath.mockResolvedValue("/Downloads");
  mockedGetCustomDownloadPath.mockReturnValue(null);
  mockedJoin.mockImplementation((...parts: string[]) =>
    Promise.resolve(parts.join("/")),
  );
  mockedInvoke.mockImplementation((cmd: string, args?: unknown) => {
    switch (cmd) {
      case "file_download_free_space":
        return Promise.resolve(10_000_000);
      case "ensure_download_directory":
      case "register_download_path":
        return Promise.resolve(undefined);
      case "pause_file_download":
      case "resume_file_download":
      case "cancel_file_download":
        return Promise.resolve(true);
      case "telegram_cancel_download":
        return Promise.resolve(undefined);
      case "telegram_start_download": {
        const request = (
          args as {
            request: { destPath: string; expectedSize?: number };
          }
        ).request;
        return Promise.resolve({
          path: request.destPath,
          size: request.expectedSize ?? 100,
          resumed: false,
        });
      }
      case "start_file_download": {
        const request = (
          args as {
            request: { fileId: string; downloadId: string };
          }
        ).request;
        const behavior = startBehavior.get(request.fileId) ?? "ok";
        if (behavior !== "ok") return Promise.reject(new Error(behavior));
        return Promise.resolve({
          path: "/Downloads/x",
          size: 100,
          resumed: false,
        });
      }
      default:
        return Promise.reject(new Error(`unexpected invoke ${cmd}`));
    }
  });
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("useBulkDownload", () => {
  it("bulk-downloads Telegram tracks through telegram_start_download without a Google token", async () => {
    mockedGetValidToken.mockResolvedValue(null);
    const tgItems: DriveItem[] = [
      {
        id: "-1001:7",
        title: "TG Song",
        isFolder: false,
        size: 2048,
        sourceKind: "telegram",
        trackInfo: {
          id: "-1001:7",
          title: "TG Song",
          artist: "",
          streamUrl: "",
          source: "telegram",
          size: 2048,
          originalName: "song.mp3",
        },
      },
    ];
    const hook = renderHook(() => useBulkDownload(t));
    await act(async () => {
      await hook.result.current.handleBulkDownload(tgItems);
    });

    expect(hook.result.current.summary?.completed).toBe(1);
    expect(hook.result.current.summary?.total).toBe(1);
    expect(hook.result.current.bulkMessageKind).toBe("success");
    const call = mockedInvoke.mock.calls.find(
      (c) => c[0] === "telegram_start_download",
    );
    expect(call?.[1]).toMatchObject({
      request: {
        peerId: "-1001",
        messageId: 7,
        destPath: "/Downloads/song.mp3",
        expectedSize: 2048,
      },
    });
    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(
      mockedInvoke.mock.calls.filter((c) => c[0] === "start_file_download"),
    ).toHaveLength(0);
  });

  it("downloads Telegram-only selections through telegram_start_download without Drive metadata/auth", async () => {
    mockedGetValidToken.mockResolvedValue(null);
    const telegramItem: DriveItem = {
      id: "-1001:42",
      title: "TG Song",
      isFolder: false,
      sourceKind: "telegram",
      trackInfo: {
        id: "-1001:42",
        source: "telegram",
        title: "TG Song",
        artist: "",
        streamUrl: "",
        originalName: "TG Song.flac",
      },
    };
    const hook = renderHook(() => useBulkDownload(t));

    await act(async () => {
      await hook.result.current.handleBulkDownload([telegramItem]);
    });
    expect(mockedGetValidToken).not.toHaveBeenCalled();
    const telegramStarts = mockedInvoke.mock.calls.filter(
      (c) => c[0] === "telegram_start_download",
    );
    expect(telegramStarts).toHaveLength(1);
    expect(
      mockedInvoke.mock.calls.filter((c) => c[0] === "start_file_download"),
    ).toHaveLength(0);
    expect(hook.result.current.summary?.completed).toBe(1);

    const preview = await hook.result.current.previewBulkSelection([
      telegramItem,
    ]);
    expect(preview?.files).toHaveLength(1);
    expect(preview?.files[0]?.file.destName).toBe("TG Song.flac");
    expect(mockedGetValidToken).not.toHaveBeenCalled();
  });

  it("skips Telegram items in a mixed selection instead of sending them to Drive", async () => {
    const telegramItem: DriveItem = {
      id: "-1001:42",
      title: "TG Song",
      isFolder: false,
      sourceKind: "telegram",
    };
    const hook = renderHook(() => useBulkDownload(t));

    await act(async () => {
      await hook.result.current.handleBulkDownload([telegramItem, looseItem]);
    });

    const starts = mockedInvoke.mock.calls.filter(
      (c) => c[0] === "start_file_download",
    );
    expect(starts).toHaveLength(1);
    const request = (starts[0]?.[1] as { request: { fileId: string } }).request;
    expect(request.fileId).toBe("loose");
  });
});
