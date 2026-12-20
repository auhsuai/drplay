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

const PROXY_PORT = 51234;
const PROXY_CAPABILITY = "test-capability";

function setupTauriMocks(): void {
  tauriMocks.invoke.mockImplementation((command: string) =>
    command === "stream_proxy_start"
      ? Promise.resolve({ port: PROXY_PORT, capability: PROXY_CAPABILITY })
      : Promise.resolve(undefined),
  );
  tauriMocks.listen.mockResolvedValue(() => {});
}

function commandCalls(name: string): Array<Record<string, unknown>> {
  return (
    tauriMocks.invoke.mock.calls as unknown as Array<
      [string, Record<string, unknown> | undefined]
    >
  )
    .filter((call) => call[0] === name)
    .map((call) => call[1] ?? {});
}

function mpvCommands(): string[][] {
  return commandCalls("mpv_command").map((args) => args["cmd"] as string[]);
}

const telegramTrack: Track = {
  id: "-100123:42",
  source: "telegram",
  title: "Telegram Song",
  artist: "Artist",
  streamUrl: "tg-stream://-100123/42",
  originalName: "Telegram Song.FLAC",
};

describe("MpvAudioController — Telegram track streaming", () => {
  let ctrl: MpvAudioController;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.advanceTimersByTime(1000);
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    setupTauriMocks();
    ctrl = new MpvAudioController();
  });

  afterEach(() => {
    ctrl.release();
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("loads a Telegram track through the tg stream proxy route with a safe ext", async () => {
    await ctrl.playTrack(telegramTrack);

    const loadCmd = mpvCommands().find((cmd) => cmd[0] === "loadfile");
    expect(loadCmd?.[1]).toBe(
      `http://127.0.0.1:${String(PROXY_PORT)}/stream/${PROXY_CAPABILITY}/tg/-100123/42?ext=flac`,
    );
    expect(loadCmd?.[2]).toBe("replace");
    // The engine never talks to Google Drive/Telegram auth for Telegram tracks.
    const invoked = (
      tauriMocks.invoke.mock.calls as unknown as Array<[string]>
    ).map((call) => call[0]);
    expect(invoked).not.toContain("telegram_transfer_prepare");
    expect(invoked.every((name) => name !== "start_file_download")).toBe(true);
  });

  it("seek after a Telegram load stays on mpv seek (Range handled by the proxy)", async () => {
    await ctrl.playTrack(telegramTrack);
    tauriMocks.invoke.mockClear();

    ctrl.seek(120);

    expect(mpvCommands()).toContainEqual(["seek", "120", "absolute"]);
    const invoked = (
      tauriMocks.invoke.mock.calls as unknown as Array<[string]>
    ).map((call) => call[0]);
    expect(invoked).not.toContain("stream_proxy_start");
    expect(invoked).not.toContain("mpv_spawn");
    expect(invoked).not.toContain("mpv_shutdown");
  });
});
