// @vitest-environment jsdom
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import en from "../../locales/en/translation.json";
import { usePlayerStore } from "../../store/playerStore";
import { makeTrack, renderPlayer } from "./playerBarTestUtils";

const LIVE_TRACK = makeTrack({
  id: "sports-src:m1:ss_abc",
  title: "Real Madrid vs Arsenal",
  artist: "Premier League · Alpha",
  streamUrl: "http://127.0.0.1:45678/stream/cap-1/sports/sid-1/entry.m3u8",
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
});

describe("PlayerBar — live sports", () => {
  it("shows LIVE + match clock and hides seek, prev/next and More menu", () => {
    renderPlayer({ currentTrack: LIVE_TRACK });

    expect(screen.getByTestId("playerbar-video-title").textContent).toBe(
      "Real Madrid vs Arsenal",
    );
    expect(screen.getByTestId("sports-live-badge")).toBeTruthy();
    expect(screen.getByTestId("sports-live-clock").textContent).toBe("34'");
    expect(screen.queryByTestId("seek-elapsed")).toBeNull();
    expect(screen.queryByRole("button", { name: en.player.prev })).toBeNull();
    expect(screen.queryByRole("button", { name: en.player.next })).toBeNull();
    expect(screen.queryByTestId("playerbar-more-menu")).toBeNull();
    expect(screen.getByRole("button", { name: en.player.play })).toBeTruthy();
  });

  it("shows the error banner with a change-source button and clears the error", () => {
    usePlayerStore.setState({
      errorInfo: {
        code: "sports_stream_error",
        message: en.sports.playback.source_unavailable,
        sportsMatchId: "m1",
      },
    });
    renderPlayer({ currentTrack: LIVE_TRACK });

    expect(
      screen.getByText(en.sports.playback.source_unavailable),
    ).toBeTruthy();
    const change = screen.getByRole("button", {
      name: en.sports.playback.change_source,
    });
    fireEvent.click(change);
    expect(usePlayerStore.getState().errorInfo).toBeNull();
  });
});
