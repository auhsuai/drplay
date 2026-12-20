// @vitest-environment jsdom
import { invokeMock, fakeController, installFakeOn, makeTrack, renderPolicy, FORMAT_ERROR, NETWORK_ERROR, ENGINE_CLOSED_ERROR } from "./usePlayerPlaybackPolicyTestUtils";
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

describe("usePlayerPlaybackPolicy error surface", () => {
  it("BUG regression: error event publishes the shared error surface to the store", () => {
    renderPolicy();
    expect(usePlayerStore.getState().errorInfo).toBeNull();

    act(() => {
      fakeController._emit("error", NETWORK_ERROR);
    });

    expect(usePlayerStore.getState().errorInfo).toEqual(NETWORK_ERROR);
  });

  it("BUG regression: play event clears the error banner (recovery)", () => {
    renderPolicy();
    act(() => {
      fakeController._emit("error", NETWORK_ERROR);
    });
    expect(usePlayerStore.getState().errorInfo).toEqual(NETWORK_ERROR);

    act(() => {
      fakeController._emit("play");
    });

    expect(usePlayerStore.getState().errorInfo).toBeNull();
  });

  it("unsubscribes the policy handlers on unmount (no listener leak)", () => {
    const { unmount } = renderPolicy();
    expect(fakeController._handlers["error"] ?? []).toHaveLength(1);
    expect(fakeController._handlers["ended"] ?? []).toHaveLength(1);
    expect(fakeController._handlers["play"] ?? []).toHaveLength(1);
    expect(fakeController._handlers["pause"] ?? []).toHaveLength(1);

    unmount();

    expect(fakeController._handlers["error"] ?? []).toHaveLength(0);
    expect(fakeController._handlers["ended"] ?? []).toHaveLength(0);
    expect(fakeController._handlers["play"] ?? []).toHaveLength(0);
    expect(fakeController._handlers["pause"] ?? []).toHaveLength(0);
  });
});

// R3.2: the engine stopped writing the store — every engine→store transition
// is projected here from the emitted fact. These tests lock the projection
// (value + identity filter), the engine suites lock the fact emission.
describe("usePlayerPlaybackPolicy engine-fact projection (R3.2)", () => {
  const CURRENT = { trackId: "track-1", attempt: 7 };

  it("pause fact of the current track → isPlaying=false", () => {
    renderPolicy();
    expect(usePlayerStore.getState().isPlaying).toBe(true);

    act(() => {
      fakeController._emit("pause", CURRENT);
    });

    expect(usePlayerStore.getState().isPlaying).toBe(false);
  });

  it("play fact of the current track → isPlaying=true", () => {
    renderPolicy();
    usePlayerStore.setState({ isPlaying: false });

    act(() => {
      fakeController._emit("play", CURRENT);
    });

    expect(usePlayerStore.getState().isPlaying).toBe(true);
  });

  it("network_interrupted error (terminal playbackFailure) → isPlaying=false", () => {
    renderPolicy();

    act(() => {
      fakeController._emit("error", { ...NETWORK_ERROR, ...CURRENT });
    });

    expect(usePlayerStore.getState().isPlaying).toBe(false);
  });

  it("engine_closed (mpv engine died) → isPlaying=false, same terminal projection", () => {
    // The code rename must not change what the UI does: an engine death is a
    // terminal playback failure just like a transport one, so the transport
    // must stop instead of showing "playing" over a dead engine.
    renderPolicy();

    act(() => {
      fakeController._emit("error", { ...ENGINE_CLOSED_ERROR, ...CURRENT });
    });

    expect(usePlayerStore.getState().isPlaying).toBe(false);
  });

  it("engine_closed is NOT treated as format_error: no broken mark, no storm count", () => {
    renderPolicy();

    act(() => {
      fakeController._emit("error", { ...ENGINE_CLOSED_ERROR, ...CURRENT });
    });

    expect(usePlayerStore.getState().brokenTrackIds).not.toContain("track-1");
    expect(usePlayerStore.getState().errorInfo?.code).toBe("engine_closed");
  });

  it("format_error error does NOT flip isPlaying — the ended/advance policy owns that state (repeat-one parity)", () => {
    renderPolicy();

    act(() => {
      fakeController._emit("error", { ...FORMAT_ERROR, ...CURRENT });
    });

    expect(usePlayerStore.getState().isPlaying).toBe(true);
  });

  it("foreign track facts never mutate the store (R2.1): pause/play/error", () => {
    const foreign = { trackId: "stale-track", attempt: 1 };
    renderPolicy();

    act(() => {
      fakeController._emit("pause", foreign);
    });
    expect(usePlayerStore.getState().isPlaying).toBe(true);

    act(() => {
      fakeController._emit("error", { ...NETWORK_ERROR, ...foreign });
    });
    expect(usePlayerStore.getState().isPlaying).toBe(true);

    usePlayerStore.setState({ isPlaying: false });
    act(() => {
      fakeController._emit("play", foreign);
    });
    expect(usePlayerStore.getState().isPlaying).toBe(false);
  });
});
