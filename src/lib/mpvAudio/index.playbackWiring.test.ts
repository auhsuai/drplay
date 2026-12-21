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
import { PROXY_PORT, PROXY_URL_PREFIX, type TauriHandler, tauriListeners, fireTauri, fireProperty, fireMpvEvent, trackA, trackB } from "./index.testUtils";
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

describe("MpvAudioController — playback wiring (plan 2.3)", () => {
  let ctrl: MpvAudioController;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000); // move Date.now() off 0 so throttle clocks work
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

  it("the loadfile URL carries the capability returned by stream_proxy_start", async () => {
    // F4 regression: the proxy is authorized by a random per-process path
    // capability, not by the (logged) loopback port. The URL is
    // `/stream/{capability}/{fileId}`, so the first loadfile must use BOTH
    // halves of the `stream_proxy_start` reply.
    tauriMocks.invoke.mockImplementation((command: string) =>
      command === "stream_proxy_start"
        ? Promise.resolve({ port: PROXY_PORT, capability: "reply-capability" })
        : Promise.resolve(undefined),
    );

    await ctrl.playTrack(trackA);

    const loadCmd = mpvCommands().find((c) => c[0] === "loadfile");
    expect(loadCmd?.[1]).toBe(
      `http://127.0.0.1:${String(PROXY_PORT)}/stream/reply-capability/A`,
    );
  });

  it("loadfile carries the track's resourceKey in the proxy URL query", async () => {
    const sharedTrack: Track = { ...trackA, resourceKey: "rk-shared" };

    await ctrl.playTrack(sharedTrack);

    const loadCmd = mpvCommands().find((c) => c[0] === "loadfile");
    expect(loadCmd?.[1]).toBe(`${PROXY_URL_PREFIX}A?resourceKey=rk-shared`);
  });

  it("first playTrack: mpv_spawn + stream_proxy_start + loadfile replace with the proxy URL, in order", async () => {
    await ctrl.playTrack(trackA);

    // A freshly spawned mpv starts at volume 100 — the engine re-applies the
    // facade volume (default 1.0) right after spawn, before the loadfile.
    expect(commandNames().filter((n) => n !== "mpv_command")).toEqual([
      // Slice 2: mpv reads `--wid` at spawn, so the native video host is
      // acquired first — the whole reason this call exists ahead of spawn.
      "video_host_acquire",
      "mpv_spawn",
      "stream_proxy_start",
    ]);
    expect(mpvCommands()).toEqual([
      ["set_property", "volume", "100"],
      // Phase B: `video` is process-global like `pause`, so every load sets it
      // first — `no` for an audio track, exactly the old `--no-video` behavior.
      ["set_property", "video", "no"],
      ["loadfile", `${PROXY_URL_PREFIX}A`, "replace"],
      // H2 fix: a fresh load always clears mpv's process-global pause flag.
      ["set_property", "pause", "no"],
    ]);
  });

  // --- Phase B: the `video` property is set per track, before the loadfile ---
  //
  // mpv's `video` is a PROCESS-GLOBAL option (exactly like `pause`), so it must
  // be set on every load — a video->audio switch would otherwise keep the
  // video output open. It is a runtime property, not a spawn flag, so this is
  // one command on the existing IPC with no respawn.
  const videoTrack: Track = {
    id: "V",
    title: "Movie",
    artist: "",
    streamUrl: "/drive-stream/V",
    originalName: "Movie.mkv",
  };
  const mp4Track: Track = { ...videoTrack, id: "P", originalName: "Clip.MP4" };

  it("an AUDIO track sets video=no before its loadfile (byte-identical to the old --no-video)", async () => {
    await ctrl.playTrack(trackA);

    const cmds = mpvCommands();
    const videoIdx = cmds.findIndex(
      (c) => c[0] === "set_property" && c[1] === "video",
    );
    const loadIdx = cmds.findIndex((c) => c[0] === "loadfile");
    expect(
      videoIdx,
      `no video set in ${JSON.stringify(cmds)}`,
    ).toBeGreaterThanOrEqual(0);
    expect(cmds[videoIdx]).toEqual(["set_property", "video", "no"]);
    expect(videoIdx).toBeLessThan(loadIdx);
  });

  it("a VIDEO track sets video on before its loadfile", async () => {
    await ctrl.playTrack(videoTrack);

    const cmds = mpvCommands();
    const videoIdx = cmds.findIndex(
      (c) => c[0] === "set_property" && c[1] === "video",
    );
    const loadIdx = cmds.findIndex((c) => c[0] === "loadfile");
    expect(cmds[videoIdx]).toEqual(["set_property", "video", "auto"]);
    expect(videoIdx).toBeLessThan(loadIdx);
  });

  it("a video track streams from the SAME localhost proxy URL — no new scheme, no token", async () => {
    await ctrl.playTrack(videoTrack);

    expect(mpvCommands()).toContainEqual([
      "loadfile",
      `${PROXY_URL_PREFIX}V`,
      "replace",
    ]);
    const loadCmd = mpvCommands().find((c) => c[0] === "loadfile");
    expect(loadCmd?.[1]).toBe(
      `http://127.0.0.1:${String(PROXY_PORT)}/stream/test-capability/V`,
    );
    expect(loadCmd?.join(" ")).not.toMatch(/googleapis|access_token|Bearer/i);
  });

  it("case-insensitive: Clip.MP4 is video too", async () => {
    await ctrl.playTrack(mp4Track);
    expect(mpvCommands()).toContainEqual(["set_property", "video", "auto"]);
  });

  it("video -> audio switch turns the video output back off (process-global property)", async () => {
    await ctrl.playTrack(videoTrack);
    tauriMocks.invoke.mockClear();

    await ctrl.playTrack(trackA);

    const cmds = mpvCommands();
    const videoCmds = cmds.filter((c) => c[1] === "video");
    expect(videoCmds).toEqual([["set_property", "video", "no"]]);
    const videoIdx = cmds.findIndex((c) => c[1] === "video");
    const loadIdx = cmds.findIndex((c) => c[0] === "loadfile");
    expect(videoIdx).toBeLessThan(loadIdx);
  });

  it("an unknown/unclassifiable name defaults to video=no (today's behavior)", async () => {
    await ctrl.playTrack({ ...trackA, originalName: "notes.txt" });
    expect(mpvCommands()).toContainEqual(["set_property", "video", "no"]);
  });

  it("a track with NO name at all still sets video=no (never throws)", async () => {
    const noName = { ...trackA };
    delete (noName as { originalName?: string }).originalName;
    await ctrl.playTrack(noName);
    expect(mpvCommands()).toContainEqual(["set_property", "video", "no"]);
  });

  it("second playTrack: port cached and mpv NOT respawned — only the loadfile command", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();

    await ctrl.playTrack(trackB);

    // No respawn and no second proxy start: just the per-load video property
    // and the loadfile itself.
    expect(commandNames()).toEqual([
      "mpv_command",
      "mpv_command",
      "mpv_command",
    ]);
    expect(mpvCommands()).toEqual([
      ["set_property", "video", "no"],
      ["loadfile", `${PROXY_URL_PREFIX}B`, "replace"],
      ["set_property", "pause", "no"],
    ]);
  });

  it("same track while paused resumes via set_property pause no — no reload", async () => {
    await ctrl.playTrack(trackA);
    fireProperty("pause", true);
    tauriMocks.invoke.mockClear();

    await ctrl.playTrack(trackA);

    expect(mpvCommands()).toEqual([["set_property", "pause", "no"]]);
  });

  it("same track after end-file eof reloads the file (loadfile replace)", async () => {
    await ctrl.playTrack(trackA);
    fireMpvEvent("end-file", "eof");
    tauriMocks.invoke.mockClear();

    await ctrl.playTrack(trackA);

    expect(mpvCommands()).toEqual([
      ["set_property", "video", "no"],
      ["loadfile", `${PROXY_URL_PREFIX}A`, "replace"],
      ["set_property", "pause", "no"],
    ]);
  });

  it("new track clears a paused mpv: loadfile is followed by set_property pause no", async () => {
    await ctrl.playTrack(trackA);
    fireProperty("pause", true);
    tauriMocks.invoke.mockClear();

    await ctrl.playTrack(trackB);

    expect(mpvCommands()).toEqual([
      ["set_property", "video", "no"],
      ["loadfile", `${PROXY_URL_PREFIX}B`, "replace"],
      ["set_property", "pause", "no"],
    ]);
  });

  it("getCurrentTime resets to 0 right after a new loadfile (race with stale time-pos)", async () => {
    await ctrl.playTrack(trackA);
    fireProperty("time-pos", 42);
    expect(ctrl.getCurrentTime()).toBe(42);

    await ctrl.playTrack(trackB);
    expect(ctrl.getCurrentTime()).toBe(0);
  });

  it("playTrack failure (mpv_command rejects) does not crash: logs and emits the terminal error fact", async () => {
    const errors: unknown[] = [];
    ctrl.on("error", (payload) => errors.push(payload));
    tauriMocks.invoke.mockImplementation((command: string) => {
      if (command === "mpv_command")
        return Promise.reject(
          new Error("mpv is not running (call mpv_spawn first)"),
        );
      if (command === "stream_proxy_start")
        return Promise.resolve({
          port: PROXY_PORT,
          capability: "test-capability",
        });
      return Promise.resolve(undefined);
    });

    await expect(ctrl.playTrack(trackA)).resolves.toBeUndefined();

    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({ level: "error", source: "MpvAudioController" }),
    );
    // R3.2: isPlaying=false is now the adapter's projection of this fact.
    expect(errors).toEqual([
      expect.objectContaining({
        code: "network_interrupted",
        trackId: "A",
      }),
    ]);
  });
});

