import { describe, expect, it } from "vitest";
import { buildTrackProxyStreamUrl } from "./index";
import type { Track } from "../../types";

const HHPANDA_STREAM_URL =
  "http://127.0.0.1:45678/stream/cap-1/hh/sid-1/entry.m3u8";

function hhpandaTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "hhpanda:show-a:tap-1",
    title: "Tập 1",
    artist: "Vietsub",
    streamUrl: HHPANDA_STREAM_URL,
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
    ...overrides,
  };
}

describe("HHPanda local stream URL", () => {
  it("passes the resolved relay URL through unchanged for mpv", () => {
    expect(buildTrackProxyStreamUrl(hhpandaTrack(), 45678, "cap-1")).toBe(
      HHPANDA_STREAM_URL,
    );
  });

  it("never fabricates a Drive route for an unresolved HHPanda track", () => {
    expect(
      buildTrackProxyStreamUrl(hhpandaTrack({ streamUrl: "" }), 45678, "cap-1"),
    ).toBe("");
  });
});
