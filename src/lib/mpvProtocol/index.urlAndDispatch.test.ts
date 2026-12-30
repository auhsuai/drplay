import { describe, expect, it, vi } from "vitest";
vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));

import {
  LOADFILE_DEADLINE_MS,
  classifyEndFileError,
  buildProxyStreamUrl,
  buildTelegramProxyStreamUrl,
  buildTrackProxyStreamUrl,
  dispatchMpvEvent,
  dispatchPropertyEvent,
  MPV_PROPERTIES,
  MPV_PROPERTY_ARGS,
  MPV_VIDEO,
  VIDEO_OUTPUT_WATCHDOG_MS,
} from "./index";
import { makeCb } from "./index.testUtils";
describe("buildProxyStreamUrl resourceKey", () => {
  it("keeps the plain URL when no resourceKey is present", () => {
    expect(buildProxyStreamUrl("file-1", 45678, "cap-1")).toBe(
      "http://127.0.0.1:45678/stream/cap-1/file-1",
    );
    expect(buildProxyStreamUrl("file-1", 45678, "cap-1", undefined)).toBe(
      "http://127.0.0.1:45678/stream/cap-1/file-1",
    );
    expect(buildProxyStreamUrl("file-1", 45678, "cap-1", "  ")).toBe(
      "http://127.0.0.1:45678/stream/cap-1/file-1",
    );
  });

  it("appends the encoded resourceKey as a query parameter when present", () => {
    expect(buildProxyStreamUrl("file-1", 45678, "cap-1", "rk-1")).toBe(
      "http://127.0.0.1:45678/stream/cap-1/file-1?resourceKey=rk-1",
    );
  });
});

describe("Telegram proxy stream URL", () => {
  it("builds /stream/{capability}/tg/{peer}/{message} with a whitelisted ext", () => {
    expect(
      buildTelegramProxyStreamUrl("-100123", 42, 45678, "cap-1", "Song.FLAC"),
    ).toBe("http://127.0.0.1:45678/stream/cap-1/tg/-100123/42?ext=flac");
  });

  it("omits ext when the original name has no whitelisted extension", () => {
    expect(
      buildTelegramProxyStreamUrl("-100123", 42, 45678, "cap-1", "Song.exe"),
    ).toBe("http://127.0.0.1:45678/stream/cap-1/tg/-100123/42");
  });

  it("routes a Telegram video document track with its mkv extension", () => {
    expect(
      buildTrackProxyStreamUrl(
        {
          id: "-1001:42",
          source: "telegram",
          originalName: "One Piece_0001_HD.mkv",
        },
        45678,
        "cap-1",
      ),
    ).toBe("http://127.0.0.1:45678/stream/cap-1/tg/-1001/42?ext=mkv");
  });

  it("routes Telegram tracks to the tel route regardless of resourceKey", () => {
    expect(
      buildTrackProxyStreamUrl(
        {
          id: "-1001:7",
          source: "telegram",
          originalName: "clip.mp4",
        },
        45678,
        "cap-1",
      ),
    ).toBe("http://127.0.0.1:45678/stream/cap-1/tg/-1001/7?ext=mp4");
  });

  it("routes legacy Telegram ids without source to the tg route", () => {
    expect(
      buildTrackProxyStreamUrl(
        { id: "-1001:7", originalName: "song.MP3" },
        45678,
        "cap-1",
      ),
    ).toBe("http://127.0.0.1:45678/stream/cap-1/tg/-1001/7?ext=mp3");
  });

  it("keeps Drive google/shared tracks on the existing proxy URL with resourceKey", () => {
    expect(
      buildTrackProxyStreamUrl(
        {
          id: "file-1",
          source: "google",
          originalName: "Song.flac",
          resourceKey: "rk-1",
        },
        45678,
        "cap-1",
      ),
    ).toBe("http://127.0.0.1:45678/stream/cap-1/file-1?resourceKey=rk-1");
    expect(
      buildTrackProxyStreamUrl(
        { id: "file-2", source: "shared" },
        45678,
        "cap-1",
      ),
    ).toBe("http://127.0.0.1:45678/stream/cap-1/file-2");
  });
});

