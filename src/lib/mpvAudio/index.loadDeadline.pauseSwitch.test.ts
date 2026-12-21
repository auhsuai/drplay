import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import { MpvAudioController } from "./index";
import {
  PROXY_URL_PREFIX,
  tauriListeners,
  trackA,
  trackB,
} from "./index.testUtils";
import { attachMocks, mpvCommands } from "./index.loadDeadline.testUtils";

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

function mpvCommandsOf(): string[][] {
  return mpvCommands(tauriMocks);
}

describe("MpvAudioController — switch clears mpv's pause flag without a pause event (H2)", () => {
  let ctrl: MpvAudioController;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    attach();
    ctrl = new MpvAudioController();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("mpv never emits a pause event: the new track still gets set_property pause no", async () => {
    await ctrl.playTrack(trackA);
    // No `pause` property event ever arrives (lost push chain) — the engine's
    // cached flag stays false while mpv may actually be paused.
    tauriMocks.invoke.mockClear();

    await ctrl.playTrack(trackB);

    expect(mpvCommandsOf()).toEqual([
      ["set_property", "video", "no"],
      ["loadfile", `${PROXY_URL_PREFIX}B`, "replace"],
      ["set_property", "pause", "no"],
    ]);
  });
});
