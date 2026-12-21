import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { MpvAudioController } from "./index";
import {
  LOADFILE_DEADLINE_MS,
  LOADFILE_RESTART_TIMEOUT_MS,
} from "../mpvProtocol";
import {
  PROXY_PORT,
  PROXY_URL_PREFIX,
  fireMpvEvent,
  fireProperty,
  tauriListeners,
  trackA,
  trackB,
} from "./index.testUtils";
import {
  attachMocks,
  commandNames,
  mpvCommands,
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

describe("MpvAudioController — load deadline + sidecar restart (H1)", () => {
  let ctrl: MpvAudioController;
  let errors: { message: string; code: string }[];
  let plays: unknown[];

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000); // Date.now() off the 0 sentinel
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    attach();
    ctrl = new MpvAudioController();
    errors = [];
    ctrl.on("error", (payload) => {
      errors.push(payload);
    });
    // R3.2: the store projection moved to the policy adapter — the no-forced-
    // play assertions below lock the missing engine `play` fact instead.
    plays = [];
    ctrl.on("play", (payload) => {
      plays.push(payload);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("(H1) no file-loaded within the deadline restarts the sidecar and reloads the track once", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();

    await vi.advanceTimersByTimeAsync(LOADFILE_DEADLINE_MS);

    expect(commandNamesOf().filter((name) => name !== "mpv_command")).toEqual([
      "mpv_shutdown",
      // Slice 2: the replacement sidecar reads `--wid` at ITS spawn too, so
      // the host is re-confirmed between the shutdown and the spawn.
      "video_host_acquire",
      "mpv_spawn",
    ]);
    expect(mpvCommandsOf()).toEqual([
      // Fresh mpv starts at volume 100 — the engine re-applies the facade.
      ["set_property", "volume", "100"],
      ["set_property", "video", "no"],
      ["loadfile", `${PROXY_URL_PREFIX}A`, "replace"],
      ["set_property", "pause", "no"],
    ]);
    // The restart is internal: no error may surface while it is being tried.
    expect(errors).toEqual([]);
  });

  it("(H1) the reload missing its own deadline too surfaces a bounded error instead of restarting forever", async () => {
    await ctrl.playTrack(trackA);
    await vi.advanceTimersByTimeAsync(LOADFILE_DEADLINE_MS); // restart #1
    tauriMocks.invoke.mockClear();

    await vi.advanceTimersByTimeAsync(LOADFILE_DEADLINE_MS); // reload never loads either

    expect(commandNamesOf().filter((name) => name !== "mpv_command")).toEqual([]);
    expect(errors).toEqual([
      expect.objectContaining({ code: "network_interrupted" }),
    ]);
  });

  it("(H1) a reload command that itself fails surfaces the bounded error (no unhandled rejection)", async () => {
    await ctrl.playTrack(trackA);
    // The sidecar swap works, the reload's loadfile rejects (mpv already gone).
    tauriMocks.invoke.mockImplementation((command: string) => {
      if (command === "stream_proxy_start")
        return Promise.resolve({
          port: PROXY_PORT,
          capability: "test-capability",
        });
      if (command === "mpv_command")
        return Promise.reject(
          new Error("mpv is not running (call mpv_spawn first)"),
        );
      return Promise.resolve(undefined);
    });

    await vi.advanceTimersByTimeAsync(LOADFILE_DEADLINE_MS);

    expect(errors).toEqual([
      expect.objectContaining({ code: "network_interrupted" }),
    ]);
  });

  it("(H1) a hung restart IPC is bounded: the load ends in the bounded error, not a second silent wedge", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockImplementation((command: string) => {
      if (command === "stream_proxy_start")
        return Promise.resolve({
          port: PROXY_PORT,
          capability: "test-capability",
        });
      if (command === "mpv_shutdown") return new Promise(() => {}); // never settles
      return Promise.resolve(undefined);
    });

    await vi.advanceTimersByTimeAsync(
      LOADFILE_DEADLINE_MS + LOADFILE_RESTART_TIMEOUT_MS,
    );

    expect(errors).toEqual([
      expect.objectContaining({ code: "network_interrupted" }),
    ]);
  });

  it("a healthy load (file-loaded in time) never restarts the sidecar", async () => {
    await ctrl.playTrack(trackA);
    fireMpvEvent("file-loaded"); // the load completed — clears the load deadline
    // R3.2: a loaded track arms the backfill machines engine-side; park it
    // paused so only a (wrongly) surviving deadline could issue IPC here.
    fireProperty("pause", true);
    tauriMocks.invoke.mockClear();

    await vi.advanceTimersByTimeAsync(3 * LOADFILE_DEADLINE_MS);

    expect(tauriMocks.invoke).not.toHaveBeenCalled();
    expect(errors).toEqual([]);
  });

  it("a stale deadline never restarts the sidecar after another track took over", async () => {
    await ctrl.playTrack(trackA);
    await vi.advanceTimersByTimeAsync(LOADFILE_DEADLINE_MS - 1000);
    await ctrl.playTrack(trackB); // supersedes A's deadline with a fresh one
    tauriMocks.invoke.mockClear();

    await vi.advanceTimersByTimeAsync(2000); // A's original deadline passes

    expect(tauriMocks.invoke).not.toHaveBeenCalled();
  });

  it("a terminal end-file before the deadline cancels it", async () => {
    await ctrl.playTrack(trackA);
    fireMpvEvent("end-file", "eof");
    tauriMocks.invoke.mockClear();

    await vi.advanceTimersByTimeAsync(3 * LOADFILE_DEADLINE_MS);

    expect(tauriMocks.invoke).not.toHaveBeenCalled();
  });

  it("release() before the deadline cancels it (no restart of a torn-down engine)", async () => {
    await ctrl.playTrack(trackA);
    ctrl.release();
    tauriMocks.invoke.mockClear();

    await vi.advanceTimersByTimeAsync(3 * LOADFILE_DEADLINE_MS);

    expect(tauriMocks.invoke).not.toHaveBeenCalled();
  });

  it("(F5-6) a pause requested inside the load window pins the loaded track paused; play then resumes it", async () => {
    // Hold the proxy start open so playTrack is still inside the load window
    // when the user pauses: no track exists yet, pause() has nowhere to land.
    let resolveProxy:
      ((info: { port: number; capability: string }) => void) | undefined;
    tauriMocks.invoke.mockImplementation((command: string) => {
      if (command === "stream_proxy_start") {
        return new Promise<{ port: number; capability: string }>((resolve) => {
          resolveProxy = resolve;
        });
      }
      return Promise.resolve(undefined);
    });

    const play = ctrl.playTrack(trackA);
    await vi.advanceTimersByTimeAsync(0); // spawn settles, proxy still pending
    ctrl.pause(); // user pause while currentTrackId is still null
    resolveProxy?.({ port: PROXY_PORT, capability: "test-capability" });
    await play;

    // The load comes up pinned: never pause=no, the pause intent wins.
    expect(mpvCommandsOf()).toEqual([
      ["set_property", "volume", "100"],
      ["set_property", "video", "no"],
      ["loadfile", `${PROXY_URL_PREFIX}A`, "replace"],
      ["set_property", "pause", "yes"],
    ]);
    expect(plays).toEqual([]);

    tauriMocks.invoke.mockClear();
    await ctrl.playTrack(trackA); // explicit play resumes — no reload
    expect(mpvCommandsOf()).toEqual([["set_property", "pause", "no"]]);
  });

  it("(F8-2) a sidecar restart after a user pause reloads the track paused (no forced play)", async () => {
    await ctrl.playTrack(trackA);
    ctrl.pause(); // user pause while the load chain is wedged (no file-loaded)
    tauriMocks.invoke.mockClear();

    await vi.advanceTimersByTimeAsync(LOADFILE_DEADLINE_MS);

    expect(commandNamesOf().filter((name) => name !== "mpv_command")).toEqual([
      "mpv_shutdown",
      // Slice 2: the replacement sidecar reads `--wid` at ITS spawn too, so
      // the host is re-confirmed between the shutdown and the spawn.
      "video_host_acquire",
      "mpv_spawn",
    ]);
    expect(mpvCommandsOf()).toEqual([
      ["set_property", "volume", "100"],
      ["set_property", "video", "no"],
      ["loadfile", `${PROXY_URL_PREFIX}A`, "replace"],
      // The reload honors the pause intent — the old forced pause=no here is
      // what dragged the store back to playing after the restart.
      ["set_property", "pause", "yes"],
    ]);
    // A real mpv answers the pin with pause=true: no play fact may surface.
    fireProperty("pause", true);
    expect(plays).toEqual([]);
  });
});
