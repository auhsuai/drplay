import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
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
  PROXY_PORT,
  PROXY_URL_PREFIX,
  type TauriHandler,
  tauriListeners,
  fireTauri,
  fireProperty,
  fireMpvEvent,
  trackA,
  trackB,
} from "./index.testUtils";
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

function commandNames(): string[] {
  return (tauriMocks.invoke.mock.calls as unknown as Array<[string]>).map(
    (call) => call[0],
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

describe("MpvAudioController — mpv-event mapping", () => {
  let ctrl: MpvAudioController;
  const ended = vi.fn();
  const error = vi.fn();

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    vi.mocked(captureError).mockClear();
    attachMocks();
    ctrl = new MpvAudioController();
    await ctrl.playTrack(trackA); // attach listeners + load a track
    tauriMocks.invoke.mockClear();
    ended.mockClear();
    error.mockClear();
    ctrl.on("ended", ended);
    ctrl.on("error", error);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("end-file reason=eof -> ended exactly once per event", () => {
    fireMpvEvent("end-file", "eof");
    expect(ended).toHaveBeenCalledTimes(1);
    expect(error).not.toHaveBeenCalled();
  });

  it("end-file reason=error -> error(format_error) then ended, once each and in order (old web-engine parity)", () => {
    const order: string[] = [];
    ctrl.on("error", () => order.push("error"));
    ctrl.on("ended", () => order.push("ended"));

    fireMpvEvent("end-file", "error");

    expect(error).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ code: "format_error" }),
    );
    expect(ended).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["error", "ended"]);
  });

  it("playTrack(track, 120) applies the deferred seek when file-loaded arrives — once", async () => {
    // beforeEach already loaded trackA — use trackB to hit the full load path.
    await ctrl.playTrack(trackB, 120);
    tauriMocks.invoke.mockClear();

    fireMpvEvent("file-loaded");
    expect(mpvCommands()).toEqual([["seek", "120", "absolute"]]);

    fireMpvEvent("file-loaded");
    expect(mpvCommands()).toHaveLength(1);
  });

  it("pending seek is cleared when the next playTrack has no startTime", async () => {
    await ctrl.playTrack(trackB, 120);
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();

    fireMpvEvent("file-loaded");
    fireMpvEvent("file-loaded");
    expect(mpvCommands()).toEqual([]);
  });

  it("an unrelated mpv event (start-file) is ignored; playback-restart IS dispatched", () => {
    const buffering = vi.fn();
    ctrl.on("buffering", buffering);

    fireMpvEvent("start-file");
    expect(ended).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
    expect(buffering).not.toHaveBeenCalled();

    // playback-restart is the confirmed playback start — the engine acts on
    // it (it dismisses the load's startup loader). It is never a terminal
    // outcome.
    fireMpvEvent("playback-restart");
    expect(buffering).toHaveBeenCalledWith(
      expect.objectContaining({ isBuffering: false }),
    );
    expect(ended).not.toHaveBeenCalled();
    expect(error).not.toHaveBeenCalled();
  });
});

