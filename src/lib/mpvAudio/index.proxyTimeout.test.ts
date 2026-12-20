/**
 * Regression (audit D8): ensureProxyPort's stream_proxy_start invoke had no
 * timeout — a hung reply kept the playback attempt pending forever (no
 * loadfile, no error, no supersede). The invoke is bounded by
 * PROXY_START_TIMEOUT_MS now: the attempt fails like any other engine error,
 * the next attempt re-invokes (Rust side binds localhost + is idempotent),
 * and a late reply can never write a stale cached port.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauriMocks.listen }));

vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));

import { MpvAudioController } from "./index";
import { PROXY_START_TIMEOUT_MS } from "../mpvProtocol";

const PROXY_PORT = 51234;
const PROXY_URL_PREFIX = "http://127.0.0.1:51234/stream/test-capability/";

type TauriHandler = (event: { payload: unknown }) => void;

const tauriListeners = new Map<string, TauriHandler[]>();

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

async function flushMicrotasks(times = 20): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

const trackA: Track = {
  id: "A",
  title: "Track A",
  artist: "Artist",
  streamUrl: "/drive-stream/A",
};

describe("MpvAudioController — stream_proxy_start timeout (D8)", () => {
  let ctrl: MpvAudioController;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000); // move Date.now() off 0 for throttle clocks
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

  it("hung stream_proxy_start: bounded network_interrupted failure, then a retry re-invokes and loads", async () => {
    const errors: Array<{ message: string; code: string }> = [];
    ctrl.on("error", (payload) => {
      errors.push(payload);
    });
    let proxyCalls = 0;
    tauriMocks.invoke.mockImplementation((command: string) => {
      if (command === "stream_proxy_start") {
        proxyCalls += 1;
        return proxyCalls === 1
          ? new Promise<{ port: number; capability: string }>(() => undefined)
          : Promise.resolve({
              port: PROXY_PORT,
              capability: "test-capability",
            });
      }
      return Promise.resolve(undefined);
    });

    const play = ctrl.playTrack(trackA);
    await vi.advanceTimersByTimeAsync(PROXY_START_TIMEOUT_MS + 100);
    await flushMicrotasks();

    // Bounded failure: the attempt settled on its own instead of hanging.
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe("network_interrupted");
    expect(mpvCommands().some((cmd) => cmd[0] === "loadfile")).toBe(false);
    await expect(play).resolves.toBeUndefined();

    // Clean retry state: the next attempt re-invokes and loads normally.
    await ctrl.playTrack(trackA);
    expect(proxyCalls).toBe(2);
    expect(mpvCommands()).toContainEqual([
      "loadfile",
      `${PROXY_URL_PREFIX}A`,
      "replace",
    ]);
  });

  it("late stream_proxy_start reply after the timeout never caches the stale port", async () => {
    let lateResolve!: (info: { port: number; capability: string }) => void;
    tauriMocks.invoke.mockImplementation((command: string) => {
      if (command === "stream_proxy_start") {
        return new Promise<{ port: number; capability: string }>((resolve) => {
          lateResolve = resolve;
        });
      }
      return Promise.resolve(undefined);
    });

    const play = ctrl.playTrack(trackA);
    await vi.advanceTimersByTimeAsync(PROXY_START_TIMEOUT_MS + 100);
    await flushMicrotasks();
    await expect(play).resolves.toBeUndefined();

    lateResolve({ port: 9999, capability: "late-capability" }); // the sidecar's reply arrives after the attempt failed
    await flushMicrotasks();

    tauriMocks.invoke.mockImplementation((command: string) =>
      command === "stream_proxy_start"
        ? Promise.resolve({ port: PROXY_PORT, capability: "test-capability" })
        : Promise.resolve(undefined),
    );
    tauriMocks.invoke.mockClear();
    await ctrl.playTrack(trackA);

    // The retry invoked the proxy again and loaded with the fresh port — the
    // late 9999 reply was dropped, not cached.
    const loads = mpvCommands().filter((cmd) => cmd[0] === "loadfile");
    expect(loads).toEqual([["loadfile", `${PROXY_URL_PREFIX}A`, "replace"]]);
  });

  /**
   * The chapter reader starts at LOAD time now, so it calls `getProxyPort()`
   * while `loadTrack` is calling it too. `proxyPort` is written only AFTER the
   * invoke resolves, so without a shared in-flight promise both callers would
   * issue their own `stream_proxy_start` on every first play.
   *
   * The Rust command is idempotent, so this was never a correctness bug — it was
   * a wasted IPC round trip and a second lock contention against the startup the
   * reader was trying to join. This test is the guard against that returning.
   */
  it("getProxyCapability returns the capability of the same memoized proxy start (characterization)", async () => {
    await expect(ctrl.getProxyCapability()).resolves.toBe("test-capability");
    await expect(ctrl.getProxyPort()).resolves.toBe(PROXY_PORT);

    const starts = tauriMocks.invoke.mock.calls.filter(
      (call) => (call as unknown as [string])[0] === "stream_proxy_start",
    );
    expect(starts).toHaveLength(1);
  });

  it("concurrent port requests share ONE stream_proxy_start (the chapter read joins the player)", async () => {
    let resolveStart!: (info: { port: number; capability: string }) => void;
    tauriMocks.invoke.mockImplementation((command: string) => {
      if (command === "stream_proxy_start") {
        return new Promise<{ port: number; capability: string }>((resolve) => {
          resolveStart = resolve;
        });
      }
      return Promise.resolve(undefined);
    });

    // The player's own load begins (it awaits the port before its loadfile)...
    const play = ctrl.playTrack(trackA);
    await flushMicrotasks();
    // ...and the chapter reader asks for the SAME port while that start is still
    // in flight, exactly as `usePlayerSkipSegments` does on a track load.
    const readerPort = ctrl.getProxyPort();
    await flushMicrotasks();

    const starts = tauriMocks.invoke.mock.calls.filter(
      (call) => (call as unknown as [string])[0] === "stream_proxy_start",
    );
    expect(starts).toHaveLength(1);

    resolveStart({ port: PROXY_PORT, capability: "test-capability" });
    await expect(readerPort).resolves.toBe(PROXY_PORT);
    await play;

    // And the resolved port is memoized: a third ask costs nothing at all.
    await expect(ctrl.getProxyPort()).resolves.toBe(PROXY_PORT);
    expect(
      tauriMocks.invoke.mock.calls.filter(
        (call) => (call as unknown as [string])[0] === "stream_proxy_start",
      ),
    ).toHaveLength(1);
  });
});
