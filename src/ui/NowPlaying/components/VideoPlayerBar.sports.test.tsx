// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioController } from "../../../lib/AudioController";
import type { Track } from "../../../types";
import en from "../../../locales/en/translation.json";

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
      t: (
        key: string,
        fallbackOrOptions?: string | Record<string, unknown>,
      ) => {
        let value =
          resolveKey(key) ??
          (typeof fallbackOrOptions === "string" ? fallbackOrOptions : key);
        if (typeof fallbackOrOptions === "object") {
          for (const [name, replacement] of Object.entries(fallbackOrOptions)) {
            value = value.replace(`{{${name}}}`, String(replacement));
          }
        }
        return value;
      },
    }),
  };
});

const audioMock = vi.hoisted(() => ({
  on: vi.fn(() => () => {}),
  getCurrentTime: vi.fn(() => 0),
  getDuration: vi.fn(() => 0),
  getCurrentTrackId: vi.fn<() => string | null>(() => null),
  getVolume: vi.fn(() => 0.5),
  isMuted: vi.fn(() => false),
  toggleMute: vi.fn(() => false),
  setVolume: vi.fn(),
}));
vi.mock("../../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

vi.mock("../../components/SeekBar", () => ({
  SeekBar: () => <div data-testid="seekbar-stub" />,
}));

import { usePlayerStore } from "../../../store/playerStore";
import {
  __resetSportsRecordingStoreForTests,
  useSportsRecordingStore,
} from "../../../store/sportsRecordingStore";
import { VideoPlayerBar } from "./VideoPlayerBar";

const LIVE_TRACK: Track = {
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
};

function baseProps(overrides: Record<string, unknown> = {}) {
  return {
    currentTrack: LIVE_TRACK,
    isPlaying: true,
    isBuffering: false,
    isDownloading: false,
    hasError: false,
    onRetry: vi.fn(),
    onTogglePlay: vi.fn(),
    onNext: vi.fn(),
    onPrev: vi.fn(),
    audio: audioMock as unknown as AudioController,
    isFullscreen: false,
    onToggleFullscreen: vi.fn(),
    onOpenMenu: vi.fn(),
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
});

describe("VideoPlayerBar — live sports", () => {
  it("shows LIVE + match clock and hides seekbar, time display and prev/next", () => {
    render(<VideoPlayerBar {...baseProps()} />);

    expect(screen.getByTestId("sports-live-badge")).toBeTruthy();
    expect(screen.getByTestId("sports-live-clock").textContent).toBe("34'");
    expect(screen.queryByTestId("seekbar-stub")).toBeNull();
    expect(screen.queryByTestId("video-time-display")).toBeNull();
    expect(screen.queryByRole("button", { name: en.player.prev })).toBeNull();
    expect(screen.queryByRole("button", { name: en.player.next })).toBeNull();
    expect(screen.getByRole("button", { name: en.player.pause })).toBeTruthy();
  });

  it("shows a clear connecting status while loading the stream", () => {
    render(
      <VideoPlayerBar
        {...baseProps({ isPlaying: false, isDownloading: true })}
      />,
    );
    expect(screen.getByTestId("sports-live-status").textContent).toBe(
      en.sports.playback.connecting,
    );
  });

  it("shows a clear buffering status while mpv waits for cache", () => {
    render(<VideoPlayerBar {...baseProps({ isBuffering: true })} />);
    expect(screen.getByTestId("sports-live-status").textContent).toBe(
      en.sports.playback.buffering,
    );
  });

  it("shows the estimated live delay from the store only when it is present", () => {
    usePlayerStore.setState({ sportsLiveLatencyMs: 8_200 });
    const { unmount } = render(<VideoPlayerBar {...baseProps()} />);
    expect(screen.getByTestId("sports-live-latency").textContent).toBe(
      "~8s delay",
    );
    unmount();

    usePlayerStore.setState({ sportsLiveLatencyMs: null });
    render(<VideoPlayerBar {...baseProps()} />);
    expect(screen.queryByTestId("sports-live-latency")).toBeNull();
  });

  it("offers a source-list toggle for live sports without leaving the player", () => {
    const onToggleSources = vi.fn();
    render(
      <VideoPlayerBar {...baseProps({ onToggleSources, sourcesOpen: true })} />,
    );
    const toggle = screen.getByTestId("sports-sources-toggle");
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    expect(toggle.getAttribute("aria-label")).toBe(en.sports.sources.title);
    fireEvent.click(toggle);
    expect(onToggleSources).toHaveBeenCalledTimes(1);
  });

  it("offers a live record control that shows red dot, elapsed and size while recording", () => {
    __resetSportsRecordingStoreForTests();
    const { unmount } = render(<VideoPlayerBar {...baseProps()} />);
    const button = screen.getByTestId("sports-record-button");
    expect(button.getAttribute("aria-label")).toBe(en.sports.recording.start);
    unmount();

    useSportsRecordingStore.setState({
      recordings: [
        {
          recordingId: "rec_1",
          matchId: "m1",
          matchName: "Real Madrid vs Arsenal",
          sourceId: "ss_abc",
          sourceName: "Alpha",
          language: "vi",
          elapsedMs: 125_000,
          size: 3 * 1024 * 1024,
          status: "recording",
          diskLow: false,
        },
      ],
    });
    render(<VideoPlayerBar {...baseProps()} />);
    expect(
      screen.getByTestId("sports-record-button").getAttribute("aria-label"),
    ).toBe(en.sports.recording.stop);
    expect(screen.getByTestId("sports-record-dot")).toBeInTheDocument();
    expect(screen.getByTestId("sports-record-elapsed").textContent).toBe(
      "2:05",
    );
    expect(screen.getByTestId("sports-record-size").textContent).toBe("3 MB");
    __resetSportsRecordingStoreForTests();
  });
});
