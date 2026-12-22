import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureError } from "../../utils/errorLog";
import {
  resetWarnThrottleForTest,
  VIDEO_OUTPUT_WATCHDOG_MS,
} from "../mpvProtocol";
import { MpvAudioController } from "./index";
import {
  PROXY_PORT,
  PROXY_URL_PREFIX,
  tauriListeners,
  trackA,
} from "./index.testUtils";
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

const AUDIO_ONLY_TRACKS = [{ id: 1, type: "audio", selected: true }];
const VIDEO_TRACKS = [
  { id: 1, type: "video", selected: true },
  { id: 2, type: "audio", selected: true },
];

function mpvCommands(): string[][] {
  return commandList(tauriMocks);
}

function trackListCalls(): number {
  return (
    tauriMocks.invoke.mock.calls as unknown as Array<
      [string, { prop?: string } | undefined]
    >
  ).filter(
    (call) => call[0] === "mpv_get_property" && call[1]?.prop === "track-list",
  ).length;
}

function mockWatchdogBackend(trackList: () => Promise<unknown>): void {
  tauriMocks.invoke.mockImplementation(
    (command: string, payload?: { prop?: string }) => {
      if (command === "stream_proxy_start") {
        return Promise.resolve({
          port: PROXY_PORT,
          capability: "test-capability",
        });
      }
      if (command === "mpv_get_property" && payload?.prop === "vo-configured") {
        return Promise.resolve(false);
      }
      if (command === "mpv_get_property" && payload?.prop === "track-list") {
        return trackList();
      }
      return Promise.resolve(undefined);
    },
  );
}

describe("MpvAudioController — video-output watchdog track-list guard", () => {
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

  it(".mp4 audio-only track-list skips the retry and terminal video_output_missing", async () => {
    await ctrl.playTrack(mp4Track);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    mockWatchdogBackend(() => Promise.resolve(AUDIO_ONLY_TRACKS));

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);
    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 10);

    expect(trackListCalls()).toBe(1);
    expect(mpvCommands()).toEqual([]);
    expect(errors).toEqual([]);
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining("audio-only") as unknown as string,
      }),
    );
  });

  it("a video track with selected=false (vid=no) is also treated as audio-only", async () => {
    await ctrl.playTrack(mp4Track);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    mockWatchdogBackend(() =>
      Promise.resolve([
        { id: 1, type: "video", selected: false },
        { id: 2, type: "audio", selected: true },
      ]),
    );

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);

    expect(mpvCommands()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("a real selected video track still retries and then surfaces video_output_missing", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    mockWatchdogBackend(() => Promise.resolve(VIDEO_TRACKS));

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);
    expect(mpvCommands()).toEqual([
      ["set_property", "video", "no"],
      ["set_property", "video", "auto"],
      ["loadfile", `${PROXY_URL_PREFIX}V`, "replace"],
      ["set_property", "pause", "no"],
    ]);
    expect(errors).toEqual([]);

    tauriMocks.invoke.mockClear();
    startPlaying(2);
    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);

    expect(mpvCommands().filter((cmd) => cmd[0] === "loadfile")).toEqual([]);
    expect(errors).toEqual([
      expect.objectContaining({ code: "video_output_missing", trackId: "V" }),
    ]);
  });

  it("a track-list poll failure is logged and falls back to the video retry", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    mockWatchdogBackend(() => Promise.reject(new Error("track-list ipc down")));

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);

    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "track-list poll failed: track-list ipc down",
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

  it("a track switch during the track-list await leaves the new track's watchdog armed", async () => {
    const otherVideoTrack = {
      ...videoTrack,
      id: "V2",
      title: "Movie 2",
      streamUrl: "/drive-stream/V2",
      originalName: "Movie2.mkv",
    };
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    let resolveOldTrackList!: (value: unknown) => void;
    let trackListRequests = 0;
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
          return Promise.resolve(false);
        }
        if (command === "mpv_get_property" && payload?.prop === "track-list") {
          trackListRequests += 1;
          if (trackListRequests === 1) {
            return new Promise((resolve) => {
              resolveOldTrackList = resolve;
            });
          }
          return Promise.resolve(VIDEO_TRACKS);
        }
        return Promise.resolve(undefined);
      },
    );

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);
    expect(trackListRequests).toBe(1);

    await ctrl.playTrack(otherVideoTrack);
    tauriMocks.invoke.mockClear();
    resolveOldTrackList(AUDIO_ONLY_TRACKS);
    await flushMicrotasks();

    expect(mpvCommands()).toEqual([]);
    expect(errors).toEqual([]);

    startPlaying(2);
    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);

    expect(mpvCommands()).toEqual([
      ["set_property", "video", "no"],
      ["set_property", "video", "auto"],
      ["loadfile", `${PROXY_URL_PREFIX}V2`, "replace"],
      ["set_property", "pause", "no"],
    ]);
    expect(errors).toEqual([]);
  });

  it("audio-kind tracks never arm the watchdog or query track-list", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
    startPlaying(2);
    mockWatchdogBackend(() => Promise.resolve(AUDIO_ONLY_TRACKS));

    await advancePlaying(VIDEO_OUTPUT_WATCHDOG_MS, 2);

    expect(trackListCalls()).toBe(0);
    expect(mpvCommands()).toEqual([]);
    expect(errors).toEqual([]);
  });
});
