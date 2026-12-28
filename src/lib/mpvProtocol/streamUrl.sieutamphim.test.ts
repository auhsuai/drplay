import { describe, expect, it } from "vitest";
import { buildTrackProxyStreamUrl } from "./index";
import type { Track } from "../../types";

const STP_STREAM_URL =
  "http://127.0.0.1:45678/stream/cap-1/stp/sid-1/video.mp4";

function stpTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "stp:show-a:tap-1",
    title: "Tập 1",
    artist: "hx",
    streamUrl: STP_STREAM_URL,
    source: "sieutamphim",
    originalName: "Tập 1.mp4",
    stp: {
      slug: "show-a",
      ep: "tap-1",
      servers: ["hx"],
      hasHx: true,
      hasKp: false,
    },
    ...overrides,
  };
}

describe("SieuTamPhim local stream URL", () => {
  it("passes the resolved relay URL through unchanged for mpv", () => {
    expect(buildTrackProxyStreamUrl(stpTrack(), 45678, "cap-1")).toBe(
      STP_STREAM_URL,
    );
  });

  it("never fabricates a Drive route for an unresolved STP track", () => {
    expect(
      buildTrackProxyStreamUrl(stpTrack({ streamUrl: "" }), 45678, "cap-1"),
    ).toBe("");
  });
});
