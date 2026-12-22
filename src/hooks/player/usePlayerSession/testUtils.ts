import { act, renderHook } from "@testing-library/react";
import { vi } from "vitest";
import { get, set } from "../../../db/kv";
import { getValidToken } from "../../../utils/apiClient";
import {
  getPrefetchedStreamUrl,
  buildStreamUrl,
} from "../../../utils/streamPrefetcher";
import { captureError } from "../../../utils/errorLog";
import { usePlayerSession } from "./index";
import type { Track } from "../../../types";
import type { EngineBootSnapshot } from "../../../lib/mpvAudio/types";

vi.mock("../../../db/kv", () => ({
  get: vi.fn(),
  set: vi.fn(() => Promise.resolve()),
  del: vi.fn(() => Promise.resolve()),
}));

vi.mock("../../../utils/apiClient", () => ({
  getValidToken: vi.fn(),
}));

vi.mock("../../../utils/streamPrefetcher", () => ({
  getPrefetchedStreamUrl: vi.fn(),
  DRIVE_STREAM_PREFIX: "/drive-stream/",
  buildStreamUrl: vi.fn(
    (fileId: string, name?: string) =>
      `/drive-stream/${fileId}${name ? "?ext=flac" : ""}`,
  ),
}));

vi.mock("../../../utils/errorLog", () => ({
  captureError: vi.fn(),
}));

// The per-file watch-position write is fire-and-forget from saveSession; the
// real implementation is Dexie-backed and covered by history.test.ts, so this
// file only asserts WHEN it is called and with WHICH pair.
const recordWatchPositionMock = vi.hoisted(() =>
  vi.fn<(trackId: string, position: number, duration: number) => Promise<void>>(
    () => Promise.resolve(),
  ),
);

export { recordWatchPositionMock };

vi.mock("../../../utils/history", () => ({
  recordWatchPosition: recordWatchPositionMock,
}));

const audioMock = vi.hoisted(() => ({
  getCurrentTime: vi.fn(() => 0),
  getDuration: vi.fn(() => 0),
  getCurrentTrackId: vi.fn((): string | null => "t1"),
  getVolume: vi.fn(() => 1),
  isMuted: vi.fn(() => false),
  playTrack: vi.fn(() => Promise.resolve()),
  on: vi.fn<(event: string, handler: () => void) => () => void>(() => () => {}),
  probeAndSuspendEngineForBoot: vi.fn<() => Promise<EngineBootSnapshot | null>>(
    () => Promise.resolve(null),
  ),
  adoptBootSnapshot: vi.fn<(...args: unknown[]) => Promise<boolean>>(() =>
    Promise.resolve(true),
  ),
  discardBootSnapshot: vi.fn<(snapshot?: unknown) => void>(),
  hydrateAudioSettings: vi.fn(),
  getAudioDevice: vi.fn(() => "auto"),
}));

export { audioMock };

vi.mock("../../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

const storeSubscribeMock = vi.hoisted(() =>
  vi.fn(
    (
      _listener: (
        next: { currentTrack: Track | null },
        prev: { currentTrack: Track | null },
      ) => void,
    ) => {
      void _listener;
      return vi.fn();
    },
  ),
);

export { storeSubscribeMock };

vi.mock("../../../store/playerStore", () => ({
  usePlayerStore: {
    getState: vi.fn(() => ({ currentTrack: null })),
    subscribe: storeSubscribeMock,
  },
}));

export const mockedGet = vi.mocked(get);

export const mockedKvSet = vi.mocked(set);

export const mockedGetValidToken = vi.mocked(getValidToken);

export const mockedGetPrefetchedStreamUrl = vi.mocked(getPrefetchedStreamUrl);

export const mockedBuildStreamUrl = vi.mocked(buildStreamUrl);

export const mockedCaptureError = vi.mocked(captureError);

export const SESSION_STORAGE_KEY = "drplay_last_session";

export const QUEUE_STORAGE_KEY = "drplay_queue";

export const PLAYMODE_STORAGE_KEY = "drplay_playmode";

export const AUDIO_STORAGE_KEY = "drplay_audio_settings";

export function makeTrack(id: string, queueItemId?: string): Track {
  return {
    id,
    title: `Title ${id}`,
    artist: "Artist",
    streamUrl: `https://stream.example/${id}`,
    ...(queueItemId ? { queueItemId } : {}),
  };
}

export function makeHook() {
  const setCurrentTrack = vi.fn();
  const setOriginalQueue = vi.fn();
  const setPlaybackQueue = vi.fn();
  const setPlayMode = vi.fn();
  const triggerReload = vi.fn();
  const onHydrated = vi.fn();
  renderHook(() => {
    usePlayerSession(
      setCurrentTrack,
      setOriginalQueue,
      setPlaybackQueue,
      setPlayMode,
      triggerReload,
      onHydrated,
    );
  });
  return {
    setCurrentTrack,
    setOriginalQueue,
    setPlaybackQueue,
    setPlayMode,
    triggerReload,
    onHydrated,
  };
}

export async function flushMicrotasks() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}
