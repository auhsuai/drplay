// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../../types";
import { usePlayerStore } from "../../store/playerStore";
import { setHhpandaGateEnabled } from "../../utils/hhpandaGate";
import { showErrorToast, showInfoToast } from "../../utils/simpleToast";
import {
  __resetSportsRecoveryForTests,
  markSportsSourceReResolved,
  notifySportsManualSwitch,
  recordSportsAutoSwitch,
  SPORTS_BUFFER_STALL_MS,
  SPORTS_RECOVERY_BACKOFF_BASE_MS,
  SPORTS_SEGMENT_HEALTH_POLL_MS,
  SPORTS_TIME_STALL_MS,
} from "../../utils/sportsRecovery";

const audioMock = vi.hoisted(() => {
  const handlers: Record<string, Set<(payload?: unknown) => void>> = {};
  return {
    on: vi.fn((event: string, handler: (payload?: unknown) => void) => {
      (handlers[event] ??= new Set()).add(handler);
      return () => {
        handlers[event]?.delete(handler);
      };
    }),
    emit(event: string, payload?: unknown) {
      for (const handler of handlers[event] ?? []) handler(payload);
    },
    playTrack: vi.fn(() => Promise.resolve()),
    reloadTrack: vi.fn(() => Promise.resolve()),
    getCurrentTime: vi.fn(() => 0),
    getDuration: vi.fn(() => 0),
    getCurrentTrackId: vi.fn<() => string | null>(() => null),
    getVolume: vi.fn(() => 0.5),
    isMuted: vi.fn(() => false),
    toggleMute: vi.fn(() => false),
    setVolume: vi.fn(),
  };
});

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn(() => Promise.resolve()),
}));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn(),
}));
vi.mock("../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));
vi.mock("i18next", () => ({
  default: {
    t: (key: string, options?: { name?: string }) =>
      options?.name === undefined ? `t:${key}` : `t:${key}:${options.name}`,
  },
}));

import { useSportsRecovery } from "./useSportsRecovery";

const invokeMock = vi.mocked(invoke);
const STREAM_A = "http://127.0.0.1:45678/stream/cap-1/sports/sid-a/entry.m3u8";
const STREAM_A2 =
  "http://127.0.0.1:45678/stream/cap-1/sports/sid-a2/entry.m3u8";
const STREAM_B = "http://127.0.0.1:45678/stream/cap-1/sports/sid-b/entry.m3u8";

function track(overrides: Partial<Track> = {}): Track {
  return {
    id: "sports-src:m1:ss_alpha",
    title: "Real Madrid vs Arsenal",
    artist: "Premier League · Alpha",
    streamUrl: STREAM_A,
    source: "sports",
    originalName: "Real Madrid vs Arsenal.mp4",
    sports: {
      matchId: "m1",
      sourceId: "ss_alpha",
      sourceName: "Alpha",
      leagueName: "Premier League",
      homeTeam: "Real Madrid",
      awayTeam: "Arsenal",
      status: "live",
      clock: "34'",
    },
    ...overrides,
  };
}

function source(id: string, name: string, health: string | null) {
  return { id, name, provider: "footybite", health };
}

type InvokeConfig = {
  openStream?: (args: Record<string, unknown>) => Promise<unknown>;
  sources?: unknown[];
  health?:
    | {
        active: boolean;
        consecutiveFailures: number;
        liveLatencyMs?: number | null;
      }
    | (() => {
        active: boolean;
        consecutiveFailures: number;
        liveLatencyMs?: number | null;
      });
};

function openCalls(): Record<string, unknown>[] {
  return invokeMock.mock.calls
    .filter(([command]) => command === "sports_open_stream")
    .map(([, args]) => args as Record<string, unknown>);
}

function setupInvoke(config: InvokeConfig = {}) {
  invokeMock.mockImplementation((command: string, args?: unknown) => {
    if (command === "sports_open_stream") {
      const payload = (args ?? {}) as Record<string, unknown>;
      if (config.openStream !== undefined) return config.openStream(payload);
      return Promise.resolve({
        url: STREAM_A2,
        matchId: "m1",
        sourceId: payload.sourceId,
      });
    }
    if (command === "sports_match_sources") {
      return Promise.resolve({
        matchId: "m1",
        state: "available",
        checkedAt: "2027-01-02T00:00:00Z",
        sources: config.sources ?? [],
      });
    }
    if (command === "sports_stream_health") {
      const health =
        typeof config.health === "function"
          ? config.health()
          : (config.health ?? { active: true, consecutiveFailures: 0 });
      return Promise.resolve(health);
    }
    if (command === "sports_close_stream") return Promise.resolve(true);
    return Promise.reject(new Error(`unexpected command ${command}`));
  });
}

function setCurrent(current: Track | null) {
  usePlayerStore.setState({
    currentTrack: current,
    loadNonce: 0,
    isPlaying: current !== null,
    isDownloading: false,
    playMode: "normal",
    originalQueue: current === null ? [] : [current],
    playbackQueue: current === null ? [] : [current],
    brokenTrackIds: [],
    errorInfo: null,
  });
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2027-01-02T00:00:00Z"));
  vi.clearAllMocks();
  localStorage.clear();
  __resetSportsRecoveryForTests();
  setHhpandaGateEnabled(true);
  setCurrent(track());
  setupInvoke();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  localStorage.clear();
  setHhpandaGateEnabled(false);
});

