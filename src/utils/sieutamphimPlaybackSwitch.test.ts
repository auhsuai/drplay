// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../types";
import { usePlayerStore } from "../store/playerStore";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  StpPlaybackError,
  type StpPlaybackSource,
} from "./sieutamphimPlayback";

const mocks = vi.hoisted(() => ({
  switchStpSource: vi.fn(),
  getCurrentStpPlayback: vi.fn(),
  releaseStpPlayback: vi.fn(),
  getCurrentTime: vi.fn(() => 12.5),
  reloadTrack: vi.fn(() => Promise.resolve()),
  showErrorToast: vi.fn(),
  captureError: vi.fn(),
}));

vi.mock("./sieutamphimPlayback", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./sieutamphimPlayback")>();
  return {
    ...actual,
    switchStpSource: mocks.switchStpSource,
    getCurrentStpPlayback: mocks.getCurrentStpPlayback,
    releaseStpPlayback: mocks.releaseStpPlayback,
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
  __resetStpSwitchForTests,
  isStpSwitchBusy,
  stpMenuQualityForPlayback,
  switchStpPlayback,
} from "./sieutamphimPlaybackSwitch";

const STREAM_A = "http://127.0.0.1:45678/stream/cap-1/v2/sid-1/video.mp4";
const STREAM_B = "http://127.0.0.1:45678/stream/cap-1/v2/sid-2/video.mp4";
const TRACK_ID = "stp:show-a:tap-1";

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: TRACK_ID,
    title: "Tập 1",
    artist: "hx",
    streamUrl: STREAM_A,
    source: "sieutamphim",
    mimeType: "video/mp4",
    originalName: "Tập 1.mp4",
    stp: {
      slug: "show-a",
      ep: "tap-1",
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
    },
    ...overrides,
  };
}

function makePlayback(
  overrides: Partial<StpPlaybackSource> = {},
): StpPlaybackSource {
  return {
    trackId: TRACK_ID,
    slug: "show-a",
    ep: "tap-1",
    quality: "1080",
    engine: "hx",
    server: "hx",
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
  __resetStpSwitchForTests();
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
  mocks.getCurrentStpPlayback.mockReturnValue(makePlayback());
});

afterEach(() => {
  vi.useRealTimers();
});

describe("stpMenuQualityForPlayback", () => {
  it("defaults to 1080, honors hx quality and maps kp to 1080", () => {
    expect(stpMenuQualityForPlayback(null)).toBe("1080");
    expect(stpMenuQualityForPlayback(makePlayback({ quality: "720" }))).toBe(
      "720",
    );
    expect(stpMenuQualityForPlayback(makePlayback({ quality: "360" }))).toBe(
      "360",
    );
    expect(
      stpMenuQualityForPlayback(
        makePlayback({ engine: "kp", server: "kp", quality: "360" }),
      ),
    ).toBe("1080");
  });
});

