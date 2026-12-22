// @vitest-environment jsdom
import {
  invokeMock,
  fakeController,
  installFakeOn,
  makeTrack,
  renderPolicy,
  FORMAT_ERROR,
} from "./usePlayerPlaybackPolicyTestUtils";
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PlayMode, Track } from "../../types";
import { usePlayerPlaybackPolicy } from "./usePlayerPlaybackPolicy";
import { usePlayerQueue } from "./usePlayerQueue";
import { usePlayerStore } from "../../store/playerStore";
import { resetAdvanceGuard } from "../../utils/playerError";
import { __resetPlaybackIntentForTests } from "./playbackIntent";

beforeEach(() => {
  fakeController.on.mockClear();
  fakeController.playTrack.mockClear();
  invokeMock.mockReset();
  invokeMock.mockResolvedValue(undefined);
  installFakeOn();
  fakeController._handlers = {};
  __resetPlaybackIntentForTests();
  usePlayerStore.setState({
    currentTrack: makeTrack(),
    isPlaying: true,
    playMode: "normal",
    brokenTrackIds: [],
    errorInfo: null,
  });
  resetAdvanceGuard();
});

afterEach(() => {
  // The project has no vitest `globals`, so RTL auto-cleanup is not
  // registered: without this, every hook instance of the file stays mounted
  // and keeps subscribing/arming storm timers across tests.
  cleanup();
  usePlayerStore.setState({
    currentTrack: null,
    isPlaying: false,
    playMode: "normal",
    brokenTrackIds: [],
    errorInfo: null,
  });
  resetAdvanceGuard();
  vi.useRealTimers();
});

describe("usePlayerPlaybackPolicy Telegram terminal ended cleanup (D4)", () => {
  const telegramTrack = (id = "-1001:7") =>
    makeTrack({ id, source: "telegram", streamUrl: "" });

  function renderPolicyWithQueue(
    currentTrack: Track,
    queue: Track[],
    playMode: PlayMode = "normal",
  ) {
    const handlePlayTrack = vi.fn();
    const view = renderHook(() => {
      const queueApi = usePlayerQueue(
        currentTrack,
        queue,
        queue,
        playMode,
        vi.fn(),
        vi.fn(),
        vi.fn(),
        handlePlayTrack,
      );
      usePlayerPlaybackPolicy({ onNextTrack: queueApi.handleNextTrack });
    });
    return { ...view, handlePlayTrack };
  }

  const clearCalls = () =>
    invokeMock.mock.calls.filter(
      (call) => (call as unknown as [string])[0] === "telegram_clear_playback",
    );

  it("ended Telegram track with no next stops playback and calls telegram_clear_playback", () => {
    const tg = telegramTrack();
    usePlayerStore.setState({
      currentTrack: tg,
      isPlaying: true,
      playMode: "normal",
    });
    const { handlePlayTrack } = renderPolicyWithQueue(tg, [tg], "normal");

    act(() => {
      fakeController._emit("ended");
    });

    expect(handlePlayTrack).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().isPlaying).toBe(false);
    expect(clearCalls()).toHaveLength(1);
  });

  it("ended Drive track with no next stops playback without clearing Telegram", () => {
    const drive = makeTrack({ id: "drive-1" });
    usePlayerStore.setState({
      currentTrack: drive,
      isPlaying: true,
      playMode: "normal",
    });
    const { handlePlayTrack } = renderPolicyWithQueue(drive, [drive], "normal");

    act(() => {
      fakeController._emit("ended");
    });

    expect(handlePlayTrack).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().isPlaying).toBe(false);
    expect(clearCalls()).toHaveLength(0);
  });

  it("ended Telegram track with a next Telegram track advances without clearing playback", () => {
    const first = telegramTrack("-1001:7");
    const second = telegramTrack("-1001:8");
    usePlayerStore.setState({
      currentTrack: first,
      isPlaying: true,
      playMode: "normal",
    });
    const { handlePlayTrack } = renderPolicyWithQueue(
      first,
      [first, second],
      "normal",
    );

    act(() => {
      fakeController._emit("ended");
    });

    expect(handlePlayTrack).toHaveBeenCalledTimes(1);
    expect(handlePlayTrack.mock.calls[0]?.[0]).toMatchObject({ id: "-1001:8" });
    expect(clearCalls()).toHaveLength(0);
  });

  it("repeat-one ended on Telegram replays without clearing playback", () => {
    const tg = telegramTrack();
    usePlayerStore.setState({
      currentTrack: tg,
      isPlaying: true,
      playMode: "repeat-one",
    });
    renderPolicy();

    act(() => {
      fakeController._emit("ended");
    });

    expect(fakeController.playTrack.mock.calls[0]).toEqual([tg]);
    expect(clearCalls()).toHaveLength(0);
  });

  it("ended on Telegram under a blocked storm guard stops and clears playback", () => {
    const tg = telegramTrack();
    usePlayerStore.setState({
      currentTrack: tg,
      isPlaying: true,
      playMode: "normal",
    });
    renderPolicy();

    act(() => {
      fakeController._emit("error", FORMAT_ERROR);
      fakeController._emit("error", FORMAT_ERROR);
      fakeController._emit("error", FORMAT_ERROR);
      fakeController._emit("ended");
    });

    expect(usePlayerStore.getState().isPlaying).toBe(false);
    expect(clearCalls()).toHaveLength(1);
  });
});

