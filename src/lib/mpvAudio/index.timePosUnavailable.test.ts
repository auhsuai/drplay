import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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
import {
  PROXY_PORT,
  type TauriHandler,
  tauriListeners,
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

function mpvCommands(): string[][] {
  return (
    tauriMocks.invoke.mock.calls as unknown as Array<
      [string, Record<string, unknown>]
    >
  )
    .filter((call) => call[0] === "mpv_command")
    .map((call) => call[1]["cmd"] as string[]);
}

function nilDropWarnings(): unknown[] {
  return vi
    .mocked(captureError)
    .mock.calls.filter(([entry]) =>
      entry.message.includes("time-pos nil-drop"),
    );
}

describe("MpvAudioController — unavailable time-pos is state, not a warning", () => {
  let ctrl: MpvAudioController;
  let timeupdates: { currentTime: number }[];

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
    timeupdates = [];
    ctrl.on("timeupdate", (payload) => {
      timeupdates.push(payload);
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("initial observed time-pos null at spawn (before any load) logs no warning", async () => {
    tauriMocks.invoke.mockImplementation((command: string) => {
      if (command === "stream_proxy_start") {
        return Promise.resolve({
          port: PROXY_PORT,
          capability: "test-capability",
        });
      }
      if (command === "mpv_spawn") {
        // mpv's initial observe_property notification: property unavailable.
        fireProperty("time-pos", null);
        return Promise.resolve({ conn: 1 });
      }
      return Promise.resolve(undefined);
    });

    await ctrl.playTrack(trackA);

    expect(nilDropWarnings()).toEqual([]);
    expect(ctrl.getCurrentTime()).toBe(0);
    expect(timeupdates).toEqual([]);
  });

  it("null time-pos during load (before playback-restart) logs no warning and fabricates no 0", async () => {
    await ctrl.playTrack(trackA);
    vi.mocked(captureError).mockClear();

    fireProperty("time-pos", null);

    expect(nilDropWarnings()).toEqual([]);
    expect(ctrl.getCurrentTime()).toBe(0);
    expect(timeupdates).toEqual([]);
  });

  it("null after end-file (file already unloaded) logs no warning and keeps the last position", async () => {
    await ctrl.playTrack(trackA);
    fireMpvEvent("playback-restart");
    fireProperty("time-pos", 42);
    vi.mocked(captureError).mockClear();
    timeupdates.length = 0;

    fireMpvEvent("end-file", "eof");
    fireProperty("time-pos", null);

    expect(nilDropWarnings()).toEqual([]);
    expect(ctrl.getCurrentTime()).toBe(42);
    expect(timeupdates).toEqual([]);
  });

  it("null while the next track loads logs no warning and keeps the pending resume seek", async () => {
    await ctrl.playTrack(trackA);
    fireMpvEvent("playback-restart");
    fireProperty("time-pos", 10);
    vi.mocked(captureError).mockClear();

    await ctrl.playTrack(trackB, 120);
    fireProperty("time-pos", null);

    expect(nilDropWarnings()).toEqual([]);
    expect(ctrl.getCurrentTime()).toBe(0);

    tauriMocks.invoke.mockClear();
    fireMpvEvent("file-loaded");
    expect(mpvCommands()).toContainEqual(["seek", "120", "absolute"]);
  });

  it("null time-pos during a loadfile replace (before beginTrack) logs no warning", async () => {
    await ctrl.playTrack(trackA);
    fireMpvEvent("playback-restart");
    fireProperty("time-pos", 10);
    vi.mocked(captureError).mockClear();

    // Hold the loadfile command reply so the old chain is still the controller's
    // active chain while mpv has already unloaded the old file and pushed
    // time-pos unavailable for the replacement.
    let releaseLoadfile: (() => void) | undefined;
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
          if (cmd[0] === "loadfile") {
            return new Promise((resolve) => {
              releaseLoadfile = () => {
                resolve({ data: null, load_epoch: 2 });
              };
            });
          }
        }
        return Promise.resolve(undefined);
      },
    );

    const pending = ctrl.playTrack(trackB, 120);
    for (let i = 0; i < 10 && releaseLoadfile === undefined; i += 1) {
      await Promise.resolve();
    }
    expect(releaseLoadfile).toBeDefined();

    fireProperty("time-pos", null);

    expect(nilDropWarnings()).toEqual([]);
    releaseLoadfile?.();
    await pending;
    expect(ctrl.getCurrentTrackId()).toBe("B");
  });

  it("null on an active chain (after playback-restart, not ended) still warns once per throttle window", async () => {
    await ctrl.playTrack(trackA);
    fireMpvEvent("playback-restart");
    fireProperty("time-pos", 12.5);
    vi.mocked(captureError).mockClear();
    timeupdates.length = 0;

    fireProperty("time-pos", null);

    expect(nilDropWarnings()).toHaveLength(1);
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", source: "mpvProtocol" }),
    );
    expect(ctrl.getCurrentTime()).toBe(12.5);
    expect(timeupdates).toEqual([]);
    expect(mpvCommands().filter((cmd) => cmd[0] === "seek")).toEqual([]);

    fireProperty("time-pos", null);
    expect(nilDropWarnings()).toHaveLength(1);

    vi.advanceTimersByTime(30_001);
    fireProperty("time-pos", null);
    expect(nilDropWarnings()).toHaveLength(2);
  });
});
