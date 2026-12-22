import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauriMocks.listen }));
vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));

import { MpvAudioController } from "./index";
import { LOADFILE_DEADLINE_MS } from "../mpvProtocol";
import {
  PROXY_PORT,
  PROXY_URL_PREFIX,
  tauriListeners,
  trackA,
  type TauriHandler,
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

function commandIndex(cmd: string[]): number {
  return mpvCommands().findIndex(
    (candidate) => JSON.stringify(candidate) === JSON.stringify(cmd),
  );
}

describe("MpvAudioController — persisted audio settings (volume/mute/audio device)", () => {
  let ctrl: MpvAudioController;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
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

  it("cold start: hydrated persisted volume/muted/device are sent after spawn, before loadfile", async () => {
    const persisted = vi.fn();
    ctrl = new MpvAudioController({ onAudioSettingsChanged: persisted });
    ctrl.hydrateAudioSettings(
      { volume: 0.35, muted: false, audioDevice: "wasapi/{dev}" },
      false,
    );
    expect(ctrl.getVolume()).toBe(0.35);
    expect(ctrl.isMuted()).toBe(false);
    expect(ctrl.getAudioDevice()).toBe("wasapi/{dev}");
    expect(tauriMocks.invoke).not.toHaveBeenCalled();

    await ctrl.playTrack(trackA);

    const volumeIdx = commandIndex(["set_property", "volume", "35"]);
    const deviceIdx = commandIndex([
      "set_property",
      "audio-device",
      "wasapi/{dev}",
    ]);
    const loadIdx = mpvCommands().findIndex((cmd) => cmd[0] === "loadfile");
    expect(volumeIdx).toBeGreaterThanOrEqual(0);
    expect(deviceIdx).toBeGreaterThanOrEqual(0);
    expect(loadIdx).toBeGreaterThanOrEqual(0);
    expect(volumeIdx).toBeLessThan(loadIdx);
    expect(deviceIdx).toBeLessThan(loadIdx);
    // Hydration is a seed, not a user change.
    expect(persisted).not.toHaveBeenCalled();
  });

  it("cold start with persisted mute sends volume 0 and still applies the explicit device", async () => {
    ctrl.hydrateAudioSettings(
      { volume: 0.5, muted: true, audioDevice: "wasapi/{dev}" },
      false,
    );
    await ctrl.playTrack(trackA);
    expect(mpvCommands()).toContainEqual(["set_property", "volume", "0"]);
    expect(mpvCommands()).toContainEqual([
      "set_property",
      "audio-device",
      "wasapi/{dev}",
    ]);
  });

  it("live engine snapshot truth wins for volume/mute; hydrated device is still stored", () => {
    ctrl.hydrateAudioSettings(
      {
        volume: 0.2,
        muted: true,
        audioDevice: "wasapi/{persisted}",
      },
      true,
    );
    expect(ctrl.getVolume()).toBe(1);
    expect(ctrl.isMuted()).toBe(false);
    expect(ctrl.getAudioDevice()).toBe("wasapi/{persisted}");
  });

  it("boot snapshot seeds volume/mute from the running engine and keeps engine truth", async () => {
    tauriMocks.invoke.mockImplementation(
      (command: string, payload?: Record<string, unknown>) => {
        if (command === "mpv_engine_status") {
          return Promise.resolve({ running: true, conn: 7 });
        }
        if (command === "mpv_get_property") {
          const prop = payload?.["prop"];
          if (prop === "volume") return Promise.resolve(40);
          if (prop === "mute") return Promise.resolve(false);
          if (prop === "audio-device") return Promise.resolve("wasapi/{live}");
          if (prop === "path") {
            return Promise.resolve(
              `http://127.0.0.1:${String(PROXY_PORT)}/stream/test-capability/A`,
            );
          }
          if (prop === "idle-active") return Promise.resolve(false);
          return Promise.resolve(null);
        }
        if (command === "stream_proxy_start") {
          return Promise.resolve({
            port: PROXY_PORT,
            capability: "test-capability",
          });
        }
        return Promise.resolve(undefined);
      },
    );
    const snapshot = await ctrl.probeAndSuspendEngineForBoot();
    expect(snapshot?.volume).toBe(40);
    expect(snapshot?.audioDevice).toBe("wasapi/{live}");
    ctrl.hydrateAudioSettings(
      { volume: 0.2, muted: true, audioDevice: "wasapi/{live}" },
      true,
    );
    expect(ctrl.getVolume()).toBe(0.4);
    expect(ctrl.isMuted()).toBe(false);
    expect(ctrl.getAudioDevice()).toBe("wasapi/{live}");
  });

  it("setAudioDevice before playback stores and persists, then applies on spawn", async () => {
    const persisted = vi.fn();
    ctrl = new MpvAudioController({ onAudioSettingsChanged: persisted });
    await ctrl.setAudioDevice("wasapi/{next}");
    expect(ctrl.getAudioDevice()).toBe("wasapi/{next}");
    expect(persisted).toHaveBeenLastCalledWith(
      expect.objectContaining({ audioDevice: "wasapi/{next}" }),
    );
    expect(mpvCommands()).toEqual([]);

    await ctrl.playTrack(trackA);
    expect(mpvCommands()).toContainEqual([
      "set_property",
      "audio-device",
      "wasapi/{next}",
    ]);
  });

  it("setAudioDevice while running sends the property immediately and notifies persistence", async () => {
    const persisted = vi.fn();
    ctrl = new MpvAudioController({ onAudioSettingsChanged: persisted });
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();

    await ctrl.setAudioDevice("wasapi/{live}");
    expect(mpvCommands()).toEqual([
      ["set_property", "audio-device", "wasapi/{live}"],
    ]);
    expect(persisted).toHaveBeenLastCalledWith(
      expect.objectContaining({ audioDevice: "wasapi/{live}" }),
    );
  });

  it("sidecar swap re-applies the stored volume and explicit audio device", async () => {
    ctrl.hydrateAudioSettings(
      { volume: 0.4, muted: false, audioDevice: "wasapi/{dev}" },
      false,
    );
    await ctrl.playTrack(trackA);
    tauriMocks.invoke.mockClear();

    await vi.advanceTimersByTimeAsync(LOADFILE_DEADLINE_MS);

    const commands = mpvCommands();
    expect(commands).toContainEqual(["set_property", "volume", "40"]);
    expect(commands).toContainEqual([
      "set_property",
      "audio-device",
      "wasapi/{dev}",
    ]);
    expect(commands).toContainEqual([
      "loadfile",
      `${PROXY_URL_PREFIX}A`,
      "replace",
    ]);
  });
});