describe("useSportsRecovery — death signals", () => {
  it("re-resolves the current source once after a sustained paused-for-cache stall", async () => {
    renderHook(() => {
      useSportsRecovery();
    });
    const current = track();

    act(() => {
      audioMock.emit("buffering", { isBuffering: true, trackId: current.id });
    });
    await advance(SPORTS_BUFFER_STALL_MS);
    expect(openCalls()).toHaveLength(0);

    await advance(SPORTS_RECOVERY_BACKOFF_BASE_MS);
    expect(openCalls()).toHaveLength(1);
    expect(openCalls()[0]).toEqual({ matchId: "m1", sourceId: "ss_alpha" });
    expect(audioMock.reloadTrack).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "sports-src:m1:ss_alpha",
        streamUrl: STREAM_A2,
      }),
    );
    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe(STREAM_A2);
    expect(showInfoToast).not.toHaveBeenCalled();
  });

  it("re-resolves when time-pos does not advance for 10 seconds, but not while it advances", async () => {
    renderHook(() => {
      useSportsRecovery();
    });
    const current = track();

    act(() => {
      audioMock.emit("timeupdate", {
        currentTime: 10,
        duration: 0,
        trackId: current.id,
      });
    });
    await advance(5_000);
    act(() => {
      audioMock.emit("timeupdate", {
        currentTime: 10,
        duration: 0,
        trackId: current.id,
      });
    });
    await advance(SPORTS_TIME_STALL_MS - 5_000);
    expect(openCalls()).toHaveLength(0);
    await advance(SPORTS_RECOVERY_BACKOFF_BASE_MS);
    expect(openCalls()).toHaveLength(1);
  });

  it("does not treat advancing time-pos as dead", async () => {
    renderHook(() => {
      useSportsRecovery();
    });
    const current = track();

    for (let i = 0; i < 6; i++) {
      act(() => {
        audioMock.emit("timeupdate", {
          currentTime: 10 + i,
          duration: 0,
          trackId: current.id,
        });
      });
      await advance(3_000);
    }
    expect(openCalls()).toHaveLength(0);
  });

  it("treats repeated upstream segment failures from the relay health signal as dead", async () => {
    let failures = 2;
    setupInvoke({
      health: () => ({ active: true, consecutiveFailures: failures }),
    });
    renderHook(() => {
      useSportsRecovery();
    });

    await advance(2_000);
    expect(openCalls()).toHaveLength(0);

    failures = 3;
    await advance(2_000);
    expect(openCalls()).toHaveLength(0);
    await advance(SPORTS_RECOVERY_BACKOFF_BASE_MS);
    expect(openCalls()).toHaveLength(1);
    expect(invokeMock).toHaveBeenCalledWith("sports_stream_health", {
      url: STREAM_A,
    });
  });
});

