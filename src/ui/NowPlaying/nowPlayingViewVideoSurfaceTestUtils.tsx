// @vitest-environment jsdom
/**
 * VideoSurface INTEGRATION in the Now Playing view: which track kinds get the
 * surface at all, and the show/hide matrix the native host follows.
 */
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";
import type { Track } from "../../types";

const tauriMocks = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock("@tauri-apps/api/core", () => ({ invoke: tauriMocks.invoke }));

const eventMocks = vi.hoisted(() => ({
  listen: vi.fn(() => Promise.resolve(() => {})),
  handlers: [] as Array<() => void>,
}));
vi.mock("@tauri-apps/api/event", () => ({
  listen: (name: string, handler: () => void) => {
    if (name === "video-first-frame") eventMocks.handlers.push(handler);
    return eventMocks.listen();
  },
}));
export async function firstFrame(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    for (const handler of eventMocks.handlers) handler();
  });
}

/**
 * The engine's load-start event. The engine mints a new ATTEMPT id per load
 * and publishes it with this event, and the first-frame readiness is keyed on
 * (track, attempt) — so a load must be announced before its frame can be
 * awaited.
 */
export function loadStarted(trackId: string, attempt: number): void {
  storeState.currentTrack = { id: trackId, title: trackId };
  act(() => {
    audioMock._emit("buffering", { isBuffering: true, trackId, attempt });
  });
}

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

const audioMock = vi.hoisted(() => {
  const handlers: Record<string, Array<(payload?: unknown) => void>> = {};
  return {
    on: vi.fn((event: string, handler: (payload?: unknown) => void) => {
      (handlers[event] ??= []).push(handler);
      return () => {
        handlers[event] = (handlers[event] ?? []).filter((h) => h !== handler);
      };
    }),
    _emit(event: string, payload?: unknown) {
      for (const h of handlers[event] ?? []) h(payload);
    },
    getCurrentTime: vi.fn(() => 0),
    getDuration: vi.fn(() => 0),
    getCurrentTrackId: vi.fn<() => string | null>(() => null),
    playTrack: vi.fn(() => Promise.resolve()),
    // VolumeSlider reads the engine through the same facade.
    getVolume: vi.fn(() => 0.5),
    isMuted: vi.fn(() => false),
    toggleMute: vi.fn(() => false),
    setVolume: vi.fn(),
  };
});
vi.mock("../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

const storeState = vi.hoisted(() => ({
  isDownloading: false,
  errorInfo: null as { code: string; message: string } | null,
  currentTrack: null as { id: string; title: string } | null,
}));
vi.mock("../../store/playerStore", () => {
  const usePlayerStore = (selector: (s: typeof storeState) => unknown) =>
    selector(storeState);
  return {
    usePlayerStore: Object.assign(usePlayerStore, {
      getState: () => storeState,
    }),
  };
});

vi.mock("./hooks/useNowPlayingMetadata", () => ({
  useNowPlayingMetadata: () => ({
    coverUrl: null,
    setCoverUrl: vi.fn(),
    realTitle: "Title",
    realArtist: "Artist",
    bgColor: null,
    bgPalette: [],
  }),
}));
vi.mock("../components/SeekBar", () => ({
  SeekBar: () => <div data-testid="seekbar-stub" />,
}));

export const AUDIO: Track = {
  id: "a",
  title: "Song.mp3",
  artist: "Artist",
  streamUrl: "/drive-stream/a",
};
export const VIDEO: Track = {
  id: "v",
  title: "Movie",
  artist: "",
  streamUrl: "/drive-stream/v",
  originalName: "Movie.mkv",
};
export const VIDEO_2: Track = { ...VIDEO, id: "v2", originalName: "Other.MP4" };

export function baseProps() {
  return {
    currentTrack: null as Track | null,
    isPlaying: false,
    onTogglePlay: vi.fn(),
    onNextTrack: vi.fn(),
    onPrevTrack: vi.fn(),
    playMode: "normal" as const,
    onTogglePlayMode: vi.fn(),
    onBack: vi.fn(),
    isOpen: true,
    token: "tok",
    isShellLocked: false,
  };
}

export function visibleCalls(): boolean[] {
  return (
    tauriMocks.invoke.mock.calls as unknown as Array<
      [string, Record<string, unknown>]
    >
  )
    .filter((call) => call[0] === "video_host_set_visible")
    .map((call) => call[1]["visible"] as boolean);
}

beforeEach(() => {
  tauriMocks.invoke.mockReset();
  tauriMocks.invoke.mockResolvedValue(undefined);
  eventMocks.handlers.length = 0;
  storeState.errorInfo = null;
  storeState.currentTrack = null;
});

afterEach(() => {
  cleanup();
  audioMock.getVolume.mockReturnValue(0.5);
  audioMock.isMuted.mockReturnValue(false);
});

export const __hoisted = () => ({ tauriMocks, eventMocks, audioMock, storeState });