describe("switchStpPlayback", () => {
  it("switches while playing: updates streamUrl + queues, reloads at time-pos, keeps playing", async () => {
    const next = makePlayback({
      quality: "720",
      engine: "hx",
      server: "hx",
      url: STREAM_B,
    });
    mocks.switchStpSource.mockResolvedValue(next);

    const track = makeTrack();
    const result = await switchStpPlayback(track, { quality: "720" });

    expect(result).toEqual(next);
    const call = mocks.switchStpSource.mock.calls[0] as
      | [Track, { quality: string; server?: string; signal: AbortSignal }]
      | undefined;
    expect(call?.[0]).toBe(track);
    expect(call?.[1].quality).toBe("720");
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
    expect(isStpSwitchBusy()).toBe(false);
  });

  it("keeps paused playback paused at the saved time-pos", async () => {
    usePlayerStore.setState({ isPlaying: false });
    const next = makePlayback({ quality: "360", url: STREAM_B });
    mocks.switchStpSource.mockResolvedValue(next);

    await switchStpPlayback(makeTrack(), { quality: "360" });

    expect(mocks.reloadTrack).toHaveBeenCalledWith(
      expect.objectContaining({ streamUrl: STREAM_B }),
      12.5,
      true,
    );
  });

  it("passes an optional explicit server through to the source switch", async () => {
    const next = makePlayback({
      engine: "kp",
      server: "kp",
      quality: "1080",
      url: "http://127.0.0.1:45678/stream/cap-1/v2/sid-kp/entry.m3u8",
    });
    mocks.switchStpSource.mockResolvedValue(next);

    await switchStpPlayback(makeTrack(), { quality: "1080", server: "kp" });

    expect(mocks.switchStpSource).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ quality: "1080", server: "kp" }),
    );
  });

  it("no-ops when the chosen quality is already current", async () => {
    const current = makePlayback({ quality: "720" });
    mocks.getCurrentStpPlayback.mockReturnValue(current);

    const result = await switchStpPlayback(makeTrack(), { quality: "720" });

    expect(result).toBe(current);
    expect(mocks.switchStpSource).not.toHaveBeenCalled();
    expect(mocks.reloadTrack).not.toHaveBeenCalled();
  });

  it("treats kp as 1080p for the no-op check", async () => {
    const current = makePlayback({
      engine: "kp",
      server: "kp",
      quality: "1080",
      url: "http://127.0.0.1:45678/stream/cap-1/v2/sid-kp/entry.m3u8",
    });
    mocks.getCurrentStpPlayback.mockReturnValue(current);

    const result = await switchStpPlayback(makeTrack(), { quality: "1080" });

    expect(result).toBe(current);
    expect(mocks.switchStpSource).not.toHaveBeenCalled();
  });

  it("keeps the old stream, shows an i18n toast, logs without secrets and resets busy on failure", async () => {
    mocks.switchStpSource.mockRejectedValue(
      new StpPlaybackError(
        "command",
        "quality_unavailable",
        "quality_unavailable",
      ),
    );

    const result = await switchStpPlayback(makeTrack(), { quality: "720" });

    expect(result).toBeNull();
    const state = usePlayerStore.getState();
    expect(state.currentTrack?.streamUrl).toBe(STREAM_A);
    expect(state.playbackQueue[0]?.streamUrl).toBe(STREAM_A);
    expect(mocks.reloadTrack).not.toHaveBeenCalled();
    expect(mocks.releaseStpPlayback).not.toHaveBeenCalled();
    expect(mocks.showErrorToast).toHaveBeenCalledWith(
      "stp.playback.quality_unavailable",
    );
    const logged = JSON.stringify(mocks.captureError.mock.calls);
    expect(logged).toContain("quality_unavailable");
    expect(logged).toContain("video-source-2-switch-failed");
    expect(logged).not.toContain("stp-");
    expect(logged).not.toContain("secret.example");
    expect(isStpSwitchBusy()).toBe(false);

    // retry after failure is allowed
    const next = makePlayback({ quality: "720", url: STREAM_B });
    mocks.switchStpSource.mockResolvedValue(next);
    await switchStpPlayback(makeTrack(), { quality: "720" });
    expect(mocks.switchStpSource).toHaveBeenCalledTimes(2);
  });

  it("ignores a second click while a switch is in flight and resets busy afterwards", async () => {
    const gate = deferred<StpPlaybackSource>();
    mocks.switchStpSource.mockReturnValue(gate.promise);

    const first = switchStpPlayback(makeTrack(), { quality: "720" });
    expect(isStpSwitchBusy()).toBe(true);
    const second = await switchStpPlayback(makeTrack(), { quality: "360" });

    expect(second).toBeNull();
    expect(mocks.switchStpSource).toHaveBeenCalledTimes(1);

    const next = makePlayback({ quality: "720", url: STREAM_B });
    gate.resolve(next);
    mocks.getCurrentStpPlayback.mockReturnValue(next);
    await expect(first).resolves.toEqual(next);
    expect(isStpSwitchBusy()).toBe(false);
  });

  it("ignores a stale result after the track changed mid-switch", async () => {
    const gate = deferred<StpPlaybackSource>();
    mocks.switchStpSource.mockReturnValue(gate.promise);
    const track = makeTrack();
    const pending = switchStpPlayback(track, { quality: "720" });
    const signal = (
      mocks.switchStpSource.mock.calls[0]?.[1] as { signal: AbortSignal }
    ).signal;
    expect(signal.aborted).toBe(false);

    const otherTrack = makeTrack({
      id: "stp:show-a:tap-2",
      title: "Tập 2",
      streamUrl: STREAM_A,
    });
    usePlayerStore.setState({
      currentTrack: otherTrack,
      playbackQueue: [otherTrack],
      originalQueue: [otherTrack],
    });
    expect(signal.aborted).toBe(true);

    const next = makePlayback({ quality: "720", url: STREAM_B });
    gate.resolve(next);
    mocks.getCurrentStpPlayback.mockReturnValue(next);
    await expect(pending).resolves.toBeNull();

    expect(usePlayerStore.getState().currentTrack?.id).toBe(otherTrack.id);
    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe(STREAM_A);
    expect(usePlayerStore.getState().playbackQueue[0]?.streamUrl).toBe(
      STREAM_A,
    );
    expect(mocks.reloadTrack).not.toHaveBeenCalled();
    expect(mocks.releaseStpPlayback).toHaveBeenCalledWith(TRACK_ID);
    expect(isStpSwitchBusy()).toBe(false);
  });

  it("does not toast when the in-flight switch was aborted by a track change", async () => {
    const gate = deferred<StpPlaybackSource>();
    mocks.switchStpSource.mockReturnValue(gate.promise);
    const pending = switchStpPlayback(makeTrack(), { quality: "720" });
    const other = makeTrack({
      id: "drive:1",
      source: undefined,
      stp: undefined,
    });
    usePlayerStore.setState({ currentTrack: other });
    gate.reject(new DOMException("aborted", "AbortError"));
    await expect(pending).resolves.toBeNull();
    expect(mocks.showErrorToast).not.toHaveBeenCalled();
    expect(isStpSwitchBusy()).toBe(false);
  });

  it("no-ops when the gate is off or the track is not a SieuTamPhim track", async () => {
    setHhpandaGateEnabled(false);
    expect(await switchStpPlayback(makeTrack(), { quality: "720" })).toBeNull();
    expect(mocks.switchStpSource).not.toHaveBeenCalled();

    localStorage.clear();
    setHhpandaGateEnabled(true);
    const drive = makeTrack({
      id: "drive-1",
      source: undefined,
      stp: undefined,
    });
    usePlayerStore.setState({ currentTrack: drive });
    expect(await switchStpPlayback(drive, { quality: "720" })).toBeNull();
    expect(mocks.switchStpSource).not.toHaveBeenCalled();
  });
});
