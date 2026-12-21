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

describe("MpvAudioController — release lifecycle", () => {
  let ctrl: MpvAudioController;
  const timeupdate = vi.fn();
  const ended = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    vi.mocked(captureError).mockClear();
    attachMocks();
    ctrl = new MpvAudioController();
    timeupdate.mockClear();
    ended.mockClear();
    ctrl.on("timeupdate", timeupdate);
    ctrl.on("ended", ended);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("release() invokes mpv_shutdown and unhooks every listener (no leak)", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();

    ctrl.release();

    expect(commandNames()).toEqual(["mpv_shutdown"]);
    fireProperty("time-pos", 5);
    fireMpvEvent("end-file", "eof");
    // The stream-proxy-error listener dies with the engine too: noteProxyError
    // emits nothing, so the assertions below cannot observe it — check the
    // registered handlers directly instead.
    expect(tauriListeners.get("stream-proxy-error") ?? []).toEqual([]);
    fireTauri("stream-proxy-error", { fileId: "A", status: 503 });
    expect(timeupdate).not.toHaveBeenCalled();
    expect(ended).not.toHaveBeenCalled();
  });

  it("playTrack after release re-spawns mpv and re-starts the proxy", async () => {
    await ctrl.playTrack(trackA);
    ctrl.release();
    tauriMocks.invoke.mockClear();

    await ctrl.playTrack(trackB);

    expect(commandNames().filter((n) => n !== "mpv_command")).toEqual([
      // Slice 2: mpv reads `--wid` at spawn, so the native video host is
      // acquired first — the whole reason this call exists ahead of spawn.
      "video_host_acquire",
      "mpv_spawn",
      "stream_proxy_start",
    ]);
    expect(mpvCommands()).toEqual([
      ["set_property", "volume", "100"],
      ["set_property", "video", "no"],
      ["loadfile", `${PROXY_URL_PREFIX}B`, "replace"],
      ["set_property", "pause", "no"],
    ]);
  });

  it("release before anything started is safe (shutdown is a Rust-side no-op)", () => {
    expect(() => {
      ctrl.release();
    }).not.toThrow();
    expect(commandNames()).toEqual(["mpv_shutdown"]);
  });

  it("fresh engine reports an empty buffered list and zero clocks", () => {
    expect(ctrl.getCurrentTime()).toBe(0);
    expect(ctrl.getDuration()).toBe(0);
    const buffered = ctrl.getBuffered();
    expect(buffered.duration).toBe(0);
    expect(buffered.currentTime).toBe(0);
    expect(buffered.buffered.length).toBe(0);
  });
});

