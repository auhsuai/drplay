// @vitest-environment jsdom
import { act } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usePlayerStore } from "../../store/playerStore";
import { armRestoreResume } from "./restoreResume";
import { getWatchResumeStart } from "../../utils/watchResume";
import {
  cleanupPlayerTrackPlaybackTest,
  makeTrack,
  renderPlayback,
  setupPlayerTrackPlaybackTest,
} from "./usePlayerTrackPlayback.testUtils";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));

vi.mock("../../db/kv", () => ({
  set: vi.fn(() => Promise.resolve()),
}));

vi.mock("tauri-plugin-keepawake-api", () => ({
  start: vi.fn(() => Promise.resolve()),
  stop: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../utils/history", () => ({
  recordPlay: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../utils/metadata", () => ({
  getTrackMetadata: vi.fn(() => Promise.resolve({ duration: 200 })),
  metadataCache: new Map(),
}));

vi.mock("../../utils/apiClient", () => ({
  getValidToken: vi.fn(() => Promise.resolve("test-token")),
}));

vi.mock("../../utils/streamPrefetcher", () => ({
  getPrefetchedStreamUrl: vi.fn(() => undefined),
  buildStreamUrl: vi.fn((id: string) => `/drive-stream/${id}`),
}));

vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
}));

vi.mock("../../utils/swPrefetch", () => ({
  prefetchTrackInServiceWorker: vi.fn(),
}));

vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn(),
}));

vi.mock("../../utils/watchResume", () => ({
  getWatchResumeStart: vi.fn(),
}));

const audioMock = vi.hoisted(() => ({
  on: vi.fn(() => () => {}),
  release: vi.fn(),
  playTrack: vi.fn(),
}));

vi.mock("../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

beforeEach(() => {
  setupPlayerTrackPlaybackTest();
});

afterEach(() => {
  cleanupPlayerTrackPlaybackTest();
});

describe("usePlayerTrackPlayback — resume from the last watched position", () => {
  it("a direct card click resumes from the stored playhead when the setting is on", async () => {
    vi.mocked(getWatchResumeStart).mockResolvedValue(42);
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"));
    });

    expect(getWatchResumeStart).toHaveBeenCalledWith("t1");
    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
      42,
    );
  });

  it("a direct card click starts at zero when the resume setting is off", async () => {
    localStorage.setItem("drplay_resume_from_last_position", "false");
    vi.mocked(getWatchResumeStart).mockResolvedValue(42);
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"));
    });

    expect(getWatchResumeStart).not.toHaveBeenCalled();
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
      undefined,
    );
  });

  it("a file with no stored playhead starts at zero", async () => {
    vi.mocked(getWatchResumeStart).mockResolvedValue(undefined);
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"));
    });

    expect(getWatchResumeStart).toHaveBeenCalledWith("t1");
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
      undefined,
    );
  });

  it("auto next/prev never reads or applies the stored playhead", async () => {
    vi.mocked(getWatchResumeStart).mockResolvedValue(42);
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"), undefined, true);
    });

    expect(getWatchResumeStart).not.toHaveBeenCalled();
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
      undefined,
    );
  });

  it("a queue-panel selection is navigation but still resumes", async () => {
    vi.mocked(getWatchResumeStart).mockResolvedValue(42);
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(
        makeTrack("t1"),
        undefined,
        true,
        [],
        undefined,
        true,
      );
    });

    expect(getWatchResumeStart).toHaveBeenCalledWith("t1");
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
      42,
    );
  });

  it("the session restore hint wins over the stored playhead", async () => {
    armRestoreResume("t1", 12);
    vi.mocked(getWatchResumeStart).mockResolvedValue(42);
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"));
    });

    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).toHaveBeenCalledWith(
      expect.objectContaining({ id: "t1" }),
      12,
    );
  });

  it("clicking the already-loaded paused track never seeks", async () => {
    vi.mocked(getWatchResumeStart).mockResolvedValue(42);
    const loaded = makeTrack("t1");
    usePlayerStore.setState({ currentTrack: loaded, isPlaying: false });
    const { result } = renderPlayback();

    await act(async () => {
      await result.current.handlePlayTrack(makeTrack("t1"));
    });

    expect(getWatchResumeStart).not.toHaveBeenCalled();
    expect(audioMock.playTrack).toHaveBeenCalledTimes(1);
    expect(audioMock.playTrack).toHaveBeenCalledWith(loaded, undefined);
  });
});
