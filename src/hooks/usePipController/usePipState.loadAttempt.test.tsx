// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";
import type { PipStatePayload } from "../../lib/pipWindow";

const mocks = vi.hoisted(() => ({
  emitTo: vi.fn(() => Promise.resolve()),
  handlers: new Map<string, (payload: unknown) => void>(),
}));

vi.mock("@tauri-apps/api/event", () => ({ emitTo: mocks.emitTo }));

vi.mock("../../lib/AudioController", () => ({
  AudioController: {
    getInstance: () => ({
      on: (event: string, handler: (payload: unknown) => void) => {
        mocks.handlers.set(event, handler);
        return () => {
          mocks.handlers.delete(event);
        };
      },
      getCurrentTime: () => 1,
      getDuration: () => 120,
      getCurrentTrackId: () => "video-1",
      getVolume: () => 0.5,
      isMuted: () => false,
      getBuffered: () => ({
        buffered: { length: 0, start: () => 0, end: () => 0 },
      }),
    }),
  },
}));

vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn(() => Promise.resolve()),
}));

import { usePipState } from "./usePipState";
import { usePlayerStore } from "../../store/playerStore";

const video1 = {
  id: "video-1",
  title: "Video 1",
  artist: "Artist",
  streamUrl: "stream",
  originalName: "movie.mkv",
} satisfies Track;

const video2 = {
  ...video1,
  id: "video-2",
  title: "Video 2",
} satisfies Track;

function emittedPayload(): PipStatePayload {
  const call = mocks.emitTo.mock.calls[mocks.emitTo.mock.calls.length - 1] as
    [string, string, PipStatePayload] | undefined;
  if (call === undefined) throw new Error("expected a pip-state emit");
  return call[2];
}

describe("usePipState loadAttempt", () => {
  beforeEach(() => {
    mocks.emitTo.mockClear();
    mocks.handlers.clear();
    usePlayerStore.setState({ currentTrack: video1 });
  });

  it("publishes the engine load attempt from the buffering event", () => {
    const { result } = renderHook(() =>
      usePipState({
        currentTrack: video1,
        isPlaying: true,
        isDownloading: false,
        isVideoActive: true,
        hasError: false,
        loadNonce: 0,
      }),
    );

    act(() => {
      result.current.publishPipState();
    });
    expect(emittedPayload().loadAttempt).toBeNull();

    act(() => {
      mocks.handlers.get("buffering")?.({
        isBuffering: true,
        trackId: "video-1",
        attempt: 7,
      });
    });
    act(() => {
      result.current.publishPipState();
    });
    expect(emittedPayload().loadAttempt).toBe(7);
  });

  it("drops the previous attempt when the track changes until the new load reports one", () => {
    const { result, rerender } = renderHook(
      ({ track }: { track: Track }) =>
        usePipState({
          currentTrack: track,
          isPlaying: true,
          isDownloading: false,
          isVideoActive: true,
          hasError: false,
          loadNonce: 0,
        }),
      { initialProps: { track: video1 } },
    );

    act(() => {
      mocks.handlers.get("buffering")?.({
        isBuffering: true,
        trackId: "video-1",
        attempt: 7,
      });
    });
    act(() => {
      result.current.publishPipState();
    });
    expect(emittedPayload().loadAttempt).toBe(7);

    usePlayerStore.setState({ currentTrack: video2 });
    rerender({ track: video2 });
    act(() => {
      result.current.publishPipState();
    });
    expect(emittedPayload().loadAttempt).toBeNull();

    act(() => {
      mocks.handlers.get("buffering")?.({
        isBuffering: true,
        trackId: "video-2",
        attempt: 8,
      });
    });
    act(() => {
      result.current.publishPipState();
    });
    expect(emittedPayload().loadAttempt).toBe(8);
  });
});
