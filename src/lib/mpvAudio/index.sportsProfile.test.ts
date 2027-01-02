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
  type TauriHandler,
  tauriListeners,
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

function prop(commands: string[][], name: string): string | undefined {
  return commands.find(
    (cmd) => cmd[0] === "set_property" && cmd[1] === name,
  )?.[2];
}

const LIVE_TRACK: Track = {
  id: "sports-src:m1:ss_abc",
  title: "Real Madrid vs Arsenal",
  artist: "Premier League · Alpha",
  streamUrl: "http://127.0.0.1:45678/stream/cap-1/sports/sid-1/entry.m3u8",
  source: "sports",
  originalName: "Real Madrid vs Arsenal.mp4",
  sports: {
    matchId: "m1",
    sourceId: "ss_abc",
    sourceName: "Alpha",
    leagueName: "Premier League",
    homeTeam: "Real Madrid",
    awayTeam: "Arsenal",
    status: "live",
    clock: "34'",
  },
};

const VOD_TRACK: Track = {
  id: "V",
  title: "Movie",
  artist: "",
  streamUrl: "/drive-stream/V",
  originalName: "Movie.mkv",
};

describe("MpvAudioController — sports live cache profile", () => {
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

  it("applies the live cache + live-edge profile before a sports loadfile", async () => {
    await ctrl.playTrack(LIVE_TRACK);

    const cmds = mpvCommands();
    const loadIdx = cmds.findIndex((cmd) => cmd[0] === "loadfile");
    expect(loadIdx).toBeGreaterThan(0);
    const setup = cmds.slice(0, loadIdx);
    expect(Number(prop(setup, "cache-secs"))).toBeGreaterThanOrEqual(10);
    expect(Number(prop(setup, "cache-secs"))).toBeLessThanOrEqual(15);
    expect(prop(setup, "demuxer-lavf-o")).toBe("live_start_index=-1");
  });

  it("leaves a VOD load untouched (no live profile commands, no cache override)", async () => {
    await ctrl.playTrack(VOD_TRACK);

    const cmds = mpvCommands();
    expect(prop(cmds, "cache-secs")).toBeUndefined();
    expect(prop(cmds, "demuxer-lavf-o")).toBeUndefined();
  });

  it("restores the VOD profile on the load after a live stream", async () => {
    await ctrl.playTrack(LIVE_TRACK);
    tauriMocks.invoke.mockClear();
    tauriMocks.invoke.mockImplementation((command: string) =>
      command === "stream_proxy_start"
        ? Promise.resolve({ port: PROXY_PORT, capability: "test-capability" })
        : Promise.resolve(undefined),
    );

    await ctrl.playTrack(VOD_TRACK);

    const cmds = mpvCommands();
    const loadIdx = cmds.findIndex((cmd) => cmd[0] === "loadfile");
    const setup = cmds.slice(0, loadIdx);
    expect(prop(setup, "cache-secs")).toBe("60");
    expect(prop(setup, "demuxer-readahead-secs")).toBe("30");
    expect(prop(setup, "demuxer-max-bytes")).toBe("256MiB");
    expect(prop(setup, "demuxer-max-back-bytes")).toBe("8MiB");
    expect(prop(setup, "demuxer-lavf-o")).toBe("");
  });
});
