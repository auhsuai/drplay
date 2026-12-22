/**
 * Regression (audit item #6): rapid track requests must be governed by the
 * load-request token. A superseded load that resolves or rejects late must do
 * nothing — no command, no beginTrack, no playbackFailure — while the newest
 * request keeps its normal behavior (including surfacing its own failure).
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
import {
  PROXY_PORT,
  PROXY_URL_PREFIX,
  tauriListeners,
  trackA,
  trackB,
} from "./index.testUtils";
import {
  attachMocks,
  flushMicrotasks,
  mpvCommands,
} from "./index.loadDeadline.testUtils";

const trackC: Track = {
  id: "C",
  title: "Track C",
  artist: "Artist",
  streamUrl: "/drive-stream/C",
};

const trackD: Track = {
  id: "D",
  title: "Track D",
  artist: "Artist",
  streamUrl: "/drive-stream/D",
};

interface Deferred {
  promise: Promise<undefined>;
  resolve: () => void;
  reject: (error: unknown) => void;
}

function deferred(): Deferred {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<undefined>((res, rej) => {
    resolve = () => {
      res(undefined);
    };
    reject = rej;
  });
  return { promise, resolve, reject };
}

type InvokeArgs = Record<string, unknown> | undefined;

function cmdOf(args: InvokeArgs): string[] {
  return (args?.["cmd"] as string[] | undefined) ?? [];
}

describe("MpvAudioController — rapid-load request token (audit #6)", () => {
  let ctrl: MpvAudioController;
  let errors: Array<{ message: string; code: string; trackId?: string }>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    attachMocks(tauriMocks);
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

  function loadfiles(): string[][] {
    return mpvCommands(tauriMocks).filter((cmd) => cmd[0] === "loadfile");
  }

  it("holds B's loadfile, loads C, then B's late resolve does nothing", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
    const heldB = deferred();
    tauriMocks.invoke.mockImplementation(
      (command: string, args?: InvokeArgs) => {
        if (command === "stream_proxy_start") {
          return Promise.resolve({
            port: PROXY_PORT,
            capability: "test-capability",
          });
        }
        if (command === "mpv_command") {
          const cmd = cmdOf(args);
          if (cmd[0] === "loadfile" && cmd[1] === `${PROXY_URL_PREFIX}B`) {
            return heldB.promise;
          }
          return Promise.resolve(undefined);
        }
        return Promise.resolve(undefined);
      },
    );

    const playB = ctrl.playTrack(trackB);
    await flushMicrotasks();
    expect(loadfiles()).toEqual([
      ["loadfile", `${PROXY_URL_PREFIX}B`, "replace"],
    ]);

    await ctrl.playTrack(trackC);
    expect(ctrl.getCurrentTrackId()).toBe("C");
    expect(loadfiles()).toContainEqual([
      "loadfile",
      `${PROXY_URL_PREFIX}C`,
      "replace",
    ]);

    heldB.resolve();
    await playB;
    await flushMicrotasks();

    expect(ctrl.getCurrentTrackId()).toBe("C");
    expect(loadfiles()).toEqual([
      ["loadfile", `${PROXY_URL_PREFIX}B`, "replace"],
      ["loadfile", `${PROXY_URL_PREFIX}C`, "replace"],
    ]);
    expect(errors).toEqual([]);
  });

  it("holds B's video command, loads C, then B's late resolve sends no loadfile", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
    const heldVideo = deferred();
    let heldOnce = false;
    tauriMocks.invoke.mockImplementation(
      (command: string, args?: InvokeArgs) => {
        if (command === "stream_proxy_start") {
          return Promise.resolve({
            port: PROXY_PORT,
            capability: "test-capability",
          });
        }
        if (command === "mpv_command") {
          const cmd = cmdOf(args);
          if (!heldOnce && cmd[0] === "set_property" && cmd[1] === "video") {
            heldOnce = true;
            return heldVideo.promise;
          }
          return Promise.resolve(undefined);
        }
        return Promise.resolve(undefined);
      },
    );

    const playB = ctrl.playTrack(trackB);
    await flushMicrotasks();
    expect(loadfiles()).toEqual([]);

    await ctrl.playTrack(trackC);
    expect(ctrl.getCurrentTrackId()).toBe("C");

    heldVideo.resolve();
    await playB;
    await flushMicrotasks();

    expect(ctrl.getCurrentTrackId()).toBe("C");
    expect(loadfiles()).toEqual([
      ["loadfile", `${PROXY_URL_PREFIX}C`, "replace"],
    ]);
    expect(errors).toEqual([]);
  });

  it("holds B's loadfile rejection until C is live, then ignores B's late reject", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
    const heldB = deferred();
    tauriMocks.invoke.mockImplementation(
      (command: string, args?: InvokeArgs) => {
        if (command === "stream_proxy_start") {
          return Promise.resolve({
            port: PROXY_PORT,
            capability: "test-capability",
          });
        }
        if (command === "mpv_command") {
          const cmd = cmdOf(args);
          if (cmd[0] === "loadfile" && cmd[1] === `${PROXY_URL_PREFIX}B`) {
            return heldB.promise;
          }
          return Promise.resolve(undefined);
        }
        return Promise.resolve(undefined);
      },
    );

    const playB = ctrl.playTrack(trackB);
    await flushMicrotasks();
    await ctrl.playTrack(trackC);
    expect(ctrl.getCurrentTrackId()).toBe("C");

    heldB.reject(new Error("late loadfile B failure"));
    await playB;
    await flushMicrotasks();

    expect(errors).toEqual([]);
    expect(ctrl.getCurrentTrackId()).toBe("C");
    tauriMocks.invoke.mockClear();
    ctrl.togglePlay();
    expect(mpvCommands(tauriMocks).some((cmd) => cmd[0] === "loadfile")).toBe(
      false,
    );
  });

  it("holds B's video rejection until C is live, then ignores B's late reject", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
    const heldVideo = deferred();
    let heldOnce = false;
    tauriMocks.invoke.mockImplementation(
      (command: string, args?: InvokeArgs) => {
        if (command === "stream_proxy_start") {
          return Promise.resolve({
            port: PROXY_PORT,
            capability: "test-capability",
          });
        }
        if (command === "mpv_command") {
          const cmd = cmdOf(args);
          if (!heldOnce && cmd[0] === "set_property" && cmd[1] === "video") {
            heldOnce = true;
            return heldVideo.promise;
          }
          return Promise.resolve(undefined);
        }
        return Promise.resolve(undefined);
      },
    );

    const playB = ctrl.playTrack(trackB);
    await flushMicrotasks();
    await ctrl.playTrack(trackC);
    expect(ctrl.getCurrentTrackId()).toBe("C");

    heldVideo.reject(new Error("late video B failure"));
    await playB;
    await flushMicrotasks();

    expect(errors).toEqual([]);
    expect(ctrl.getCurrentTrackId()).toBe("C");
    tauriMocks.invoke.mockClear();
    ctrl.togglePlay();
    expect(mpvCommands(tauriMocks)).toEqual([["set_property", "pause", "yes"]]);
  });

  it("sequential rapid requests: earlier failures are ignored, live failure still surfaces", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
    const heldB = deferred();
    const heldC = deferred();
    const heldD = deferred();
    tauriMocks.invoke.mockImplementation(
      (command: string, args?: InvokeArgs) => {
        if (command === "stream_proxy_start") {
          return Promise.resolve({
            port: PROXY_PORT,
            capability: "test-capability",
          });
        }
        if (command === "mpv_command") {
          const cmd = cmdOf(args);
          if (cmd[0] === "loadfile" && cmd[1] === `${PROXY_URL_PREFIX}B`) {
            return heldB.promise;
          }
          if (cmd[0] === "loadfile" && cmd[1] === `${PROXY_URL_PREFIX}C`) {
            return heldC.promise;
          }
          if (cmd[0] === "loadfile" && cmd[1] === `${PROXY_URL_PREFIX}D`) {
            return heldD.promise;
          }
          return Promise.resolve(undefined);
        }
        return Promise.resolve(undefined);
      },
    );

    const playB = ctrl.playTrack(trackB);
    await flushMicrotasks();
    const playC = ctrl.playTrack(trackC);
    await flushMicrotasks();
    const playD = ctrl.playTrack(trackD); // newest request: live failure
    await flushMicrotasks();

    heldB.reject(new Error("stale B failure"));
    heldC.reject(new Error("stale C failure"));
    await flushMicrotasks();
    heldD.reject(new Error("live D failure"));
    await Promise.all([playB, playC, playD]);
    await flushMicrotasks();

    expect(errors).toEqual([
      expect.objectContaining({
        code: "network_interrupted",
        trackId: "D",
      }),
    ]);
    expect(ctrl.getCurrentTrackId()).not.toBe("B");
    expect(ctrl.getCurrentTrackId()).not.toBe("C");
  });
});
