// @vitest-environment jsdom
import type { ReactNode } from "react";
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, vi } from "vitest";
import type { Track } from "../../types";
import { PlayerBar } from "./PlayerBar";
import en from "../../locales/en/translation.json";
import type { PlayerBarProps } from "./types";
import { usePlayerStore } from "../../store/playerStore";
import { getTrackMetadata } from "../../utils/metadata";
import { resetAdvanceGuard } from "../../utils/playerError";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the
  // shipped copy instead of hard-coded fallbacks.
  const resolveKey = (key: string): string | undefined => {
    let acc: unknown = en;
    for (const part of key.split(".")) {
      if (typeof acc === "object" && acc !== null) {
        acc = (acc as Record<string, unknown>)[part];
      } else {
        return undefined;
      }
    }
    return typeof acc === "string" ? acc : undefined;
  };
  return {
    useTranslation: () => ({
      t: (key: string, fallback?: string) => resolveKey(key) ?? fallback ?? key,
    }),
  };
});

// Identifiable LoaderCircle stub (the real icon renders an SVG): the spinner
// is the only observable effect of the local buffering state, so tests assert
// whether this component was rendered at all. The Pause icon is spied for the
// same reason: the transport must NOT show it while the engine is still
// loading (playback is not confirmed yet).
const { loaderIcon, pauseIcon } = vi.hoisted(() => ({
  loaderIcon: vi.fn(() => null),
  pauseIcon: vi.fn(() => null),
}));

vi.mock("lucide-react", () => {
  const icons = [
    "CloudOff",
    "FileWarning",
    "TriangleAlert",
    "CircleAlert",
    "Circle",
    "Square",
    "WifiOff",
    "Play",
    "Pause",
    "SkipBack",
    "SkipForward",
    "Volume2",
    "Volume1",
    "Volume",
    "VolumeX",
    "LoaderCircle",
    "Music",
    "Shuffle",
    "Repeat",
    "Repeat1",
    "ListMusic",
    "Maximize2",
    "RefreshCw",
    "Heart",
    "ChevronUp",
    // Queue panel icons (button + panel chrome).
    "List",
    "ListX",
    "FolderMinus",
    "SquareCheckBig",
    "Search",
    "X",
    "Check",
  ];
  const Stub = (): ReactNode => null;
  const map = Object.fromEntries(icons.map((n) => [n, Stub]));
  map["LoaderCircle"] = loaderIcon;
  map["Pause"] = pauseIcon;
  map["ChevronUp"] = () => <span data-testid="chevron-up-icon" />;
  return map;
});

const { isFavorite, addFavorite, removeFavorite } = vi.hoisted(() => ({
  isFavorite: vi.fn<(trackId: string) => Promise<boolean>>(),
  addFavorite: vi.fn<(track: Track) => Promise<void>>(),
  removeFavorite: vi.fn<(trackId: string) => Promise<void>>(),
}));

vi.mock("../../utils/favorites", () => ({
  isFavorite,
  addFavorite,
  removeFavorite,
  // Mirrors the constant from favorites.ts so the test-side dispatch uses
  // the same event name the component under test listens for.
  FAVORITES_UPDATED_EVENT: "favorites-updated",
}));

// Marker stub: the tests assert WHERE the MoreMenu renders (it moved out of
// TrackInfo into the PlayerBar's right cluster) and that the queue action is
// wired through it, so the mock renders a queryable element carrying the
// props it was given.
vi.mock("../components/MoreMenu", () => ({
  MoreMenu: (props: {
    track?: { id?: string };
    isPlayerBarMode?: boolean;
    isQueueOpen?: boolean;
    onToggleQueue?: () => void;
  }) => (
    <button
      type="button"
      aria-label="more-menu-stub"
      data-testid="playerbar-more-menu"
      data-track-id={props.track?.id ?? ""}
      data-player-bar-mode={props.isPlayerBarMode ? "true" : "false"}
      data-queue-open={String(props.isQueueOpen)}
      data-queue-toggle={props.onToggleQueue ? "true" : "false"}
      onClick={() => {
        props.onToggleQueue?.();
      }}
    />
  ),
}));

// TrackInfo fetches cover metadata per track; the real module pulls heavy
// deps (music-metadata, IndexedDB) not needed here. V_PLACEHOLDER /
// UNKNOWN_ARTIST are mirrored so TrackInfo's real-entry guard works in tests.
vi.mock("../../utils/metadata", () => ({
  getTrackMetadata: vi.fn(),
  V_PLACEHOLDER: 9,
  UNKNOWN_ARTIST: "Unknown Artist",
}));

export const mockedGetTrackMetadata = vi.mocked(getTrackMetadata);

const { fakeController } = vi.hoisted(() => {
  type Handler = (payload: unknown) => void;
  const fakeController = {
    on: vi.fn(),
    getDuration: vi.fn(() => 0),
    getCurrentTime: vi.fn(() => 0),
    getCurrentTrackId: vi.fn<() => string | null>(() => "track-1"),
    getBuffered: vi.fn(),
    seek: vi.fn(),
    playTrack: vi.fn(),
    pause: vi.fn(),
    setVolume: vi.fn(),
    getVolume: vi.fn(() => 1),
    toggleMute: vi.fn(),
    isMuted: vi.fn(() => false),
    _handlers: {} as Record<string, Handler[]>,
    _emit(event: string, payload?: unknown) {
      for (const h of fakeController._handlers[event] ?? []) h(payload);
    },
  };
  return { fakeController };
});