describe("MpvAudioController — buffering spinner (display-delay v2)", () => {
  let ctrl: MpvAudioController;
  let buffering: Array<{ isBuffering: boolean }>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    vi.mocked(captureError).mockClear();
    attachMocks();
    ctrl = new MpvAudioController();
    buffering = [];
    // Subscribe BEFORE any playTrack — request() fires inside playTrack/seek.
    ctrl.on("buffering", (payload) => {
      buffering.push(payload);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /**
   * Ends the LOAD's startup session: two time-pos ticks (the real push path)
   * plus mpv's `playback-restart` — the confirmed playback start, the only
   * signal that may dismiss the startup loader.
   */
  function settleStartup(): void {
    fireProperty("time-pos", 0.5);
    fireProperty("time-pos", 1);
    fireMpvEvent("playback-restart");
  }

  it("new playTrack: immediate promote (S2) — true right away, no spinner gap before first-audio", async () => {
    await ctrl.playTrack(trackA);
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
    ]);

    vi.advanceTimersByTime(250); // no duplicate from a display-delay timer
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
    ]);
  });

  it("load settled right after playTrack: immediate true, then the CONFIRMED start dismisses it — false exactly once", async () => {
    await ctrl.playTrack(trackA);
    settleStartup();
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
      { isBuffering: false, trackId: "A", attempt: 1 },
    ]);

    vi.advanceTimersByTime(8000);
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
      { isBuffering: false, trackId: "A", attempt: 1 },
    ]);
  });

  it("a shown SEEK spinner settles on the 2nd time-pos tick within 1s — false exactly once", async () => {
    await ctrl.playTrack(trackA);
    settleStartup();
    buffering.length = 0;

    ctrl.seek(42);
    vi.advanceTimersByTime(250);
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
    ]);

    fireProperty("time-pos", 42); // tick 1 (it also acks the seek)
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
    ]);
    fireProperty("time-pos", 42.5); // tick 2 within 1s — playback progressing
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
      { isBuffering: false, trackId: "A", attempt: 1 },
    ]);

    fireProperty("time-pos", 43);
    expect(buffering).toHaveLength(2); // dedupe: no duplicate false
  });

  it("seek: pending only — no immediate emit, command still sent", async () => {
    await ctrl.playTrack(trackA);
    settleStartup();
    buffering.length = 0;
    tauriMocks.invoke.mockClear();

    ctrl.seek(42);
    expect(buffering).toEqual([]);
    expect(mpvCommands()).toEqual([["seek", "42", "absolute"]]);
  });

  it("seek outside buffer: true at exactly ~250ms, held until ticks settle -> false once", async () => {
    await ctrl.playTrack(trackA);
    settleStartup();
    buffering.length = 0;

    ctrl.seek(120);
    vi.advanceTimersByTime(249);
    expect(buffering).toEqual([]); // 1ms before the delay elapses
    vi.advanceTimersByTime(1);
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
    ]);

    vi.advanceTimersByTime(150);
    fireProperty("time-pos", 120); // tick 1 (stalled position report)
    fireProperty("time-pos", 120.5); // tick 2 — actually playing again
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
      { isBuffering: false, trackId: "A", attempt: 1 },
    ]);
  });

  it("seek into an already-cached range with fast ticks never flashes", async () => {
    await ctrl.playTrack(trackA);
    settleStartup();
    fireProperty("demuxer-cache-state", {
      "seekable-ranges": [{ start: 0, end: 180 }],
    });
    buffering.length = 0;

    ctrl.seek(60);
    fireProperty("time-pos", 60);
    fireProperty("time-pos", 60.5);
    expect(buffering).toEqual([]);

    vi.advanceTimersByTime(8000);
    expect(buffering).toEqual([]);
  });

  // UPDATED CONTRACT (v6): this test used to assert that the deferred seek
  // took the session over and that a tick pair settled the loader. A seek must
  // NOT downgrade a STARTUP session: the tick-pair settle and the 8s net are
  // the SEEK's rules, and applying them to a load that was never confirmed
  // dropped the loader of a slow load at the 8s mark. The loader is now
  // dismissed by the confirmed playback start alone (see
  // mpvAudio.startupSession.test.ts for the full contract).
  it("playTrack with startTime: spinner already shown (v3); the deferred seek keeps the startup session", async () => {
    await ctrl.playTrack(trackB, 120);
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "B", attempt: 1 },
    ]); // v3: immediate promote

    fireMpvEvent("file-loaded");
    expect(mpvCommands()).toContainEqual(["seek", "120", "absolute"]);
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "B", attempt: 1 },
    ]); // shown dedupe on the deferred seek

    vi.advanceTimersByTime(250);
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "B", attempt: 1 },
    ]);
    fireProperty("time-pos", 120);
    fireProperty("time-pos", 121);
    // The tick pair is the SEEK's settle rule — it does not apply to a load
    // whose playback was never confirmed.
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "B", attempt: 1 },
    ]);

    fireMpvEvent("playback-restart");
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "B", attempt: 1 },
      { isBuffering: false, trackId: "B", attempt: 1 },
    ]);
  });

  it("same-track resume + togglePlay never request (no pending, no events)", async () => {
    await ctrl.playTrack(trackA);
    settleStartup();
    buffering.length = 0;
    fireProperty("pause", true);
    tauriMocks.invoke.mockClear();

    await ctrl.playTrack(trackA); // resume path — no request
    ctrl.togglePlay(); // pause again — still no request
    vi.advanceTimersByTime(8000);
    expect(buffering).toEqual([]);
  });

  it("paused-for-cache=true while already shown (v3 immediate promote) re-arms without a duplicate", async () => {
    await ctrl.playTrack(trackA); // v3: already shown at playTrack
    fireProperty("paused-for-cache", true); // genuine stall report
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
    ]);

    vi.advanceTimersByTime(250);
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
    ]); // no duplicate true
  });

  it("paused-for-cache=true while shown re-arms the net instead of settling (v4 spin-hold)", async () => {
    await ctrl.playTrack(trackA);
    vi.advanceTimersByTime(250);
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
    ]);

    fireProperty("paused-for-cache", true); // stall ongoing while shown
    vi.advanceTimersByTime(8000); // v4: net fires -> re-arms, spinner holds
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
    ]);

    fireProperty("paused-for-cache", false); // stall over -> the only settle
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
      { isBuffering: false, trackId: "A", attempt: 1 },
    ]);
  });

  it("paused-for-cache=false while idle emits nothing; repeat true does not double-arm", async () => {
    await ctrl.playTrack(trackA);
    settleStartup();
    buffering.length = 0;

    fireProperty("paused-for-cache", false);
    expect(buffering).toEqual([]);

    fireProperty("paused-for-cache", true);
    fireProperty("paused-for-cache", true); // second report — no extra timer
    vi.advanceTimersByTime(250);
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
    ]);
    fireProperty("paused-for-cache", false);
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
      { isBuffering: false, trackId: "A", attempt: 1 },
    ]);
  });

  it("safety net: a shown SEEK spinner auto-settles 8s after the request", async () => {
    await ctrl.playTrack(trackA);
    settleStartup();
    buffering.length = 0;

    ctrl.seek(42);
    vi.advanceTimersByTime(250);
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
    ]);

    vi.advanceTimersByTime(7750); // 8000ms total from the request
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
      { isBuffering: false, trackId: "A", attempt: 1 },
    ]);
  });

  it("switch mid-stall: resetForTrack drops A's session, B promotes fresh and keeps its own loader (no 8s net)", async () => {
    await ctrl.playTrack(trackA);
    vi.advanceTimersByTime(250);
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
    ]);
    vi.advanceTimersByTime(7000);

    await ctrl.playTrack(trackB); // new track mid-stall
    // A2 (R4): the switch intentionally starts a fresh buffering session for
    // B (resetForTrack is silent, then B's own request(true) promotes) — the
    // spinner stays visible; the extra true is B's session, not A's sticky one.
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
      { isBuffering: true, trackId: "B", attempt: 2 },
    ]);

    // W8: B's startup loader is bounded by the load deadline + the stall
    // reconciler, never by the 8s seek net — a slow load keeps its spinner.
    vi.advanceTimersByTime(8000);
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
      { isBuffering: true, trackId: "B", attempt: 2 },
    ]);
  });

  it("timers are cleaned up: seek arms display+deadline+failsafe, settle drains, release cancels", async () => {
    await ctrl.playTrack(trackA);
    fireMpvEvent("file-loaded"); // the load completed — clears the load deadline
    settleStartup();
    // R3.2: a loaded track is rolling engine-side, so the backfill machines are
    // armed. Park it paused (real user path) to isolate the seek/display timers.
    fireProperty("pause", true);
    expect(vi.getTimerCount()).toBe(0); // settle drained everything

    ctrl.seek(10);
    expect(vi.getTimerCount()).toBe(3); // display + deadline + seek failsafe
    ctrl.seek(20); // re-request — must not stack
    expect(vi.getTimerCount()).toBe(3);
    fireProperty("time-pos", 20); // acks seek(20) + tick 1
    fireProperty("time-pos", 20.5); // tick 2 — settles
    expect(vi.getTimerCount()).toBe(0); // settled (ack cleared the failsafe)
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
      { isBuffering: false, trackId: "A", attempt: 1 },
    ]); // v3: shown at playTrack, dismissed by the confirmed start

    ctrl.seek(30);
    expect(vi.getTimerCount()).toBe(3);
    ctrl.release();
    expect(vi.getTimerCount()).toBe(0); // release cancelled silently
    vi.advanceTimersByTime(9000);
    expect(buffering).toEqual([
      { isBuffering: true, trackId: "A", attempt: 1 },
      { isBuffering: false, trackId: "A", attempt: 1 },
    ]);
  });
});
