import { describe, expect, it } from "vitest";
import type { Track } from "../../types";
import { buildTrackProxyStreamUrl } from "./index";

const SPORTS_STREAM_URL =
  "http://127.0.0.1:45678/stream/cap-1/sports/sid-1/entry.m3u8";

function sportsTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "sports-src:m1:ss_abc",
    title: "Real Madrid vs Arsenal",
    artist: "Premier League",
    streamUrl: SPORTS_STREAM_URL,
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
    ...overrides,
  };
}

describe("Sports local stream URL", () => {
  it("passes the resolved sports relay URL through unchanged for mpv", () => {
    expect(buildTrackProxyStreamUrl(sportsTrack(), 45678, "cap-1")).toBe(
      SPORTS_STREAM_URL,
    );
  });

  it("never fabricates a Drive route for an unresolved sports track", () => {
    expect(
      buildTrackProxyStreamUrl(sportsTrack({ streamUrl: "" }), 45678, "cap-1"),
    ).toBe("");
  });
});
