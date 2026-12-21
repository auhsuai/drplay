import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureError } from "../../utils/errorLog";
import { resetWarnThrottleForTest, VIDEO_OUTPUT_WATCHDOG_MS } from "../mpvProtocol";
import { MpvAudioController } from "./index";
import { PROXY_URL_PREFIX, fireMpvEvent, fireProperty, tauriListeners } from "./index.testUtils";
import {
  advancePlaying,
  attachMocks,
  commandList,
  flushMicrotasks,
  mp4Track,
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

describe("MpvAudioController — video-output watchdog retry budget and resume", () => {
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
