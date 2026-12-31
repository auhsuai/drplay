import { describe, expect, it } from "vitest";
import { buildTrackProxyStreamUrl } from "./index";
import type { Track } from "../../types";

const SOURCE3_STREAM_URL =
  "http://127.0.0.1:45678/stream/cap-1/v3/sid-1/entry.m3u8";

function source3Track(overrides: Partial<Track> = {}): Track {
  return {
    id: "source3:vs3_1234567890abcdef12345678:ve3_abcdef1234567890abcdef12",
    title: "Tập 11",
    artist: "KK - Vietsub",
    streamUrl: SOURCE3_STREAM_URL,
    source: "source3",
    originalName: "Tập 11.mp4",
    source3: {
      showId: "vs3_1234567890abcdef12345678",
      episodeId: "ve3_abcdef1234567890abcdef12",
      epKey: "11",
      serverKey: "kk:vietsub",
      serverLabel: "KK - Vietsub",
    },
    ...overrides,
  };
}

describe("Video source 3 local stream URL", () => {
  it("passes the resolved v3 relay URL through unchanged for mpv", () => {
    expect(buildTrackProxyStreamUrl(source3Track(), 45678, "cap-1")).toBe(
      SOURCE3_STREAM_URL,
    );
  });

  it("never fabricates a Drive route for an unresolved source3 track", () => {
    expect(
      buildTrackProxyStreamUrl(source3Track({ streamUrl: "" }), 45678, "cap-1"),
    ).toBe("");
  });
});