export function installFakeOn() {
  fakeController.on.mockImplementation(
    (event: string, handler: (payload: unknown) => void) => {
      (fakeController._handlers[event] ??= []).push(handler);
      return () => {
        fakeController._handlers[event] = (
          fakeController._handlers[event] ?? []
        ).filter((h) => h !== handler);
      };
    },
  );
}

vi.mock("../../lib/AudioController", () => ({
  AudioController: { getInstance: () => fakeController },
}));

export function setBuffered(
  ranges: Array<[number, number]>,
  duration = 1000,
  currentTime = 10,
) {
  fakeController.getBuffered.mockReturnValue({
    duration,
    currentTime,
    buffered: {
      length: ranges.length,
      start: (i: number) => ranges[i]?.[0] ?? 0,
      end: (i: number) => ranges[i]?.[1] ?? 0,
    } as TimeRanges,
  });
}

export function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "track-1",
    title: "Song",
    artist: "Artist",
    streamUrl: "/drive-stream/track-1",
    ...overrides,
  };
}

export function renderPlayer(overrides: Partial<PlayerBarProps> = {}) {
  return render(
    <PlayerBar
      currentTrack={makeTrack()}
      isPlaying={false}
      onTogglePlay={vi.fn()}
      onNextTrack={vi.fn()}
      onPrevTrack={vi.fn()}
      playMode="normal"
      onTogglePlayMode={vi.fn()}
      onExpandNowPlaying={vi.fn()}
      onSelectTrack={vi.fn()}
      isQueueOpen={false}
      onToggleQueue={vi.fn()}
      {...overrides}
    />,
  );
}

// TASK-3: TrackInfo now defers its metadata fetch out of the player's
// first-byte window (it used to fire at track commit, racing mpv's own first
// stream request for the same file). A test that needs the cover must supply
// the engine's proof that audio flows for that track — exactly what a real
// play emits once per load. The fake engine's getCurrentTime stays 0, so only
// the event path can open the gate here.
export function emitFirstAudio(trackId: string) {
  act(() => {
    fakeController._emit("first-audio", { trackId, attempt: 1 });
  });
}

/**
 * The bar's CONTENT row: the 3-column grid (TrackInfo | transport | utilities).
 * The bar root is a COLUMN now — the seek row owns row 1 — so a test that means
 * "the three columns" asks for them by their own class instead of by index.
 */
export function contentRow(root: HTMLElement): HTMLElement {
  const row = Array.from(root.children).find((child) =>
    child.className.split(" ").includes("grid-cols-[1fr_auto_1fr]"),
  ) as HTMLElement | undefined;
  if (row === undefined) {
    throw new Error("PlayerBar content row (3-column grid) not found");
  }
  return row;
}

// Mirrors the real App wiring (App.tsx passes store.currentTrack down as the
// prop): subscribing the PlayerBar to the store lets a store-side metadata
// update flow through to the rendered title/artist text.
export function StoreWiredPlayerBar(overrides: Partial<PlayerBarProps> = {}) {
  const currentTrack = usePlayerStore((s) => s.currentTrack);
  return (
    <PlayerBar
      currentTrack={currentTrack}
      isPlaying={false}
      onTogglePlay={vi.fn()}
      onNextTrack={vi.fn()}
      onPrevTrack={vi.fn()}
      playMode="normal"
      onTogglePlayMode={vi.fn()}
      onExpandNowPlaying={vi.fn()}
      onSelectTrack={vi.fn()}
      isQueueOpen={false}
      onToggleQueue={vi.fn()}
      {...overrides}
    />
  );
}
beforeEach(() => {
  fakeController.on.mockClear();
  fakeController.getBuffered.mockClear();
  // Reset both duration and currentTime to the no-metadata default so a
  // mockReturnValue from an earlier describe (seek tests) never leaks into
  // later ones (tooltip/pause tests rely on duration 0).
  fakeController.getDuration.mockReset();
  fakeController.getDuration.mockImplementation(() => 0);
  fakeController.getCurrentTime.mockReset();
  fakeController.getCurrentTime.mockImplementation(() => 0);
  fakeController.getCurrentTrackId.mockReset();
  fakeController.getCurrentTrackId.mockImplementation(() => "track-1");
  installFakeOn();
  setBuffered([]);
  fakeController._handlers = {};
  fakeController.setVolume.mockClear();
  fakeController.getVolume.mockReset();
  fakeController.getVolume.mockImplementation(() => 1);
  fakeController.toggleMute.mockReset();
  fakeController.isMuted.mockReset();
  fakeController.isMuted.mockImplementation(() => false);
  isFavorite.mockClear();
  addFavorite.mockClear();
  removeFavorite.mockClear();
  isFavorite.mockResolvedValue(false);
  addFavorite.mockResolvedValue(undefined);
  removeFavorite.mockResolvedValue(undefined);
  // The error surface (playerStore.errorInfo) and the storm guard
  // (utils/playerError) are app-wide state now — reset both between tests so
  // an error/storm from one test can never leak into the next.
  usePlayerStore.setState({ errorInfo: null });
  resetAdvanceGuard();
});

afterEach(() => {
  cleanup();
  fakeController._handlers = {};
});

export const __hoisted = () => ({
  loaderIcon,
  pauseIcon,
  isFavorite,
  addFavorite,
  removeFavorite,
  fakeController,
});
