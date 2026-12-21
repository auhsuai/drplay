import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { MpvAudioController } from "./index";
import { LOADFILE_DEADLINE_MS } from "../mpvProtocol";
import {
  PROXY_PORT,
  PROXY_URL_PREFIX,
  fireMpvEvent,
  tauriListeners,
  trackA,
  trackB,
} from "./index.testUtils";
import {
  attachMocks,
  commandNames,
  flushMicrotasks,
  mpvCommands,
  swapGate,
  type SwapGate,
} from "./index.loadDeadline.testUtils";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauriMocks.listen }));

vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));

function attach(): void {
  attachMocks(tauriMocks);
}

function commandNamesOf(): string[] {
  return commandNames(tauriMocks);
}

function mpvCommandsOf(): string[][] {
  return mpvCommands(tauriMocks);
}

describe("MpvAudioController — load-deadline supersede + resume (F8-1/F3-9)", () => {
  let ctrl: MpvAudioController;
  let errors: { message: string; code: string }[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    attach();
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

  /** Holds the load-deadline restart mid-swap so a user switch can land. */
  function holdSidecarSwap(): { shutdown: SwapGate; spawn: SwapGate } {
    const shutdown = swapGate();
    const spawn = swapGate();
    tauriMocks.invoke.mockImplementation((command: string) => {
      if (command === "stream_proxy_start")
        return Promise.resolve({
          port: PROXY_PORT,
          capability: "test-capability",
        });
      if (command === "mpv_shutdown") return shutdown.promise;
      if (command === "mpv_spawn") return spawn.promise;
      return Promise.resolve(undefined);
    });
    return { shutdown, spawn };
  }

  it("(F8-1) a switch during the restart's shutdown await is never clobbered by the stale reload", async () => {
    await ctrl.playTrack(trackA); // wedge: no file-loaded ever arrives
    tauriMocks.invoke.mockClear();
    const gates = holdSidecarSwap();

    await vi.advanceTimersByTimeAsync(LOADFILE_DEADLINE_MS);
    expect(commandNamesOf()).toEqual(["mpv_shutdown"]); // swap awaiting its reply

    const switched = ctrl.playTrack(trackB); // user clicks B during the swap
    await flushMicrotasks();
    // B must not race a dying sidecar: no loadfile until the swap settles.
    expect(mpvCommandsOf()).toEqual([]);

    gates.shutdown.resolve();
    await flushMicrotasks();
    expect(commandNamesOf().filter((name) => name !== "mpv_command")).toEqual([
      "mpv_shutdown",
      // Slice 2: the replacement sidecar reads `--wid` at ITS spawn too, so
      // the host is re-confirmed between the shutdown and the spawn.
      "video_host_acquire",
      "mpv_spawn",
    ]);
    expect(mpvCommandsOf()).toEqual([]); // still parked — replacement not up

    gates.spawn.resolve();
    await switched;

    // B loads on the replacement sidecar; A's stale reload never happens.
    expect(mpvCommandsOf()).toEqual([
      ["set_property", "volume", "100"],
      ["set_property", "video", "no"],
      ["loadfile", `${PROXY_URL_PREFIX}B`, "replace"],
      ["set_property", "pause", "no"],
    ]);
    expect(errors).toEqual([]);
  });

  it("(F8-1) a switch between shutdown and spawn is not clobbered either", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
    const gates = holdSidecarSwap();

    await vi.advanceTimersByTimeAsync(LOADFILE_DEADLINE_MS);
    gates.shutdown.resolve();
    await flushMicrotasks();
    expect(commandNamesOf().filter((name) => name !== "mpv_command")).toEqual([
      "mpv_shutdown",
      // Slice 2: the replacement sidecar reads `--wid` at ITS spawn too, so
      // the host is re-confirmed between the shutdown and the spawn.
      "video_host_acquire",
      "mpv_spawn",
    ]);

    const switched = ctrl.playTrack(trackB);
    await flushMicrotasks();
    expect(mpvCommandsOf()).toEqual([]); // parked until the new sidecar is up

    gates.spawn.resolve();
    await switched;

    expect(mpvCommandsOf()).toEqual([
      ["set_property", "volume", "100"],
      ["set_property", "video", "no"],
      ["loadfile", `${PROXY_URL_PREFIX}B`, "replace"],
      ["set_property", "pause", "no"],
    ]);
    expect(errors).toEqual([]);
  });

  it("(F3-9) the deadline restart replays the original startTime (resume position)", async () => {
    await ctrl.playTrack(trackA, 42);
    tauriMocks.invoke.mockClear();

    await vi.advanceTimersByTimeAsync(LOADFILE_DEADLINE_MS); // restart + reload

    expect(mpvCommandsOf()).toContainEqual([
      "loadfile",
      `${PROXY_URL_PREFIX}A`,
      "replace",
    ]);
    expect(mpvCommandsOf().some((cmd) => cmd[0] === "seek")).toBe(false);

    fireMpvEvent("file-loaded");

    // The recovery resumes at the position queued before the wedge instead of
    // restarting the track from the top.
    expect(mpvCommandsOf()).toContainEqual(["seek", "42", "absolute"]);
    expect(ctrl.getCurrentTime()).toBe(42);
  });

  it("(F8-1) a same-track re-click during the restart does not cancel the recovery reload", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
    const gates = holdSidecarSwap();

    await vi.advanceTimersByTimeAsync(LOADFILE_DEADLINE_MS);
    const again = ctrl.playTrack(trackA); // impatient re-click of the same track
    gates.shutdown.resolve();
    gates.spawn.resolve();
    await again;
    await flushMicrotasks();

    // The restart's own reload still cures the wedge — the no-op click must
    // not be mistaken for a supersede.
    expect(mpvCommandsOf()).toEqual([
      ["set_property", "volume", "100"],
      ["set_property", "video", "no"],
      ["loadfile", `${PROXY_URL_PREFIX}A`, "replace"],
      ["set_property", "pause", "no"],
    ]);
    expect(errors).toEqual([]);
  });

  it("(regression) release() while the restart is swapping stays silent: no spawn, no reload", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
    const gates = holdSidecarSwap();

    await vi.advanceTimersByTimeAsync(LOADFILE_DEADLINE_MS);
    expect(commandNamesOf()).toEqual(["mpv_shutdown"]);

    ctrl.release();
    gates.shutdown.resolve();
    await flushMicrotasks();

    expect(commandNamesOf()).not.toContain("mpv_spawn");
    expect(mpvCommandsOf()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("(regression) a track switch parked on the swap is not booted after a release during the wait", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
    const gates = holdSidecarSwap();

    await vi.advanceTimersByTimeAsync(LOADFILE_DEADLINE_MS);
    const switched = ctrl.playTrack(trackB); // parked on the sidecar swap
    await flushMicrotasks();
    expect(mpvCommandsOf()).toEqual([]);

    ctrl.release(); // teardown while the switch is still parked
    gates.shutdown.resolve();
    gates.spawn.resolve();
    await switched;

    // The parked request is stale: it must not resurrect a fresh engine or
    // issue any loadfile for the torn-down lifecycle.
    expect(commandNamesOf()).not.toContain("mpv_spawn");
    expect(mpvCommandsOf()).toEqual([]);
    expect(errors).toEqual([]);
  });

  it("(F8-1) a newer track request supersedes a deadline restart's in-flight reload reply (characterization)", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
    let releaseStaleLoad!: () => void;
    let staleLoadHeld = false;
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
          if (
            !staleLoadHeld &&
            cmd[0] === "loadfile" &&
            cmd[1] === `${PROXY_URL_PREFIX}A`
          ) {
            staleLoadHeld = true;
            return new Promise<void>((resolve) => {
              releaseStaleLoad = resolve;
            });
          }
        }
        return Promise.resolve(undefined);
      },
    );

    await vi.advanceTimersByTimeAsync(LOADFILE_DEADLINE_MS);
    await flushMicrotasks();
    expect(staleLoadHeld).toBe(true);
    tauriMocks.invoke.mockClear();

    const switched = ctrl.playTrack(trackB);
    await switched;
    expect(ctrl.getCurrentTrackId()).toBe("B");

    releaseStaleLoad();
    await flushMicrotasks();
    await vi.advanceTimersByTimeAsync(0);

    expect(ctrl.getCurrentTrackId()).toBe("B");
    expect(errors).toEqual([]);
  });
});
