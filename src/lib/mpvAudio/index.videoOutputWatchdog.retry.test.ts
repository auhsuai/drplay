import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureError } from "../../utils/errorLog";
import { resetWarnThrottleForTest, VIDEO_OUTPUT_WATCHDOG_MS } from "../mpvProtocol";
import { MpvAudioController } from "./index";
import { PROXY_PORT, PROXY_URL_PREFIX, tauriListeners, trackA } from "./index.testUtils";
import {
  advancePlaying,
  attachMocks,
  commandList,
  flushMicrotasks,
  startPlaying,
  videoTrack,
} from "./index.videoOutputWatchdog.testUtils";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauriMocks.listen }));
vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));

function mpvCommands(): string[][] {
  return commandList(tauriMocks);
}

describe("MpvAudioController — video-output watchdog retry guards", () => {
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
    attachMocks(tauriMocks);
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
});
