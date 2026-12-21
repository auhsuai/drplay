import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureError } from "../../utils/errorLog";
import { resetWarnThrottleForTest, VIDEO_OUTPUT_WATCHDOG_MS } from "../mpvProtocol";
import { MpvAudioController } from "./index";
import { PROXY_PORT, PROXY_URL_PREFIX, fireMpvEvent, fireProperty, tauriListeners, trackA } from "./index.testUtils";
import {
  advancePlaying,
  attachMocks,
  commandList,
  flushMicrotasks,
  holdPoll,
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

function holdVoConfiguredPoll() {
  return holdPoll(tauriMocks);
}

describe("MpvAudioController — video-output watchdog live poll guards", () => {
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
});
