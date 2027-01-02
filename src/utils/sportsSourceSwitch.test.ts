// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../types";
import { usePlayerStore } from "../store/playerStore";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import { showErrorToast } from "./simpleToast";
import { __resetSportsRecoveryForTests } from "./sportsRecovery";
import { switchSportsSourceManually } from "./sportsSourceSwitch";

const audioMock = vi.hoisted(() => ({
  playTrack: vi.fn(() => Promise.resolve()),
  reloadTrack: vi.fn(() => Promise.resolve()),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("./errorLog", () => ({ captureError: vi.fn(() => Promise.resolve()) }));
vi.mock("./simpleToast", () => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn(),
}));
vi.mock("../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));
vi.mock("i18next", () => ({
  default: { t: (key: string) => `t:${key}` },
}));

const invokeMock = vi.mocked(invoke);
const URL_A = "http://127.0.0.1:45678/stream/cap-1/sports/sid-a/entry.m3u8";
const URL_B = "http://127.0.0.1:45678/stream/cap-1/sports/sid-b/entry.m3u8";

function track(overrides: Partial<Track> = {}): Track {
  return {
    id: "sports-src:m1:ss_alpha",
    title: "Real Madrid vs Arsenal",
    artist: "Premier League · Alpha",
    streamUrl: URL_A,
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
    ...overrides,
  };
}

const BETA = {
  id: "ss_beta",
  name: "Beta",
  provider: "footybite",
  health: "green" as const,
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetSportsRecoveryForTests();
  setHhpandaGateEnabled(true);
  const current = track();
  usePlayerStore.setState({
    currentTrack: current,
    isPlaying: true,
    errorInfo: null,
    originalQueue: [current],
    playbackQueue: [current],
  });
});

afterEach(() => {
  vi.useRealTimers();
  localStorage.clear();
  setHhpandaGateEnabled(false);
});

describe("switchSportsSourceManually", () => {
  it("opens the picked source fresh, updates the current track and keeps playback alive", async () => {
    invokeMock.mockResolvedValue({
      url: URL_B,
      matchId: "m1",
      sourceId: "ss_beta",
    });

    const ok = await switchSportsSourceManually(track(), BETA);

    expect(ok).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("sports_open_stream", {
      matchId: "m1",
      sourceId: "ss_beta",
    });
    const state = usePlayerStore.getState();
    expect(state.currentTrack).toMatchObject({
      id: "sports-src:m1:ss_beta",
      streamUrl: URL_B,
      sports: { sourceId: "ss_beta", sourceName: "Beta" },
    });
    expect(state.playbackQueue[0]).toMatchObject({
      id: "sports-src:m1:ss_beta",
      streamUrl: URL_B,
    });
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "sports-src:m1:ss_beta",
        streamUrl: URL_B,
      }),
    );
    expect(audioMock.reloadTrack).not.toHaveBeenCalled();
    expect(showErrorToast).not.toHaveBeenCalled();
  });

  it("re-resolves the same source fresh and reloads instead of resuming the old URL", async () => {
    invokeMock.mockResolvedValue({
      url: URL_B,
      matchId: "m1",
      sourceId: "ss_alpha",
    });

    const ok = await switchSportsSourceManually(track(), {
      id: "ss_alpha",
      name: "Alpha",
    });

    expect(ok).toBe(true);
    expect(invokeMock).toHaveBeenCalledWith("sports_open_stream", {
      matchId: "m1",
      sourceId: "ss_alpha",
    });
    expect(audioMock.reloadTrack).toHaveBeenCalledWith(
      expect.objectContaining({
        id: "sports-src:m1:ss_alpha",
        streamUrl: URL_B,
      }),
    );
    expect(audioMock.playTrack).not.toHaveBeenCalled();
  });

  it("keeps the player on the current track and reports a clear error when open fails", async () => {
    invokeMock.mockRejectedValue(
      "source_unavailable [source_id] source is red (unresolved_provider)",
    );

    const ok = await switchSportsSourceManually(track(), BETA);

    expect(ok).toBe(false);
    expect(audioMock.playTrack).not.toHaveBeenCalled();
    const state = usePlayerStore.getState();
    expect(state.currentTrack?.id).toBe("sports-src:m1:ss_alpha");
    expect(state.currentTrack?.streamUrl).toBe(URL_A);
    expect(state.errorInfo).toEqual({
      code: "sports_stream_error",
      message: "t:sports.playback.source_unavailable",
      sportsMatchId: "m1",
    });
    expect(showErrorToast).toHaveBeenCalledWith(
      "t:sports.playback.source_unavailable",
    );
    expect(vi.mocked(captureError)).toHaveBeenCalled();
  });

  it("drops a stale manual switch when the track changes while opening", async () => {
    let resolveOpen: ((value: unknown) => void) | undefined;
    invokeMock.mockImplementation(
      (command: string) =>
        new Promise((resolve) => {
          if (command === "sports_open_stream") resolveOpen = resolve;
          else resolve(true);
        }),
    );

    const pending = switchSportsSourceManually(track(), BETA);
    const music: Track = {
      id: "drive-1",
      title: "Song",
      artist: "Artist",
      streamUrl: "/drive/1",
    };
    usePlayerStore.setState({ currentTrack: music });
    resolveOpen?.({ url: URL_B, matchId: "m1", sourceId: "ss_beta" });

    await expect(pending).resolves.toBe(false);
    expect(audioMock.playTrack).not.toHaveBeenCalled();
    expect(invokeMock).toHaveBeenCalledWith("sports_close_stream", {
      url: URL_B,
    });
  });
});