describe("usePlayerPlaybackPolicy event identity filtering (R2.1 - stale-track misattribution)", () => {
  // Window under test: the store already points at the new track (B,
  // "track-1") while the engine is still finishing the old one (A,
  // "stale-track"). A's terminal events must not mutate B's state.
  const stalePayload = { trackId: "stale-track", attempt: 1 };

  it("error of another track: no broken mark, no banner for the current track", () => {
    renderPolicy();

    act(() => {
      fakeController._emit("error", { ...FORMAT_ERROR, ...stalePayload });
    });

    expect(usePlayerStore.getState().brokenTrackIds).not.toContain("track-1");
    expect(usePlayerStore.getState().errorInfo).toBeNull();
  });

  it("ended of another track: never auto-advances the current track", () => {
    const { onNextTrack } = renderPolicy();

    act(() => {
      fakeController._emit("ended", stalePayload);
    });

    expect(onNextTrack).not.toHaveBeenCalled();
  });

  it("ended of another track: no repeat-one replay of the current track", () => {
    usePlayerStore.setState({ playMode: "repeat-one" });
    renderPolicy();

    act(() => {
      fakeController._emit("ended", stalePayload);
    });

    expect(fakeController.playTrack).not.toHaveBeenCalled();
  });

  it("play of another track: keeps the current track's error banner", () => {
    usePlayerStore.setState({
      errorInfo: { code: "network_interrupted", message: "boom" },
    });
    renderPolicy();

    act(() => {
      fakeController._emit("play", stalePayload);
    });

    expect(usePlayerStore.getState().errorInfo).toEqual({
      code: "network_interrupted",
      message: "boom",
    });
  });

  it("error of the current track: still marks it broken + shows the banner", () => {
    renderPolicy();

    act(() => {
      fakeController._emit("error", {
        ...FORMAT_ERROR,
        trackId: "track-1",
        attempt: 7,
      });
    });

    expect(usePlayerStore.getState().brokenTrackIds).toContain("track-1");
    expect(usePlayerStore.getState().errorInfo).toEqual({
      code: "format_error",
      message: "File lỗi định dạng, đang bỏ qua...",
    });
  });

  it("ended of the current track: still auto-advances", () => {
    const { onNextTrack } = renderPolicy();

    act(() => {
      fakeController._emit("ended", { trackId: "track-1", attempt: 7 });
    });

    expect(onNextTrack).toHaveBeenCalledTimes(1);
  });
});
