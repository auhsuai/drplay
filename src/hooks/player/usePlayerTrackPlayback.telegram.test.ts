// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../../types";
import { usePlayerTrackPlayback } from "./usePlayerTrackPlayback";
import { PLAYER_STOP_EVENT } from "./usePlayerLifecycle";
import { usePlayerStore } from "../../store/playerStore";
import { getValidToken } from "../../utils/apiClient";
import { recordPlay } from "../../utils/history";
import { getTrackMetadata } from "../../utils/metadata";
import { prefetchTrackInServiceWorker } from "../../utils/swPrefetch";
import { showErrorToast } from "../../utils/simpleToast";
import { getWatchResumeStart } from "../../utils/watchResume";
import { __resetPlaybackIntentForTests } from "./playbackIntent";
import { clearRestoreResume } from "./restoreResume";
import { __resetPlaybackTimingForTests } from "../../lib/playbackTiming";
import type { BufferedSnapshot } from "../../utils/telegram";

type Handler = (payload: unknown) => void;

const audioMock = vi.hoisted(() => {
  const handlers = new Map<string, Set<Handler>>();
  return {
    handlers,
    on: vi.fn((event: string, handler: Handler) => {
      let set = handlers.get(event);
      if (!set) {
        set = new Set();
        handlers.set(event, set);
      }
      set.add(handler);
      return () => {
        handlers.get(event)?.delete(handler);
      };
    }),
    release: vi.fn(),
    playTrack: vi.fn(),
    getCurrentTrackId: vi.fn<() => string | null>(() => null),
    getBuffered: vi.fn<() => BufferedSnapshot>(() => ({
      duration: 100,
      currentTime: 10,
      buffered: {
        length: 1,
        start: () => 0,
        end: () => 40,
      },
    })),
  };
});

function emitAudio(event: string, payload?: unknown): void {
  for (const handler of [...(audioMock.handlers.get(event) ?? [])]) {
    handler(payload);
  }
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

vi.mock("../../db/kv", () => ({
  set: vi.fn(() => Promise.resolve()),
}));

vi.mock("tauri-plugin-keepawake-api", () => ({
  start: vi.fn(() => Promise.resolve()),
  stop: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../utils/history", () => ({
  recordPlay: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../utils/metadata", () => ({
  getTrackMetadata: vi.fn(() => Promise.resolve({ duration: 200 })),
  metadataCache: new Map(),
}));

vi.mock("../../utils/apiClient", () => ({
  getValidToken: vi.fn(() => Promise.resolve("test-token")),
}));

vi.mock("../../utils/streamPrefetcher", () => ({
  getPrefetchedStreamUrl: vi.fn(() => undefined),
  buildStreamUrl: vi.fn((id: string) => `/drive-stream/${id}`),
}));

vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
}));

vi.mock("../../utils/swPrefetch", () => ({
  prefetchTrackInServiceWorker: vi.fn(),
}));

vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../utils/watchResume", () => ({
  getWatchResumeStart: vi.fn(),
}));

vi.mock("../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

const invokeMock = vi.mocked(invoke);
const mockedGetValidToken = vi.mocked(getValidToken);

function makeTelegramTrack(
  messageId: number,
  overrides: Partial<Track> = {},
): Track {
  return {
    id: `-1001:${String(messageId)}`,
    source: "telegram",
    title: `TG Song ${String(messageId)}`,
    artist: "TG Artist",
    streamUrl: "",
    originalName: "Song.flac",
    ...overrides,
  };
}

function makeManifestTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "tgmanifest:-1001:77",
    source: "telegram",
    title: "movie.mkv",
    artist: "",
    streamUrl: "",
    originalName: "movie.mkv",
    size: 30,
    telegramManifest: {
      peerId: "-1001",
      messageId: 77,
      status: "ok",
      partCount: 2,
      okCount: 2,
      missingCount: 0,
      corruptCount: 0,
      parts: [
        { messageId: 50, size: 10 },
        { messageId: 51, size: 20 },
      ],
    },
    ...overrides,
  };
}

