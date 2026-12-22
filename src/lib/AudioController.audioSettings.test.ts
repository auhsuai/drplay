import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));
const kvStore = vi.hoisted(() => new Map<string, unknown>());
const kvSet = vi.hoisted(() =>
  vi.fn((key: string, value: unknown) => {
    kvStore.set(key, value);
    return Promise.resolve();
  }),
);
const kvGet = vi.hoisted(() =>
  vi.fn((key: string) => Promise.resolve(kvStore.get(key))),
);
const kvDel = vi.hoisted(() =>
  vi.fn((key: string) => {
    kvStore.delete(key);
    return Promise.resolve();
  }),
);

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauriMocks.listen }));
vi.mock("../db/kv", () => ({ get: kvGet, set: kvSet, del: kvDel }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

import { PLAYER_PERSISTENCE_KEYS } from "../utils/playerPersistence";

const AUDIO_KEY = PLAYER_PERSISTENCE_KEYS.audio;

describe("AudioController — audio settings persistence wiring", () => {
  let AudioControllerClass: typeof import("./AudioController").AudioController;
  let captureErrorMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    kvStore.clear();
    kvSet.mockClear();
    kvGet.mockClear();
    kvDel.mockClear();
    kvSet.mockImplementation((key: string, value: unknown) => {
      kvStore.set(key, value);
      return Promise.resolve();
    });
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    tauriMocks.invoke.mockImplementation((command: string) =>
      command === "stream_proxy_start"
        ? Promise.resolve({ port: 51234, capability: "test-capability" })
        : Promise.resolve(undefined),
    );
    tauriMocks.listen.mockResolvedValue(() => undefined);
    vi.resetModules();
    const mod = await import("./AudioController");
    AudioControllerClass = mod.AudioController;
    const errorMod = await import("../utils/errorLog");
    captureErrorMock = vi.mocked(errorMod.captureError);
    captureErrorMock.mockClear();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("persists volume, mute and audio device on user changes, debounced into one write", async () => {
    const ctrl = AudioControllerClass.getInstance();

    ctrl.setVolume(0.2);
    ctrl.setVolume(0.4);
    ctrl.toggleMute();
    await ctrl.setAudioDevice("wasapi/{dev}");
    expect(kvSet).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(249);
    expect(kvSet).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);

    expect(kvSet).toHaveBeenCalledTimes(1);
    expect(kvSet).toHaveBeenCalledWith(AUDIO_KEY, {
      v: 2,
      volume: 0.4,
      muted: true,
      audioDevice: "wasapi/{dev}",
    });
    expect(kvStore.get(AUDIO_KEY)).toEqual({
      v: 2,
      volume: 0.4,
      muted: true,
      audioDevice: "wasapi/{dev}",
    });
  });

  it("a drag-like burst of changes writes once (no write storm)", async () => {
    const ctrl = AudioControllerClass.getInstance();
    for (let i = 0; i <= 20; i += 1) {
      ctrl.setVolume(i / 20);
      await vi.advanceTimersByTimeAsync(20);
    }
    expect(kvSet).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    expect(kvSet).toHaveBeenCalledTimes(1);
    expect(kvSet.mock.calls[0]?.[1]).toMatchObject({ volume: 1 });
  });

  it("hydrating persisted settings does not schedule a write", async () => {
    const ctrl = AudioControllerClass.getInstance();
    ctrl.hydrateAudioSettings(
      { volume: 0.3, muted: true, audioDevice: "wasapi/{dev}" },
      false,
    );
    await vi.advanceTimersByTimeAsync(500);
    expect(kvSet).not.toHaveBeenCalled();
    expect(ctrl.getVolume()).toBe(0.3);
    expect(ctrl.isMuted()).toBe(true);
    expect(ctrl.getAudioDevice()).toBe("wasapi/{dev}");
  });

  it("logs a storage write failure with context and does not throw", async () => {
    kvSet.mockRejectedValueOnce(new Error("quota exceeded"));
    const ctrl = AudioControllerClass.getInstance();
    ctrl.setVolume(0.5);
    await vi.advanceTimersByTimeAsync(250);
    await Promise.resolve();

    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "AudioController",
        message: expect.stringContaining(
          "audio-settings-save-fail: quota exceeded",
        ) as unknown as string,
      }),
    );
  });
});
