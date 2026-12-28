// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../types";
import { usePlayerStore } from "../store/playerStore";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  HhpandaPlaybackError,
  type HhpandaPlaybackSource,
} from "./hhpandaPlayback";
import { getHhpandaPreference } from "./hhpandaPreferences";

const mocks = vi.hoisted(() => ({
  switchHhpandaSource: vi.fn(),
  getCurrentHhpandaPlayback: vi.fn(),
  releaseHhpandaPlayback: vi.fn(),
  getCurrentTime: vi.fn(() => 12.5),
  reloadTrack: vi.fn(() => Promise.resolve()),
  showErrorToast: vi.fn(),
  captureError: vi.fn(),
}));

vi.mock("./hhpandaPlayback", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./hhpandaPlayback")>();
  return {
    ...actual,
    switchHhpandaSource: mocks.switchHhpandaSource,
    getCurrentHhpandaPlayback: mocks.getCurrentHhpandaPlayback,
    releaseHhpandaPlayback: mocks.releaseHhpandaPlayback,
  };
});

vi.mock("../lib/AudioController", () => ({
  AudioController: {
    getInstance: () => ({
      getCurrentTime: mocks.getCurrentTime,
      reloadTrack: mocks.reloadTrack,
    }),
  },
}));

vi.mock("./simpleToast", () => ({
  showErrorToast: mocks.showErrorToast,
  showSuccessToast: vi.fn(),
}));

vi.mock("./errorLog", () => ({ captureError: mocks.captureError }));

vi.mock("i18next", () => ({
  default: { t: (key: string) => key },
}));

import {
  __resetHhpandaSwitchForTests,
  isHhpandaSwitchBusy,
  switchHhpandaPlayback,
} from "./hhpandaPlaybackSwitch";

const STREAM_A = "http://127.0.0.1:45678/stream/cap-1/hh/sid-1/entry.m3u8";
const STREAM_B = "http://127.0.0.1:45678/stream/cap-1/hh/sid-2/entry.m3u8";
const TRACK_ID = "hhpanda:show-a:tap-1";

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: TRACK_ID,
    title: "Tập 1",
    artist: "Vietsub",
    streamUrl: STREAM_A,
    source: "hhpanda",
    mimeType: "video/mp4",
    originalName: "Tập 1.mp4",
    hhpanda: {
      slug: "show-a",
      ep: "tap-1",
      sources: [
        {
          sv: 1,
          postId: "101",
          href: "https://hhpanda.st/watch/a/tap-1-sv1.html",
        },
        {
          sv: 2,
          postId: "202",
          href: "https://hhpanda.st/watch/a/tap-1-sv2.html",
        },
      ],
    },
    ...overrides,
  };
}

function makePlayback(
  overrides: Partial<HhpandaPlaybackSource> = {},
): HhpandaPlaybackSource {
  return {
    trackId: TRACK_ID,
    postId: "101",
    ep: "tap-1",
    sv: 1,
    quality: "1080",
    engine: "pro",
    qtype: "pro",
    url: STREAM_A,
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetHhpandaSwitchForTests();
  localStorage.clear();
  setHhpandaGateEnabled(true);
  mocks.getCurrentTime.mockReturnValue(12.5);
  mocks.reloadTrack.mockResolvedValue(undefined);
  const track = makeTrack();
  usePlayerStore.setState({
    currentTrack: track,
    isPlaying: true,
    isDownloading: false,
    playbackQueue: [track],
    originalQueue: [track],
    playMode: "normal",
  });
  mocks.getCurrentHhpandaPlayback.mockReturnValue(makePlayback());
});

afterEach(() => {
  vi.useRealTimers();
});

