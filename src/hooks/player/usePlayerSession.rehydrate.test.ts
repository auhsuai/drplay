// @vitest-environment jsdom
import {
  audioMock,
  mockedGet,
  mockedGetValidToken,
  mockedGetPrefetchedStreamUrl,
  SESSION_STORAGE_KEY,
  QUEUE_STORAGE_KEY,
  PLAYMODE_STORAGE_KEY,
  AUDIO_STORAGE_KEY,
  mockedKvSet,
  makeTrack,
  makeHook,
} from "./usePlayerSessionTestUtils";
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearRestoreResume, consumeRestoreResume } from "./restoreResume";
import { usePlayerStore } from "../../store/playerStore";
import { useAuthStore } from "../../store/authStore";
import { onPlayerUi } from "../../player/playerUiBus";

const snapshotBase = {
  conn: 7,
  path: "http://127.0.0.1:51234/stream/test-cap/tLive",
  timePos: 42.5,
  duration: 240,
  pause: true,
  pausedForCache: false,
  volume: 40,
  mute: false,
  voConfigured: false,
  idleActive: false,
  audioDevice: "auto",
};

function setStoreState(setIsPlaying = vi.fn()) {
  vi.mocked(usePlayerStore.getState).mockReturnValue({
    currentTrack: null,
    isDownloading: false,
    setIsPlaying,
  } as unknown as ReturnType<typeof usePlayerStore.getState>);
  return setIsPlaying;
}

