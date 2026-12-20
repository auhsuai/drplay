/**
 * Characterization guards for the video-output watchdog's less-travelled
 * branches: live-truth poll, stale re-checks after awaits, retry failure,
 * per-track budget reset, and null resume target.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import {
  resetWarnThrottleForTest,
  VIDEO_OUTPUT_WATCHDOG_MS,
} from "../mpvProtocol";

const PROXY_PORT = 51234;
const PROXY_URL_PREFIX = "http://127.0.0.1:51234/stream/test-capability/";

type TauriHandler = (event: { payload: unknown }) => void;

const tauriListeners = new Map<string, TauriHandler[]>();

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

function fireTauri(name: string, payload: unknown): void {
  for (const handler of tauriListeners.get(name) ?? []) handler({ payload });
}

function fireProperty(name: string, data: unknown): void {
  fireTauri("mpv-property", { name, data });
}

function fireMpvEvent(
  event: string,
  reason: string | null = null,
  error: string | null = null,
): void {
  fireTauri("mpv-event", { event, reason, error });
}

function mpvCommands(): string[][] {
  return (
    tauriMocks.invoke.mock.calls as unknown as Array<
      [string, Record<string, unknown>]
    >
  )
    .filter((call) => call[0] === "mpv_command")
    .map((call) => call[1]["cmd"] as string[]);
}

async function flushMicrotasks(times = 30): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

const trackA: Track = {
  id: "A",
  title: "Track A",
  artist: "Artist",
  streamUrl: "/drive-stream/A",
};

const videoTrack: Track = {
  id: "V",
  title: "Movie",
  artist: "",
  streamUrl: "/drive-stream/V",
  originalName: "Movie.mkv",
};

const mp4Track: Track = { ...videoTrack, id: "P", originalName: "Clip.MP4" };

describe("MpvAudioController — characterization: video-output watchdog branches", () => {
  let ctrl: MpvAudioController;
  let errors: Array<{ code: string; message: string }>;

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
    ctrl.on("error", (payload) => {
      errors.push(payload);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function startPlaying(timePos: number): void {
    fireMpvEvent("playback-restart");
    fireProperty("time-pos", timePos);
  }

  /** Advance `ms` in 1s steps, keeping time-pos advancing so the time-pos
   *  watchdog and stall reconciler stay quiet. */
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
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();
  }

  /** Hold the watchdog's live `vo-configured` poll until the test resolves it. */
  function holdVoConfiguredPoll(): {
    resolve: (value: unknown) => void;
    calls: () => number;
  } {
    let resolve!: (value: unknown) => void;
    let calls = 0;
    tauriMocks.invoke.mockImplementation(
      (command: string, payload?: { prop?: string }) => {
        if (command === "stream_proxy_start") {
          return Promise.resolve({
            port: PROXY_PORT,
            capability: "test-capability",
          });
        }
        if (
          command === "mpv_get_property" &&
          payload?.prop === "vo-configured"
        ) {
          calls += 1;
          return new Promise((res) => {
            resolve = res;
          });
        }
        return Promise.resolve(undefined);
      },
    );
    return {
      resolve: (value) => {
        resolve(value);
      },
      calls: () => calls,
    };
  }

  it("a live vo-configured=true poll disarms the watchdog without a retry", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    tauriMocks.invoke.mockImplementation(
      (command: string, payload?: { prop?: string }) => {
        if (command === "stream_proxy_start") {
          return Promise.resolve({
            port: PROXY_PORT,
            capability: "test-capability",
          });
        }
        if (
          command === "mpv_get_property" &&
          payload?.prop === "vo-configured"
        ) {
          return Promise.resolve(true);
        }
        return Promise.resolve(undefined);
      },
    );

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);

    expect(mpvCommands()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("a failed live poll falls through to the one retry and logs the poll error", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    tauriMocks.invoke.mockImplementation(
      (command: string, payload?: { prop?: string }) => {
        if (command === "stream_proxy_start") {
          return Promise.resolve({
            port: PROXY_PORT,
            capability: "test-capability",
          });
        }
        if (
          command === "mpv_get_property" &&
          payload?.prop === "vo-configured"
        ) {
          return Promise.reject(new Error("vo poll ipc down"));
        }
        return Promise.resolve(undefined);
      },
    );

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);

    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "MpvAudioController",
        message: expect.stringContaining(
          "video-output-watchdog poll failed: vo poll ipc down",
        ) as unknown as string,
      }),
    );
    expect(mpvCommands()).toEqual([
      ["set_property", "video", "no"],
      ["set_property", "video", "auto"],
      ["loadfile", `${PROXY_URL_PREFIX}V`, "replace"],
      ["set_property", "pause", "no"],
    ]);
    expect(errors).toEqual([]);
  });

  it("a pause before the watchdog fires aborts at the pre-poll guard", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    fireProperty("pause", true);

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);

    expect(mpvCommands()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("a pause while the live poll is in flight aborts at the post-await guard", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    const poll = holdVoConfiguredPoll();

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);
    expect(poll.calls()).toBe(1);

    fireProperty("pause", true);
    poll.resolve(false);
    await flushMicrotasks();

    expect(mpvCommands()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("a release while the live poll is in flight aborts silently as stale", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    const poll = holdVoConfiguredPoll();

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);
    expect(poll.calls()).toBe(1);

    ctrl.release();
    tauriMocks.invoke.mockClear();
    poll.resolve(false);
    await flushMicrotasks();

    expect(mpvCommands()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("a track switch while the live poll is in flight aborts on the current-track guard", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    const poll = holdVoConfiguredPoll();

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);
    expect(poll.calls()).toBe(1);

    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
    poll.resolve(false);
    await flushMicrotasks();

    expect(mpvCommands()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("a same-track reload while the live poll is in flight aborts on the attempt guard", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    const poll = holdVoConfiguredPoll();

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);
    expect(poll.calls()).toBe(1);

    fireMpvEvent("end-file", "eof");
    await ctrl.playTrack(videoTrack); // same id, new load attempt
    tauriMocks.invoke.mockClear();
    poll.resolve(false);
    await flushMicrotasks();

    expect(mpvCommands()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("a vo-configured push landing during the live poll suppresses the retry", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    const poll = holdVoConfiguredPoll();

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);
    expect(poll.calls()).toBe(1);

    fireProperty("vo-configured", true);
    poll.resolve(false);
    await flushMicrotasks();

    expect(mpvCommands()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("a failed retry reload surfaces video_output_missing and logs the warning", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    tauriMocks.invoke.mockImplementation(
      (command: string, payload?: { prop?: string; cmd?: string[] }) => {
        if (command === "stream_proxy_start") {
          return Promise.resolve({
            port: PROXY_PORT,
            capability: "test-capability",
          });
        }
        if (
          command === "mpv_get_property" &&
          payload?.prop === "vo-configured"
        ) {
          return Promise.resolve(false);
        }
        if (command === "mpv_command") {
          const cmd = payload?.cmd ?? [];
          if (cmd[0] === "loadfile") {
            return Promise.reject(new Error("reload refused"));
          }
        }
        return Promise.resolve(undefined);
      },
    );

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);

    expect(errors).toEqual([
      expect.objectContaining({
        code: "video_output_missing",
        trackId: "V",
      }),
    ]);
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "MpvAudioController",
        message: expect.stringContaining(
          "video-output-retry-failed: reload refused",
        ) as unknown as string,
      }),
    );
  });

  it("a release during the retry's video-off command aborts silently", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    let offGateResolve!: () => void;
    let offStarted = false;
    tauriMocks.invoke.mockImplementation(
      (command: string, payload?: { prop?: string; cmd?: string[] }) => {
        if (command === "stream_proxy_start") {
          return Promise.resolve({
            port: PROXY_PORT,
            capability: "test-capability",
          });
        }
        if (
          command === "mpv_get_property" &&
          payload?.prop === "vo-configured"
        ) {
          return Promise.resolve(false);
        }
        if (command === "mpv_command") {
          const cmd = payload?.cmd ?? [];
          if (
            !offStarted &&
            cmd[0] === "set_property" &&
            cmd[1] === "video" &&
            cmd[2] === "no"
          ) {
            offStarted = true;
            return new Promise<void>((resolve) => {
              offGateResolve = resolve;
            });
          }
        }
        return Promise.resolve(undefined);
      },
    );

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);
    expect(offStarted).toBe(true);
    expect(mpvCommands()).toContainEqual(["set_property", "video", "no"]);

    ctrl.release();
    tauriMocks.invoke.mockClear();
    offGateResolve();
    await flushMicrotasks();

    expect(mpvCommands()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("a track switch during the retry's video-off command aborts the stale reload", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    let offGateResolve!: () => void;
    let offStarted = false;
    tauriMocks.invoke.mockImplementation(
      (command: string, payload?: { prop?: string; cmd?: string[] }) => {
        if (command === "stream_proxy_start") {
          return Promise.resolve({
            port: PROXY_PORT,
            capability: "test-capability",
          });
        }
        if (
          command === "mpv_get_property" &&
          payload?.prop === "vo-configured"
        ) {
          return Promise.resolve(false);
        }
        if (command === "mpv_command") {
          const cmd = payload?.cmd ?? [];
          if (
            !offStarted &&
            cmd[0] === "set_property" &&
            cmd[1] === "video" &&
            cmd[2] === "no"
          ) {
            offStarted = true;
            return new Promise<void>((resolve) => {
              offGateResolve = resolve;
            });
          }
        }
        return Promise.resolve(undefined);
      },
    );

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);
    expect(offStarted).toBe(true);

    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
    offGateResolve();
    await flushMicrotasks();

    expect(mpvCommands()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("switching to another track resets the spent video-output retry budget", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);
    expect(mpvCommands().filter((cmd) => cmd[0] === "loadfile")).toHaveLength(
      1,
    );

    await ctrl.playTrack(trackA); // different track clears the per-track flag
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);

    expect(mpvCommands()).toEqual([
      ["set_property", "video", "no"],
      ["set_property", "video", "auto"],
      ["loadfile", `${PROXY_URL_PREFIX}V`, "replace"],
      ["set_property", "pause", "no"],
    ]);
    expect(errors).toEqual([]);
  });

  it("a duration shorter than the resume margin retries with no resume seek target", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    fireProperty("duration", 0.4);
    fireMpvEvent("playback-restart");
    fireProperty("time-pos", 0.2);

    for (let second = 0; second < 8; second++) {
      fireProperty("time-pos", 0.2);
      await vi.advanceTimersByTimeAsync(1000);
    }
    await vi.advanceTimersByTimeAsync(0);
    await flushMicrotasks();

    expect(mpvCommands()).toEqual([
      ["set_property", "video", "no"],
      ["set_property", "video", "auto"],
      ["loadfile", `${PROXY_URL_PREFIX}V`, "replace"],
      ["set_property", "pause", "no"],
    ]);

    tauriMocks.invoke.mockClear();
    fireMpvEvent("file-loaded");
    expect(mpvCommands().filter((cmd) => cmd[0] === "seek")).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("vo-configured=false keeps the watchdog armed so the retry still happens", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    fireProperty("vo-configured", false);

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);

    expect(mpvCommands()).toEqual([
      ["set_property", "video", "no"],
      ["set_property", "video", "auto"],
      ["loadfile", `${PROXY_URL_PREFIX}V`, "replace"],
      ["set_property", "pause", "no"],
    ]);
    expect(errors).toEqual([]);
  });

  it("a current-vo push names the driver in the watchdog retry warning", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    vi.mocked(captureError).mockClear();
    startPlaying(2);
    fireProperty("current-vo", "gpu-next");

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);

    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "MpvAudioController",
        message: expect.stringContaining(
          "current-vo=gpu-next",
        ) as unknown as string,
      }),
    );
    expect(errors).toEqual([]);
  });

  it("the third different video track still starts with its own retry budget", async () => {
    await ctrl.playTrack(videoTrack);
    await ctrl.playTrack(mp4Track);
    tauriMocks.invoke.mockClear();
    startPlaying(2);

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);

    expect(mpvCommands()).toEqual([
      ["set_property", "video", "no"],
      ["set_property", "video", "auto"],
      ["loadfile", `${PROXY_URL_PREFIX}P`, "replace"],
      ["set_property", "pause", "no"],
    ]);
    expect(errors).toEqual([]);
  });
});
