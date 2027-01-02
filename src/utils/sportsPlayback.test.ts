// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../types";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  buildSportsSourceTrack,
  closeSportsPlaybackStream,
  requestSportsChangeSource,
  resolveSportsPlaybackSource,
  SPORTS_CHANGE_SOURCE_EVENT,
  SPORTS_CLOSE_STREAM_COMMAND,
  SPORTS_OPEN_STREAM_COMMAND,
  SPORTS_STREAM_HEALTH_COMMAND,
  SportsPlaybackError,
  sportsPlaybackMessageKey,
  sportsStreamHealth,
} from "./sportsPlayback";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));

const mockedInvoke = vi.mocked(invoke);
const STREAM_URL =
  "http://127.0.0.1:45678/stream/cap-1/sports/sid-1/entry.m3u8";

function sportsTrack(): Track {
  return {
    id: "sports-src:m1:ss_abc",
    title: "Real Madrid vs Arsenal",
    artist: "Premier League",
    streamUrl: "",
    source: "sports",
    originalName: "Real Madrid vs Arsenal.mp4",
    sports: {
      matchId: "m1",
      sourceId: "ss_abc",
      sourceName: "Alpha",
      leagueName: "Premier League",
      homeTeam: "Real Madrid",
      awayTeam: "Arsenal",
      status: "live",
      clock: "34'",
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(true);
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  setHhpandaGateEnabled(false);
});

describe("resolveSportsPlaybackSource", () => {
  it("opens the live stream through sports_open_stream and returns the local proxy URL", async () => {
    mockedInvoke.mockResolvedValue({
      url: STREAM_URL,
      matchId: "m1",
      sourceId: "ss_abc",
    });

    const source = await resolveSportsPlaybackSource(sportsTrack());

    expect(mockedInvoke).toHaveBeenCalledWith(SPORTS_OPEN_STREAM_COMMAND, {
      matchId: "m1",
      sourceId: "ss_abc",
    });
    expect(source).toEqual({
      url: STREAM_URL,
      matchId: "m1",
      sourceId: "ss_abc",
    });
  });

  it("rejects a non-local or non-sports URL returned by the command", async () => {
    mockedInvoke.mockResolvedValue({
      url: "https://upstream.example/live.m3u8",
      matchId: "m1",
      sourceId: "ss_abc",
    });

    await expect(
      resolveSportsPlaybackSource(sportsTrack()),
    ).rejects.toMatchObject({ kind: "parse" });
  });

  it("maps red/unavailable source errors to a friendly key without logging URLs", async () => {
    mockedInvoke.mockRejectedValue(
      "source_unavailable [source_id] source is red (https://secret.example/x)",
    );

    let error: unknown;
    try {
      await resolveSportsPlaybackSource(sportsTrack());
    } catch (caught: unknown) {
      error = caught;
    }

    expect(error).toBeInstanceOf(SportsPlaybackError);
    expect((error as SportsPlaybackError).kind).toBe("unavailable");
    expect((error as SportsPlaybackError).rustCode).toBe("source_unavailable");
    expect(sportsPlaybackMessageKey(error)).toBe(
      "sports.playback.source_unavailable",
    );
    const mockedCaptureError = vi.mocked(captureError);
    expect(mockedCaptureError).toHaveBeenCalledTimes(1);
    const logged = JSON.stringify(mockedCaptureError.mock.calls);
    expect(logged).toContain("sports-open-stream-failed:source_unavailable");
    expect(logged).not.toContain("https://");
    expect(logged).not.toContain("secret.example");
  });

  it("maps timeout to the network error key", async () => {
    vi.useFakeTimers();
    mockedInvoke.mockImplementation(() => new Promise(() => {}));

    const pending = resolveSportsPlaybackSource(sportsTrack());
    const assertion = expect(pending).rejects.toMatchObject({
      kind: "timeout",
    });
    await vi.advanceTimersByTimeAsync(60_000);
    await assertion;
  });

  it("refuses to invoke when the gate is off", async () => {
    setHhpandaGateEnabled(false);

    await expect(
      resolveSportsPlaybackSource(sportsTrack()),
    ).rejects.toMatchObject({ kind: "gate_disabled" });
    expect(mockedInvoke).not.toHaveBeenCalled();
  });
});

describe("sportsStreamHealth / closeSportsPlaybackStream", () => {
  it("reads health through sports_stream_health and normalizes the result", async () => {
    mockedInvoke.mockResolvedValue({
      active: true,
      consecutiveFailures: 3,
    });

    await expect(sportsStreamHealth(STREAM_URL)).resolves.toEqual({
      active: true,
      consecutiveFailures: 3,
      liveLatencyMs: null,
    });
    expect(mockedInvoke).toHaveBeenCalledWith(SPORTS_STREAM_HEALTH_COMMAND, {
      url: STREAM_URL,
    });
  });

  it("passes through a PDT-backed latency and falls back to null when absent or malformed", async () => {
    mockedInvoke.mockResolvedValue({
      active: true,
      consecutiveFailures: 0,
      liveLatencyMs: 6_250,
    });
    await expect(sportsStreamHealth(STREAM_URL)).resolves.toEqual({
      active: true,
      consecutiveFailures: 0,
      liveLatencyMs: 6_250,
    });

    mockedInvoke.mockResolvedValue({
      active: true,
      consecutiveFailures: 0,
      liveLatencyMs: "not-a-number",
    });
    await expect(sportsStreamHealth(STREAM_URL)).resolves.toEqual({
      active: true,
      consecutiveFailures: 0,
      liveLatencyMs: null,
    });
  });

  it("rejects malformed health replies and non-local URLs without invoking", async () => {
    await expect(
      sportsStreamHealth("https://upstream.example/live.m3u8"),
    ).rejects.toMatchObject({ kind: "parse" });
    expect(mockedInvoke).not.toHaveBeenCalled();

    mockedInvoke.mockResolvedValue({ active: true, consecutiveFailures: -1 });
    await expect(sportsStreamHealth(STREAM_URL)).rejects.toMatchObject({
      kind: "parse",
    });
  });

  it("logs health failures by code without leaking the local URL", async () => {
    mockedInvoke.mockRejectedValue(new Error("boom"));
    await expect(sportsStreamHealth(STREAM_URL)).rejects.toBeInstanceOf(
      SportsPlaybackError,
    );
    const logged = JSON.stringify(vi.mocked(captureError).mock.calls);
    expect(logged).toContain("sports-stream-health-failed:command");
    expect(logged).not.toContain(STREAM_URL);
  });

  it("closes a session through sports_close_stream and swallows failures after logging", async () => {
    mockedInvoke.mockResolvedValue(true);
    await expect(closeSportsPlaybackStream(STREAM_URL)).resolves.toBe(true);
    expect(mockedInvoke).toHaveBeenCalledWith(SPORTS_CLOSE_STREAM_COMMAND, {
      url: STREAM_URL,
    });

    mockedInvoke.mockRejectedValue("close failed");
    await expect(closeSportsPlaybackStream(STREAM_URL)).resolves.toBe(false);
    const logged = JSON.stringify(vi.mocked(captureError).mock.calls);
    expect(logged).toContain("sports-close-stream-failed:command");
    expect(logged).not.toContain(STREAM_URL);

    mockedInvoke.mockClear();
    await expect(
      closeSportsPlaybackStream("https://upstream.example/live.m3u8"),
    ).resolves.toBe(false);
    expect(mockedInvoke).not.toHaveBeenCalled();
  });
});

describe("buildSportsSourceTrack", () => {
  it("builds a fresh synthetic track for another source without reusing the old URL", () => {
    const track = {
      ...sportsTrack(),
      streamUrl: STREAM_URL,
    };

    const next = buildSportsSourceTrack(track, {
      id: "ss_xyz",
      name: "Beta",
    });

    expect(next).toMatchObject({
      id: "sports-src:m1:ss_xyz",
      title: "Real Madrid vs Arsenal",
      artist: "Premier League · Beta",
      streamUrl: "",
      source: "sports",
      sports: {
        matchId: "m1",
        sourceId: "ss_xyz",
        sourceName: "Beta",
        leagueName: "Premier League",
        homeTeam: "Real Madrid",
        awayTeam: "Arsenal",
        status: "live",
        clock: "34'",
      },
    });
  });
});

describe("requestSportsChangeSource", () => {
  it("dispatches the change-source event with the match id", () => {
    const listener = vi.fn();
    window.addEventListener(SPORTS_CHANGE_SOURCE_EVENT, listener);
    try {
      requestSportsChangeSource("m1");
    } finally {
      window.removeEventListener(SPORTS_CHANGE_SOURCE_EVENT, listener);
    }
    expect(listener).toHaveBeenCalledTimes(1);
    const event = listener.mock.calls[0]?.[0] as CustomEvent<{
      matchId: string;
    }>;
    expect(event.detail).toEqual({ matchId: "m1" });
  });
});
