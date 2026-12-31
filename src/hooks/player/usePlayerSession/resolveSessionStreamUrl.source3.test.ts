// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../../../types";
import { getValidToken } from "../../../utils/apiClient";
import { setHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import { __resetSource3PlaybackForTests } from "../../../utils/source3Playback";
import { captureError } from "../../../utils/errorLog";
import { resolveSessionStreamUrl } from "./resolveSessionStreamUrl";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../../utils/errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));
vi.mock("../../../utils/apiClient", () => ({
  getValidToken: vi.fn(() => Promise.resolve("test-token")),
}));
vi.mock("../../../utils/streamPrefetcher", () => ({
  getPrefetchedStreamUrl: vi.fn(() => undefined),
  buildStreamUrl: vi.fn((id: string) => `/drive-stream/${id}`),
}));

const mockedInvoke = vi.mocked(invoke);
const mockedGetValidToken = vi.mocked(getValidToken);
const mockedCaptureError = vi.mocked(captureError);
const SHOW_ID = "vs3_1234567890abcdef12345678";
const EPISODE_ID = "ve3_abcdef1234567890abcdef12";
const STREAM_URL = "http://127.0.0.1:45678/stream/cap-1/v3/sid-1/entry.m3u8";

function makeTrack(): Track {
  return {
    id: `source3:${SHOW_ID}:${EPISODE_ID}`,
    title: "Tập 11",
    artist: "KK - Vietsub",
    streamUrl: "",
    source: "source3",
    originalName: "Tập 11.mp4",
    source3: {
      showId: SHOW_ID,
      episodeId: EPISODE_ID,
      epKey: "11",
      serverKey: "kk:vietsub",
      serverLabel: "KK - Vietsub",
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetSource3PlaybackForTests();
  setHhpandaGateEnabled(true);
});

describe("resolveSessionStreamUrl — Video source 3", () => {
  it("re-opens the v3 stream without a Google token", async () => {
    mockedInvoke.mockResolvedValue({ url: STREAM_URL, engine: "hls" });
    const url = await resolveSessionStreamUrl(
      makeTrack(),
      new AbortController().signal,
      () => false,
    );
    expect(url).toBe(STREAM_URL);
    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(mockedInvoke).toHaveBeenCalledWith("video_source_3_open_stream", {
      episodeId: EPISODE_ID,
    });
  });

  it("returns empty quietly when gate off and on failure without raw data", async () => {
    setHhpandaGateEnabled(false);
    await expect(
      resolveSessionStreamUrl(makeTrack(), new AbortController().signal, () => false),
    ).resolves.toBe("");
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(mockedCaptureError).not.toHaveBeenCalled();

    setHhpandaGateEnabled(true);
    mockedInvoke.mockRejectedValueOnce(new Error("raw https://secret.invalid/x"));
    await expect(
      resolveSessionStreamUrl(makeTrack(), new AbortController().signal, () => false),
    ).resolves.toBe("");
    const logged = JSON.stringify(mockedCaptureError.mock.calls);
    expect(logged).toContain("session-restore-video-source-3-fail");
    expect(logged).not.toContain("secret.invalid");
    expect(logged).not.toContain(SHOW_ID);
  });
});
