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
import { SEEK_ACK_TIMEOUT_MS } from "../mpvProtocol";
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

function rejectSeekCalls(): () => (error: Error) => void {
  let rejectSeek: ((error: Error) => void) | null = null;
  tauriMocks.invoke.mockImplementation(
    (command: string, payload?: Record<string, unknown>) => {
      const cmd = (payload?.["cmd"] as string[] | undefined) ?? [];
      if (command === "mpv_command" && cmd[0] === "seek") {
        return new Promise<void>((_, reject) => {
          rejectSeek = reject;
        });
      }
      return Promise.resolve(undefined);
    },
  );
  return () => {
    if (rejectSeek === null) throw new Error("seek was never issued");
    return rejectSeek;
  };
}

async function flushMicrotasks(times = 30): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

describe("MpvAudioController — seek correctness", () => {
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

  it("clamps a seek to 0.5s before EOF when the duration is known", async () => {
    await ctrl.playTrack(trackA);
    fireProperty("duration", 100);
    tauriMocks.invoke.mockClear();

    ctrl.seek(100);
    expect(mpvCommands()).toEqual([["seek", "99.5", "absolute"]]);

    tauriMocks.invoke.mockClear();
    ctrl.seek(250);
    expect(mpvCommands()).toEqual([["seek", "99.5", "absolute"]]);

    tauriMocks.invoke.mockClear();
    ctrl.seek(99.5);
    expect(mpvCommands()).toEqual([["seek", "99.5", "absolute"]]);

    tauriMocks.invoke.mockClear();
    ctrl.seek(42);
    expect(mpvCommands()).toEqual([["seek", "42", "absolute"]]);
  });

  it("clamps using the raw latest engine duration even when a small estimate update arrives", async () => {
    await ctrl.playTrack(trackA);
    fireProperty("duration", 100);
    // Display smoothing is a UI-layer concern; the engine keeps the latest raw
    // reading and the seek clamp must use it immediately.
    fireProperty("duration", 98.5);
    tauriMocks.invoke.mockClear();

    ctrl.seek(100);
    expect(mpvCommands()).toEqual([["seek", "98", "absolute"]]);
  });

  it("leaves the target untouched while the duration is still unknown", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();

    ctrl.seek(120);
    expect(mpvCommands()).toEqual([["seek", "120", "absolute"]]);
  });

  it("natural EOF still emits ended", async () => {
    const ended = vi.fn();
    ctrl.on("ended", ended);
    await ctrl.playTrack(trackA);
    fireProperty("duration", 100);
    fireProperty("time-pos", 50);

    fireMpvEvent("end-file", "eof");

    expect(ended).toHaveBeenCalledTimes(1);
  });

  it("a user seek cancels the pending resume so file-loaded does not seek back", async () => {
    await ctrl.playTrack(trackB, 120);
    tauriMocks.invoke.mockClear();

    ctrl.seek(30);
    expect(mpvCommands()).toEqual([["seek", "30", "absolute"]]);

    fireMpvEvent("file-loaded");
    expect(mpvCommands()).toEqual([["seek", "30", "absolute"]]);
  });

  it("seek(0) also cancels the pending resume", async () => {
    await ctrl.playTrack(trackB, 120);
    tauriMocks.invoke.mockClear();

    ctrl.seek(0);
    fireMpvEvent("file-loaded");

    expect(mpvCommands()).toEqual([["seek", "0", "absolute"]]);
  });

  it("keeps applying the pending resume when the user did not seek", async () => {
    await ctrl.playTrack(trackB, 120);
    tauriMocks.invoke.mockClear();

    fireMpvEvent("file-loaded");
    expect(mpvCommands()).toEqual([["seek", "120", "absolute"]]);
  });

  it("a rejected seek rolls the clock back to the last real position and emits it", async () => {
    await ctrl.playTrack(trackA);
    const timeupdate = vi.fn();
    ctrl.on("timeupdate", timeupdate);
    fireProperty("duration", 200);
    fireProperty("time-pos", 42);
    timeupdate.mockClear();

    tauriMocks.invoke.mockImplementation(
      (command: string, payload?: Record<string, unknown>) => {
        const cmd = (payload?.["cmd"] as string[] | undefined) ?? [];
        if (command === "mpv_command" && cmd[0] === "seek") {
          return Promise.reject(new Error("seek denied"));
        }
        return Promise.resolve(undefined);
      },
    );
    ctrl.seek(100);
    expect(ctrl.getCurrentTime()).toBe(100);
    await flushMicrotasks();

    expect(ctrl.getCurrentTime()).toBe(42);
    expect(timeupdate).toHaveBeenLastCalledWith(
      expect.objectContaining({ currentTime: 42, duration: 200 }),
    );
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "MpvAudioController",
        message: expect.stringContaining(
          "seek-failed: seek denied",
        ) as unknown as string,
      }),
    );
  });

  it("settles the seek spinner when a user seek rejects", async () => {
    await ctrl.playTrack(trackA);
    fireMpvEvent("playback-restart");
    const buffering: boolean[] = [];
    ctrl.on("buffering", ({ isBuffering }) => buffering.push(isBuffering));

    const getReject = rejectSeekCalls();
    ctrl.seek(100);
    vi.advanceTimersByTime(250);
    expect(buffering).toEqual([true]);

    getReject()(new Error("seek denied"));
    await flushMicrotasks();

    expect(buffering).toEqual([true, false]);
  });

  it("does not dismiss a startup loader when its deferred resume seek rejects", async () => {
    const buffering: boolean[] = [];
    ctrl.on("buffering", ({ isBuffering }) => buffering.push(isBuffering));
    await ctrl.playTrack(trackB, 120);
    expect(buffering).toEqual([true]);

    const getReject = rejectSeekCalls();
    fireMpvEvent("file-loaded");
    await flushMicrotasks();

    getReject()(new Error("seek denied"));
    await flushMicrotasks();

    expect(buffering).toEqual([true]);
  });

  it("acks a keyframe seek landing outside ±1s once mpv's seeking goes true -> false", async () => {
    await ctrl.playTrack(trackA);
    fireProperty("duration", 200);
    fireProperty("time-pos", 42);
    ctrl.seek(100);
    expect(ctrl.getCurrentTime()).toBe(100);

    fireProperty("seeking", true);
    fireProperty("time-pos", 97); // still seeking: keyframe report is filtered
    expect(ctrl.getCurrentTime()).toBe(100);

    fireProperty("seeking", false);
    fireProperty("time-pos", 97); // first report after seeking=false IS the ack
    expect(ctrl.getCurrentTime()).toBe(97);
  });

  it("rapid seek: stale reports from the superseded seek cannot ack the new target", async () => {
    await ctrl.playTrack(trackA);
    fireProperty("duration", 200);
    fireProperty("time-pos", 42);
    ctrl.seek(100);
    fireProperty("seeking", true);

    ctrl.seek(30);
    expect(ctrl.getCurrentTime()).toBe(30);

    // The superseded seek's completion and report land after seek(30) was armed.
    fireProperty("seeking", false);
    fireProperty("time-pos", 100);
    expect(ctrl.getCurrentTime()).toBe(30);

    // Only seek(30)'s own seeking cycle can ack its out-of-tolerance landing.
    fireProperty("seeking", true);
    fireProperty("time-pos", 100);
    expect(ctrl.getCurrentTime()).toBe(30);
    fireProperty("seeking", false);
    fireProperty("time-pos", 27);
    expect(ctrl.getCurrentTime()).toBe(27);
  });

  it("a stale seeking=false before seeking=true never unlocks an out-of-tolerance ack", async () => {
    await ctrl.playTrack(trackA);
    fireProperty("duration", 200);
    fireProperty("time-pos", 42);
    fireProperty("seeking", false); // initial observed property notification
    ctrl.seek(100);

    fireProperty("seeking", false);
    fireProperty("time-pos", 97);
    expect(ctrl.getCurrentTime()).toBe(100);

    fireProperty("seeking", true);
    fireProperty("seeking", false);
    fireProperty("time-pos", 97);
    expect(ctrl.getCurrentTime()).toBe(97);
  });

  it("a report within ±1s without any seeking event still acks as before", async () => {
    await ctrl.playTrack(trackA);
    fireProperty("duration", 200);
    fireProperty("time-pos", 42);
    ctrl.seek(100);
    fireProperty("time-pos", 100.5);
    expect(ctrl.getCurrentTime()).toBe(100.5);
  });

  it("the 4s failsafe still releases the filter even if seeking stayed true", async () => {
    await ctrl.playTrack(trackA);
    fireProperty("duration", 200);
    fireProperty("time-pos", 42);
    ctrl.seek(100);
    fireProperty("seeking", true);
    fireProperty("time-pos", 97);
    expect(ctrl.getCurrentTime()).toBe(100);

    await vi.advanceTimersByTimeAsync(SEEK_ACK_TIMEOUT_MS);
    fireProperty("time-pos", 97);
    expect(ctrl.getCurrentTime()).toBe(97);
  });
});
