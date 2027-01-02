// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MouseEvent } from "react";
import type { Track } from "../types";
import { useMenuDownload, type FileDownloadResult } from "./useMenuDownload";
import type { FileDownloadProgressEvent } from "../utils/fileDownload";
import { HHPANDA_GATE_ENABLED_KEY } from "../utils/storageKeys";
import { setMediaDownloadSpeed } from "../utils/mediaDownloadSpeed";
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

const SHOW_ID = "vs3_1234567890abcdef12345678";
const EPISODE_ID = "ve3_abcdef1234567890abcdef12";

function source3Track(overrides: Partial<Track> = {}): Track {
  return makeTrack({
    id: `source3:${SHOW_ID}:${EPISODE_ID}`,
    source: "source3",
    title: "Tập 11",
    artist: "KK - Vietsub",
    originalName: "Tập 11.mp4",
    streamUrl: "",
    parentId: `source3-server:${SHOW_ID}:kk:vietsub`,
    parentName: "KK - Vietsub (12 tập)",
    showTitle: "Đấu La Đại Lục",
    source3: {
      showId: SHOW_ID,
      episodeId: EPISODE_ID,
      epKey: "11",
      serverKey: "kk:vietsub",
      serverLabel: "KK - Vietsub",
    },
    ...overrides,
  });
}

function mediaStartCall(command: string): {
  request: Record<string, unknown>;
  channel: InstanceType<typeof MockChannel>;
} {
  const call = mockedInvoke.mock.calls.find((c) => c[0] === command);
  expect(call).toBeDefined();
  if (!call) throw new Error(`expected a ${command} call`);
  const args = call[1] as {
    request: Record<string, unknown>;
    onProgress: InstanceType<typeof MockChannel>;
  };
  return { request: args.request, channel: args.onProgress };
}

function mockSource3Invoke(
  overrides: Partial<Record<string, () => Promise<unknown>>> = {},
): void {
  mockedInvoke.mockImplementation((cmd: string) => {
    const override = overrides[cmd];
    if (override) return override();
    if (cmd === "register_download_path") return Promise.resolve(undefined);
    if (cmd === "file_download_free_space")
      return Promise.resolve(1_000_000_000);
    if (cmd === "video_source_3_download_media") {
      return Promise.resolve({
        path: "C:\\Downloads\\Tập 11 - Đấu La Đại Lục - Rophim.ts",
        size: 4096,
        resumed: false,
      } satisfies FileDownloadResult);
    }
    return Promise.resolve(undefined);
  });
}

type HookResult = { current: ReturnType<typeof useMenuDownload> };

function clickDownload(result: HookResult, track: Track): void {
  act(() => {
    result.current.handleDownloadClick(
      { stopPropagation: () => {} } as unknown as MouseEvent,
      track,
      () => {},
    );
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  MockChannel.instances = [];
  localStorage.clear();
  localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "true");
  mockedGetEffectiveDownloadPath.mockResolvedValue("C:\\Downloads");
  mockedGetCustomDownloadPath.mockReturnValue(null);
  mockedOpen.mockResolvedValue("C:\\Music");
  mockedJoin.mockImplementation((dir: string, file: string) =>
    Promise.resolve(`${dir}\\${file}`),
  );
  mockedGetValidToken.mockResolvedValue("test-token");
  mockedFetchWithAuth.mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ size: "12345", md5Checksum: "abc" }),
  } as unknown as Response);
  mockSource3Invoke();
});

afterEach(() => {
  vi.clearAllMocks();
});