async function settle() {
  await act(async () => {
    for (let i = 0; i < 16; i += 1) {
      await Promise.resolve();
    }
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  useAuthStore.setState({ activeAccountId: null });
  clearRestoreResume();
  mockedGet.mockResolvedValue(undefined);
  mockedGetValidToken.mockResolvedValue("test-token");
  mockedGetPrefetchedStreamUrl.mockReturnValue(undefined);
  audioMock.probeAndSuspendEngineForBoot.mockReset().mockResolvedValue(null);
  audioMock.adoptBootSnapshot.mockReset().mockResolvedValue(true);
  audioMock.discardBootSnapshot.mockReset();
  audioMock.getVolume.mockReset().mockReturnValue(1);
  audioMock.isMuted.mockReset().mockReturnValue(false);
  audioMock.hydrateAudioSettings.mockReset();
  audioMock.getAudioDevice.mockReset().mockReturnValue("auto");
  mockedKvSet.mockClear();
  audioMock.getCurrentTime.mockReset().mockReturnValue(0);
  audioMock.getDuration.mockReset().mockReturnValue(0);
  audioMock.getCurrentTrackId.mockReset().mockReturnValue("t1");
  setStoreState();
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("usePlayerSession boot rehydrate (owner contract: stop/pause on reload)", () => {
  it("adopts the running engine paused at engine time-pos, clear restore hint, persists paused session, never autoplays", async () => {
    const oldTrack = makeTrack("tOld", "qOld");
    const liveTrack = makeTrack("tLive", "qLive");
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: oldTrack, time: 10, duration: 100 }),
    );
    mockedGet.mockImplementation((key: string) => {
      if (key === QUEUE_STORAGE_KEY)
        return Promise.resolve([oldTrack, liveTrack]);
      if (key === PLAYMODE_STORAGE_KEY) return Promise.resolve("normal");
      return Promise.resolve(undefined);
    });
    audioMock.probeAndSuspendEngineForBoot.mockResolvedValue(snapshotBase);
    audioMock.getVolume.mockReturnValue(0.4);
    const volumeEvents: Array<{ volume: number; muted: boolean }> = [];
    const offUi = onPlayerUi((event) => {
      if (event.kind === "volume-changed") {
        volumeEvents.push({ volume: event.volume, muted: event.muted });
      }
    });
    const setIsPlaying = setStoreState();

    const { setCurrentTrack, triggerReload, onHydrated } = makeHook();
    await settle();
    offUi();

    expect(audioMock.adoptBootSnapshot).toHaveBeenCalledTimes(1);
    const adoptedTrack = audioMock.adoptBootSnapshot.mock
      .calls[0]?.[1] as typeof liveTrack;
    expect(adoptedTrack.id).toBe("tLive");
    expect(audioMock.adoptBootSnapshot.mock.calls[0]?.[2]).toBe(42.5);
    expect(audioMock.adoptBootSnapshot.mock.calls[0]?.[3]).toBe(240);
    expect(audioMock.discardBootSnapshot).not.toHaveBeenCalled();

    expect(setCurrentTrack).toHaveBeenCalledTimes(1);
    const restored = setCurrentTrack.mock.calls[0]?.[0] as typeof liveTrack & {
      restoreTime?: number;
      restoreDuration?: number;
    };
    expect(restored.id).toBe("tLive");
    expect(restored.queueItemId).toBe("qLive");
    expect(restored.restoreTime).toBe(42.5);
    expect(restored.restoreDuration).toBe(240);
    expect(restored.streamUrl).toBe("/drive-stream/tLive");

    // Paused in the store, no autoplay, old restore hint cleared.
    expect(setIsPlaying).toHaveBeenCalledWith(false);
    expect(audioMock.playTrack).not.toHaveBeenCalled();
    expect(consumeRestoreResume("tLive")).toBeUndefined();
    expect(consumeRestoreResume("tOld")).toBeUndefined();
    expect(triggerReload).toHaveBeenCalledTimes(1);
    expect(onHydrated).toHaveBeenCalledTimes(1);
    expect(volumeEvents).toContainEqual({ volume: 0.4, muted: false });

    const persisted = JSON.parse(
      localStorage.getItem(SESSION_STORAGE_KEY) ?? "{}",
    ) as { track?: { id?: string }; time?: number; duration?: number };
    expect(persisted.track?.id).toBe("tLive");
    expect(persisted.time).toBe(42.5);
    expect(persisted.duration).toBe(240);
  });

  it("uses persisted saved position when engine time-pos is unavailable", async () => {
    const liveTrack = makeTrack("tLive", "qLive");
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: liveTrack, time: 15, duration: 200 }),
    );
    mockedGet.mockResolvedValue(undefined);
    audioMock.probeAndSuspendEngineForBoot.mockResolvedValue({
      ...snapshotBase,
      timePos: null,
      duration: 200,
    });

    const { setCurrentTrack } = makeHook();
    await settle();

    expect(audioMock.adoptBootSnapshot).toHaveBeenCalledTimes(1);
    expect(audioMock.adoptBootSnapshot.mock.calls[0]?.[2]).toBe(15);
    const restored = setCurrentTrack.mock.calls[0]?.[0] as typeof liveTrack & {
      restoreTime?: number;
    };
    expect(restored.id).toBe("tLive");
    expect(restored.restoreTime).toBe(15);
  });

  it.each([
    ["idle engine", { ...snapshotBase, idleActive: true }],
    [
      "unmappable engine path",
      {
        ...snapshotBase,
        path: "http://127.0.0.1:51234/stream/test-cap/unknown",
      },
    ],
  ])(
    "%s falls back to cold restore and seeds engine volume",
    async (_name, snapshot) => {
      const savedTrack = makeTrack("tSaved", "qSaved");
      localStorage.setItem(
        SESSION_STORAGE_KEY,
        JSON.stringify({ track: savedTrack, time: 12, duration: 240 }),
      );
      mockedGet.mockResolvedValue(undefined);
      audioMock.probeAndSuspendEngineForBoot.mockResolvedValue(snapshot);
      audioMock.getVolume.mockReturnValue(0.4);

      const { setCurrentTrack, triggerReload } = makeHook();
      await settle();

      expect(audioMock.adoptBootSnapshot).not.toHaveBeenCalled();
      expect(audioMock.discardBootSnapshot).toHaveBeenCalledTimes(1);
      expect(setCurrentTrack).toHaveBeenCalledTimes(1);
      const restored = setCurrentTrack.mock
        .calls[0]?.[0] as typeof savedTrack & {
        restoreTime?: number;
      };
      expect(restored.id).toBe("tSaved");
      expect(restored.restoreTime).toBe(12);
      expect(consumeRestoreResume("tSaved")).toBe(12);
      expect(audioMock.playTrack).not.toHaveBeenCalled();
      expect(triggerReload).toHaveBeenCalledTimes(1);
    },
  );

  it("does not touch the engine path when no engine is running (cold contract unchanged)", async () => {
    const savedTrack = makeTrack("tSaved", "qSaved");
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: savedTrack, time: 12, duration: 240 }),
    );
    mockedGet.mockResolvedValue(undefined);

    const { setCurrentTrack } = makeHook();
    await settle();

    expect(audioMock.probeAndSuspendEngineForBoot).toHaveBeenCalledTimes(1);
    expect(audioMock.adoptBootSnapshot).not.toHaveBeenCalled();
    expect(audioMock.discardBootSnapshot).not.toHaveBeenCalled();
    expect(setCurrentTrack).toHaveBeenCalledTimes(1);
    expect(consumeRestoreResume("tSaved")).toBe(12);
  });

  it("cold start hydrates persisted volume/mute/audio device and does not write it back", async () => {
    const persisted = {
      v: 2,
      volume: 0.25,
      muted: true,
      audioDevice: "wasapi/{persisted}",
    };
    mockedGet.mockImplementation((key: string) =>
      key === AUDIO_STORAGE_KEY
        ? Promise.resolve(persisted)
        : Promise.resolve(undefined),
    );

    makeHook();
    await settle();

    expect(audioMock.hydrateAudioSettings).toHaveBeenCalledWith(
      {
        volume: 0.25,
        muted: true,
        audioDevice: "wasapi/{persisted}",
      },
      false,
    );
    expect(mockedKvSet).not.toHaveBeenCalled();
  });

  it("live engine snapshot wins for volume/mute and updates persisted values consistently", async () => {
    const liveTrack = makeTrack("tLive", "qLive");
    localStorage.setItem(
      SESSION_STORAGE_KEY,
      JSON.stringify({ track: liveTrack, time: 10, duration: 100 }),
    );
    mockedGet.mockImplementation((key: string) =>
      key === AUDIO_STORAGE_KEY
        ? Promise.resolve({
            v: 2,
            volume: 0.2,
            muted: true,
            audioDevice: "wasapi/{persisted}",
          })
        : Promise.resolve(undefined),
    );
    audioMock.probeAndSuspendEngineForBoot.mockResolvedValue({
      ...snapshotBase,
      volume: 40,
      mute: false,
      audioDevice: "wasapi/{live}",
    });
    audioMock.getVolume.mockReturnValue(0.4);
    audioMock.isMuted.mockReturnValue(false);

    makeHook();
    await settle();

    expect(audioMock.hydrateAudioSettings).toHaveBeenCalledWith(
      {
        volume: 0.2,
        muted: true,
        audioDevice: "wasapi/{live}",
      },
      true,
    );
    expect(mockedKvSet).toHaveBeenCalledWith(AUDIO_STORAGE_KEY, {
      v: 2,
      volume: 0.4,
      muted: false,
      audioDevice: "wasapi/{live}",
    });
  });
});