describe("dispatchMpvEvent routing (R02-1 / R02-2)", () => {
  it("end-file error carries mpv's error string to onEndFile", () => {
    const cb = makeCb();
    // Realistic mpv string: mpv_error_string() output, not ffmpeg detail.
    dispatchMpvEvent(
      { event: "end-file", reason: "error", error: "loading failed" },
      cb,
    );
    expect(cb.onEndFile).toHaveBeenCalledWith("error", "loading failed");
  });

  it("end-file error without an error field passes null", () => {
    const cb = makeCb();
    dispatchMpvEvent({ event: "end-file", reason: "error" }, cb);
    expect(cb.onEndFile).toHaveBeenCalledWith("error", null);
  });

  it("end-file eof stays a single-argument outcome", () => {
    const cb = makeCb();
    dispatchMpvEvent({ event: "end-file", reason: "eof" }, cb);
    expect(cb.onEndFile).toHaveBeenCalledWith("eof");
  });

  it("ipc-closed routes the engine-closed cause to onEngineClosed", () => {
    const cb = makeCb();
    dispatchMpvEvent({ event: "ipc-closed", reason: "eof", error: null }, cb);
    expect(cb.onEngineClosed).toHaveBeenCalledWith("eof");
    expect(cb.onEndFile).not.toHaveBeenCalled();
  });

  it("ipc-closed without a reason still notifies with a cause string", () => {
    const cb = makeCb();
    dispatchMpvEvent({ event: "ipc-closed" }, cb);
    expect(cb.onEngineClosed).toHaveBeenCalledWith(expect.any(String));
  });

  it("playback-restart routes to onPlaybackRestart (the only 'playback started' proof)", () => {
    const cb = makeCb();
    dispatchMpvEvent({ event: "playback-restart" }, cb);
    expect(cb.onPlaybackRestart).toHaveBeenCalledTimes(1);
    // It is NOT a file-loaded and NOT an end-file: the engine tells the
    // three apart (the startup loader only listens to the restart).
    expect(cb.onFileLoaded).not.toHaveBeenCalled();
    expect(cb.onEndFile).not.toHaveBeenCalled();
  });

  it("an unknown mpv event (start-file) is ignored — no callback fires", () => {
    const cb = makeCb();
    dispatchMpvEvent({ event: "start-file" }, cb);
    expect(cb.onPlaybackRestart).not.toHaveBeenCalled();
    expect(cb.onFileLoaded).not.toHaveBeenCalled();
    expect(cb.onEndFile).not.toHaveBeenCalled();
    expect(cb.onEngineClosed).not.toHaveBeenCalled();
    expect(cb.onMalformed).not.toHaveBeenCalled();
  });
});

describe("classifyEndFileError (R05: proxy status is the primary source)", () => {
  it("proxy 5xx is a retryable network failure — mpv's string cannot overrule it", () => {
    expect(classifyEndFileError("loading failed", 503)).toBe("network");
    expect(classifyEndFileError("unrecognized file format", 502)).toBe(
      "network",
    );
    expect(classifyEndFileError(null, 504)).toBe("network");
  });

  it("proxy 408/429/499 (timeout / rate limit / idle-abort) are retryable network", () => {
    expect(classifyEndFileError("loading failed", 408)).toBe("network");
    expect(classifyEndFileError("something happened", 429)).toBe("network");
    expect(classifyEndFileError(null, 499)).toBe("network");
  });

  it("proxy 403 (Drive quota/rate limit) is retryable network, not format (F3)", () => {
    expect(classifyEndFileError("loading failed", 403)).toBe("network");
  });

  it("proxy 4xx other than 403 (not found/gone/bad request) stays format (storm guard)", () => {
    expect(classifyEndFileError("unrecognized file format", 404)).toBe(
      "format",
    );
    expect(classifyEndFileError(null, 410)).toBe("format");
    expect(classifyEndFileError("something happened", 400)).toBe("format");
  });

  it("no proxy data: mpv's real short strings keep the format default (100% parity)", () => {
    expect(classifyEndFileError(null)).toBe("format");
    expect(classifyEndFileError(undefined)).toBe("format");
    expect(classifyEndFileError("")).toBe("format");
    expect(classifyEndFileError("   ")).toBe("format");
    expect(classifyEndFileError("loading failed")).toBe("format");
    expect(classifyEndFileError("unrecognized file format")).toBe("format");
    expect(classifyEndFileError("something happened", null)).toBe("format");
    expect(classifyEndFileError("Could not open codec.", undefined)).toBe(
      "format",
    );
  });

  it("no proxy data: the transport regex stays as a weak fallback only", () => {
    expect(classifyEndFileError("Connection reset by peer")).toBe("network");
    expect(classifyEndFileError("connection timed out")).toBe("network");
    expect(classifyEndFileError("http error 403")).toBe("network");
  });
});

