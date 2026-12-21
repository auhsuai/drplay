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
import { resetWarnThrottleForTest } from "../mpvProtocol";
import { PROXY_PORT, type TauriHandler, tauriListeners, fireProperty, fireMpvEvent, trackA, trackB } from "./index.testUtils";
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

describe("MpvAudioController — time-pos watchdog (push-stall backfill, mpv #13695)", () => {
  let ctrl: MpvAudioController;
  let events: { name: string; payload: unknown }[];

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    resetWarnThrottleForTest(); // module-level warn rate limit: isolate per test
    vi.mocked(captureError).mockClear();
    attachMocks();
    ctrl = new MpvAudioController();
    events = [];
    for (const name of ["timeupdate", "buffering", "play", "pause"] as const) {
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

  it("push stall >1.2s while playing: polls mpv_get_property and backfills through the real onTimeUpdate path", async () => {
    fireProperty("pause", false); // engine play fact — playback is rolling
    expect(emitted("play")).toEqual([{ trackId: "A", attempt: 1 }]);
    // The chain must be confirmed before the watchdog may poll.
    fireMpvEvent("playback-restart");
    tauriMocks.invoke.mockImplementation((command: string) =>
      command === "mpv_get_property"
        ? Promise.resolve(90)
        : command === "stream_proxy_start"
          ? Promise.resolve({ port: PROXY_PORT, capability: "test-capability" })
          : Promise.resolve(undefined),
    );

    // No time-pos pushes at all — the mpv #13695 nil window.
    await vi.advanceTimersByTimeAsync(1000);
    expect(tauriMocks.invoke).not.toHaveBeenCalledWith(
      "mpv_get_property",
      expect.anything(),
    );
    await vi.advanceTimersByTimeAsync(1000);

    expect(tauriMocks.invoke).toHaveBeenCalledWith("mpv_get_property", {
      prop: "time-pos",
    });
    // Backfill goes through onTimeUpdate: clock + throttle emit + tick.
    expect(ctrl.getCurrentTime()).toBe(90);
    expect(emitted("timeupdate")).toEqual([
      { trackId: "A", attempt: 1, currentTime: 90, duration: 0 },
    ]);
  });

  it("regular pushes keep the watchdog quiet (no mpv_get_property)", async () => {
    fireProperty("pause", false);
    fireMpvEvent("playback-restart"); // the chain is up — the watchdog is armed
    tauriMocks.invoke.mockClear();

    for (let i = 0; i < 8; i++) {
      fireProperty("time-pos", i);
      await vi.advanceTimersByTimeAsync(500);
    }

    expect(tauriMocks.invoke).not.toHaveBeenCalledWith(
      "mpv_get_property",
      expect.anything(),
    );
  });

  it("paused: watchdog never polls", async () => {
    fireMpvEvent("playback-restart"); // the chain is up — the watchdog is armed
    fireProperty("pause", true);
    expect(emitted("pause")).toEqual([{ trackId: "A", attempt: 1 }]);

    await vi.advanceTimersByTimeAsync(5000);

    expect(tauriMocks.invoke).not.toHaveBeenCalledWith(
      "mpv_get_property",
      expect.anything(),
    );
  });

  it("release() cancels the watchdog interval (no timer leak)", async () => {
    fireProperty("pause", false);
    fireMpvEvent("playback-restart"); // the chain is up — the watchdog is armed
    tauriMocks.invoke.mockClear();

    ctrl.release();
    await vi.advanceTimersByTimeAsync(5000);

    expect(tauriMocks.invoke).not.toHaveBeenCalledWith(
      "mpv_get_property",
      expect.anything(),
    );
    expect(vi.getTimerCount()).toBe(0);
  });

  it("nil poll result during the seek window: skipped round, rate-limited warn from mpvProtocol, no timeupdate", async () => {
    fireProperty("pause", false);
    fireMpvEvent("playback-restart"); // the chain is up — the watchdog is armed
    tauriMocks.invoke.mockImplementation((command: string) =>
      command === "mpv_get_property"
        ? Promise.resolve(null)
        : command === "stream_proxy_start"
          ? Promise.resolve({ port: PROXY_PORT, capability: "test-capability" })
          : Promise.resolve(undefined),
    );

    await vi.advanceTimersByTimeAsync(2 * 1200);

    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", source: "mpvProtocol" }),
    );
    expect(emitted("timeupdate")).toEqual([]);
    expect(ctrl.getCurrentTime()).toBe(0);
  });
});

