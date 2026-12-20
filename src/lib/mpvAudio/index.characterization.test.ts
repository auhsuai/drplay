/**
 * Characterization guards for the engine branches a split/extraction is most
 * likely to touch: the event map's pre-track/untagged path, malformed proxy
 * payloads, and the fire-and-forget command failure logs.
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
import { captureError } from "../../utils/errorLog";

const PROXY_PORT = 51234;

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

function fireTauri(name: string, payload: unknown): void {
  for (const handler of tauriListeners.get(name) ?? []) handler({ payload });
}

function fireProperty(name: string, data: unknown): void {
  fireTauri("mpv-property", { name, data });
}

function fireMpvEvent(
  event: string,
  reason: string | null = null,
  error: string | null = null,
): void {
  fireTauri("mpv-event", { event, reason, error });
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

async function flushMicrotasks(times = 30): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

const trackA: Track = {
  id: "A",
  title: "Track A",
  artist: "Artist",
  streamUrl: "/drive-stream/A",
};

const videoTrack: Track = {
  id: "V",
  title: "Movie",
  artist: "",
  streamUrl: "/drive-stream/V",
  originalName: "Movie.mkv",
};

describe("MpvAudioController — characterization: event-map branches", () => {
  let ctrl: MpvAudioController;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000); // Date.now() off the 0 sentinel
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

  it("events arriving before the first loadfile reply emit untagged milestones (no current track yet)", async () => {
    let releaseLoad!: () => void;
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
            return new Promise<void>((resolve) => {
              releaseLoad = resolve;
            });
          }
        }
        return Promise.resolve(undefined);
      },
    );

    const firstAudio = vi.fn();
    ctrl.on("first-audio", firstAudio);
    const play = ctrl.playTrack(videoTrack);
    await flushMicrotasks();
    expect(releaseLoad).toBeDefined();

    // mpv pushes before the loadfile command reply lands: currentTrackId is
    // still null, so the milestone carries no trackId and first-audio is untagged.
    fireProperty("vo-configured", true);
    fireMpvEvent("file-loaded");
    fireProperty("time-pos", 1);

    expect(firstAudio).toHaveBeenCalledWith({});

    releaseLoad();
    await play;
    expect(ctrl.getCurrentTrackId()).toBe("V");
  });

  it("malformed stream-proxy-error payloads are skipped with a warning and never steer classification", async () => {
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();
    vi.mocked(captureError).mockClear();
    const errors: unknown[] = [];
    ctrl.on("error", (payload) => errors.push(payload));

    fireTauri("stream-proxy-error", { fileId: 1, status: "503" });

    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "MpvAudioController",
        message: expect.stringContaining(
          "stream-proxy-error payload malformed",
        ) as unknown as string,
      }),
    );
    expect(errors).toEqual([]);

    fireMpvEvent("end-file", "error", "loading failed");

    expect(errors).toEqual([expect.objectContaining({ code: "format_error" })]);
  });
});

describe("MpvAudioController — characterization: fire-and-forget command failures", () => {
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

  it("a rejected seek logs seek-failed and unfilters the next time-pos report", async () => {
    await ctrl.playTrack(trackA);
    vi.mocked(captureError).mockClear();
    tauriMocks.invoke.mockImplementation((command: string) =>
      command === "mpv_command"
        ? Promise.reject(new Error("seek denied"))
        : Promise.resolve(undefined),
    );

    ctrl.seek(10);
    await flushMicrotasks();

    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "MpvAudioController",
        message: expect.stringContaining(
          "seek-failed: seek denied",
        ) as unknown as string,
      }),
    );
    fireProperty("time-pos", 4);
    expect(ctrl.getCurrentTime()).toBe(4);
  });

  it("a rejected togglePlay logs toggle-play-failed without throwing", async () => {
    await ctrl.playTrack(trackA);
    vi.mocked(captureError).mockClear();
    tauriMocks.invoke.mockImplementation((command: string) =>
      command === "mpv_command"
        ? Promise.reject(new Error("toggle denied"))
        : Promise.resolve(undefined),
    );

    expect(() => {
      ctrl.togglePlay();
    }).not.toThrow();
    await flushMicrotasks();

    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "MpvAudioController",
        message: expect.stringContaining(
          "toggle-play-failed: toggle denied",
        ) as unknown as string,
      }),
    );
  });

  it("a rejected pause command logs pause-failed without throwing", async () => {
    await ctrl.playTrack(trackA);
    vi.mocked(captureError).mockClear();
    tauriMocks.invoke.mockImplementation((command: string) =>
      command === "mpv_command"
        ? Promise.reject(new Error("pause denied"))
        : Promise.resolve(undefined),
    );

    expect(() => {
      ctrl.pause();
    }).not.toThrow();
    await flushMicrotasks();

    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "MpvAudioController",
        message: expect.stringContaining(
          "pause-failed: pause denied",
        ) as unknown as string,
      }),
    );
  });

  it("a rejected initial pause apply logs initial-pause-apply-failed and the load still finishes", async () => {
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
          if (cmd[0] === "set_property" && cmd[1] === "pause") {
            return Promise.reject(new Error("pause apply denied"));
          }
        }
        return Promise.resolve(undefined);
      },
    );
    vi.mocked(captureError).mockClear();

    await ctrl.playTrack(trackA);
    await flushMicrotasks();

    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "MpvAudioController",
        message: expect.stringContaining(
          "initial-pause-apply-failed: pause apply denied",
        ) as unknown as string,
      }),
    );
    expect(mpvCommands().some((cmd) => cmd[0] === "loadfile")).toBe(true);
  });

  it("a rejected release shutdown logs mpv-shutdown-failed without throwing", async () => {
    await ctrl.playTrack(trackA);
    vi.mocked(captureError).mockClear();
    tauriMocks.invoke.mockImplementation((command: string) =>
      command === "mpv_shutdown"
        ? Promise.reject(new Error("shutdown denied"))
        : Promise.resolve(undefined),
    );

    expect(() => {
      ctrl.release();
    }).not.toThrow();
    await flushMicrotasks();

    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "MpvAudioController",
        message: expect.stringContaining(
          "mpv-shutdown-failed: shutdown denied",
        ) as unknown as string,
      }),
    );
  });
});
