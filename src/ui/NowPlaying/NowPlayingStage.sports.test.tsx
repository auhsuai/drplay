// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";
import en from "../../locales/en/translation.json";
import type { NowPlayingViewModel } from "./useNowPlayingViewModel";

vi.mock("react-i18next", () => {
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      acc =
        typeof acc === "object" && acc !== null
          ? (acc as Record<string, unknown>)[part]
          : undefined;
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({
      t: (key: string, fallback?: string) => resolveKey(key) ?? fallback ?? key,
    }),
  };
});

vi.mock("../../lib/AudioController", () => ({
  AudioController: { getInstance: () => ({}) },
}));
vi.mock("./components/VideoSurface", () => ({ VideoSurface: () => null }));
vi.mock("./components/VideoPlayerBar", () => ({
  VideoPlayerBar: () => <div data-testid="video-player-bar-stub" />,
}));
vi.mock("./components/SportsSourcePanel", () => ({
  SportsSourcePanel: () => <div data-testid="sports-source-panel-stub" />,
}));
vi.mock("../components/SeekBar", () => ({ SeekBar: () => null }));
vi.mock("../PlayerBar/VolumeSlider", () => ({ VolumeSlider: () => null }));

import { NowPlayingStage } from "./NowPlayingStage";

const TRACK: Track = {
  id: "sports-src:m1:ss_alpha",
  title: "Real Madrid vs Arsenal",
  artist: "Premier League · Alpha",
  streamUrl: "http://127.0.0.1:45678/stream/cap-1/sports/sid-a/entry.m3u8",
  source: "sports",
  originalName: "Real Madrid vs Arsenal.mp4",
  sports: {
    matchId: "m1",
    sourceId: "ss_alpha",
    sourceName: "Alpha",
    leagueName: "Premier League",
    homeTeam: "Real Madrid",
    awayTeam: "Arsenal",
    status: "live",
    clock: "34'",
  },
};

function vm(errorMessage: string | null): NowPlayingViewModel {
  return {
    isDownloading: false,
    errorInfo:
      errorMessage === null
        ? null
        : {
            code: "sports_stream_error",
            message: errorMessage,
            sportsMatchId: "m1",
          },
    isVideoTrack: true,
    showVideoHost: true,
    hasVideoFrame: true,
    videoReady: true,
    isBuffering: false,
    isEnded: false,
    coverUrl: null,
    setCoverUrl: vi.fn(),
    realTitle: TRACK.title,
    realArtist: TRACK.artist,
    bgColor: "",
    bgPalette: [],
    handleManualTogglePlay: vi.fn(),
    handleManualNext: vi.fn(),
    handleManualPrev: vi.fn(),
  };
}

afterEach(() => {
  cleanup();
});

describe("NowPlayingStage — live sports sources", () => {
  it("shows an in-player error screen with the manual source list and never leaves the player", () => {
    const onBack = vi.fn();
    render(
      <NowPlayingStage
        vm={vm(en.sports.playback.all_sources_failed)}
        currentTrack={TRACK}
        playback={{
          isPlaying: true,
          playMode: "normal",
          onTogglePlayMode: vi.fn(),
          isOpen: true,
        }}
        chrome={{
          isFullscreen: false,
          chromeVisible: true,
          onBack,
        }}
        menu={{}}
        backgroundStyle={{}}
        isPipActive={false}
      />,
    );

    expect(screen.getByTestId("sports-error-screen")).toBeInTheDocument();
    expect(
      screen.getByText(en.sports.playback.all_sources_failed),
    ).toBeInTheDocument();
    expect(screen.getByTestId("sports-source-panel-stub")).toBeInTheDocument();
    expect(screen.getByTestId("sports-error-manual-list")).toBeInTheDocument();
    expect(screen.queryByTestId("error-change-source")).toBeNull();
    expect(onBack).not.toHaveBeenCalled();
  });

  it("still opens the in-player source panel from the error banner path", () => {
    const onBack = vi.fn();
    render(
      <NowPlayingStage
        vm={vm(en.sports.playback.source_unavailable)}
        currentTrack={TRACK}
        playback={{
          isPlaying: true,
          playMode: "normal",
          onTogglePlayMode: vi.fn(),
          isOpen: true,
        }}
        chrome={{
          isFullscreen: false,
          chromeVisible: true,
          onBack,
        }}
        menu={{}}
        backgroundStyle={{}}
        isPipActive={false}
      />,
    );
    expect(screen.getByTestId("sports-source-panel-stub")).toBeInTheDocument();
    expect(onBack).not.toHaveBeenCalled();
  });
});