function makeDriveTrack(id: string): Track {
  return {
    id,
    title: `Drive ${id}`,
    artist: "Drive Artist",
    streamUrl: "",
    originalName: "drive.mp3",
  };
}

function renderPlayback(accessToken: string | null) {
  const updateQueueContext = vi.fn((track: Track, contextQueue?: Track[]) => {
    if (contextQueue && contextQueue.length > 0) {
      usePlayerStore.setState({ playbackQueue: contextQueue });
    }
    return track;
  });
  const utils = renderHook(() =>
    usePlayerTrackPlayback(accessToken, { updateQueueContext }),
  );
  return { ...utils, updateQueueContext };
}

function invokeCalls(command: string): Array<Record<string, unknown>> {
  return (
    invokeMock.mock.calls as unknown as Array<
      [string, Record<string, unknown> | undefined]
    >
  )
    .filter((call) => call[0] === command)
    .map((call) => call[1] ?? {});
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetPlaybackIntentForTests();
  __resetPlaybackTimingForTests();
  clearRestoreResume();
  audioMock.handlers.clear();
  audioMock.getCurrentTrackId.mockReturnValue(null);
  vi.mocked(getValidToken).mockResolvedValue("test-token");
  vi.mocked(getWatchResumeStart).mockResolvedValue(undefined);
  invokeMock.mockImplementation((command: string) => {
    if (command === "telegram_transfer_prepare") {
      return Promise.resolve({
        peerId: "-1001",
        messageId: 10,
        size: 12345,
        fileName: "Song.flac",
        durationSecs: 180,
        bitrateBps: 320000,
        mimeType: "audio/flac",
      });
    }
    return Promise.resolve(undefined);
  });
  usePlayerStore.setState({
    currentTrack: null,
    loadNonce: 0,
    isPlaying: false,
    isDownloading: false,
    playMode: "normal",
    originalQueue: [],
    playbackQueue: [],
    brokenTrackIds: [],
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("usePlayerTrackPlayback — Telegram tracks", () => {
  it("plays a Telegram track without a Google token and prepares/sets playback", async () => {
    const { result } = renderPlayback(null);
    const track = makeTelegramTrack(10);

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });

    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(invokeCalls("telegram_transfer_prepare")).toEqual([
      { peerId: "-1001", messageId: 10 },
    ]);
    expect(invokeCalls("telegram_set_playback")).toEqual([
      { peerId: "-1001", messageId: 10 },
    ]);
    const state = usePlayerStore.getState();
    expect(state.currentTrack).toMatchObject({
      id: "-1001:10",
      source: "telegram",
      streamUrl: "tg-stream://-1001/10",
      restoreDuration: 180,
    });
    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "-1001:10",
        streamUrl: "tg-stream://-1001/10",
      }),
      undefined,
    );
    expect(recordPlay).toHaveBeenCalledWith(
      expect.objectContaining({ id: "-1001:10" }),
    );
  });

  it("plays a Telegram video document track through the same tg playback route", async () => {
    const { result } = renderPlayback(null);
    const track = makeTelegramTrack(42, {
      title: "One Piece_0001_HD.mkv",
      artist: "",
      originalName: "One Piece_0001_HD.mkv",
      size: 310_000_000,
    });

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });

    expect(invokeCalls("telegram_transfer_prepare")).toEqual([
      { peerId: "-1001", messageId: 42 },
    ]);
    expect(invokeCalls("telegram_set_playback")).toEqual([
      { peerId: "-1001", messageId: 42 },
    ]);
    expect(showErrorToast).not.toHaveBeenCalled();
    const state = usePlayerStore.getState();
    expect(state.currentTrack).toMatchObject({
      id: "-1001:42",
      source: "telegram",
      originalName: "One Piece_0001_HD.mkv",
      streamUrl: "tg-stream://-1001/42",
    });
    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
  });

  it("skips Drive metadata after first-audio for Telegram and prefetches Telegram next track", async () => {
    const { result } = renderPlayback(null);
    const current = makeTelegramTrack(10);
    const next = makeTelegramTrack(11);

    await act(async () => {
      await result.current.handlePlayTrack(current, [current, next]);
    });

    await act(async () => {
      emitAudio("first-audio", undefined);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(getTrackMetadata).not.toHaveBeenCalled();
    expect(prefetchTrackInServiceWorker).not.toHaveBeenCalled();
    expect(invokeCalls("telegram_prefetch_track")).toEqual([
      { peerId: "-1001", messageId: 11 },
    ]);
  });

  it("does NOT SW-prefetch a Drive next track: mpv reads the Rust proxy, not the WebView byte cache", async () => {
    const { result } = renderPlayback(null);
    const current = makeTelegramTrack(10);
    const next = makeDriveTrack("drive-next");

    await act(async () => {
      await result.current.handlePlayTrack(current, [current, next]);
    });
    await act(async () => {
      emitAudio("first-audio", undefined);
      await Promise.resolve();
    });

    expect(prefetchTrackInServiceWorker).not.toHaveBeenCalled();
    expect(invokeCalls("telegram_prefetch_track")).toEqual([]);
  });

  it("prefetches a Telegram next track even when the current track is Drive", async () => {
    const { result } = renderPlayback("test-token");
    const current = makeDriveTrack("drive-current");
    const next = makeTelegramTrack(12);

    await act(async () => {
      await result.current.handlePlayTrack(current, [current, next]);
    });
    await act(async () => {
      emitAudio("first-audio", undefined);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(prefetchTrackInServiceWorker).not.toHaveBeenCalled();
    expect(invokeCalls("telegram_prefetch_track")).toEqual([
      { peerId: "-1001", messageId: 12 },
    ]);
  });

  it("maps Telegram prepare failures to playback_failed without committing", async () => {
    invokeMock.mockImplementation((command: string) => {
      if (command === "telegram_transfer_prepare") {
        return Promise.reject(
          Object.assign(new Error("file_not_found"), {
            code: "file_not_found",
          }),
        );
      }
      return Promise.resolve(undefined);
    });
    const { result } = renderPlayback(null);

    await act(async () => {
      await result.current.handlePlayTrack(makeTelegramTrack(10));
    });

    expect(showErrorToast).toHaveBeenCalledWith("player.playback_failed");
    expect(usePlayerStore.getState().currentTrack).toBeNull();
    expect(usePlayerStore.getState().isDownloading).toBe(false);
    expect(audioMock.playTrack).not.toHaveBeenCalled();
  });

  it("clears Telegram playback when switching to a Drive track and on stop", async () => {
    const { result } = renderPlayback("test-token");
    const tg = makeTelegramTrack(10);
    const drive = makeDriveTrack("drive-1");

    await act(async () => {
      await result.current.handlePlayTrack(tg, [tg]);
    });
    expect(invokeCalls("telegram_set_playback")).toHaveLength(1);

    await act(async () => {
      await result.current.handlePlayTrack(drive, [drive]);
    });
    expect(invokeCalls("telegram_clear_playback")).toHaveLength(1);

    await act(async () => {
      await result.current.handlePlayTrack(tg, [tg]);
    });
    act(() => {
      window.dispatchEvent(new Event(PLAYER_STOP_EVENT));
    });
    expect(invokeCalls("telegram_clear_playback")).toHaveLength(2);
  });

  it("plays a valid split-copy manifest track without calling per-message Telegram prepare", async () => {
    const { result } = renderPlayback(null);
    const track = makeManifestTrack();

    await act(async () => {
      await result.current.handlePlayTrack(track, [track]);
    });

    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(invokeCalls("telegram_transfer_prepare")).toEqual([]);
    expect(invokeCalls("telegram_set_playback")).toEqual([]);
    expect(showErrorToast).not.toHaveBeenCalled();
    const state = usePlayerStore.getState();
    expect(state.currentTrack).toMatchObject({
      id: "tgmanifest:-1001:77",
      source: "telegram",
      streamUrl: "tg-stream://-1001/77",
      telegramManifest: {
        peerId: "-1001",
        messageId: 77,
        status: "ok",
      },
    });
    expect(state.currentTrack?.telegramManifest?.parts).toEqual([
      { messageId: 50, size: 10 },
      { messageId: 51, size: 20 },
    ]);
    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "tgmanifest:-1001:77" }),
      undefined,
    );
    expect(recordPlay).toHaveBeenCalledWith(
      expect.objectContaining({ id: "tgmanifest:-1001:77" }),
    );
  });

  it("still refuses a manifest track whose parts are missing or incomplete", async () => {
    const { result } = renderPlayback(null);
    const missingParts = makeManifestTrack({
      telegramManifest: {
        peerId: "-1001",
        messageId: 77,
        status: "ok",
        partCount: 2,
        okCount: 2,
        missingCount: 0,
        corruptCount: 0,
      },
    });
    await act(async () => {
      await result.current.handlePlayTrack(missingParts);
    });
    expect(showErrorToast).toHaveBeenCalledWith("telegram.manifest.play_unavailable_ok");
    expect(usePlayerStore.getState().currentTrack).toBeNull();
    expect(audioMock.playTrack).not.toHaveBeenCalled();

    vi.mocked(showErrorToast).mockClear();
    const incomplete = makeManifestTrack({
      telegramManifest: {
        peerId: "-1001",
        messageId: 77,
        status: "incomplete",
        partCount: 2,
        okCount: 1,
        missingCount: 1,
        corruptCount: 0,
        parts: [
          { messageId: 50, size: 10 },
          { messageId: 51, size: 20 },
        ],
      },
    });
    await act(async () => {
      await result.current.handlePlayTrack(incomplete);
    });
    expect(showErrorToast).toHaveBeenCalledWith({
      missing: 1,
      corrupt: 0,
    });
    expect(usePlayerStore.getState().currentTrack).toBeNull();
    expect(audioMock.playTrack).not.toHaveBeenCalled();
  });

  it("does not report terminal near-EOF buffer or buffer while playback is stopped", async () => {
    const { result } = renderPlayback(null);
    const tg = makeTelegramTrack(10);
    await act(async () => {
      await result.current.handlePlayTrack(tg, [tg]);
    });
    audioMock.getCurrentTrackId.mockReturnValue(tg.id);
    invokeMock.mockClear();

    audioMock.getBuffered.mockReturnValueOnce({
      duration: 100,
      currentTime: 100,
      buffered: { length: 1, start: () => 0, end: () => 100 },
    });
    await act(async () => {
      emitAudio("timeupdate", { currentTime: 100, duration: 100 });
      await Promise.resolve();
    });
    expect(invokeCalls("telegram_report_buffer")).toEqual([]);

    usePlayerStore.setState({ isPlaying: false });
    await act(async () => {
      emitAudio("timeupdate", { currentTime: 10, duration: 100 });
      await Promise.resolve();
    });
    expect(invokeCalls("telegram_report_buffer")).toEqual([]);
  });

  it("reports buffer ahead for the current Telegram track only", async () => {
    const { result } = renderPlayback(null);
    const tg = makeTelegramTrack(10);
    await act(async () => {
      await result.current.handlePlayTrack(tg, [tg]);
    });
    audioMock.getCurrentTrackId.mockReturnValue(tg.id);

    await act(async () => {
      emitAudio("timeupdate", { currentTime: 10, duration: 100 });
      await Promise.resolve();
    });
    expect(invokeCalls("telegram_report_buffer")).toEqual([
      { bufferAheadSecs: 30 },
    ]);

    invokeMock.mockClear();
    const drive = makeDriveTrack("drive-1");
    await act(async () => {
      await result.current.handlePlayTrack(drive, [drive]);
    });
    audioMock.getCurrentTrackId.mockReturnValue(drive.id);
    await act(async () => {
      emitAudio("timeupdate", { currentTime: 10, duration: 100 });
      await Promise.resolve();
    });
    expect(invokeCalls("telegram_report_buffer")).toEqual([]);
  });
});
