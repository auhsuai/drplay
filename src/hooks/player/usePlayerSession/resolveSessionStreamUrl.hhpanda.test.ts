// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../../../types";
import { getValidToken } from "../../../utils/apiClient";
import { setHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import { __resetHhpandaPlaybackForTests } from "../../../utils/hhpandaPlayback";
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

const STREAM_URL = "http://127.0.0.1:45678/stream/cap-1/hh/sid-1/entry.m3u8";

function makeHhpandaTrack(): Track {
  return {
    id: "hhpanda:show-a:tap-1",
    title: "Tập 1",
    artist: "Vietsub",
    streamUrl: "",
    source: "hhpanda",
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
      ],
    },
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetHhpandaPlaybackForTests();
  setHhpandaGateEnabled(true);
});

describe("resolveSessionStreamUrl — HHPanda", () => {
  it("re-opens the stream without a Google token", async () => {
    mockedInvoke.mockResolvedValue({
      url: STREAM_URL,
      engine: "pro",
      qtype: "pro",
      sv: 1,
    });

    const url = await resolveSessionStreamUrl(
      makeHhpandaTrack(),
      new AbortController().signal,
      () => false,
    );

    expect(url).toBe(STREAM_URL);
    expect(mockedGetValidToken).not.toHaveBeenCalled();
    expect(mockedInvoke).toHaveBeenCalledWith("hhpanda_open_stream", {
      postId: "101",
      ep: "tap-1",
      sv: 1,
      quality: "1080",
    });
  });

  it("returns an empty URL (no crash, no token) when the gate is off", async () => {
    setHhpandaGateEnabled(false);
    const url = await resolveSessionStreamUrl(
      makeHhpandaTrack(),
      new AbortController().signal,
      () => false,
    );
    expect(url).toBe("");
    expect(mockedInvoke).not.toHaveBeenCalled();
    expect(mockedGetValidToken).not.toHaveBeenCalled();
  });

  it("returns an empty URL when open_stream fails", async () => {
    mockedInvoke.mockRejectedValue(new Error("network_error [fetch]: down"));
    const url = await resolveSessionStreamUrl(
      makeHhpandaTrack(),
      new AbortController().signal,
      () => false,
    );
    expect(url).toBe("");
  });
});
