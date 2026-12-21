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
import { LOADFILE_DEADLINE_MS, resetWarnThrottleForTest } from "../mpvProtocol";
import { BufferingTracker, TimePosWatchdog } from "../mpvPlaybackMachines";
import { PROXY_PORT, type TauriHandler, tauriListeners, fireTauri, fireProperty, fireMpvEvent, trackA, trackB } from "./index.testUtils";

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

describe("MpvAudioController — lifecycle guard: onPauseChange (R3) + beginTrack invalidation (R2)", () => {
  let ctrl: MpvAudioController;
  let facts: string[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    resetWarnThrottleForTest();
    vi.mocked(captureError).mockClear();
    attachMocks();
    ctrl = new MpvAudioController();
    // R3.2: the store projection moved to the policy adapter — the engine
    // suite now locks the emitted facts (play/pause) and the machine timers.
    facts = [];
    ctrl.on("play", () => facts.push("play"));
    ctrl.on("pause", () => facts.push("pause"));
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  /**
   * Parks playTrack after spawn (listeners live, no track yet) on a deferred
   * proxy-port reply — the exact window where mpv's initial `pause=false`
   * observe lands with currentTrackId still null.
   */
  async function parkBeforeFirstLoad(): Promise<() => Promise<void>> {
    let releasePort: (info: {
      port: number;
      capability: string;
    }) => void = () => {};
    tauriMocks.invoke.mockImplementation((command: string) => {
      if (command === "stream_proxy_start") {
        return new Promise<{ port: number; capability: string }>((resolve) => {
          releasePort = resolve;
        });
      }
      return Promise.resolve(undefined);
    });

    const play = ctrl.playTrack(trackA);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(tauriListeners.get("mpv-property") ?? []).toHaveLength(1);
    return async () => {
      releasePort({ port: PROXY_PORT, capability: "test-capability" });
      await play;
    };
  }

  it("spawn initial observe (currentTrackId=null): pause=false emits no fact and arms no timer", async () => {
    const finishLoad = await parkBeforeFirstLoad();
    // Parked proxy reply = its D8 bound timer is armed — sample the baseline
    // so the assertion still means "the pause event added no timer".
    const timersWhileParked = vi.getTimerCount();

    fireProperty("pause", false);

    expect(facts).toEqual([]);
    expect(vi.getTimerCount()).toBe(timersWhileParked);

    await finishLoad();
  });

  it("pause=true while no active track: no fact, timer cleanup stays idempotent", async () => {
    const finishLoad = await parkBeforeFirstLoad();
    const timersWhileParked = vi.getTimerCount();

    fireProperty("pause", true);

    expect(facts).toEqual([]);
    expect(vi.getTimerCount()).toBe(timersWhileParked);

    await finishLoad();
  });

  it("active track: pause=false -> play fact + 3 timers; pause=true -> pause fact + 0 timers", async () => {
    await ctrl.playTrack(trackA);
    fireMpvEvent("file-loaded"); // the load completed — clears the load deadline
    fireMpvEvent("playback-restart"); // the chain is up — the watchdog may poll
    fireProperty("time-pos", 0.5);
    fireProperty("time-pos", 1); // two changed ticks settle the playTrack spinner
    // Park at a known stopped state: a loaded track is already rolling, so the
    // pause push is what disarms the three machines for the count below.
    fireProperty("pause", true);
    expect(facts).toEqual(["pause"]);
    expect(vi.getTimerCount()).toBe(0);

    fireProperty("pause", false);
    expect(facts).toEqual(["pause", "play"]);
    expect(vi.getTimerCount()).toBe(3); // watchdog + reconciler + interpolator

    fireProperty("pause", true);
    expect(facts).toEqual(["pause", "play", "pause"]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("active track before file-loaded: pause=false still emits the play fact + arms the reconciler (the watchdog waits for the chain)", async () => {
    await ctrl.playTrack(trackA); // loadfile sent, no file-loaded yet
    expect(vi.getTimerCount()).toBe(2); // load deadline + interpolator (the startup loader has no 8s net)

    fireProperty("pause", false);

    expect(facts).toEqual(["play"]);
    // W1: `pause=false` alone never arms the time-pos watchdog — only mpv's
    // `playback-restart` proves the chain is up.
    expect(vi.getTimerCount()).toBe(3); // + reconciler
  });

  it("finished track (end-file eof): pause=false emits no fact and arms no timer", async () => {
    await ctrl.playTrack(trackA);
    fireMpvEvent("end-file", "eof");
    tauriMocks.invoke.mockClear();

    fireProperty("pause", false);

    expect(facts).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("switch A->B: watchdog.stop + buffering.resetForTrack run before the pause-no command", async () => {
    const watchdogStop = vi.spyOn(TimePosWatchdog.prototype, "stop");
    const resetForTrack = vi.spyOn(BufferingTracker.prototype, "resetForTrack");
    await ctrl.playTrack(trackA);
    watchdogStop.mockClear();
    resetForTrack.mockClear();
    tauriMocks.invoke.mockClear();

    await ctrl.playTrack(trackB);

    expect(watchdogStop).toHaveBeenCalled();
    expect(resetForTrack).toHaveBeenCalled();

    const calls = tauriMocks.invoke.mock.calls as unknown as Array<
      [string, Record<string, unknown>?]
    >;
    const pauseIndex = calls.findIndex((call) => {
      const cmd = call[1]?.["cmd"] as string[] | undefined;
      return cmd?.[0] === "set_property" && cmd[1] === "pause";
    });
    expect(pauseIndex).toBeGreaterThanOrEqual(0);
    const pauseOrder =
      tauriMocks.invoke.mock.invocationCallOrder[pauseIndex] ?? 0;
    expect(watchdogStop.mock.invocationCallOrder[0]).toBeLessThan(pauseOrder);
    expect(resetForTrack.mock.invocationCallOrder[0]).toBeLessThan(pauseOrder);
  });

  it("switch A->B while playing: A's watchdog poll never lands after the switch", async () => {
    await ctrl.playTrack(trackA);
    fireMpvEvent("file-loaded");
    fireProperty("pause", false); // active: arms the watchdog for A
    expect(facts).toEqual(["play"]);

    await ctrl.playTrack(trackB); // beginTrack must invalidate A's interval
    tauriMocks.invoke.mockClear();

    await vi.advanceTimersByTimeAsync(3000);

    expect(commandNames()).not.toContain("mpv_get_property");
  });
});

describe("MpvAudioController — engineEpoch stale-event guard (Fix B3)", () => {
  let ctrl: MpvAudioController;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000); // Date.now() off the 0 sentinel
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    attachMocks();
    ctrl = new MpvAudioController();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function engineEpochOf(controller: MpvAudioController): number {
    return (controller as unknown as { engineEpoch: number }).engineEpoch;
  }

  /** Every mpv_command resolves with Rust's additive `{ data, load_epoch }`
   *  reply shape; `loadfileReplies` scripts the tag per loadfile, in call
   *  order (non-loadfile replies are ignored by the engine). */
  function attachEpochMocks(loadfileReplies: number[]): void {
    tauriMocks.invoke.mockImplementation(
      (command: string, payload?: Record<string, unknown>) => {
        if (command === "stream_proxy_start") {
          return Promise.resolve({
            port: PROXY_PORT,
            capability: "test-capability",
          });
        }
        if (command === "mpv_command") {
          const cmd = (payload?.["cmd"] as string[] | undefined) ?? [];
          const loadEpoch =
            cmd[0] === "loadfile" ? (loadfileReplies.shift() ?? 0) : 0;
          return Promise.resolve({ data: null, load_epoch: loadEpoch });
        }
        return Promise.resolve(undefined);
      },
    );
  }

  it("stale property event (epoch < engineEpoch) is dropped", async () => {
    attachEpochMocks([1]);
    await ctrl.playTrack(trackA);

    fireTauri("mpv-property", { name: "time-pos", data: 42, epoch: 0 });

    expect(ctrl.getCurrentTime()).toBe(0);
    expect(engineEpochOf(ctrl)).toBe(1);
  });

  it("current property event (epoch === engineEpoch) passes", async () => {
    attachEpochMocks([1]);
    await ctrl.playTrack(trackA);

    fireTauri("mpv-property", { name: "time-pos", data: 42, epoch: 1 });

    expect(ctrl.getCurrentTime()).toBe(42);
  });

  it("stale mpv-event (epoch < engineEpoch) is dropped", async () => {
    attachEpochMocks([1]);
    await ctrl.playTrack(trackA);
    const ended = vi.fn();
    ctrl.on("ended", ended);

    fireTauri("mpv-event", {
      event: "end-file",
      reason: "eof",
      error: null,
      epoch: 0,
    });

    expect(ended).not.toHaveBeenCalled();
    expect(engineEpochOf(ctrl)).toBe(1);
  });

  it("current mpv-event (epoch === engineEpoch) passes", async () => {
    attachEpochMocks([1]);
    await ctrl.playTrack(trackA);
    const ended = vi.fn();
    ctrl.on("ended", ended);

    fireTauri("mpv-event", {
      event: "end-file",
      reason: "eof",
      error: null,
      epoch: 1,
    });

    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("payload without an epoch still passes (compatibility)", async () => {
    attachEpochMocks([1]);
    await ctrl.playTrack(trackA);

    fireProperty("time-pos", 7); // legacy shape: no epoch tag at all
    expect(ctrl.getCurrentTime()).toBe(7);

    const ended = vi.fn();
    ctrl.on("ended", ended);
    fireMpvEvent("end-file", "eof"); // legacy shape: no epoch tag at all
    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("noteLoadEpoch raises to the reply's tag and never lowers it (Math.max)", async () => {
    attachEpochMocks([5, 3]);
    await ctrl.playTrack(trackA);
    expect(engineEpochOf(ctrl)).toBe(5);

    await ctrl.playTrack(trackB); // a lower reply tag must not regress the base

    expect(engineEpochOf(ctrl)).toBe(5);
    fireTauri("mpv-property", { name: "time-pos", data: 9, epoch: 4 });
    expect(ctrl.getCurrentTime()).toBe(0);
    fireTauri("mpv-property", { name: "time-pos", data: 9, epoch: 5 });
    expect(ctrl.getCurrentTime()).toBe(9);
  });

  it("a loadfile reply without a numeric tag leaves the base untouched", async () => {
    tauriMocks.invoke.mockImplementation((command: string) =>
      command === "stream_proxy_start"
        ? Promise.resolve({ port: PROXY_PORT, capability: "test-capability" })
        : command === "mpv_command"
          ? Promise.resolve({ data: null })
          : Promise.resolve(undefined),
    );

    await ctrl.playTrack(trackA);

    expect(engineEpochOf(ctrl)).toBe(0);
  });

  it("release() resets engineEpoch to 0", async () => {
    attachEpochMocks([5]);
    await ctrl.playTrack(trackA);
    expect(engineEpochOf(ctrl)).toBe(5);

    ctrl.release();

    expect(engineEpochOf(ctrl)).toBe(0);
  });

  it("release + fresh spawn: the new sidecar's low epochs are the new base", async () => {
    attachEpochMocks([5, 1]);
    await ctrl.playTrack(trackA);
    ctrl.release();

    await ctrl.playTrack(trackA); // fresh mpv process: the counter restarts

    expect(engineEpochOf(ctrl)).toBe(1);
    fireTauri("mpv-property", { name: "time-pos", data: 4, epoch: 0 });
    expect(ctrl.getCurrentTime()).toBe(0);
    fireTauri("mpv-property", { name: "time-pos", data: 4, epoch: 1 });
    expect(ctrl.getCurrentTime()).toBe(4);
  });

  it("sidecar restart (load deadline) adopts the replacement's epoch base", async () => {
    attachEpochMocks([5, 1]);
    await ctrl.playTrack(trackA);
    expect(engineEpochOf(ctrl)).toBe(5);

    await vi.advanceTimersByTimeAsync(LOADFILE_DEADLINE_MS); // restart + reload

    expect(engineEpochOf(ctrl)).toBe(1);
    fireTauri("mpv-property", { name: "time-pos", data: 8, epoch: 1 });
    expect(ctrl.getCurrentTime()).toBe(8);
  });

  it("respawn after ipc-closed adopts the fresh instance's epoch base", async () => {
    attachEpochMocks([5, 1]);
    await ctrl.playTrack(trackA);
    fireMpvEvent("ipc-closed", "eof");
    tauriMocks.invoke.mockClear();

    await ctrl.playTrack(trackA); // ensureStarted -> fresh spawn + reload

    expect(engineEpochOf(ctrl)).toBe(1);
    fireTauri("mpv-property", { name: "time-pos", data: 2, epoch: 1 });
    expect(ctrl.getCurrentTime()).toBe(2);
  });
});