describe("MpvAudioController — end-file error kind + engine closed (R02-1/R02-2)", () => {
  let ctrl: MpvAudioController;
  let events: { name: string; payload: unknown }[];

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    vi.mocked(captureError).mockClear();
    attachMocks();
    ctrl = new MpvAudioController();
    events = [];
    for (const name of ["ended", "error", "timeupdate"] as const) {
      ctrl.on(name, (payload) => {
        events.push({ name, payload });
      });
    }
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function emitted(name: string): unknown[] {
    return events.filter((e) => e.name === name).map((e) => e.payload);
  }

  function fireProxyError(fileId: string, status: number): void {
    fireTauri("stream-proxy-error", { fileId, status });
  }

  it("the engine subscribes to stream-proxy-error on start (R04 event contract)", () => {
    expect(tauriMocks.listen).toHaveBeenCalledWith(
      "stream-proxy-error",
      expect.any(Function),
    );
  });

  it("end-file error with proxy 503 -> network_interrupted, no ended, no broken mark", () => {
    fireProxyError("A", 503);
    fireMpvEvent("end-file", "error", "loading failed");

    expect(emitted("error")).toEqual([
      expect.objectContaining({ code: "network_interrupted" }),
    ]);
    expect(emitted("ended")).toEqual([]);
  });

  it("proxy 429 (rate limit) -> network_interrupted (retryable)", () => {
    fireProxyError("A", 429);
    fireMpvEvent("end-file", "error", "unrecognized file format");

    expect(emitted("error")).toEqual([
      expect.objectContaining({ code: "network_interrupted" }),
    ]);
    expect(emitted("ended")).toEqual([]);
  });

  it("proxy 499 (idle-abort mid-stream) -> network_interrupted, no ended", () => {
    fireProxyError("A", 499);
    fireMpvEvent("end-file", "error", "something happened");

    expect(emitted("error")).toEqual([
      expect.objectContaining({ code: "network_interrupted" }),
    ]);
    expect(emitted("ended")).toEqual([]);
  });

  it("proxy 403 (Drive quota/rate limit) -> network_interrupted, no ended (F3)", () => {
    fireProxyError("A", 403);
    fireMpvEvent("end-file", "error", "loading failed");

    expect(emitted("error")).toEqual([
      expect.objectContaining({ code: "network_interrupted" }),
    ]);
    expect(emitted("ended")).toEqual([]);
  });

  it("F2: playback-restart clears a transient proxy error so a later format fail stays format", () => {
    fireProxyError("A", 503);
    fireMpvEvent("playback-restart");
    fireMpvEvent("end-file", "error", "loading failed");

    expect(emitted("error")).toEqual([
      expect.objectContaining({ code: "format_error" }),
    ]);
    expect(emitted("ended")).toEqual([{ trackId: "A", attempt: 1 }]);
  });

  it("F2: proxy error is consumed by one end-file and cannot misclassify a later end-file", () => {
    fireProxyError("A", 503);
    fireMpvEvent("end-file", "error", "loading failed");
    fireMpvEvent("end-file", "error", "loading failed");

    expect(emitted("error")).toEqual([
      expect.objectContaining({ code: "network_interrupted" }),
      expect.objectContaining({ code: "format_error" }),
    ]);
    expect(emitted("ended")).toEqual([{ trackId: "A", attempt: 1 }]);
  });

  it("F2: a late proxy error arriving after end-file is ignored for the next end-file", () => {
    fireMpvEvent("end-file", "error", "loading failed");
    fireProxyError("A", 503);
    fireMpvEvent("end-file", "error", "loading failed");

    expect(emitted("error")).toEqual([
      expect.objectContaining({ code: "format_error" }),
      expect.objectContaining({ code: "format_error" }),
    ]);
    expect(emitted("ended")).toEqual([
      { trackId: "A", attempt: 1 },
      { trackId: "A", attempt: 1 },
    ]);
  });

  it("no proxy event + mpv's short string falls back to the format default (parity)", () => {
    fireMpvEvent("end-file", "error", "loading failed");

    expect(emitted("error")).toEqual([
      expect.objectContaining({ code: "format_error" }),
    ]);
    expect(emitted("ended")).toEqual([{ trackId: "A", attempt: 1 }]);
  });

  it("end-file error without the error field stays format_error (payload parity)", () => {
    fireMpvEvent("end-file", "error");

    expect(emitted("error")).toEqual([
      expect.objectContaining({ code: "format_error" }),
    ]);
    expect(emitted("ended")).toEqual([{ trackId: "A", attempt: 1 }]);
  });

  it("no proxy data: a transport keyword in mpv's string still routes to network (weak fallback)", () => {
    fireMpvEvent("end-file", "error", "Connection reset by peer");

    expect(emitted("error")).toEqual([
      expect.objectContaining({ code: "network_interrupted" }),
    ]);
    expect(emitted("ended")).toEqual([]);
  });

  it("a proxy event alone never surfaces an error (end-file is the single display channel)", () => {
    fireProxyError("A", 503);

    expect(emitted("error")).toEqual([]);
    expect(emitted("ended")).toEqual([]);
  });

  it("Telegram proxy 503 keyed by track id ({peer}:{message}) -> network_interrupted, no ended", async () => {
    await ctrl.playTrack({
      id: "-1001234567890:7",
      title: "Telegram track",
      artist: "Artist",
      streamUrl: "tg-stream://-1001234567890/7",
    });
    fireProxyError("-1001234567890:7", 503);
    fireMpvEvent("end-file", "error", "loading failed");

    expect(emitted("error")).toEqual([
      expect.objectContaining({ code: "network_interrupted" }),
    ]);
    expect(emitted("ended")).toEqual([]);
  });

  it("a proxy event for another fileId never steers classification", () => {
    fireProxyError("B", 503);
    fireMpvEvent("end-file", "error", "loading failed");

    expect(emitted("error")).toEqual([
      expect.objectContaining({ code: "format_error" }),
    ]);
  });

  it("switching tracks drops the old track's proxy error (no leak into the new stream)", async () => {
    fireProxyError("A", 503);
    await ctrl.playTrack(trackB);
    fireMpvEvent("end-file", "error", "loading failed");

    expect(emitted("error")).toEqual([
      expect.objectContaining({ code: "format_error" }),
    ]);
    expect(emitted("ended")).toEqual([{ trackId: "B", attempt: 2 }]);
  });

  it("ipc-closed: engine_closed (NOT network_interrupted), engine reset, no ended, listeners detached", () => {
    fireMpvEvent("ipc-closed", "eof");

    // An engine death says nothing about the network — labelling it
    // network_interrupted told the user to check a connection that is fine.
    expect(emitted("error")).toEqual([
      expect.objectContaining({ code: "engine_closed" }),
    ]);
    expect(emitted("ended")).toEqual([]);

    fireProperty("time-pos", 5);
    expect(emitted("timeupdate")).toEqual([]);
  });

  it("engine death and a real transport failure stay distinct codes in one session", async () => {
    // Direction 1: engine/process death -> engine_closed.
    fireMpvEvent("ipc-closed", "eof");
    expect(emitted("error")).toEqual([
      expect.objectContaining({ code: "engine_closed" }),
    ]);

    // Respawn (playTrack resets the per-attempt failure surface), then a
    // GENUINE network failure -> network_interrupted must survive the rename.
    await ctrl.playTrack(trackB);
    fireProxyError("B", 503);
    fireMpvEvent("end-file", "error", "loading failed");

    expect(emitted("error")).toEqual([
      expect.objectContaining({ code: "engine_closed" }),
      expect.objectContaining({ code: "network_interrupted" }),
    ]);
    expect(emitted("ended")).toEqual([]);
  });

  it("ipc-closed: retry via playTrack respawns mpv and reloads the track", async () => {
    fireMpvEvent("ipc-closed", "eof");
    tauriMocks.invoke.mockClear();

    await ctrl.playTrack(trackA);

    expect(commandNames()).toContain("mpv_spawn");
    expect(mpvCommands()).toContainEqual([
      "loadfile",
      `${PROXY_URL_PREFIX}A`,
      "replace",
    ]);
  });
});