describe("MpvAudioController — engine time interpolator (push-gap clock)", () => {
  let ctrl: MpvAudioController;
  let timeupdates: { currentTime: number; duration: number }[];

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    vi.mocked(captureError).mockClear();
    attachMocks();
    ctrl = new MpvAudioController();
    await ctrl.playTrack(trackA);
    // The load's startup loader is up until mpv confirms the chain
    // (playback-restart) — the synthetic clock only runs once it is gone.
    fireMpvEvent("playback-restart");
    timeupdates = [];
    ctrl.on("timeupdate", (payload) => timeupdates.push(payload));
    tauriMocks.invoke.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("push gap while playing: interpolated timeupdates fill the silence (0:00 -> 0:03 fix)", async () => {
    fireProperty("pause", false); // playing — interpolation armed
    fireProperty("time-pos", 0.2); // real pushes, then mpv goes quiet
    fireProperty("time-pos", 0.4); // 2nd tick confirms playback (settles pending spinner)
    timeupdates.length = 0;

    await vi.advanceTimersByTimeAsync(3000);

    const filled = timeupdates.filter(
      (p) => p.currentTime > 0.5 && p.currentTime < 2.5,
    );
    expect(filled.length).toBeGreaterThanOrEqual(1);
    let prev = 0.4;
    for (const p of timeupdates) {
      expect(p.currentTime).toBeGreaterThan(prev);
      prev = p.currentTime;
    }
  });

  it("pause(true) mid-interpolation: synthetic emits stop immediately", async () => {
    fireProperty("pause", false);
    fireProperty("time-pos", 1);
    fireProperty("time-pos", 1.2); // 2nd tick confirms playback (settles pending spinner)
    await vi.advanceTimersByTimeAsync(300);
    // Real push emit + at least one interpolated emit while playing.
    expect(timeupdates.length).toBeGreaterThanOrEqual(2);

    fireProperty("pause", true);
    timeupdates.length = 0;
    await vi.advanceTimersByTimeAsync(2000);
    expect(timeupdates).toEqual([]);
  });

  it("track change: before the new track's first real push, nothing interpolates from the old clock", async () => {
    fireProperty("pause", false);
    fireProperty("time-pos", 50);
    await vi.advanceTimersByTimeAsync(300);

    await ctrl.playTrack(trackB); // beginTrack resets the interpolation base
    fireMpvEvent("playback-restart"); // B's chain is up — the clock may run
    fireProperty("pause", false); // mpv playing again — still no real time-pos
    timeupdates.length = 0;

    await vi.advanceTimersByTimeAsync(2000);
    expect(timeupdates).toEqual([]);
  });

  it("dense real pushes (<250ms apart): no synthetic emits — timeupdate frequency unchanged", async () => {
    fireProperty("pause", false);
    timeupdates.length = 0;

    for (let i = 0; i < 15; i++) {
      fireProperty("time-pos", i * 0.2);
      await vi.advanceTimersByTimeAsync(200);
    }

    // Every emission must carry a real pushed value (no synthetic drift).
    const realValues = new Set(Array.from({ length: 15 }, (_, i) => i * 0.2));
    expect(timeupdates.length).toBeGreaterThan(0);
    for (const p of timeupdates) {
      expect(realValues.has(p.currentTime)).toBe(true);
    }
  });

  it("watchdog backfill during the gap resyncs the interpolation base (truth wins)", async () => {
    fireProperty("pause", false);
    fireProperty("time-pos", 0.2);
    fireProperty("time-pos", 0.4); // 2nd tick confirms playback (settles pending spinner)
    timeupdates.length = 0;
    tauriMocks.invoke.mockImplementation((command: string) =>
      command === "mpv_get_property"
        ? Promise.resolve(1.9)
        : command === "stream_proxy_start"
          ? Promise.resolve({ port: PROXY_PORT, capability: "test-capability" })
          : Promise.resolve(undefined),
    );

    await vi.advanceTimersByTimeAsync(2250); // gap: interpolation + watchdog poll

    const values = timeupdates.map((p) => p.currentTime);
    const last = values[values.length - 1] ?? Number.NaN;
    // Interpolation continues from the watchdog truth (1.9), not the drifted clock.
    expect(last).toBeGreaterThan(1.9);
    expect(last).toBeLessThan(2.2);
  });

  it("buffering shown mid-track: synthetic clock freezes until truth returns", async () => {
    fireProperty("pause", false);
    fireProperty("time-pos", 111);
    fireProperty("time-pos", 111.5); // settle the playTrack pending
    timeupdates.length = 0;

    fireProperty("paused-for-cache", true); // genuine mpv stall
    await vi.advanceTimersByTimeAsync(300); // sustain window -> shown
    timeupdates.length = 0;

    await vi.advanceTimersByTimeAsync(2000); // stall with no real push
    expect(timeupdates).toEqual([]);
  });

  it("buffering settle: resumes from new truth without the stalled wall-time jump", async () => {
    fireProperty("pause", false);
    fireProperty("time-pos", 111);
    fireProperty("time-pos", 111.5);
    timeupdates.length = 0;

    fireProperty("paused-for-cache", true);
    await vi.advanceTimersByTimeAsync(300);
    timeupdates.length = 0;
    await vi.advanceTimersByTimeAsync(5000); // long stall — stays frozen
    expect(timeupdates).toEqual([]);

    // mpv reports the stall over (v4 settle signal), then truth returns:
    // report(false) settles the spinner exactly once.
    fireProperty("paused-for-cache", false);
    fireProperty("time-pos", 112);
    await vi.advanceTimersByTimeAsync(250);
    fireProperty("time-pos", 112.5);
    const settled = timeupdates.map((p) => p.currentTime);
    expect(settled).toContain(112);
    expect(settled).toContain(112.5);

    timeupdates.length = 0;
    await vi.advanceTimersByTimeAsync(500);
    // Continues from 112.5 truth — never pays out the 5s stall as a jump.
    for (const p of timeupdates) {
      expect(p.currentTime - 112.5).toBeLessThan(1);
    }
  });
});