describe("switchHhpandaPlayback", () => {
  it("ignores SieuTamPhim tracks even though the shared predicate includes them", async () => {
    const stpTrack: Track = {
      id: "stp:show-a:1",
      title: "Tập 1",
      artist: "",
      streamUrl: STREAM_B,
      source: "sieutamphim",
      stp: {
        slug: "show-a",
        ep: "1",
        servers: ["hx"],
        hasHx: true,
        hasKp: false,
      },
    };
    usePlayerStore.setState({
      currentTrack: stpTrack,
      isPlaying: true,
      playbackQueue: [stpTrack],
      originalQueue: [stpTrack],
    });
    mocks.getCurrentHhpandaPlayback.mockReturnValue(null);
    mocks.switchHhpandaSource.mockResolvedValue(
      makePlayback({ trackId: stpTrack.id, url: STREAM_A }),
    );

    const result = await switchHhpandaPlayback(stpTrack, { quality: "4k" });

    expect(result).toBeNull();
    expect(mocks.switchHhpandaSource).not.toHaveBeenCalled();
    expect(mocks.reloadTrack).not.toHaveBeenCalled();
  });

  it("switches while playing: updates streamUrl + queues, reloads at time-pos, keeps playing", async () => {
    const next = makePlayback({
      postId: "202",
      sv: 2,
      quality: "4k",
      engine: "vip4kv2",
      qtype: "vip4kv2",
      url: STREAM_B,
    });
    mocks.switchHhpandaSource.mockResolvedValue(next);

    const track = makeTrack();
    const result = await switchHhpandaPlayback(track, {
      sv: 2,
      quality: "4k",
    });

    expect(result).toEqual(next);
    const call = mocks.switchHhpandaSource.mock.calls[0] as
      [Track, { sv: number; quality: string; signal: AbortSignal }] | undefined;
    expect(call?.[0]).toBe(track);
    expect(call?.[1].sv).toBe(2);
    expect(call?.[1].quality).toBe("4k");
    expect(call?.[1].signal).toBeInstanceOf(AbortSignal);
    const state = usePlayerStore.getState();
    expect(state.currentTrack?.streamUrl).toBe(STREAM_B);
    expect(state.playbackQueue[0]?.streamUrl).toBe(STREAM_B);
    expect(state.originalQueue[0]?.streamUrl).toBe(STREAM_B);
    expect(mocks.reloadTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: TRACK_ID, streamUrl: STREAM_B }),
      12.5,
      false,
    );
    expect(mocks.showErrorToast).not.toHaveBeenCalled();
    expect(isHhpandaSwitchBusy()).toBe(false);
    expect(getHhpandaPreference("show-a")).toMatchObject({
      sv: 2,
      quality: "4k",
    });
    expect(getHhpandaPreference("show-a")?.updatedAt).toEqual(
      expect.any(String),
    );
  });

  it("keeps paused playback paused at the saved time-pos", async () => {
    usePlayerStore.setState({ isPlaying: false });
    const next = makePlayback({ sv: 2, url: STREAM_B });
    mocks.switchHhpandaSource.mockResolvedValue(next);

    await switchHhpandaPlayback(makeTrack(), { sv: 2, quality: "1080" });

    expect(mocks.reloadTrack).toHaveBeenCalledWith(
      expect.objectContaining({ streamUrl: STREAM_B }),
      12.5,
      true,
    );
  });

  it("resolves the other axis from current state and defaults to 4K / first sv", async () => {
    const next = makePlayback({ sv: 2 });
    mocks.switchHhpandaSource.mockResolvedValue(next);
    await switchHhpandaPlayback(makeTrack(), { sv: 2 });
    expect(mocks.switchHhpandaSource).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ sv: 2, quality: "1080" }),
    );

    vi.clearAllMocks();
    usePlayerStore.setState({ currentTrack: makeTrack(), isPlaying: true });
    mocks.getCurrentHhpandaPlayback.mockReturnValue(null);
    mocks.switchHhpandaSource.mockResolvedValue(next);
    await switchHhpandaPlayback(makeTrack(), { quality: "4k" });
    expect(mocks.switchHhpandaSource).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ sv: 1, quality: "4k" }),
    );

    vi.clearAllMocks();
    localStorage.clear();
    setHhpandaGateEnabled(true);
    usePlayerStore.setState({ currentTrack: makeTrack(), isPlaying: true });
    mocks.getCurrentHhpandaPlayback.mockReturnValue(null);
    mocks.switchHhpandaSource.mockResolvedValue(
      makePlayback({ sv: 2, quality: "4k", url: STREAM_B }),
    );
    await switchHhpandaPlayback(makeTrack(), { sv: 2 });
    expect(mocks.switchHhpandaSource).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ sv: 2, quality: "4k" }),
    );
    expect(getHhpandaPreference("show-a")).toMatchObject({
      sv: 2,
      quality: "4k",
    });
  });

  it("stores the effective sv + quality after a successful switch (Thuyết Minh 1080)", async () => {
    const next = makePlayback({
      sv: 2,
      quality: "1080",
      postId: "202",
      url: STREAM_B,
    });
    mocks.switchHhpandaSource.mockResolvedValue(next);

    await switchHhpandaPlayback(makeTrack(), { sv: 2, quality: "1080" });

    expect(getHhpandaPreference("show-a")).toMatchObject({
      sv: 2,
      quality: "1080",
    });
  });

  it("does not store a preference when the switch fails", async () => {
    mocks.switchHhpandaSource.mockRejectedValue(
      new HhpandaPlaybackError(
        "command",
        "quality_unavailable",
        "quality_unavailable",
      ),
    );

    const result = await switchHhpandaPlayback(makeTrack(), {
      sv: 2,
      quality: "1080",
    });

    expect(result).toBeNull();
    expect(getHhpandaPreference("show-a")).toBeNull();
  });

  it("derives the desired quality from qtype when the session used auto", async () => {
    mocks.getCurrentHhpandaPlayback.mockReturnValue(
      makePlayback({ sv: 1, quality: "auto", qtype: "vip4kv2" }),
    );
    const next = makePlayback({
      sv: 2,
      quality: "4k",
      qtype: "vip4kv2",
      url: STREAM_B,
    });
    mocks.switchHhpandaSource.mockResolvedValue(next);

    await switchHhpandaPlayback(makeTrack(), { sv: 2 });

    expect(mocks.switchHhpandaSource).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ sv: 2, quality: "4k" }),
    );
  });

  it("no-ops when the chosen option is already current", async () => {
    const current = makePlayback();
    mocks.getCurrentHhpandaPlayback.mockReturnValue(current);

    const result = await switchHhpandaPlayback(makeTrack(), {
      sv: 1,
      quality: "1080",
    });

    expect(result).toBe(current);
    expect(mocks.switchHhpandaSource).not.toHaveBeenCalled();
    expect(mocks.reloadTrack).not.toHaveBeenCalled();
  });

  it("keeps the old stream, shows an i18n toast, logs without secrets and resets busy on failure", async () => {
    mocks.switchHhpandaSource.mockRejectedValue(
      new HhpandaPlaybackError(
        "command",
        "quality_unavailable [resolve]: upstream https://secret.example",
        "quality_unavailable",
      ),
    );

    const result = await switchHhpandaPlayback(makeTrack(), {
      sv: 2,
      quality: "4k",
    });

    expect(result).toBeNull();
    const state = usePlayerStore.getState();
    expect(state.currentTrack?.streamUrl).toBe(STREAM_A);
    expect(state.playbackQueue[0]?.streamUrl).toBe(STREAM_A);
    expect(mocks.reloadTrack).not.toHaveBeenCalled();
    expect(mocks.releaseHhpandaPlayback).not.toHaveBeenCalled();
    expect(mocks.showErrorToast).toHaveBeenCalledWith(
      "hhpanda.playback.quality_unavailable",
    );
    const logged = JSON.stringify(mocks.captureError.mock.calls);
    expect(logged).toContain("quality_unavailable");
    expect(logged).not.toContain("secret.example");
    expect(isHhpandaSwitchBusy()).toBe(false);

    // retry after failure is allowed
    const next = makePlayback({ sv: 2, url: STREAM_B });
    mocks.switchHhpandaSource.mockResolvedValue(next);
    await switchHhpandaPlayback(makeTrack(), { sv: 2 });
    expect(mocks.switchHhpandaSource).toHaveBeenLastCalledWith(
      expect.anything(),
      expect.objectContaining({ sv: 2 }),
    );
  });

  it("ignores a second click while a switch is in flight and resets busy afterwards", async () => {
    const gate = deferred<HhpandaPlaybackSource>();
    mocks.switchHhpandaSource.mockReturnValue(gate.promise);

    const first = switchHhpandaPlayback(makeTrack(), { sv: 2 });
    expect(isHhpandaSwitchBusy()).toBe(true);
    const second = await switchHhpandaPlayback(makeTrack(), { quality: "4k" });

    expect(second).toBeNull();
    expect(mocks.switchHhpandaSource).toHaveBeenCalledTimes(1);

    const next = makePlayback({ sv: 2, url: STREAM_B });
    gate.resolve(next);
    mocks.getCurrentHhpandaPlayback.mockReturnValue(next);
    await expect(first).resolves.toEqual(next);
    expect(isHhpandaSwitchBusy()).toBe(false);
  });

  it("ignores a stale result after the track changed mid-switch", async () => {
    const gate = deferred<HhpandaPlaybackSource>();
    mocks.switchHhpandaSource.mockReturnValue(gate.promise);
    const track = makeTrack();
    const pending = switchHhpandaPlayback(track, { sv: 2 });
    const signal = (
      mocks.switchHhpandaSource.mock.calls[0]?.[1] as { signal: AbortSignal }
    ).signal;
    expect(signal.aborted).toBe(false);

    const otherTrack = makeTrack({
      id: "hhpanda:show-a:tap-2",
      title: "Tập 2",
      streamUrl: STREAM_A,
    });
    usePlayerStore.setState({
      currentTrack: otherTrack,
      playbackQueue: [otherTrack],
      originalQueue: [otherTrack],
    });
    expect(signal.aborted).toBe(true);

    const next = makePlayback({ sv: 2, url: STREAM_B });
    gate.resolve(next);
    mocks.getCurrentHhpandaPlayback.mockReturnValue(next);
    await expect(pending).resolves.toBeNull();

    expect(usePlayerStore.getState().currentTrack?.id).toBe(otherTrack.id);
    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe(STREAM_A);
    expect(usePlayerStore.getState().playbackQueue[0]?.streamUrl).toBe(
      STREAM_A,
    );
    expect(mocks.reloadTrack).not.toHaveBeenCalled();
    expect(mocks.releaseHhpandaPlayback).toHaveBeenCalledWith(TRACK_ID);
    expect(isHhpandaSwitchBusy()).toBe(false);
  });

  it("does not toast when the in-flight switch was aborted by a track change", async () => {
    const gate = deferred<HhpandaPlaybackSource>();
    mocks.switchHhpandaSource.mockReturnValue(gate.promise);
    const pending = switchHhpandaPlayback(makeTrack(), { sv: 2 });
    const other = makeTrack({
      id: "drive:1",
      source: undefined,
      hhpanda: undefined,
    });
    usePlayerStore.setState({ currentTrack: other });
    gate.reject(new DOMException("aborted", "AbortError"));
    await expect(pending).resolves.toBeNull();
    expect(mocks.showErrorToast).not.toHaveBeenCalled();
    expect(isHhpandaSwitchBusy()).toBe(false);
  });
});
