// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../../../types";
import { getValidToken } from "../../../utils/apiClient";
import { setHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import { __resetStpPlaybackForTests } from "../../../utils/sieutamphimPlayback";
import { captureError } from "../../../utils/errorLog";
import { resolveSessionStreamUrl } from "./resolveSessionStreamUrl";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../../../utils/errorLog", () => ({
  captureError: vi.fn(() => Promise.resolve()),
}));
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

const STREAM_URL = "http://127.0.0.1:45678/stream/cap-1/stp/sid-1/video.mp4";

function makeStpTrack(): Track {
  return {
    id: "stp:show-a:tap-1",
    title: "Tập 1",
    artist: "hx",
    streamUrl: "",
    source: "sieutamphim",
    originalName: "Tập 1.mp4",
    stp: {
      slug: "show-a",
      ep: "tap-1",
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetStpPlaybackForTests();
  setHhpandaGateEnabled(true);
});

describe("resolveSessionStreamUrl — SieuTamPhim", () => {
  it("re-opens the stream without a Google token", async () => {
    mockedInvoke.mockResolvedValue({
      url: STREAM_URL,
      engine: "hx",
      server: "hx",
      quality: "1080p",
    });

    const url = await resolveSessionStreamUrl(
      makeStpTrack(),
      new AbortController().signal,
      () => false,
    );

    expect(url).toBe(STREAM_URL);
    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(mockedInvoke).toHaveBeenCalledWith("sieutamphim_open_stream", {
      slug: "show-a",
      ep: "tap-1",
      server: null,
      quality: null,
      baseOverride: null,
    });
  });

  it("returns an empty URL quietly (no invoke, no token, no log noise) when the gate is off", async () => {
    setHhpandaGateEnabled(false);
    const url = await resolveSessionStreamUrl(
      makeStpTrack(),
      new AbortController().signal,
      () => false,
    );
    expect(url).toBe("");
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(mockedCaptureError).not.toHaveBeenCalled();
  });

  it("returns an empty URL when open_stream fails", async () => {
    mockedInvoke.mockRejectedValue(
      new Error("network_error [fetch]: https://secret.example"),
    );
    const url = await resolveSessionStreamUrl(
      makeStpTrack(),
      new AbortController().signal,
      () => false,
    );
    expect(url).toBe("");
    const logged = JSON.stringify(mockedCaptureError.mock.calls);
    expect(logged).not.toContain("secret.example");
  });
});