describe("MpvAudioController — volume & mute (facade 0..1 -> mpv 0..100)", () => {
  let ctrl: MpvAudioController;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    vi.mocked(captureError).mockClear();
    attachMocks();
    ctrl = new MpvAudioController();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("setVolume before any playback only stores — no spawn, no command; applied after spawn", async () => {
    ctrl.setVolume(0.5);
    expect(tauriMocks.invoke).not.toHaveBeenCalled();
    expect(ctrl.getVolume()).toBe(0.5);

    await ctrl.playTrack(trackA);
    expect(mpvCommands()).toContainEqual(["set_property", "volume", "50"]);
  });

  it("setVolume clamps to 0..1 and sends vol*100 while running", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();

    ctrl.setVolume(2);
    expect(ctrl.getVolume()).toBe(1);
    ctrl.setVolume(-1);
    expect(ctrl.getVolume()).toBe(0);
    ctrl.setVolume(0.29);
    expect(mpvCommands()).toEqual([
      ["set_property", "volume", "100"],
      ["set_property", "volume", "0"],
      ["set_property", "volume", "29"],
    ]);
  });

  it("toggleMute sends volume 0 and remembers; unmute restores the stored volume", async () => {
    ctrl.setVolume(0.5);
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();

    expect(ctrl.toggleMute()).toBe(true);
    expect(ctrl.isMuted()).toBe(true);
    expect(mpvCommands()).toEqual([["set_property", "volume", "0"]]);

    tauriMocks.invoke.mockClear();
    ctrl.setVolume(0.8);
    expect(ctrl.getVolume()).toBe(0.8);
    expect(mpvCommands()).toEqual([]);

    tauriMocks.invoke.mockClear();
    expect(ctrl.toggleMute()).toBe(false);
    expect(ctrl.isMuted()).toBe(false);
    expect(mpvCommands()).toEqual([["set_property", "volume", "80"]]);
  });

  it("toggleMute before any playback works without spawning mpv", () => {
    expect(ctrl.toggleMute()).toBe(true);
    expect(tauriMocks.invoke).not.toHaveBeenCalled();
  });
});