describe("MpvAudioController — mpv-property mapping (payload shape = AudioEventMap)", () => {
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
    // Engine attaches its Tauri listeners lazily on the first playTrack —
    // start playback so property events actually reach the handlers.
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
    events = [];
    for (const name of [
      "timeupdate",
      "durationchange",
      "buffering",
      "progress",
      "play",
      "pause",
      "ended",
      "error",
    ] as const) {
      ctrl.on(name, (payload) => {
        events.push({ name, payload });
      });
    }
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function emitted(name: string): unknown[] {
    return events.filter((e) => e.name === name).map((e) => e.payload);
  }

  it("time-pos -> timeupdate {currentTime, duration} (real AudioEventMap shape), throttled to ~5/s", () => {
    // R3.2: a freshly loaded track is rolling engine-side, so the synthetic
    // interpolator is armed — park paused to assert the REAL-push throttle
    // in isolation (interpolation has its own suite below).
    fireProperty("pause", true);
    fireProperty("duration", 180);

    fireProperty("time-pos", 12);
    expect(emitted("timeupdate")).toEqual([
      { trackId: "A", attempt: 1, currentTime: 12, duration: 180 },
    ]);

    fireProperty("time-pos", 12.5);
    expect(emitted("timeupdate")).toHaveLength(1);

    vi.advanceTimersByTime(250);
    fireProperty("time-pos", 13);
    expect(emitted("timeupdate")).toEqual([
      { trackId: "A", attempt: 1, currentTime: 12, duration: 180 },
      { trackId: "A", attempt: 1, currentTime: 13, duration: 180 },
    ]);
  });

  it("duration -> durationchange {duration} + getDuration()", () => {
    fireProperty("duration", 180);
    expect(emitted("durationchange")).toEqual([
      { trackId: "A", attempt: 1, duration: 180 },
    ]);
    expect(ctrl.getDuration()).toBe(180);
  });

  it("pause=true -> pause event; pause=false -> play event", () => {
    fireProperty("pause", true);
    expect(emitted("pause")).toEqual([{ trackId: "A", attempt: 1 }]);

    fireProperty("pause", false);
    expect(emitted("play")).toEqual([{ trackId: "A", attempt: 1 }]);
    // R3.2: the store projection of these facts lives in the policy adapter
    // (usePlayerPlaybackPolicy.test.ts) — the engine only emits.
  });

  it("paused-for-cache -> buffering {isBuffering} in order (sustained stall passes the delay)", () => {
    // The load's startup loader is up — mpv confirms the playback chain
    // (playback-restart) so this test asserts only the genuine mpv stall
    // path (transition true->false).
    fireProperty("time-pos", 0.5);
    fireProperty("time-pos", 1);
    fireMpvEvent("playback-restart");
    events.length = 0;

    fireProperty("paused-for-cache", true);
    expect(emitted("buffering")).toEqual([]); // not yet — stall unconfirmed

    vi.advanceTimersByTime(250); // stall sustained -> shown
    expect(emitted("buffering")).toEqual([
      { trackId: "A", attempt: 1, isBuffering: true },
    ]);
    fireProperty("paused-for-cache", false); // stall over -> settle
    expect(emitted("buffering")).toEqual([
      { trackId: "A", attempt: 1, isBuffering: true },
      { trackId: "A", attempt: 1, isBuffering: false },
    ]);
  });

  it("demuxer-cache-state -> progress + getBuffered() exposes the seekable ranges as TimeRanges", () => {
    fireProperty("duration", 180);

    fireProperty("demuxer-cache-state", {
      "seekable-ranges": [
        { start: 0, end: 30 },
        { start: 40, end: 60 },
      ],
    });

    expect(emitted("progress")).toEqual([{ trackId: "A", attempt: 1 }]);
    const buffered = ctrl.getBuffered();
    expect(buffered.duration).toBe(180);
    expect(buffered.currentTime).toBe(0);
    expect(buffered.buffered.length).toBe(2);
    expect(buffered.buffered.start(0)).toBe(0);
    expect(buffered.buffered.end(0)).toBe(30);
    expect(buffered.buffered.start(1)).toBe(40);
    expect(buffered.buffered.end(1)).toBe(60);
  });

  it("demuxer-cache-state without seekable-ranges (or malformed entries) yields an empty buffered list, no crash", () => {
    fireProperty("demuxer-cache-state", null);
    fireProperty("demuxer-cache-state", {});
    fireProperty("demuxer-cache-state", {
      "seekable-ranges": [{ start: "x", end: 5 }, 7],
    });
    expect(ctrl.getBuffered().buffered.length).toBe(0);
    expect(emitted("progress").length).toBeGreaterThan(0);
  });

  it("null property data (initial observe report from mpv) is ignored without emitting", () => {
    fireProperty("time-pos", null);
    fireProperty("duration", null);
    fireProperty("pause", null);
    fireProperty("paused-for-cache", null);
    expect(events).toEqual([]);
  });

  it("unobserved property names and malformed payloads are skipped", () => {
    fireProperty("eof-reached", true);
    fireTauri("mpv-property", { data: 1 });
    expect(events).toEqual([]);
  });
});
