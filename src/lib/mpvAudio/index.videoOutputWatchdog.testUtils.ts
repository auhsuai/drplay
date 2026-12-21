import { vi } from "vitest";
import type { Track } from "../../types";
import {
  PROXY_PORT,
  fireMpvEvent,
  fireProperty,
  tauriListeners,
  type TauriHandler,
} from "./index.testUtils";

export const videoTrack: Track = {
  id: "V",
  title: "Movie",
  artist: "",
  streamUrl: "/drive-stream/V",
  originalName: "Movie.mkv",
};

export const mp4Track: Track = { ...videoTrack, id: "P", originalName: "Clip.MP4" };

export function createWatchdogMocks() {
  return { invoke: vi.fn(), listen: vi.fn() };
}

export type WatchdogTauriMocks = ReturnType<typeof createWatchdogMocks>;

export function attachMocks(tauriMocks: WatchdogTauriMocks): void {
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

export function commandList(tauriMocks: WatchdogTauriMocks): string[][] {
  return (
    tauriMocks.invoke.mock.calls as unknown as Array<
      [string, Record<string, unknown>]
    >
  )
    .filter((call) => call[0] === "mpv_command")
    .map((call) => call[1]["cmd"] as string[]);
}

export async function flushMicrotasks(times = 30): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

export function startPlaying(timePos: number): void {
  fireMpvEvent("playback-restart");
  fireProperty("time-pos", timePos);
}

/** Advance `ms` in 1s steps, keeping time-pos advancing so the time-pos
 *  watchdog and stall reconciler stay quiet. */
export async function advancePlaying(
  ms: number,
  fromTimePos: number,
): Promise<void> {
  let timePos = fromTimePos;
  for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
    timePos += 1;
    fireProperty("time-pos", timePos);
    await vi.advanceTimersByTimeAsync(1000);
  }
  await vi.advanceTimersByTimeAsync(0);
  await flushMicrotasks();
}

/** Hold the watchdog's live `vo-configured` poll until the test resolves it. */
export function holdPoll(tauriMocks: WatchdogTauriMocks): {
  resolve: (value: unknown) => void;
  calls: () => number;
} {
  let resolve!: (value: unknown) => void;
  let calls = 0;
  tauriMocks.invoke.mockImplementation(
    (command: string, payload?: { prop?: string }) => {
      if (command === "stream_proxy_start") {
        return Promise.resolve({
          port: PROXY_PORT,
          capability: "test-capability",
        });
      }
      if (
        command === "mpv_get_property" &&
        payload?.prop === "vo-configured"
      ) {
        calls += 1;
        return new Promise((res) => {
          resolve = res;
        });
      }
      return Promise.resolve(undefined);
    },
  );
  return {
    resolve: (value) => {
      resolve(value);
    },
    calls: () => calls,
  };
}