describe("MpvAudioController — transport", () => {
  let ctrl: MpvAudioController;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    vi.mocked(captureError).mockClear();
    attachMocks();
    ctrl = new MpvAudioController();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("seek(42) -> [seek, 42, absolute]", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();

    ctrl.seek(42);
    expect(mpvCommands()).toEqual([["seek", "42", "absolute"]]);
  });

  it("seek with no track loaded logs a warn and sends nothing (no spawn)", () => {
    ctrl.seek(30);
    expect(tauriMocks.invoke).not.toHaveBeenCalled();
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", source: "MpvAudioController" }),
    );
  });

  it("seek after end-file (playbackFinished) is dropped: warn only, no command, no spinner armed", async () => {
    await ctrl.playTrack(trackA);
    fireMpvEvent("end-file", "eof");
    tauriMocks.invoke.mockClear();
    vi.mocked(captureError).mockClear();

    ctrl.seek(30);

    expect(mpvCommands()).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
    const warn = vi
      .mocked(captureError)
      .mock.calls.map((call) => call[0])
      .find((entry) => entry.message.includes("seek dropped"));
    expect(warn).toEqual(
      expect.objectContaining({ level: "warn", source: "MpvAudioController" }),
    );
    const message = warn?.message ?? "";
    expect(message).toContain("seek dropped");
  });

  it("togglePlay: no track is a no-op; paused resumes; playing pauses", async () => {
    ctrl.togglePlay();
    expect(tauriMocks.invoke).not.toHaveBeenCalled();

    await ctrl.playTrack(trackA);
    fireProperty("pause", true);
    tauriMocks.invoke.mockClear();

    ctrl.togglePlay();
    expect(mpvCommands()).toEqual([["set_property", "pause", "no"]]);

    fireProperty("pause", false);
    tauriMocks.invoke.mockClear();
    ctrl.togglePlay();
    expect(mpvCommands()).toEqual([["set_property", "pause", "yes"]]);
  });

  it("togglePlay after end-file restarts the track (mirrors play() on an ended element)", async () => {
    await ctrl.playTrack(trackA);
    fireMpvEvent("end-file", "eof");
    tauriMocks.invoke.mockClear();

    ctrl.togglePlay();
    // togglePlay routes through the async playTrack path — flush microtasks
    // before asserting the recorded commands.
    await vi.advanceTimersByTimeAsync(0);
    expect(mpvCommands()).toEqual([
      ["set_property", "video", "no"],
      ["loadfile", `${PROXY_URL_PREFIX}A`, "replace"],
      ["set_property", "pause", "no"],
    ]);
  });
});
