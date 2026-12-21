import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauriMocks.listen }));

vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));

import { MpvAudioController } from "./index";
import { captureError } from "../../utils/errorLog";
import { LOADFILE_DEADLINE_MS, resetWarnThrottleForTest, VIDEO_OUTPUT_WATCHDOG_MS } from "../mpvProtocol";
import { PROXY_PORT, PROXY_URL_PREFIX, type TauriHandler, tauriListeners, fireProperty, fireMpvEvent, trackA } from "./index.testUtils";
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

function commandPayloads(name: string): Array<Record<string, unknown>> {
  return (
    tauriMocks.invoke.mock.calls as unknown as Array<
      [string, Record<string, unknown>]
    >
  )
    .filter((call) => call[0] === name)
    .map((call) => call[1]);
}

function mpvCommands(): string[][] {
  return commandPayloads("mpv_command").map((args) => args["cmd"] as string[]);
}

describe("MpvAudioController — video-output watchdog (audio -> video black screen)", () => {
  let ctrl: MpvAudioController;
  let errors: unknown[];

  const videoTrack: Track = {
    id: "V",
    title: "Movie",
    artist: "",
    streamUrl: "/drive-stream/V",
    originalName: "Movie.mkv",
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000); // Date.now() off the 0 sentinel
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    resetWarnThrottleForTest();
    vi.mocked(captureError).mockClear();
    attachMocks();
    ctrl = new MpvAudioController();
    errors = [];
    ctrl.on("error", (payload) => errors.push(payload));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /** The chain is up and the playhead is advancing — the watchdog's inputs. */
  function startVideoPlaying(timePos: number): void {
    fireMpvEvent("playback-restart");
    fireProperty("time-pos", timePos);
  }

  /** Advance one full watchdog window in 1s steps with the playhead moving
   *  (so the time-pos watchdog and stall reconciler stay quiet), leaving
   *  `position` as the last real time-pos the retry will see. */
  async function advanceWatchingAt(position: number): Promise<void> {
    const steps = VIDEO_OUTPUT_WATCHDOG_MS / 1000;
    for (let step = 1; step < steps; step += 1) {
      fireProperty("time-pos", Math.max(0.2, position - steps + step));
      await vi.advanceTimersByTimeAsync(1000);
    }
    fireProperty("time-pos", position);
    await vi.advanceTimersByTimeAsync(1000);
    // Flush the watchdog's async chain (poll + retry loadfile).
    await vi.advanceTimersByTimeAsync(0);
  }

  const seeks = (): string[][] =>
    mpvCommands().filter((cmd) => cmd[0] === "seek");

  /** Advance `ms` in 1s steps, keeping time-pos advancing so the time-pos
   *  watchdog and the stall reconciler stay quiet. */
  async function advancePlaying(
    ms: number,
    fromTimePos: number,
  ): Promise<void> {
    let timePos = fromTimePos;
    for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
      timePos += 1;
      fireProperty("time-pos", timePos);
      await vi.advanceTimersByTimeAsync(1000);
    }
    // Flush the watchdog's async chain (poll + retry loadfile).
    await vi.advanceTimersByTimeAsync(0);
  }

  it("video track with vo-configured staying false retries the video output once after 5s", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startVideoPlaying(2);

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);

    // The retry is the user's manual cure, automated: off, then on (auto),
    // then the same track reloaded — and exactly once.
    expect(mpvCommands()).toEqual([
      ["set_property", "video", "no"],
      ["set_property", "video", "auto"],
      ["loadfile", `${PROXY_URL_PREFIX}V`, "replace"],
      ["set_property", "pause", "no"],
    ]);
    expect(errors).toEqual([]);
  });

  it("a second fire for the same track surfaces video_output_missing instead of retrying again", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startVideoPlaying(2);

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);
    expect(mpvCommands().filter((c) => c[0] === "loadfile")).toHaveLength(1);
    tauriMocks.invoke.mockClear();

    // The retry minted a new attempt: its own watchdog window, same track.
    startVideoPlaying(2);
    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);

    expect(mpvCommands().filter((c) => c[0] === "loadfile")).toHaveLength(0);
    expect(errors).toEqual([
      expect.objectContaining({
        code: "video_output_missing",
        trackId: "V",
      }),
    ]);
  });

  it("vo-configured true before the deadline disarms the watchdog (no retry)", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startVideoPlaying(2);
    fireProperty("vo-configured", true);

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS + 1000, 2);

    expect(mpvCommands()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("audio track never arms the watchdog", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
    startVideoPlaying(2);

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS + 1000, 2);

    expect(mpvCommands()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("time-pos never advancing means no retry (a load that never started belongs to the load deadline)", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    fireMpvEvent("playback-restart");

    await vi.advanceTimersByTimeAsync(VIDEO_OUTPUT_WATCHDOG_MS + 1000);

    expect(mpvCommands()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("a retry reload resumes at the playhead the user was watching (137.5s), not 0:00", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startVideoPlaying(2);

    await advanceWatchingAt(137.5);

    // The cure reloads the same track…
    expect(mpvCommands()).toEqual([
      ["set_property", "video", "no"],
      ["set_property", "video", "auto"],
      ["loadfile", `${PROXY_URL_PREFIX}V`, "replace"],
      ["set_property", "pause", "no"],
    ]);
    // …and the queued resume lands once mpv reports the reload loaded.
    fireMpvEvent("file-loaded");
    expect(seeks()).toEqual([["seek", "137.5", "absolute"]]);
    expect(errors).toEqual([]);
  });

  it("a playhead still at 0 issues no retry and therefore no seek 0", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startVideoPlaying(0);

    await advanceWatchingAt(0);

    expect(mpvCommands()).toEqual([]);
    expect(seeks()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("the queued resume survives a LOST file-loaded: it stays queued (never a seek 0) and the load-deadline restart replays it", async () => {
    // Why this case: the watchdog exists because mpv's events are being lost
    // for this load, so `file-loaded` is exactly what may not arrive. Losing
    // it must not silently discard the position the user was watching.
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startVideoPlaying(2);

    await advanceWatchingAt(137.5);
    expect(mpvCommands().filter((cmd) => cmd[0] === "loadfile")).toHaveLength(
      1,
    );

    // No file-loaded at all: the retry's load wedges too, and the deadline
    // owns that (sidecar restart + reload that replays the queued resume).
    await vi.advanceTimersByTimeAsync(LOADFILE_DEADLINE_MS);
    fireMpvEvent("file-loaded");
    expect(seeks()).toEqual([["seek", "137.5", "absolute"]]);
    expect(errors).toEqual([]);
  });

  it("a resume target past the known duration is clamped inside the safe seek window", async () => {
    await ctrl.playTrack(videoTrack);
    fireProperty("duration", 100);
    tauriMocks.invoke.mockClear();
    startVideoPlaying(2);

    await advanceWatchingAt(99.9);

    fireMpvEvent("file-loaded");
    // duration (100) minus the edge margin (0.5) — never the EOF frame, which
    // would end the track instead of resuming it.
    expect(seeks()).toEqual([["seek", "99.5", "absolute"]]);
    expect(errors).toEqual([]);
  });

  it("release() cancels the video-output watchdog (no timer leak)", async () => {
    await ctrl.playTrack(videoTrack);

    ctrl.release();
    await vi.advanceTimersByTimeAsync(VIDEO_OUTPUT_WATCHDOG_MS + 1000);

    expect(vi.getTimerCount()).toBe(0);
    expect(errors).toEqual([]);
  });
});