describe("useMenuDownload Rophim (source3) download flow", () => {
  it("opens the dialog with the backend default name and invokes video_source_3_download_media after registering the path", async () => {
    const { result } = renderHook(() => useMenuDownload(t));
    clickDownload(result, source3Track());

    expect(result.current.showDownloadDialog).toBe(true);
    expect(result.current.downloadMessage).toBeNull();
    expect(result.current.downloadFileName).toBe(
      "Tập 11 - Đấu La Đại Lục - Rophim",
    );

    await act(async () => {
      await result.current.executeDownload();
    });

    expect(mockedGetEffectiveDownloadPath).toHaveBeenCalledTimes(1);
    expect(mockedInvoke.mock.calls).toContainEqual([
      "register_download_path",
      { path: "C:\\Downloads" },
    ]);
    const commands = mockedInvoke.mock.calls.map((call) => call[0]);
    expect(commands.indexOf("register_download_path")).toBeLessThan(
      commands.indexOf("video_source_3_download_media"),
    );

    const { request, channel } = mediaStartCall(
      "video_source_3_download_media",
    );
    expect(request).toMatchObject({
      destPath: "",
      episodeId: EPISODE_ID,
      showTitle: "Đấu La Đại Lục",
      speed: "medium",
    });
    expect(typeof request.downloadId).toBe("string");
    expect(request.downloadId).not.toBe("");
    expect("cooldown" in request).toBe(false);
    expect("showId" in request).toBe(false);
    expect("token" in request).toBe(false);
    expect(channel).toBeInstanceOf(MockChannel);

    expect(
      mockedInvoke.mock.calls.some(
        (call) =>
          call[0] === "video_source_1_download_media" ||
          call[0] === "video_source_2_download_media" ||
          call[0] === "start_file_download",
      ),
    ).toBe(false);
    expect(mockedGetValidToken).not.toHaveBeenCalled();

    expect(result.current.downloadMessage).toBe(
      "Saved to: C:\\Downloads\\Tập 11 - Đấu La Đại Lục - Rophim.ts",
    );
    expect(result.current.downloadMessageKind).toBe("success");
    expect(result.current.showDownloadDialog).toBe(false);
  });

  it("uses the backend fallback format when showTitle is missing", async () => {
    const { result } = renderHook(() => useMenuDownload(t));
    const track = source3Track();
    delete track.showTitle;
    clickDownload(result, track);

    expect(result.current.downloadFileName).toBe("Tập 11 - Rophim");

    await act(async () => {
      await result.current.executeDownload();
    });
    const { request } = mediaStartCall("video_source_3_download_media");
    expect(request.destPath).toBe("");
    expect(request).not.toHaveProperty("showTitle");
    expect(request.episodeId).toBe(EPISODE_ID);
  });

  it("uses canonical epKey for the episode label even when track.title differs", async () => {
    const { result } = renderHook(() => useMenuDownload(t));
    const track = source3Track({
      title: "Tập 11 - Bản Vietsub",
      originalName: "Tập 11 - Bản Vietsub.mp4",
      showTitle: "Đấu La Đại Lục",
    });
    clickDownload(result, track);

    expect(result.current.downloadFileName).toBe(
      "Tập 11 - Đấu La Đại Lục - Rophim",
    );
    await act(async () => {
      await result.current.executeDownload();
    });
    const { request } = mediaStartCall("video_source_3_download_media");
    expect(request.episodeId).toBe(EPISODE_ID);
    expect(request.destPath).toBe("");
  });

  it("falls back to track.title when epKey is missing", () => {
    const { result } = renderHook(() => useMenuDownload(t));
    const track = source3Track({
      title: "Tập 12",
      originalName: "Tập 12.mp4",
      showTitle: "Đấu La Đại Lục",
      source3: {
        showId: SHOW_ID,
        episodeId: EPISODE_ID,
        epKey: "",
        serverKey: "kk:vietsub",
        serverLabel: "KK - Vietsub",
      },
    });
    clickDownload(result, track);

    expect(result.current.downloadFileName).toBe(
      "Tập 12 - Đấu La Đại Lục - Rophim",
    );
  });

  it("falls back to epKey for the episode label when title is empty", async () => {
    const { result } = renderHook(() => useMenuDownload(t));
    const track = source3Track({
      title: "",
      originalName: "",
      showTitle: "Đấu La Đại Lục",
    });
    clickDownload(result, track);

    expect(result.current.downloadFileName).toBe(
      "Tập 11 - Đấu La Đại Lục - Rophim",
    );
    await act(async () => {
      await result.current.executeDownload();
    });
    const { request } = mediaStartCall("video_source_3_download_media");
    expect(request.episodeId).toBe(EPISODE_ID);
    expect(request.showTitle).toBe("Đấu La Đại Lục");
  });

  it("sends the configured download speed for Rophim", async () => {
    setMediaDownloadSpeed("fast");
    const { result } = renderHook(() => useMenuDownload(t));
    clickDownload(result, source3Track());

    await act(async () => {
      await result.current.executeDownload();
    });
    const { request } = mediaStartCall("video_source_3_download_media");
    expect(request.speed).toBe("fast");
    expect("cooldown" in request).toBe(false);
  });

  it("honors a user-edited filename through destPath", async () => {
    const { result } = renderHook(() => useMenuDownload(t));
    clickDownload(result, source3Track());
    act(() => {
      result.current.setDownloadFileName("Custom Rophim Episode");
    });

    await act(async () => {
      await result.current.executeDownload();
    });
    expect(mockedJoin).toHaveBeenCalledWith(
      "C:\\Downloads",
      "Custom Rophim Episode",
    );
    const { request } = mediaStartCall("video_source_3_download_media");
    expect(request.destPath).toBe("C:\\Downloads\\Custom Rophim Episode");
  });

  it("rejects missing episode metadata and maps database errors through the existing error copy", async () => {
    const { result } = renderHook(() => useMenuDownload(t));
    const broken = source3Track();
    broken.source3 = {
      showId: SHOW_ID,
      episodeId: "",
      epKey: "11",
      serverKey: "kk:vietsub",
      serverLabel: "KK - Vietsub",
    };
    clickDownload(result, broken);
    await act(async () => {
      await result.current.executeDownload();
    });
    expect(result.current.downloadMessageKind).toBe("error");
    expect(result.current.downloadMessage).toBe(
      "Couldn't prepare this video for download. Try again in a moment.",
    );
    expect(
      mockedInvoke.mock.calls.some(
        (call) => call[0] === "video_source_3_download_media",
      ),
    ).toBe(false);

    mockSource3Invoke({
      video_source_3_download_media: () =>
        Promise.reject(
          new Error("media_unavailable: source3 episode not in registry"),
        ),
    });
    const second = renderHook(() => useMenuDownload(t));
    clickDownload(second.result, source3Track());
    await act(async () => {
      await second.result.current.executeDownload();
    });
    expect(second.result.current.downloadMessageKind).toBe("error");
    expect(second.result.current.downloadMessage).toBe(
      "Couldn't prepare this video for download. Try again in a moment.",
    );
  });

  it("reports invalid_path and skips the command when register_download_path fails", async () => {
    mockSource3Invoke({
      register_download_path: () =>
        Promise.reject(new Error("system directory not allowed")),
    });
    const { result } = renderHook(() => useMenuDownload(t));
    clickDownload(result, source3Track());
    await act(async () => {
      await result.current.executeDownload();
    });
    expect(result.current.downloadMessageKind).toBe("error");
    expect(result.current.downloadMessage).toBe(
      "The destination folder can't be used. Choose another folder and try again.",
    );
    expect(
      mockedInvoke.mock.calls.some(
        (call) => call[0] === "video_source_3_download_media",
      ),
    ).toBe(false);
  });

  it("keeps the hidden gate guard: with the gate off it refuses and never invokes a command", async () => {
    localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "false");
    const { result } = renderHook(() => useMenuDownload(t));
    clickDownload(result, source3Track());

    expect(result.current.showDownloadDialog).toBe(false);
    expect(result.current.downloadMessage).not.toBeNull();
    await act(async () => {
      await result.current.executeDownload();
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
  });
});
