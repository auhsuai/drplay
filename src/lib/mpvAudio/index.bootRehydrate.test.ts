import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";

const tauriMocks = vi.hoisted(() => ({
  invoke: vi.fn(),
  listen: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));
vi.mock("@tauri-apps/api/event", () => ({ listen: tauriMocks.listen }));
vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));

import { MpvAudioController } from "./index";
import { trackIdFromEnginePath } from "./bootRehydrate";
import { captureError } from "../../utils/errorLog";

const PROXY_PORT = 51234;
const CAP = "test-cap";
const PATH_A = `http://127.0.0.1:${String(PROXY_PORT)}/stream/${CAP}/A`;

type TauriHandler = (event: { payload: unknown }) => void;
const tauriListeners = new Map<string, TauriHandler[]>();

interface InvokeCall {
  command: string;
  payload?: Record<string, unknown> | undefined;
}

let calls: InvokeCall[] = [];
let statusReply: unknown = { running: false, conn: null };
let propertyReplies: Record<string, unknown> = {};
let spawnReply: unknown = { conn: 7 };
let loadEpoch = 1;

function setupMocks(): void {
  calls = [];
  tauriMocks.invoke.mockImplementation(
    (command: string, payload?: Record<string, unknown>) => {
      calls.push({ command, payload });
      if (command === "mpv_engine_status") return Promise.resolve(statusReply);
      if (command === "stream_proxy_start") {
        return Promise.resolve({ port: PROXY_PORT, capability: CAP });
      }
      if (command === "mpv_spawn") return Promise.resolve(spawnReply);
      if (command === "mpv_command") {
        const cmd = (payload?.["cmd"] as string[] | undefined) ?? [];
        return Promise.resolve({
          data: null,
          load_epoch: cmd[0] === "loadfile" ? loadEpoch++ : 0,
        });
      }
      if (command === "mpv_get_property") {
        const rawProp = payload?.["prop"];
        const prop = typeof rawProp === "string" ? rawProp : "";
        const value = propertyReplies[prop];
        return value instanceof Error
          ? Promise.reject(value)
          : Promise.resolve(value);
      }
      return Promise.resolve(undefined);
    },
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

function commandsWithName(name: string): InvokeCall[] {
  return calls.filter((call) => call.command === name);
}

function sentMpvCommands(): string[][] {
  return commandsWithName("mpv_command").map(
    (call) => (call.payload?.["cmd"] as string[] | undefined) ?? [],
  );
}

const trackA: Track = {
  id: "A",
  title: "Track A",
  artist: "Artist",
  streamUrl: "/drive-stream/A",
};

const baseProperties: Record<string, unknown> = {
  path: PATH_A,
  "time-pos": 42.5,
  duration: 240,
  pause: true,
  "paused-for-cache": false,
  volume: 40,
  mute: false,
  "vo-configured": false,
  "idle-active": false,
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.advanceTimersByTime(1000);
  tauriListeners.clear();
  tauriMocks.invoke.mockReset();
  tauriMocks.listen.mockReset();
  calls = [];
  statusReply = { running: true, conn: 7 };
  propertyReplies = { ...baseProperties };
  spawnReply = { conn: 7 };
  loadEpoch = 1;
  vi.mocked(captureError).mockClear();
  setupMocks();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("mpvAudio boot rehydration", () => {
  it("pauses promptly, attaches conn-filtered listeners before snapshot, ignores pre-seed events, seeds paused state, and first Play resumes without loadfile", async () => {
    const ctrl = new MpvAudioController();
    const snapshot = await ctrl.probeAndSuspendEngineForBoot();
    if (snapshot === null) throw new Error("expected a live engine snapshot");
    expect(snapshot).toMatchObject({
      conn: 7,
      path: PATH_A,
      timePos: 42.5,
      duration: 240,
      volume: 40,
      mute: false,
      idleActive: false,
    });

    // Status first, then the pause command immediately, before any snapshot
    // property read or slow work.
    expect(calls[0]?.command).toBe("mpv_engine_status");
    const commands = sentMpvCommands();
    expect(commands[0]).toEqual(["set_property", "pause", "yes"]);
    const pauseIndex = calls.findIndex(
      (call) => call.command === "mpv_command",
    );
    const firstPropertyIndex = calls.findIndex(
      (call) => call.command === "mpv_get_property",
    );
    expect(pauseIndex).toBeGreaterThan(0);
    expect(firstPropertyIndex).toBeGreaterThan(pauseIndex);
    expect(commandsWithName("mpv_spawn")).toHaveLength(0);

    // Listeners are registered for all three channels while rehydrating.
    expect(tauriListeners.get("mpv-property")?.length).toBe(1);
    expect(tauriListeners.get("mpv-event")?.length).toBe(1);
    expect(tauriListeners.get("stream-proxy-error")?.length).toBe(1);

    // Snapshot is authoritative: an event arriving before the seed is ignored.
    fireTauri("mpv-property", {
      name: "time-pos",
      data: 999,
      conn: 7,
      epoch: 2,
    });
    expect(ctrl.getCurrentTime()).toBe(0);

    await expect(
      ctrl.adoptBootSnapshot(snapshot, trackA, 42.5, 240),
    ).resolves.toBe(true);
    expect(ctrl.getCurrentTrackId()).toBe("A");
    expect(ctrl.getCurrentTime()).toBe(42.5);
    expect(ctrl.getDuration()).toBe(240);
    expect(ctrl.getVolume()).toBe(0.4);
    expect(ctrl.isMuted()).toBe(false);
    expect(commandsWithName("mpv_spawn")).toHaveLength(0);
    expect(sentMpvCommands().some((cmd) => cmd[0] === "loadfile")).toBe(false);

    // First Play after boot resumes the already-loaded paused file, no loadfile.
    const beforePlay = sentMpvCommands().length;
    await ctrl.playTrack(trackA);
    const afterPlay = sentMpvCommands();
    expect(afterPlay.slice(beforePlay)).toContainEqual([
      "set_property",
      "pause",
      "no",
    ]);
    expect(afterPlay.some((cmd) => cmd[0] === "loadfile")).toBe(false);
    expect(commandsWithName("mpv_spawn")).toHaveLength(0);
    expect(ctrl.getCurrentTime()).toBe(42.5);

    // Post-seed events of the adopted conn drive the controller again.
    const play = vi.fn();
    ctrl.on("play", play);
    fireTauri("mpv-property", {
      name: "pause",
      data: false,
      conn: 7,
      epoch: 2,
    });
    expect(play).toHaveBeenCalledTimes(1);
    fireTauri("mpv-property", {
      name: "time-pos",
      data: 43,
      conn: 7,
      epoch: 2,
    });
    expect(ctrl.getCurrentTime()).toBe(43);

    // Seek works on the rehydrated session.
    ctrl.seek(60);
    expect(sentMpvCommands()).toContainEqual(["seek", "60", "absolute"]);
    fireTauri("mpv-property", {
      name: "time-pos",
      data: 60,
      conn: 7,
      epoch: 2,
    });
    expect(ctrl.getCurrentTime()).toBe(60);
  });

  it("returns null and issues no commands when no engine is running", async () => {
    statusReply = { running: false, conn: null };
    const ctrl = new MpvAudioController();
    await expect(ctrl.probeAndSuspendEngineForBoot()).resolves.toBeNull();
    expect(commandsWithName("mpv_command")).toHaveLength(0);
    expect(commandsWithName("mpv_get_property")).toHaveLength(0);
    expect(tauriMocks.listen).not.toHaveBeenCalled();
  });

  it("discard detaches listeners and seeds volume from the engine snapshot (later spawn never jumps to 100%)", async () => {
    const ctrl = new MpvAudioController();
    const snapshot = await ctrl.probeAndSuspendEngineForBoot();
    expect(snapshot).not.toBeNull();
    ctrl.discardBootSnapshot(snapshot);

    expect(tauriListeners.get("mpv-property")?.length ?? 0).toBe(0);
    expect(ctrl.getCurrentTrackId()).toBeNull();
    expect(ctrl.getVolume()).toBe(0.4);

    // A cold first Play spawns/reuses the engine and re-applies seeded volume.
    await ctrl.playTrack(trackA, 12);
    expect(commandsWithName("mpv_spawn")).toHaveLength(1);
    expect(sentMpvCommands()).toContainEqual(["set_property", "volume", "40"]);
    expect(sentMpvCommands()).not.toContainEqual([
      "set_property",
      "volume",
      "100",
    ]);
  });

  it("keeps a null time-pos as null in the snapshot (caller falls back to persisted position)", async () => {
    propertyReplies = { ...baseProperties, "time-pos": null };
    const ctrl = new MpvAudioController();
    const snapshot = await ctrl.probeAndSuspendEngineForBoot();
    expect(snapshot?.timePos).toBeNull();
  });

  it("idle engine: properties mpv reports unavailable log no boot-property-read-failed warning", async () => {
    const unavailable = new Error("mpv error: property unavailable");
    propertyReplies = {
      path: unavailable,
      "time-pos": unavailable,
      duration: unavailable,
      pause: true,
      "paused-for-cache": unavailable,
      volume: 40,
      mute: false,
      "audio-device": "auto",
      "vo-configured": false,
      "idle-active": true,
    };
    const ctrl = new MpvAudioController();
    const snapshot = await ctrl.probeAndSuspendEngineForBoot();
    expect(snapshot).not.toBeNull();
    expect(snapshot?.idleActive).toBe(true);
    expect(snapshot?.path).toBeNull();
    expect(snapshot?.timePos).toBeNull();
    expect(snapshot?.volume).toBe(40);
    expect(vi.mocked(captureError)).not.toHaveBeenCalled();
  });

  it("active engine: a failed boot property read still logs boot-property-read-failed", async () => {
    propertyReplies = {
      ...baseProperties,
      volume: new Error("mpv error: boom"),
    };
    const ctrl = new MpvAudioController();
    await ctrl.probeAndSuspendEngineForBoot();
    expect(vi.mocked(captureError)).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        message: expect.stringContaining(
          "boot-property-read-failed prop=volume",
        ) as unknown as string,
      }),
    );
  });
});

describe("trackIdFromEnginePath", () => {
  it("maps the Drive proxy route to the track id", () => {
    expect(trackIdFromEnginePath(PATH_A)).toBe("A");
  });

  it("maps the Telegram proxy route to peer:message", () => {
    expect(
      trackIdFromEnginePath(
        `http://127.0.0.1:${String(PROXY_PORT)}/stream/${CAP}/tg/-1001234/77?ext=flac`,
      ),
    ).toBe("-1001234:77");
  });

  it("returns null for empty or non-proxy paths", () => {
    expect(trackIdFromEnginePath(null)).toBeNull();
    expect(trackIdFromEnginePath("")).toBeNull();
    expect(trackIdFromEnginePath("https://example.com/song.mp3")).toBeNull();
  });
});
