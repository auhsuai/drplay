import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));
const toastMock = vi.hoisted(() => ({ showErrorToast: vi.fn() }));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauriMocks.listen }));
vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("../../utils/simpleToast", () => toastMock);
vi.mock("i18next", () => ({ default: { t: (key: string) => key } }));

import { MpvAudioController } from "./index";
import {
  PROXY_PORT,
  fireMpvEvent,
  fireProperty,
  tauriListeners,
  trackA,
  type TauriHandler,
} from "./index.testUtils";

const EXPLICIT_DEVICE = "wasapi/{explicit}";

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

function autoResets(): string[][] {
  return mpvCommands().filter(
    (cmd) =>
      cmd[0] === "set_property" &&
      cmd[1] === "audio-device" &&
      cmd[2] === "auto",
  );
}

async function startActivePlayback(
  ctrl: MpvAudioController,
  explicitDevice = true,
): Promise<void> {
  if (explicitDevice) {
    ctrl.hydrateAudioSettings(
      { volume: 1, muted: false, audioDevice: EXPLICIT_DEVICE },
      false,
    );
  }
  await ctrl.playTrack(trackA);
  fireMpvEvent("file-loaded");
  fireMpvEvent("playback-restart");
  fireProperty("current-ao", "wasapi");
}

describe("MpvAudioController — explicit audio device loss fallback", () => {
  let ctrl: MpvAudioController;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    toastMock.showErrorToast.mockReset();
    attachMocks();
    ctrl = new MpvAudioController();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("explicit device loss (current-ao -> null while active) toasts once and resets audio-device to auto", async () => {
    const persisted = vi.fn();
    ctrl = new MpvAudioController({ onAudioSettingsChanged: persisted });
    const errors: unknown[] = [];
    const ended: unknown[] = [];
    ctrl.on("error", (payload) => errors.push(payload));
    ctrl.on("ended", (payload) => ended.push(payload));
    await startActivePlayback(ctrl);
    tauriMocks.invoke.mockClear();
    persisted.mockClear();

    fireProperty("current-ao", null);

    expect(toastMock.showErrorToast).toHaveBeenCalledTimes(1);
    expect(ctrl.getAudioDevice()).toBe("auto");
    expect(autoResets()).toEqual([["set_property", "audio-device", "auto"]]);
    expect(persisted).toHaveBeenLastCalledWith(
      expect.objectContaining({
        volume: 1,
        muted: false,
        audioDevice: "auto",
      }),
    );
    expect(errors).toEqual([]);
    expect(ended).toEqual([]);
  });

  it("repeated null/device-list events after fallback do not loop or toast again", async () => {
    await startActivePlayback(ctrl);
    tauriMocks.invoke.mockClear();

    fireProperty("current-ao", null);
    expect(toastMock.showErrorToast).toHaveBeenCalledTimes(1);
    expect(autoResets()).toHaveLength(1);

    fireProperty("current-ao", null);
    fireProperty("current-ao", "wasapi");
    fireProperty("current-ao", null);
    fireProperty("audio-device-list", [{ name: "auto", description: "Auto" }]);
    expect(toastMock.showErrorToast).toHaveBeenCalledTimes(1);
    expect(autoResets()).toHaveLength(1);
  });

  it("explicit device missing from audio-device-list triggers fallback once and resets to auto", async () => {
    await startActivePlayback(ctrl);
    tauriMocks.invoke.mockClear();

    fireProperty("audio-device-list", [
      { name: "auto", description: "Auto" },
      { name: "wasapi/{other}", description: "Other" },
    ]);

    expect(toastMock.showErrorToast).toHaveBeenCalledTimes(1);
    expect(ctrl.getAudioDevice()).toBe("auto");
    expect(autoResets()).toHaveLength(1);

    fireProperty("audio-device-list", [{ name: "auto", description: "Auto" }]);
    expect(toastMock.showErrorToast).toHaveBeenCalledTimes(1);
    expect(autoResets()).toHaveLength(1);
  });

  it("a list that still contains the selected device does not trigger", async () => {
    await startActivePlayback(ctrl);
    tauriMocks.invoke.mockClear();

    fireProperty("audio-device-list", [
      { name: "auto", description: "Auto" },
      { name: EXPLICIT_DEVICE, description: "Speakers" },
    ]);

    expect(toastMock.showErrorToast).not.toHaveBeenCalled();
    expect(autoResets()).toEqual([]);
    expect(ctrl.getAudioDevice()).toBe(EXPLICIT_DEVICE);
  });

  it("paused/idle/null at startup does not trigger", async () => {
    ctrl.hydrateAudioSettings(
      { volume: 1, muted: false, audioDevice: EXPLICIT_DEVICE },
      false,
    );
    // Idle engine: null current-ao and list missing the device are normal.
    fireProperty("current-ao", null);
    fireProperty("audio-device-list", [{ name: "auto", description: "Auto" }]);
    expect(toastMock.showErrorToast).not.toHaveBeenCalled();

    await ctrl.playTrack(trackA);
    // Not yet chain-ready: transient null during startup is not device loss.
    fireProperty("current-ao", "wasapi");
    fireProperty("current-ao", null);
    expect(toastMock.showErrorToast).not.toHaveBeenCalled();

    fireMpvEvent("file-loaded");
    fireMpvEvent("playback-restart");
    fireProperty("pause", true);
    fireProperty("current-ao", "wasapi");
    fireProperty("current-ao", null);
    fireProperty("audio-device-list", [{ name: "auto", description: "Auto" }]);
    expect(toastMock.showErrorToast).not.toHaveBeenCalled();
    expect(autoResets()).toEqual([]);
    expect(ctrl.getAudioDevice()).toBe(EXPLICIT_DEVICE);
  });

  it("auto device is unaffected by current-ao null or device-list changes", async () => {
    await startActivePlayback(ctrl, false);
    tauriMocks.invoke.mockClear();

    fireProperty("current-ao", null);
    fireProperty("audio-device-list", [
      { name: "wasapi/{other}", description: "Other" },
    ]);

    expect(toastMock.showErrorToast).not.toHaveBeenCalled();
    expect(autoResets()).toEqual([]);
    expect(ctrl.getAudioDevice()).toBe("auto");
  });

  it("explicitly selecting a device again re-arms the one-shot fallback", async () => {
    await startActivePlayback(ctrl);
    fireProperty("current-ao", null);
    expect(toastMock.showErrorToast).toHaveBeenCalledTimes(1);
    expect(autoResets()).toHaveLength(1);

    await ctrl.setAudioDevice("wasapi/{explicit2}");
    fireProperty("current-ao", "wasapi");
    fireProperty("current-ao", null);

    expect(toastMock.showErrorToast).toHaveBeenCalledTimes(2);
    expect(autoResets()).toHaveLength(2);
    expect(ctrl.getAudioDevice()).toBe("auto");
  });

  it("an end-file error after the device-loss fallback is suppressed (no format_error, no ended)", async () => {
    const errors: unknown[] = [];
    const ended: unknown[] = [];
    ctrl.on("error", (payload) => errors.push(payload));
    ctrl.on("ended", (payload) => ended.push(payload));
    await startActivePlayback(ctrl);

    fireProperty("current-ao", null);
    expect(toastMock.showErrorToast).toHaveBeenCalledTimes(1);

    fireMpvEvent("end-file", "error", "loading failed");
    expect(errors).toEqual([]);
    expect(ended).toEqual([]);
  });
});
