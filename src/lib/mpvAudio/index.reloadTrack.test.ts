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
import { resetWarnThrottleForTest } from "../mpvProtocol";

const PROXY_PORT = 51234;
const STREAM_A = "http://127.0.0.1:45678/stream/cap-1/hh/sid-1/entry.m3u8";
const STREAM_B = "http://127.0.0.1:45678/stream/cap-1/hh/sid-2/entry.m3u8";

type TauriHandler = (event: { payload: unknown }) => void;
const tauriListeners = new Map<string, TauriHandler[]>();

function attachMocks(): void {
  tauriMocks.invoke.mockImplementation((command: string) =>
    command === "stream_proxy_start"
      ? Promise.resolve({ port: PROXY_PORT, capability: "cap-1" })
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

function fireMpvEvent(event: string): void {
  fireTauri("mpv-event", { event, reason: null, error: null });
}

function mpvCommands(): string[][] {
  return (
    tauriMocks.invoke.mock.calls as unknown as Array<
      [string, { cmd?: string[] } | undefined]
    >
  )
    .filter((call) => call[0] === "mpv_command")
    .map((call) => call[1]?.cmd ?? []);
}

function makeHhpandaTrack(streamUrl: string): Track {
  return {
    id: "hhpanda:show-a:tap-1",
    title: "Tập 1",
    artist: "Vietsub",
    streamUrl,
    source: "hhpanda",
    originalName: "Tập 1.mp4",
    hhpanda: {
      slug: "show-a",
      ep: "tap-1",
      sources: [
        {
          sv: 1,
          postId: "101",
          href: "https://hhpanda.st/watch/a/tap-1-sv1.html",
        },
      ],
    },
  };
}

describe("MpvAudioController.reloadTrack — forced same-id reload", () => {
  let ctrl: MpvAudioController;

  beforeEach(async () => {
    tauriListeners.clear();
    tauriMocks.invoke.mockReset();
    tauriMocks.listen.mockReset();
    resetWarnThrottleForTest();
    attachMocks();
    ctrl = new MpvAudioController();
    await ctrl.playTrack(makeHhpandaTrack(STREAM_A));
    await Promise.resolve();
    tauriMocks.invoke.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("forces loadfile replace on the same track id instead of the same-track no-op", async () => {
    await ctrl.reloadTrack(makeHhpandaTrack(STREAM_B), 42.5, false);

    expect(mpvCommands()).toContainEqual(["loadfile", STREAM_B, "replace"]);
    expect(mpvCommands()).toContainEqual(["set_property", "pause", "no"]);
  });

  it("seeks to the saved time-pos on file-loaded", async () => {
    await ctrl.reloadTrack(makeHhpandaTrack(STREAM_B), 42.5, false);
    tauriMocks.invoke.mockClear();

    fireMpvEvent("file-loaded");

    expect(mpvCommands()).toContainEqual(["seek", "42.5", "absolute"]);
  });

  it("pins pause when keepPaused is true", async () => {
    await ctrl.reloadTrack(makeHhpandaTrack(STREAM_B), 12, true);

    expect(mpvCommands()).toContainEqual(["loadfile", STREAM_B, "replace"]);
    expect(mpvCommands()).toContainEqual(["set_property", "pause", "yes"]);
  });
});
