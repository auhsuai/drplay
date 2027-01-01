// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MouseEvent } from "react";
import type { Track } from "../types";
import { useMenuDownload, type FileDownloadResult } from "./useMenuDownload";
import type { FileDownloadProgressEvent } from "../utils/fileDownload";
import { buildHhpandaDownloadCandidates } from "../utils/hhpandaPlayback";
import {
  HHPANDA_GATE_ENABLED_KEY,
  HHPANDA_PREFERENCES_KEY,
  MEDIA_DOWNLOAD_COOLDOWN_KEY,
} from "../utils/storageKeys";
import { setMediaDownloadCooldown } from "../utils/mediaDownloadCooldown";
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

function hhpandaTrack(overrides: Partial<Track> = {}): Track {
  return makeTrack({
    id: "hhpanda:tien-nghich:tap-1",
    source: "hhpanda",
    title: "Tập 1",
    artist: "Vietsub",
    originalName: "Tập 1.mp4",
    streamUrl: "",
    parentName: "Tiên Nghịch",
    hhpanda: {
      slug: "tien-nghich",
      ep: "tap-1",
      sources: [
        { sv: 1, id: "p1" },
        { sv: 2, id: "p2" },
      ],
    },
    ...overrides,
  });
}

function stpTrack(overrides: Partial<Track> = {}): Track {
  return makeTrack({
    id: "stp:conan:tap-5",
    source: "sieutamphim",
    title: "Tập 5",
    artist: "hx",
    originalName: "Tập 5.mp4",
    streamUrl: "",
    parentName: "Conan",
    stp: {
      slug: "conan",
      ep: "tap-5",
      servers: ["hx", "kp"],
      hasHx: true,
      hasKp: true,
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

function mockMediaInvoke(
  overrides: Partial<Record<string, () => Promise<unknown>>> = {},
): void {
  mockedInvoke.mockImplementation((cmd: string) => {
    const override = overrides[cmd];
    if (override) return override();
    if (cmd === "register_download_path") return Promise.resolve(undefined);
    if (cmd === "file_download_free_space")
      return Promise.resolve(1_000_000_000);
    if (cmd === "video_source_1_download_media") {
      return Promise.resolve({
        path: "C:\\Downloads\\Tập 1 - Tiên Nghịch - HHPanda.ts",
        size: 2048,
        resumed: false,
      });
    }
    if (cmd === "video_source_2_download_media") {
      return Promise.resolve({
        path: "C:\\Downloads\\Tập 5 - Conan - SieuTamPhim.mp4",
        size: 4096,
        resumed: false,
      });
    }
    return Promise.resolve(undefined);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  MockChannel.instances = [];
  localStorage.clear();
  localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "true");
  mockedGetValidToken.mockResolvedValue("test-token");
  mockedFetchWithAuth.mockResolvedValue({
    ok: true,
    json: () => Promise.resolve({ size: "12345", md5Checksum: "abc" }),
  } as unknown as Response);
  mockedGetEffectiveDownloadPath.mockResolvedValue("C:\\Downloads");
  mockedGetCustomDownloadPath.mockReturnValue(null);
  mockedOpen.mockResolvedValue("C:\\Music");
  mockedJoin.mockImplementation((dir: string, file: string) =>
    Promise.resolve(`${dir}\\${file}`),
  );
  mockMediaInvoke();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("useMenuDownload HHPanda episode flow", () => {
  it("downloads an HHPanda episode through video_source_1_download_media (not a Drive download)", async () => {
    const result = await runDownload(hhpandaTrack());

    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(mockedFetchWithAuth).not.toHaveBeenCalled();
    expect(mockedOpen).not.toHaveBeenCalled();
    expect(mockedGetEffectiveDownloadPath).toHaveBeenCalledTimes(1);
    expect(mockedInvoke.mock.calls).toContainEqual([
      "register_download_path",
      { path: "C:\\Downloads" },
    ]);
    expect(
      mockedInvoke.mock.calls.some((c) => c[0] === "start_file_download"),
    ).toBe(false);

    const { request, channel } = mediaStartCall(
      "video_source_1_download_media",
    );
    expect(request).toMatchObject({
      destPath: "C:\\Downloads\\Tập 1 - Tiên Nghịch - HHPanda",
      candidates: [
        { episodeId: "p1", quality: "4k" },
        { episodeId: "p1", quality: "1080" },
        { episodeId: "p2", quality: "4k" },
        { episodeId: "p2", quality: "1080" },
      ],
    });
    expect(typeof request.downloadId).toBe("string");
    expect(request.downloadId).not.toBe("");
    expect("token" in request).toBe(false);
    expect("slug" in request).toBe(false);
    expect(channel).toBeInstanceOf(MockChannel);

    expect(result.current.downloadMessage).toBe(
      "Saved to: C:\\Downloads\\Tập 1 - Tiên Nghịch - HHPanda.ts",
    );
    expect(result.current.downloadMessageKind).toBe("success");
    expect(result.current.showDownloadDialog).toBe(false);
  });

  it("builds the default filename from episode, show and source", () => {
    const { result } = renderHook(() => useMenuDownload(t));
    act(() => {
      result.current.handleDownloadClick(
        { stopPropagation: () => {} } as unknown as MouseEvent,
        hhpandaTrack(),
        () => {},
      );
    });
    expect(result.current.downloadFileName).toBe(
      "Tập 1 - Tiên Nghịch - HHPanda",
    );
  });

  it("sends candidates in stored source/quality preference order", async () => {
    localStorage.setItem(
      HHPANDA_PREFERENCES_KEY,
      JSON.stringify({
        v: 1,
        prefs: { "tien-nghich": { sv: 2, quality: "1080" } },
      }),
    );

    await runDownload(hhpandaTrack());

    const { request } = mediaStartCall("video_source_1_download_media");
    const candidates = request.candidates as Array<Record<string, unknown>>;
    expect(candidates[0]).toEqual({ episodeId: "p2", quality: "1080" });
    expect(candidates[1]).toEqual({ episodeId: "p2", quality: "4k" });
  });

  it("strips a typed media extension before handing the base path to Rust", async () => {
    const { result } = renderHook(() => useMenuDownload(t));
    act(() => {
      result.current.handleDownloadClick(
        { stopPropagation: () => {} } as unknown as MouseEvent,
        hhpandaTrack(),
        () => {},
      );
    });
    act(() => {
      result.current.setDownloadFileName("My Episode.mp4");
    });
    await act(async () => {
      await result.current.executeDownload();
    });
    const { request } = mediaStartCall("video_source_1_download_media");
    expect(mockedJoin).toHaveBeenCalledWith("C:\\Downloads", "My Episode.mp4");
    expect(request.destPath).toBe("C:\\Downloads\\My Episode.mp4");
  });

  it("refuses an HHPanda episode when the gate is off without opening the dialog", async () => {
    localStorage.setItem(HHPANDA_GATE_ENABLED_KEY, "false");
    const { result } = renderHook(() => useMenuDownload(t));
    act(() => {
      result.current.handleDownloadClick(
        { stopPropagation: () => {} } as unknown as MouseEvent,
        hhpandaTrack(),
        () => {},
      );
    });
    expect(result.current.showDownloadDialog).toBe(false);
    expect(result.current.downloadMessageKind).toBe("error");
    expect(result.current.downloadMessage).toBeTruthy();

    await act(async () => {
      await result.current.executeDownload();
    });
    expect(
      mockedInvoke.mock.calls.some(
        (c) => c[0] === "video_source_1_download_media",
      ),
    ).toBe(false);
  });

  it("reports missing episode metadata instead of silently doing nothing", async () => {
    const broken = hhpandaTrack({
      id: "hhpanda:tien-nghich:tap-1",
      source: "hhpanda",
      hhpanda: undefined,
    });
    const result = await runDownload(broken);
    expect(
      mockedInvoke.mock.calls.some(
        (c) => c[0] === "video_source_1_download_media",
      ),
    ).toBe(false);
    expect(result.current.downloadMessageKind).toBe("error");
    expect(result.current.downloadMessage).toBeTruthy();
  });

  it("reports invalid_path and does not start when the destination cannot be registered", async () => {
    mockMediaInvoke({
      register_download_path: () =>
        Promise.reject(new Error("system directory not allowed")),
    });
    const result = await runDownload(hhpandaTrack());
    expect(result.current.downloadMessageKind).toBe("error");
    expect(result.current.downloadMessage).toBe(
      "The destination folder can't be used. Choose another folder and try again.",
    );
    expect(
      mockedInvoke.mock.calls.some(
        (c) => c[0] === "video_source_1_download_media",
      ),
    ).toBe(false);
  });

  it("maps media_unavailable and unsupported_format failures to localised toasts", async () => {
    mockMediaInvoke({
      video_source_1_download_media: () =>
        Promise.reject(new Error("media_unavailable: no playable source")),
    });
    const unavailable = await runDownload(hhpandaTrack());
    expect(unavailable.current.downloadMessageKind).toBe("error");
    expect(unavailable.current.downloadMessage).toBe(
      "Couldn't prepare this video for download. Try again in a moment.",
    );

    mockMediaInvoke({
      video_source_1_download_media: () =>
        Promise.reject(new Error("unsupported_format: SAMPLE-AES")),
    });
    const unsupported = await runDownload(hhpandaTrack());
    expect(unsupported.current.downloadMessageKind).toBe("error");
    expect(unsupported.current.downloadMessage).toBe(
      "This video's format isn't supported for download.",
    );
  });
});

describe("useMenuDownload SieuTamPhim episode flow", () => {
  it("downloads an STP episode through video_source_2_download_media with showId/ep only", async () => {
    const result = await runDownload(stpTrack());

    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(mockedFetchWithAuth).not.toHaveBeenCalled();
    expect(mockedOpen).not.toHaveBeenCalled();
    expect(mockedInvoke.mock.calls).toContainEqual([
      "register_download_path",
      { path: "C:\\Downloads" },
    ]);
    expect(
      mockedInvoke.mock.calls.some((c) => c[0] === "start_file_download"),
    ).toBe(false);

    const { request, channel } = mediaStartCall(
      "video_source_2_download_media",
    );
    expect(request).toMatchObject({
      showId: "conan",
      ep: "tap-5",
      destPath: "C:\\Downloads\\Tập 5 - Conan - SieuTamPhim",
    });
    expect("server" in request).toBe(false);
    expect("quality" in request).toBe(false);
    expect(typeof request.downloadId).toBe("string");
    expect(channel).toBeInstanceOf(MockChannel);

    expect(result.current.downloadMessage).toBe(
      "Saved to: C:\\Downloads\\Tập 5 - Conan - SieuTamPhim.mp4",
    );
    expect(result.current.downloadMessageKind).toBe("success");
  });

  it("builds the default filename from episode, show and source", () => {
    const { result } = renderHook(() => useMenuDownload(t));
    act(() => {
      result.current.handleDownloadClick(
        { stopPropagation: () => {} } as unknown as MouseEvent,
        stpTrack(),
        () => {},
      );
    });
    expect(result.current.downloadFileName).toBe("Tập 5 - Conan - SieuTamPhim");
  });

  it("routes pause/resume/cancel through the shared file_download commands with the same downloadId", async () => {
    let rejectStart: (err: unknown) => void = () => {};
    mockMediaInvoke({
      video_source_2_download_media: () =>
        new Promise<FileDownloadResult>((_resolve, reject) => {
          rejectStart = reject;
        }),
    });
    const { result } = renderHook(() => useMenuDownload(t));
    act(() => {
      result.current.handleDownloadClick(
        { stopPropagation: () => {} } as unknown as MouseEvent,
        stpTrack(),
        () => {},
      );
    });
    let pending: Promise<void> = Promise.resolve();
    act(() => {
      pending = result.current.executeDownload();
    });
    await flushChain();

    const { request, channel } = mediaStartCall(
      "video_source_2_download_media",
    );

    act(() => {
      channel.onmessage({
        stage: "downloading",
        downloadId: request.downloadId as string,
        downloaded: 1024,
        total: 4096,
        percent: 25,
        speedBytesPerSec: 512,
        paused: false,
      });
    });
    expect(result.current.downloadProgress).toMatchObject({
      downloaded: 1024,
      total: 4096,
      percent: 25,
      stage: "downloading",
    });

    act(() => {
      channel.onmessage({
        stage: "cooldown",
        downloadId: request.downloadId as string,
        remainingSecs: 25,
      });
    });
    expect(result.current.downloadProgress).toMatchObject({
      stage: "cooldown",
      cooldownRemainingSecs: 25,
    });

    await act(async () => {
      await result.current.pauseDownload();
    });
    expect(mockedInvoke.mock.calls).toContainEqual([
      "pause_file_download",
      { downloadId: request.downloadId },
    ]);
    expect(result.current.downloadPaused).toBe(true);

    await act(async () => {
      await result.current.resumeDownload();
    });
    expect(mockedInvoke.mock.calls).toContainEqual([
      "resume_file_download",
      { downloadId: request.downloadId },
    ]);
    expect(result.current.downloadPaused).toBe(false);

    await act(async () => {
      await result.current.cancelDownload();
    });
    expect(mockedInvoke.mock.calls).toContainEqual([
      "cancel_file_download",
      { downloadId: request.downloadId },
    ]);

    await act(async () => {
      rejectStart(new Error("cancelled: the download was cancelled"));
      await pending;
    });
    expect(result.current.downloadMessage).toBeNull();
    expect(result.current.showDownloadDialog).toBe(false);
  });
});

describe("useMenuDownload media download cooldown payload", () => {
  it("sends the explicit random 20–40s range by default for both sources", async () => {
    await runDownload(hhpandaTrack());
    expect(
      mediaStartCall("video_source_1_download_media").request.cooldown,
    ).toEqual({
      minSecs: 20,
      maxSecs: 40,
    });

    mockedInvoke.mockClear();
    await runDownload(stpTrack());
    expect(
      mediaStartCall("video_source_2_download_media").request.cooldown,
    ).toEqual({ minSecs: 20, maxSecs: 40 });
  });

  it("sends a fixed custom delay and a decimal range from storage", async () => {
    localStorage.setItem(
      MEDIA_DOWNLOAD_COOLDOWN_KEY,
      JSON.stringify({ mode: "custom", minSecs: 20.5, maxSecs: 20.5 }),
    );
    await runDownload(hhpandaTrack());
    expect(
      mediaStartCall("video_source_1_download_media").request.cooldown,
    ).toEqual({
      minSecs: 20.5,
      maxSecs: 20.5,
    });

    localStorage.setItem(
      MEDIA_DOWNLOAD_COOLDOWN_KEY,
      JSON.stringify({ mode: "custom", minSecs: 12.5, maxSecs: 30.5 }),
    );
    mockedInvoke.mockClear();
    await runDownload(stpTrack());
    expect(
      mediaStartCall("video_source_2_download_media").request.cooldown,
    ).toEqual({ minSecs: 12.5, maxSecs: 30.5 });
  });

  it("sends 0/0 for the off mode while still starting the command", async () => {
    localStorage.setItem(
      MEDIA_DOWNLOAD_COOLDOWN_KEY,
      JSON.stringify({ mode: "off" }),
    );
    await runDownload(hhpandaTrack());
    expect(
      mediaStartCall("video_source_1_download_media").request.cooldown,
    ).toEqual({
      minSecs: 0,
      maxSecs: 0,
    });
  });

  it("follows a reactive setting change between two downloads without remounting", async () => {
    const { result } = renderHook(() => useMenuDownload(t));
    const start = async (): Promise<void> => {
      act(() => {
        result.current.handleDownloadClick(
          { stopPropagation: () => {} } as unknown as MouseEvent,
          hhpandaTrack(),
          () => {},
        );
      });
      await act(async () => {
        await result.current.executeDownload();
      });
    };

    await start();
    expect(
      mediaStartCall("video_source_1_download_media").request.cooldown,
    ).toEqual({
      minSecs: 20,
      maxSecs: 40,
    });

    mockedInvoke.mockClear();
    act(() => {
      setMediaDownloadCooldown({
        mode: "custom",
        minSecs: 12.5,
        maxSecs: 30.5,
      });
    });
    await start();
    expect(
      mediaStartCall("video_source_1_download_media").request.cooldown,
    ).toEqual({
      minSecs: 12.5,
      maxSecs: 30.5,
    });
  });
});

describe("useMenuDownload web video filename", () => {
  it("sanitizes Windows-forbidden characters in the show title", async () => {
    await runDownload(hhpandaTrack({ parentName: "Tiên/Nghịch: Phần 2?" }));

    expect(
      mediaStartCall("video_source_1_download_media").request.destPath,
    ).toBe("C:\\Downloads\\Tập 1 - Tiên_Nghịch_ Phần 2_ - HHPanda");
  });

  it("falls back to showTitle when parentName is absent", async () => {
    const track = hhpandaTrack({ showTitle: "Thanh Gươm Diệt Quỷ" });
    delete track.parentName;
    await runDownload(track);

    expect(
      mediaStartCall("video_source_1_download_media").request.destPath,
    ).toBe("C:\\Downloads\\Tập 1 - Thanh Gươm Diệt Quỷ - HHPanda");
  });

  it("omits the show segment when neither parentName nor showTitle is present", async () => {
    const track = hhpandaTrack();
    delete track.parentName;
    await runDownload(track);

    expect(
      mediaStartCall("video_source_1_download_media").request.destPath,
    ).toBe("C:\\Downloads\\Tập 1 - HHPanda");
  });
});

describe("buildHhpandaDownloadCandidates", () => {
  it("returns the default sv1->sv2, 4k->1080 chain without a stored preference", () => {
    expect(buildHhpandaDownloadCandidates(hhpandaTrack())).toEqual([
      { episodeId: "p1", quality: "4k" },
      { episodeId: "p1", quality: "1080" },
      { episodeId: "p2", quality: "4k" },
      { episodeId: "p2", quality: "1080" },
    ]);
  });

  it("returns an empty list when the track has no HHPanda metadata", () => {
    expect(buildHhpandaDownloadCandidates(makeTrack())).toEqual([]);
    expect(
      buildHhpandaDownloadCandidates(hhpandaTrack({ hhpanda: undefined })),
    ).toEqual([]);
  });
});
