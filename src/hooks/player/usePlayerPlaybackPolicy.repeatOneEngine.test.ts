// @vitest-environment jsdom
import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauriMocks.listen }));
vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));

import { MpvAudioController } from "../../lib/mpvAudio";
import { BufferingTracker } from "../../lib/mpvPlaybackMachines";
import { __resetPlaybackTimingForTests } from "../../lib/playbackTiming";
import {
  PROXY_PORT,
  fireMpvEvent,
  tauriListeners,
  type TauriHandler,
} from "../../lib/mpvAudio/index.testUtils";
import { usePlayerStore } from "../../store/playerStore";
import { resetAdvanceGuard } from "../../utils/playerError";
import { usePlayerPlaybackPolicy } from "./usePlayerPlaybackPolicy";
import { __resetPlaybackIntentForTests } from "./playbackIntent";

let ctrl: MpvAudioController;

vi.mock("../../lib/AudioController", () => ({
  AudioController: { getInstance: () => ctrl },
}));

const trackA: Track = {
  id: "A",
  title: "Track A",
  artist: "Artist",
  streamUrl: "/drive-stream/A",
};

function attachMocks(): void {
  tauriMocks.invoke.mockImplementation((command: string) =>
    command === "stream_proxy_start"
      ? Promise.resolve({ port: PROXY_PORT, capability: "test-capability" })
      : Promise.resolve(undefined),
  );
  tauriMocks.listen.mockImplementation(
    (name: string, handler: TauriHandler): Promise<() => void> => {
      const list = tauriListeners.get(name) ?? [];
      list.push(handler);
      tauriListeners.set(name, list);
      return Promise.resolve(() => {
        tauriListeners.set(
          name,
          (tauriListeners.get(name) ?? []).filter((h) => h !== handler),
        );
      });
    },
  );
}

function mpvCommands(): string[][] {
  return (
    tauriMocks.invoke.mock.calls as unknown as Array<
      [string, Record<string, unknown>?]
    >
  )
    .filter((call) => call[0] === "mpv_command")
    .map((call) => call[1]?.["cmd"] as string[]);
}

describe("usePlayerPlaybackPolicy repeat-one replay through the real engine (audit #10)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    attachMocks();
    ctrl = new MpvAudioController();
    __resetPlaybackIntentForTests();
    __resetPlaybackTimingForTests();
    resetAdvanceGuard();
    usePlayerStore.setState({
      currentTrack: trackA,
      isPlaying: true,
      playMode: "repeat-one",
      brokenTrackIds: [],
      errorInfo: null,
    });
  });

  afterEach(() => {
    cleanup();
    ctrl.release();
    usePlayerStore.setState({
      currentTrack: null,
      isPlaying: false,
      playMode: "normal",
      brokenTrackIds: [],
      errorInfo: null,
    });
    resetAdvanceGuard();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("10 ended loops replay the same track with NO seek 0 and NO seek-spinner request", async () => {
    const onNextTrack = vi.fn();
    renderHook(() => {
      usePlayerPlaybackPolicy({ onNextTrack });
    });

    await act(async () => {
      await ctrl.playTrack(trackA);
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(ctrl.getCurrentTrackId()).toBe(trackA.id);

    tauriMocks.invoke.mockClear();
    const requestSpy = vi.spyOn(BufferingTracker.prototype, "request");

    for (let loop = 0; loop < 10; loop++) {
      act(() => {
        fireMpvEvent("end-file", "eof");
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(0);
        await Promise.resolve();
        await Promise.resolve();
        await Promise.resolve();
      });
      act(() => {
        fireMpvEvent("file-loaded");
        fireMpvEvent("playback-restart");
      });
    }

    const commands = mpvCommands();
    const loadfiles = commands.filter((cmd) => cmd[0] === "loadfile");
    const seeks = commands.filter((cmd) => cmd[0] === "seek");
    expect(loadfiles).toHaveLength(10);
    for (const cmd of loadfiles) {
      expect(cmd[1]).toContain(`/${trackA.id}`);
    }
    expect(seeks).toEqual([]);
    // The only buffering request allowed is the normal startup load (true);
    // a seek spinner (requestSpinner -> request() with no argument) must not fire.
    expect(requestSpy.mock.calls.every((args) => args[0] === true)).toBe(true);
    expect(requestSpy.mock.calls.length).toBe(10);
    expect(onNextTrack).not.toHaveBeenCalled();
    expect(ctrl.getCurrentTrackId()).toBe(trackA.id);
  });
});