describe("video-output properties (audio -> video black screen)", () => {
  it("MPV_VIDEO.on is auto, not a strict track id — an audio-only load must not poison the next video load", () => {
    expect(MPV_VIDEO).toEqual({ on: "auto", off: "no" });
    expect(MPV_PROPERTIES.voConfigured).toBe("vo-configured");
    expect(MPV_PROPERTIES.currentVo).toBe("current-vo");
    // The watchdog window sits well below the 30s load deadline.
    expect(VIDEO_OUTPUT_WATCHDOG_MS).toBeLessThan(30_000);
  });

  it("the video-output watchdog window is 8s: long enough for a large file to reach a VO, still under the load deadline", () => {
    // Locked tuning, not a loose bound: 5s reloaded loads that were still
    // demuxing (file size/link speed, not a broken VO), which only made the
    // black screen last longer.
    expect(VIDEO_OUTPUT_WATCHDOG_MS).toBe(8_000);
    expect(VIDEO_OUTPUT_WATCHDOG_MS).toBeLessThan(LOADFILE_DEADLINE_MS);
  });

  it("vo-configured pushes route to onVoConfigured; a nil push is dropped, not treated as false", () => {
    const cb = makeCb();
    cb.onVoConfigured = vi.fn();
    dispatchPropertyEvent({ name: "vo-configured", data: true }, cb);
    dispatchPropertyEvent({ name: "vo-configured", data: false }, cb);
    expect(cb.onVoConfigured).toHaveBeenCalledTimes(2);
    expect(cb.onVoConfigured).toHaveBeenNthCalledWith(1, true);
    expect(cb.onVoConfigured).toHaveBeenNthCalledWith(2, false);

    dispatchPropertyEvent({ name: "vo-configured", data: null }, cb);
    expect(cb.onVoConfigured).toHaveBeenCalledTimes(2);
  });

  it("current-vo pushes route to onCurrentVo, including null (no VO active)", () => {
    const cb = makeCb();
    cb.onCurrentVo = vi.fn();
    dispatchPropertyEvent({ name: "current-vo", data: "gpu-next" }, cb);
    dispatchPropertyEvent({ name: "current-vo", data: null }, cb);
    expect(cb.onCurrentVo).toHaveBeenNthCalledWith(1, "gpu-next");
    expect(cb.onCurrentVo).toHaveBeenNthCalledWith(2, null);
  });

  it("a consumer without the new optional callbacks keeps working (pushes are dropped, not a crash)", () => {
    const cb = makeCb();
    expect(() => {
      dispatchPropertyEvent({ name: "vo-configured", data: true }, cb);
      dispatchPropertyEvent({ name: "current-vo", data: "gpu-next" }, cb);
      dispatchPropertyEvent({ name: "video-out", data: true }, cb);
    }).not.toThrow();
  });
});

describe("audio device observation properties (current-ao / audio-device-list)", () => {
  it("exposes the protocol names", () => {
    expect(MPV_PROPERTIES.currentAo).toBe("current-ao");
    expect(MPV_PROPERTIES.audioDeviceList).toBe("audio-device-list");
    expect(MPV_PROPERTIES.audioDevice).toBe("audio-device");
    expect(MPV_PROPERTY_ARGS.audioDevice).toBe("audio-device");
  });

  it("current-ao pushes route to onCurrentAo, including null; malformed pushes are dropped", () => {
    const cb = makeCb();
    cb.onCurrentAo = vi.fn();
    dispatchPropertyEvent({ name: "current-ao", data: "wasapi" }, cb);
    dispatchPropertyEvent({ name: "current-ao", data: null }, cb);
    expect(cb.onCurrentAo).toHaveBeenNthCalledWith(1, "wasapi");
    expect(cb.onCurrentAo).toHaveBeenNthCalledWith(2, null);

    dispatchPropertyEvent({ name: "current-ao", data: 42 }, cb);
    expect(cb.onCurrentAo).toHaveBeenCalledTimes(2);
  });

  it("audio-device-list pushes narrow to device names; malformed lists/entries are dropped", () => {
    const cb = makeCb();
    cb.onAudioDeviceList = vi.fn();
    dispatchPropertyEvent(
      {
        name: "audio-device-list",
        data: [
          { name: "auto", description: "Auto" },
          { name: "wasapi/{abc}", description: "Speakers" },
          { description: "missing name" },
          42,
        ],
      },
      cb,
    );
    expect(cb.onAudioDeviceList).toHaveBeenCalledWith(["auto", "wasapi/{abc}"]);

    dispatchPropertyEvent({ name: "audio-device-list", data: null }, cb);
    dispatchPropertyEvent(
      { name: "audio-device-list", data: "not-a-list" },
      cb,
    );
    expect(cb.onAudioDeviceList).toHaveBeenCalledTimes(1);
  });

  it("a consumer without the new optional callbacks keeps working", () => {
    const cb = makeCb();
    expect(() => {
      dispatchPropertyEvent({ name: "current-ao", data: "wasapi" }, cb);
      dispatchPropertyEvent(
        { name: "audio-device-list", data: [{ name: "auto" }] },
        cb,
      );
    }).not.toThrow();
  });
});

describe("seeking property (seek ack via mpv seeking)", () => {
  it("seeking pushes route to onSeeking as booleans; non-boolean pushes are dropped", () => {
    expect(MPV_PROPERTIES.seeking).toBe("seeking");
    const cb = makeCb();
    cb.onSeeking = vi.fn();

    dispatchPropertyEvent({ name: "seeking", data: true }, cb);
    dispatchPropertyEvent({ name: "seeking", data: false }, cb);
    expect(cb.onSeeking).toHaveBeenNthCalledWith(1, true);
    expect(cb.onSeeking).toHaveBeenNthCalledWith(2, false);

    dispatchPropertyEvent({ name: "seeking", data: null }, cb);
    dispatchPropertyEvent({ name: "seeking", data: "yes" }, cb);
    expect(cb.onSeeking).toHaveBeenCalledTimes(2);
  });

  it("a consumer without onSeeking keeps working (seeking push is dropped, not a crash)", () => {
    const cb = makeCb();
    expect(() => {
      dispatchPropertyEvent({ name: "seeking", data: true }, cb);
      dispatchPropertyEvent({ name: "seeking", data: false }, cb);
    }).not.toThrow();
  });
});
