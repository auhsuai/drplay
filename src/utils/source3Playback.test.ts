// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../types";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  __resetSource3PlaybackForTests,
  getCurrentSource3Playback,
  releaseSource3Playback,
  resolveSource3PlaybackSource,
  Source3PlaybackError,
  source3PlaybackMessageKey,
  SOURCE3_CLOSE_STREAM_COMMAND,
  SOURCE3_OPEN_STREAM_COMMAND,
  SOURCE3_PROXY_START_COMMAND,
  subscribeSource3Playback,
} from "./source3Playback";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const mockedCaptureError = vi.mocked(captureError);
const SHOW_ID = "vs3_1234567890abcdef12345678";
const EPISODE_ID = "ve3_abcdef1234567890abcdef12";
const STREAM_A = `http://127.0.0.1:45678/stream/cap-1/v3/sid-a/entry.m3u8`;
const STREAM_B = `http://127.0.0.1:45678/stream/cap-1/v3/sid-b/entry.m3u8`;
const SUBTITLE_A = `http://127.0.0.1:45678/stream/cap-1/v3/sid-a/subtitle.vtt`;

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: `source3:${SHOW_ID}:${EPISODE_ID}`,
    title: "Tập 11",
    artist: "KK - Vietsub",
    streamUrl: "",
    source: "source3",
    mimeType: "video/mp4",
    originalName: "Tập 11.mp4",
    source3: {
      showId: SHOW_ID,
      episodeId: EPISODE_ID,
      epKey: "11",
      serverKey: "kk:vietsub",
      serverLabel: "KK - Vietsub",
    },
    ...overrides,
  };
}

function invokeCalls(command: string): Array<Record<string, unknown>> {
  return (
    mockedInvoke.mock.calls as unknown as Array<
      [string, Record<string, unknown> | undefined]
    >
  )
    .filter((call) => call[0] === command)
    .map((call) => call[1] ?? {});
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetSource3PlaybackForTests();
  setHhpandaGateEnabled(true);
});

afterEach(() => {
  vi.useRealTimers();
});

describe("source3Playback", () => {
  it("opens ve3 episode through open_stream and stores local session", async () => {
    mockedInvoke.mockResolvedValue({
      url: STREAM_A,
      engine: "hls",
      serverLabel: "KK - Vietsub",
      title: "Tập 11",
      subtitleUrl: SUBTITLE_A,
    });
    const listener = vi.fn();
    const unsubscribe = subscribeSource3Playback(listener);
    const source = await resolveSource3PlaybackSource(makeTrack());
    expect(invokeCalls(SOURCE3_OPEN_STREAM_COMMAND)).toEqual([
      { episodeId: EPISODE_ID },
    ]);
    expect(source).toEqual({
      trackId: makeTrack().id,
      showId: SHOW_ID,
      episodeId: EPISODE_ID,
      epKey: "11",
      serverKey: "kk:vietsub",
      serverLabel: "KK - Vietsub",
      url: STREAM_A,
      engine: "hls",
      subtitleUrl: SUBTITLE_A,
      title: "Tập 11",
    });
    expect(getCurrentSource3Playback()).toEqual(source);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it("rejects gate off, missing metadata, invalid ids, unopenable and non-local handle", async () => {
    setHhpandaGateEnabled(false);
    await expect(resolveSource3PlaybackSource(makeTrack())).rejects.toMatchObject({
      kind: "gate_disabled",
    });
    expect(mockedInvoke).not.toHaveBeenCalled();
    setHhpandaGateEnabled(true);

    const missing = makeTrack();
    delete missing.source3;
    await expect(resolveSource3PlaybackSource(missing)).rejects.toMatchObject({
      kind: "no_metadata",
    });
    const invalid = makeTrack({
      source3: {
        showId: SHOW_ID,
        episodeId: "ve3_bad",
        epKey: "11",
        serverKey: "kk:vietsub",
        serverLabel: "KK - Vietsub",
      },
    });
    await expect(resolveSource3PlaybackSource(invalid)).rejects.toMatchObject({
      kind: "source_unavailable",
    });
    await expect(
      resolveSource3PlaybackSource(makeTrack({ sourceUnavailable: true })),
    ).rejects.toMatchObject({ kind: "source_unavailable" });
    expect(mockedInvoke).not.toHaveBeenCalled();

    mockedInvoke.mockResolvedValue({
      url: "http://evil.invalid/v3/x",
      engine: "hls",
    });
    await expect(resolveSource3PlaybackSource(makeTrack())).rejects.toMatchObject({
      kind: "parse",
    });
    expect(JSON.stringify(mockedCaptureError.mock.calls)).not.toContain("evil.invalid");
  });

  it("starts proxy once on proxy_not_started and closes previous session", async () => {
    mockedInvoke
      .mockRejectedValueOnce(new Error("stream proxy is not started"))
      .mockResolvedValueOnce({ port: 45678, capability: "cap-1" })
      .mockResolvedValueOnce({ url: STREAM_A, engine: "hls" });
    const source = await resolveSource3PlaybackSource(makeTrack());
    expect(source.url).toBe(STREAM_A);
    expect(invokeCalls(SOURCE3_PROXY_START_COMMAND)).toEqual([{}]);

    mockedInvoke.mockResolvedValueOnce({ url: STREAM_B, engine: "hls" });
    const next = await resolveSource3PlaybackSource(makeTrack());
    expect(next.url).toBe(STREAM_B);
    expect(invokeCalls(SOURCE3_CLOSE_STREAM_COMMAND)).toEqual([{ url: STREAM_A }]);
  });

  it("aborts after open closes the session and release closes on stop/gate off", async () => {
    const controller = new AbortController();
    mockedInvoke.mockImplementation((command: string) => {
      if (command === SOURCE3_OPEN_STREAM_COMMAND) {
        controller.abort();
        return Promise.resolve({ url: STREAM_A, engine: "hls" });
      }
      return Promise.resolve(true);
    });
    await expect(
      resolveSource3PlaybackSource(makeTrack(), { signal: controller.signal }),
    ).rejects.toMatchObject({ name: "AbortError" });
    expect(invokeCalls(SOURCE3_CLOSE_STREAM_COMMAND)).toEqual([{ url: STREAM_A }]);

    __resetSource3PlaybackForTests();
    mockedInvoke.mockReset();
    mockedInvoke.mockResolvedValue({ url: STREAM_A, engine: "hls" });
    await resolveSource3PlaybackSource(makeTrack());
    releaseSource3Playback();
    expect(getCurrentSource3Playback()).toBeNull();
    expect(invokeCalls(SOURCE3_CLOSE_STREAM_COMMAND)).toEqual([{ url: STREAM_A }]);
  });

  it("maps error kinds to source3 i18n keys", () => {
    expect(source3PlaybackMessageKey(new Source3PlaybackError("gate_disabled"))).toBe(
      "source3.playback.gate_disabled",
    );
    expect(source3PlaybackMessageKey(new Source3PlaybackError("source_unavailable"))).toBe(
      "source3.playback.unavailable",
    );
    expect(source3PlaybackMessageKey(new Source3PlaybackError("proxy_start"))).toBe(
      "source3.playback.proxy_failed",
    );
    expect(source3PlaybackMessageKey(new Source3PlaybackError("timeout"))).toBe(
      "source3.playback.network_error",
    );
  });
});