describe("useSportsRecovery — rescue order, toast and budget", () => {
  it("re-resolves once, then switches to the next green source with a notice, without exiting the player", async () => {
    let alphaAttempts = 0;
    setupInvoke({
      openStream: (args) => {
        if (args.sourceId === "ss_alpha") {
          alphaAttempts += 1;
          return Promise.reject(
            new Error("source_unavailable [source_id] source is red"),
          );
        }
        return Promise.resolve({
          url: STREAM_B,
          matchId: "m1",
          sourceId: args.sourceId,
        });
      },
      sources: [
        source("ss_beta", "Beta", "green"),
        source("ss_gamma", "Gamma", "green"),
        source("ss_alpha", "Alpha", "green"),
        source("ss_red", "Red", "red"),
        source("ss_orange", "Orange", "orange"),
      ],
    });
    renderHook(() => {
      useSportsRecovery();
    });

    act(() => {
      audioMock.emit("buffering", {
        isBuffering: true,
        trackId: track().id,
      });
    });
    await advance(12_000);

    expect(alphaAttempts).toBe(1);
    expect(openCalls().map((call) => call.sourceId)).toEqual([
      "ss_alpha",
      "ss_beta",
    ]);
    expect(showInfoToast).toHaveBeenCalledWith(
      "t:sports.playback.switching_source:Beta",
    );
    expect(showErrorToast).not.toHaveBeenCalled();
    const state = usePlayerStore.getState();
    expect(state.currentTrack).toMatchObject({
      id: "sports-src:m1:ss_beta",
      streamUrl: STREAM_B,
      sports: { sourceId: "ss_beta", sourceName: "Beta" },
    });
    expect(state.errorInfo).toBeNull();
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "sports-src:m1:ss_beta",
        streamUrl: STREAM_B,
      }),
    );
  });

  it("does not re-resolve the same source twice: a second death after re-resolve goes to the next green source", async () => {
    const calls: string[] = [];
    setupInvoke({
      openStream: (args) => {
        const sourceId = String(args.sourceId);
        calls.push(sourceId);
        return Promise.resolve({
          url: sourceId === "ss_alpha" ? STREAM_A2 : STREAM_B,
          matchId: "m1",
          sourceId,
        });
      },
      sources: [
        source("ss_beta", "Beta", "green"),
        source("ss_alpha", "Alpha", "green"),
      ],
    });
    renderHook(() => {
      useSportsRecovery();
    });

    act(() => {
      audioMock.emit("buffering", { isBuffering: true, trackId: track().id });
    });
    await advance(9_000);
    expect(calls).toEqual(["ss_alpha"]);
    expect(usePlayerStore.getState().currentTrack?.streamUrl).toBe(STREAM_A2);

    act(() => {
      audioMock.emit("buffering", { isBuffering: true, trackId: track().id });
    });
    await advance(20_000);
    expect(calls).toEqual(["ss_alpha", "ss_beta"]);
    expect(usePlayerStore.getState().currentTrack?.sports?.sourceId).toBe(
      "ss_beta",
    );
  });

  it("stops with a clear manual-pick error when no green source remains", async () => {
    setupInvoke({
      openStream: () =>
        Promise.reject(
          new Error("source_unavailable [source_id] source is red"),
        ),
      sources: [
        source("ss_red", "Red", "red"),
        source("ss_alpha", "Alpha", "green"),
      ],
    });
    renderHook(() => {
      useSportsRecovery();
    });

    act(() => {
      audioMock.emit("buffering", { isBuffering: true, trackId: track().id });
    });
    await advance(12_000);

    expect(openCalls().map((call) => call.sourceId)).toEqual(["ss_alpha"]);
    expect(showErrorToast).toHaveBeenCalledWith(
      "t:sports.playback.all_sources_failed",
    );
    expect(usePlayerStore.getState().errorInfo).toEqual({
      code: "sports_stream_error",
      message: "t:sports.playback.all_sources_failed",
      sportsMatchId: "m1",
    });
  });

  it("blocks the 4th automatic switch inside the 5 minute window", async () => {
    markSportsSourceReResolved("m1", "ss_alpha");
    const now = Date.now();
    recordSportsAutoSwitch("m1", now);
    recordSportsAutoSwitch("m1", now + 1);
    recordSportsAutoSwitch("m1", now + 2);
    setupInvoke({
      sources: [source("ss_beta", "Beta", "green")],
    });
    renderHook(() => {
      useSportsRecovery();
    });

    act(() => {
      audioMock.emit("buffering", { isBuffering: true, trackId: track().id });
    });
    await advance(SPORTS_BUFFER_STALL_MS + SPORTS_RECOVERY_BACKOFF_BASE_MS);

    expect(openCalls()).toHaveLength(0);
    expect(showInfoToast).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().errorInfo).toEqual({
      code: "sports_stream_error",
      message: "t:sports.playback.auto_switch_paused",
      sportsMatchId: "m1",
    });
  });
});

describe("useSportsRecovery — cleanup and manual switch", () => {
  it("a manual source switch cancels the pending automatic recovery timer", async () => {
    renderHook(() => {
      useSportsRecovery();
    });

    act(() => {
      audioMock.emit("buffering", { isBuffering: true, trackId: track().id });
    });
    await advance(SPORTS_BUFFER_STALL_MS);
    act(() => {
      notifySportsManualSwitch("m1");
    });
    await advance(10_000);

    expect(openCalls()).toHaveLength(0);
  });

  it("unmounting cancels timers/listeners and closes the relay session", async () => {
    const { unmount } = renderHook(() => {
      useSportsRecovery();
    });

    act(() => {
      audioMock.emit("buffering", { isBuffering: true, trackId: track().id });
    });
    await advance(SPORTS_BUFFER_STALL_MS);
    unmount();
    await advance(10_000);

    expect(openCalls()).toHaveLength(0);
    expect(invokeMock).toHaveBeenCalledWith("sports_close_stream", {
      url: STREAM_A,
    });
    act(() => {
      audioMock.emit("buffering", {
        isBuffering: true,
        trackId: track().id,
      });
      audioMock.emit("timeupdate", {
        currentTime: 1,
        duration: 0,
        trackId: track().id,
      });
    });
    expect(openCalls()).toHaveLength(0);
  });
});

describe("useSportsRecovery — PDT live latency", () => {
  it("publishes relay latency while streaming and clears it when leaving the stream", async () => {
    setupInvoke({
      health: { active: true, consecutiveFailures: 0, liveLatencyMs: 7_300 },
    });
    const { unmount } = renderHook(() => {
      useSportsRecovery();
    });

    await advance(SPORTS_SEGMENT_HEALTH_POLL_MS);
    expect(usePlayerStore.getState().sportsLiveLatencyMs).toBe(7_300);

    unmount();
    expect(usePlayerStore.getState().sportsLiveLatencyMs).toBeNull();
  });

  it("keeps the latency null when the relay reports no PDT", async () => {
    setupInvoke({
      health: { active: true, consecutiveFailures: 0, liveLatencyMs: null },
    });
    renderHook(() => {
      useSportsRecovery();
    });

    await advance(SPORTS_SEGMENT_HEALTH_POLL_MS);
    expect(usePlayerStore.getState().sportsLiveLatencyMs).toBeNull();
  });
});
