// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MockInstance } from "vitest";
import type { Track } from "../../types";
import { PlayerBar } from "./PlayerBar";
import en from "../../locales/en/translation.json";
import type { PlayerBarProps } from "./types";
import { usePlayerStore } from "../../store/playerStore";
import { getTrackMetadata } from "../../utils/metadata";
import { metadataCache } from "../../utils/metadata/cache";
import { useAuthStore } from "../../store/authStore";
import * as errorLog from "../../utils/errorLog";
import { FAVORITES_UPDATED_EVENT } from "../../utils/favorites";
import { DEBUG_EVENTS } from "../debug/debugEvents";
import {
  guardAllowsAutoAdvance,
  noteFormatError,
  resetAdvanceGuard,
} from "../../utils/playerError";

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
    // Queue panel icons (button + panel chrome).
    "List",
    "ListX",
    "FolderMinus",
    "SquareCheckBig",
    "Search",
    "X",
    "Check",
  ];
  const Stub = () => null;
  const map = Object.fromEntries(icons.map((n) => [n, Stub]));
  map["LoaderCircle"] = loaderIcon;
  map["Pause"] = pauseIcon;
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

const mockedGetTrackMetadata = vi.mocked(getTrackMetadata);

const { fakeController } = vi.hoisted(() => {
  type Handler = (payload: unknown) => void;
  const fakeController = {
    on: vi.fn(),
    getDuration: vi.fn(() => 0),
    getCurrentTime: vi.fn(() => 0),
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

function installFakeOn() {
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

function setBuffered(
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

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "track-1",
    title: "Song",
    artist: "Artist",
    streamUrl: "/drive-stream/track-1",
    ...overrides,
  };
}

function renderPlayer(overrides: Partial<PlayerBarProps> = {}) {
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
function emitFirstAudio(trackId: string) {
  act(() => {
    fakeController._emit("first-audio", { trackId, attempt: 1 });
  });
}

/**
 * The bar's CONTENT row: the 3-column grid (TrackInfo | transport | utilities).
 * The bar root is a COLUMN now — the seek row owns row 1 — so a test that means
 * "the three columns" asks for them by their own class instead of by index.
 */
function contentRow(root: HTMLElement): HTMLElement {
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
function StoreWiredPlayerBar(overrides: Partial<PlayerBarProps> = {}) {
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

describe("PlayerBar buffer bar", () => {
  it("BUG regression: renders audio.buffered segments in the buffer bar when AudioController emits progress", () => {
    renderPlayer();
    const buffer = screen.getByTestId("buffer-fill");
    expect(buffer.childElementCount).toBe(0);

    setBuffered([[0, 300]]);
    act(() => {
      fakeController._emit("progress");
    });

    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    // The segment spans the WHOLE range [0,300] (no left clip at the playhead):
    // the blue fill drawn above it covers the played part. Clipping at the
    // playhead instead would put a second round cap flush against the fill's
    // round cap — the two semicircles touch only at a point and open a
    // lens-shaped gap (rail showing through) above and below the seam.
    expect(seg.style.left).toBe("0%");
    expect(seg.style.width).toBe("30%");
    // Segment carries a NEGATIVE head: the left edge is flat (no rounded-l
    // cap) so it cannot butt a second convex cap against the fill's round cap
    // at the playhead (two semicircles touching at a point open a lens gap of
    // bare rail); the right end keeps only a small 2px corner (rounded-r-sm)
    // — a big round "dot" on a mid-track buffer end would float on the rail
    // instead of reading as a continuous buffer run. When the range starts at
    // 0 the flat left edge is rounded by the pill clipper instead.
    expect(seg.className).toContain("rounded-r-sm");
    expect(seg.className).not.toContain("rounded-l-full");
    expect(seg.className).not.toContain("rounded-full");
  });

  it("BUG regression: timeupdate re-renders the buffer bar from audio.buffered (progress race)", () => {
    renderPlayer();
    const buffer = screen.getByTestId("buffer-fill");
    expect(buffer.childElementCount).toBe(0);

    setBuffered([[0, 300]]);
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 10, duration: 1000 });
    });

    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    // Full-range segment: [0,300] spans the playhead (10) — the blue fill
    // covers [0,10] above it, so the visible buffer starts right at the fill.
    expect(seg.style.left).toBe("0%");
    expect(seg.style.width).toBe("30%");
  });

  it("BUG regression: buffer segment spans its full range under the fill — no lens gap at the playhead seam", () => {
    renderPlayer();
    const buffer = screen.getByTestId("buffer-fill");

    // Raw media clock reads 60s (getBuffered is unthrottled) while the UI
    // playhead — the throttled timeupdate the blue fill is drawn from — shows
    // 50s. The buffered range [0,100] must render from its OWN start (0%), NOT
    // clipped at the playhead (50%): clipping would put the segment's round
    // head flush against the fill's round cap (two semicircles touching at a
    // point -> lens gap above/below the seam). The fill, drawn above the
    // buffer layer, covers [0,50].
    setBuffered([[0, 100]], 100, 60);
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 50, duration: 100 });
    });

    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    expect(seg.style.left).toBe("0%");
    expect(seg.style.width).toBe("100%");
  });

  it("BUG regression: range starting at the UI playhead renders fully (drop filters use the playhead, not the raw clock)", () => {
    renderPlayer();
    const buffer = screen.getByTestId("buffer-fill");

    // Raw media clock reads 60s (getBuffered is unthrottled) while the UI
    // playhead — the throttled timeupdate the blue fill is drawn from — shows
    // 50s. The range [50,100] starts exactly at the playhead, so it must NOT
    // be dropped as "ahead of the playhead" (start > currentTime). Its head is
    // NEGATIVE: pulled back 2% (to 48%) so the flat left edge hides under the
    // fill's round right cap — a single convex cap at the seam, no lens gap.
    setBuffered([[50, 100]], 100, 60);
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 50, duration: 100 });
    });

    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    expect(seg.style.left).toBe("48%");
    expect(seg.style.width).toBe("52%");
  });

  it("BUG regression: buffer container is pinned full-width and transparent (segment children own the background)", () => {
    renderPlayer();
    const buffer = screen.getByTestId("buffer-fill");

    // Container must be pinned to the full progress-bar track (inset-0 / w-full
    // / right-0) — never a shrink-to-fit `absolute left-0` box whose width
    // computes to 0 (CSS2.1 §10.3.7), collapsing the child % segments.
    expect(buffer.className).toMatch(/\b(inset-0|w-full)\b|\bright-0\b/);
    // Container must be transparent — the buffered segment children created by
    // updateBufferBar() (bg-gray-400) are the visible part.
    expect(buffer.className).not.toMatch(/\bbg-/);
  });

  it("BUG regression: forward seek shows only the future buffered segment (pre-seek past range dropped)", () => {
    renderPlayer();
    const buffer = screen.getByTestId("buffer-fill");

    setBuffered(
      [
        [0, 30],
        [500, 510],
      ],
      1000,
      505,
    );
    // Move the UI playhead to the seek target (the seek's timeupdate precedes
    // the buffer redraw in the real flow) so the drop filters use the position
    // the fill shows, not the raw clock.
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 505, duration: 1000 });
    });
    act(() => {
      fakeController._emit("progress");
    });

    // Pre-seek [0,30] ends before currentTime=505 -> dropped entirely; [500,510]
    // spans the playhead -> rendered with its head pulled back 2% (to 48.5%)
    // under the fill's round cap; the fill covers [0,505] above it, so only
    // [505,510] is visible.
    expect(buffer.childElementCount).toBe(1);
    expect((buffer.children[0] as HTMLElement).style.left).toBe("48.5%");
    expect((buffer.children[0] as HTMLElement).style.width).toBe("2.5%");
  });

  it("BUG regression: a fully-past buffered range is dropped while a range straddling the playhead renders from its range start", () => {
    renderPlayer();
    const buffer = screen.getByTestId("buffer-fill");

    setBuffered(
      [
        [0, 100],
        [200, 300],
      ],
      1000,
      250,
    );
    // Move the UI playhead to the seek target (the seek's timeupdate precedes
    // the buffer redraw in the real flow) so the drop filters use the position
    // the fill shows, not the raw clock.
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 250, duration: 1000 });
    });
    act(() => {
      fakeController._emit("progress");
    });

    // [0,100] ends before currentTime=250 -> dropped; [200,300] straddles the
    // playhead -> rendered from its own start (20% of duration 1000); the fill
    // covers [0,250] above it, so only [250,300] is visible.
    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    expect(seg.style.left).toBe("20%");
    expect(seg.style.width).toBe("10%");
  });

  it("clears the buffer bar when switching to a new track", () => {
    const { rerender } = renderPlayer();
    const buffer = screen.getByTestId("buffer-fill");

    setBuffered([[0, 300]]);
    act(() => {
      fakeController._emit("progress");
    });
    expect(buffer.childElementCount).toBe(1);

    rerender(
      <PlayerBar
        currentTrack={makeTrack({ id: "track-2" })}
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
      />,
    );
    expect(buffer.childElementCount).toBe(0);
  });

  it("unsubscribes the progress handler on unmount (no listener leak)", () => {
    const { unmount } = renderPlayer();
    expect(fakeController._handlers["progress"] ?? []).toHaveLength(1);

    unmount();

    expect(fakeController._handlers["progress"] ?? []).toHaveLength(0);
  });
});

describe("PlayerBar seek-drag", () => {
  beforeEach(() => {
    fakeController.seek.mockClear();
  });

  function dragBar() {
    const bar = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    const rect = {
      left: 0,
      right: 200,
      top: 0,
      bottom: 10,
      width: 200,
      height: 10,
      x: 0,
      y: 0,
      toJSON: () => {},
    } as DOMRect;
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(rect);
    return bar;
  }

  it("BUG regression: updates the time text live while dragging (not only on commit)", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });

    const bar = dragBar();
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    expect(screen.getByText("1:00")).toBeTruthy();

    act(() => {
      fireEvent.pointerMove(window, { clientX: 100, pointerId: 1 });
    });
    expect(screen.getByText("2:00")).toBeTruthy();

    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);
  });

  it("BUG regression: pointercancel commits the seek and removes all window drag listeners (no leak)", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });

    const bar = dragBar();
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    expect(fakeController.seek).not.toHaveBeenCalled();

    act(() => {
      fireEvent.pointerCancel(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);

    // Listeners removed — a late pointerup must not seek again.
    act(() => {
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
  });
});

describe("PlayerBar seek redraws buffer bar immediately (no empty blink)", () => {
  beforeEach(() => {
    fakeController.seek.mockClear();
    // seekRelative guards on duration <= 0 (metadata not loaded) — these
    // seek tests need a loaded duration or the seek is a deliberate no-op.
    fakeController.getDuration.mockReturnValue(240);
  });

  it("BUG regression: drag commit (pointerup) redraws the buffer bar synchronously after seek", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const buffer = screen.getByTestId("buffer-fill");

    setBuffered([[0, 300]]);
    act(() => {
      fakeController._emit("progress");
    });
    expect(buffer.childElementCount).toBe(1);

    const bar = buffer.parentElement as HTMLElement;
    const rect = {
      left: 0,
      right: 200,
      top: 0,
      bottom: 10,
      width: 200,
      height: 10,
      x: 0,
      y: 0,
      toJSON: () => {},
    } as DOMRect;
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(rect);
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });

    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);
    // Immediate redraw at seek time — the bar never flashes empty.
    expect(buffer.childElementCount).toBe(1);
  });
});

describe("PlayerBar error surface shared with the full-screen view (P2-12-6)", () => {
  it("reads the shared store error back into the banner (debug/store writes surface identically)", () => {
    renderPlayer();
    expect(screen.queryByText(en.player.format_error)).toBeNull();

    act(() => {
      usePlayerStore.getState().setErrorInfo({
        code: "format_error",
        message: "File lỗi định dạng, đang bỏ qua...",
      });
    });

    expect(screen.getByText(en.player.format_error)).toBeTruthy();
  });

  it("engine_closed renders its OWN translated copy, not the network one", () => {
    // Guards the code -> translation mapping in ErrorToast: without a branch
    // for engine_closed it would silently fall back to the raw Vietnamese
    // engine message instead of the localized player copy.
    renderPlayer();
    expect(screen.queryByText(en.player.engine_closed)).toBeNull();

    act(() => {
      usePlayerStore.getState().setErrorInfo({
        code: "engine_closed",
        message: "Không phát được bài hát này, hãy thử lại.",
      });
    });

    expect(screen.getByText(en.player.engine_closed)).toBeTruthy();
    expect(screen.queryByText(en.player.network_interrupted)).toBeNull();
  });
});

describe("PlayerBar debug player-error trigger (DEV only)", () => {
  const NETWORK_ERROR_TEXT = en.player.network_interrupted;

  it("shows the error banner when PLAYER_ERROR fires with a mapped code", () => {
    renderPlayer();
    expect(screen.queryByText(NETWORK_ERROR_TEXT)).toBeNull();

    act(() => {
      window.dispatchEvent(
        new CustomEvent(DEBUG_EVENTS.PLAYER_ERROR, {
          detail: {
            code: "network_interrupted",
            message: "Mạng không ổn định, đang thử lại...",
          },
        }),
      );
    });

    expect(screen.getByText(NETWORK_ERROR_TEXT)).toBeTruthy();
  });

  it("falls back to the raw message for an unmapped code", () => {
    renderPlayer();
    const rawMessage = "some unexpected failure";

    act(() => {
      window.dispatchEvent(
        new CustomEvent(DEBUG_EVENTS.PLAYER_ERROR, {
          detail: { code: "unknown_code", message: rawMessage },
        }),
      );
    });

    expect(screen.getByText(rawMessage)).toBeTruthy();
  });

  it("format_error renders the banner WITHOUT marking the track broken or tripping the storm guard", () => {
    usePlayerStore.setState({ currentTrack: makeTrack(), brokenTrackIds: [] });
    renderPlayer();

    const dispatchFormatError = () => {
      act(() => {
        window.dispatchEvent(
          new CustomEvent(DEBUG_EVENTS.PLAYER_ERROR, {
            detail: {
              code: "format_error",
              message: "File lỗi định dạng, đang bỏ qua...",
            },
          }),
        );
      });
    };

    dispatchFormatError();
    expect(screen.getByText(en.player.format_error)).toBeTruthy();
    expect(usePlayerStore.getState().brokenTrackIds).not.toContain("track-1");

    // 3 format_error dispatches through the debug channel — the storm
    // threshold — must NOT block auto-advance: the debug listener only sets
    // errorInfo, it never runs the audio.on("error") policy (now owned by
    // usePlayerPlaybackPolicy — its suite exercises the advance decision).
    dispatchFormatError();
    dispatchFormatError();
    expect(screen.queryByText(en.player.advance_stopped)).toBeNull();
    expect(guardAllowsAutoAdvance(Date.now())).toBe(true);
    expect(usePlayerStore.getState().brokenTrackIds).not.toContain("track-1");
  });

  it("does not crash when PLAYER_ERROR fires after unmount (listener cleaned up)", () => {
    const { unmount } = renderPlayer();
    unmount();

    expect(() => {
      act(() => {
        window.dispatchEvent(
          new CustomEvent(DEBUG_EVENTS.PLAYER_ERROR, {
            detail: { code: "format_error", message: "x" },
          }),
        );
      });
    }).not.toThrow();
  });
});

describe("PlayerBar manual transport actions reset the storm guard (Fix I parity)", () => {
  // R2.3: the engine-event policy tests (mark-broken, storm counting, the
  // advance decision, banner cooldown) moved to usePlayerPlaybackPolicy.test.ts.
  // What stays here is the UI-side parity contract: every MANUAL transport
  // entry point (button/keyboard) resets the shared guard at its wrapper, and
  // the reset clears the storm banner immediately (resetAdvanceGuard owns
  // that, shared with the moved policy).
  function tripAdvanceGuard(): void {
    resetAdvanceGuard();
    const now = Date.now();
    noteFormatError(now);
    noteFormatError(now);
    noteFormatError(now);
  }

  beforeEach(() => {
    usePlayerStore.setState({
      currentTrack: makeTrack(),
      isPlaying: true,
      brokenTrackIds: [],
    });
  });

  afterEach(() => {
    usePlayerStore.setState({
      currentTrack: null,
      isPlaying: false,
      brokenTrackIds: [],
    });
    vi.useRealTimers();
  });

  it("Fix I: manual retry (nút phát giữa khi đang có lỗi) reset guard", () => {
    usePlayerStore.setState({
      errorInfo: { code: "format_error", message: "boom" },
    });
    renderPlayer();

    tripAdvanceGuard();
    expect(guardAllowsAutoAdvance(Date.now())).toBe(false);

    // Nút trung tâm khi hasError → onRetry (retryCurrentTrack — replay, không
    // đọc lại restore time). Query theo aria-label (bền vững theo thứ tự DOM).
    const centerButton = screen.getByRole("button", { name: en.player.play });
    fireEvent.click(centerButton);
    expect(fakeController.playTrack).toHaveBeenCalledTimes(1);
    expect(guardAllowsAutoAdvance(Date.now())).toBe(true);
  });

  it("F8-3: manual retry clears the storm banner through the shared guard reset", () => {
    renderPlayer();

    tripAdvanceGuard();
    act(() => {
      usePlayerStore.setState({
        errorInfo: {
          code: "advance_stopped",
          message: "Drive is overloaded or locked — auto-playback paused.",
        },
      });
    });
    expect(screen.getByText(en.player.advance_stopped)).toBeTruthy();
    expect(guardAllowsAutoAdvance(Date.now())).toBe(false);

    // The retry button is the manual transport entry point now that keyboard
    // handling lives in the player command registry (its suite covers the
    // keyboard-path guard reset).
    const centerButton = screen.getByRole("button", { name: en.player.play });
    fireEvent.click(centerButton);

    expect(screen.queryByText(en.player.advance_stopped)).toBeNull();
    expect(guardAllowsAutoAdvance(Date.now())).toBe(true);
  });
});

describe("R3.5 — PlayerBar is observe-only (bridge effect removed)", () => {
  // The old bridge turned isPlaying/currentTrack/loadNonce prop changes into
  // engine commands. It is gone: every engine command now originates from the
  // intent layer at its commit point (usePlayerTrackPlayback / usePlayer).
  // These rerenders prove the UI no longer issues a second playTrack/pause per
  // flow (double-invocation guard) — restore-resume hint coverage moved to the
  // intent-layer tests.
  const props = (
    isPlaying: boolean,
    currentTrack: Track,
    loadNonce?: number,
  ): PlayerBarProps => ({
    currentTrack,
    isPlaying,
    ...(loadNonce !== undefined ? { loadNonce } : {}),
    onTogglePlay: vi.fn(),
    onNextTrack: vi.fn(),
    onPrevTrack: vi.fn(),
    playMode: "normal",
    onTogglePlayMode: vi.fn(),
    onExpandNowPlaying: vi.fn(),
    onSelectTrack: vi.fn(),
    isQueueOpen: false,
    onToggleQueue: vi.fn(),
  });

  beforeEach(() => {
    fakeController.playTrack.mockClear();
    fakeController.pause.mockClear();
  });

  it("isPlaying/currentTrack/loadNonce changes never issue engine commands", () => {
    const track = makeTrack();
    const { rerender } = render(<PlayerBar {...props(false, track)} />);

    rerender(<PlayerBar {...props(true, track, 1)} />);
    rerender(<PlayerBar {...props(false, track, 2)} />);
    rerender(<PlayerBar {...props(true, makeTrack({ id: "track-2" }), 3)} />);

    expect(fakeController.playTrack).not.toHaveBeenCalled();
    expect(fakeController.pause).not.toHaveBeenCalled();
  });
});

describe("PlayerBar favorite (heart) button", () => {
  it("checks favorite status for the current track and renders the heart button (not liked)", async () => {
    renderPlayer();
    const btn = await screen.findByRole("button", {
      name: en.player.add_favorite,
    });
    expect(btn).toBeTruthy();
    expect(isFavorite).toHaveBeenCalledWith("track-1");
  });

  it("shows the liked state (remove aria-label + filled class) when isFavorite resolves true", async () => {
    isFavorite.mockResolvedValue(true);
    renderPlayer();
    const btn = await screen.findByRole("button", {
      name: en.player.remove_favorite,
    });
    expect(btn.className).toContain("text-brand-text");
  });

  it("calls addFavorite and flips to liked on click when not liked", async () => {
    renderPlayer();
    const btn = await screen.findByRole("button", {
      name: en.player.add_favorite,
    });
    fireEvent.click(btn);
    await screen.findByRole("button", { name: en.player.remove_favorite });
    expect(addFavorite).toHaveBeenCalledTimes(1);
    expect(addFavorite).toHaveBeenCalledWith(
      expect.objectContaining({ id: "track-1" }),
    );
    expect(removeFavorite).not.toHaveBeenCalled();
  });

  it("calls removeFavorite on click when already liked", async () => {
    isFavorite.mockResolvedValue(true);
    renderPlayer();
    const btn = await screen.findByRole("button", {
      name: en.player.remove_favorite,
    });
    fireEvent.click(btn);
    await screen.findByRole("button", { name: en.player.add_favorite });
    expect(removeFavorite).toHaveBeenCalledTimes(1);
    expect(removeFavorite).toHaveBeenCalledWith("track-1");
    expect(addFavorite).not.toHaveBeenCalled();
  });

  it("re-checks favorite status when the track id changes", async () => {
    const { rerender } = renderPlayer();
    await screen.findByRole("button", { name: en.player.add_favorite });
    isFavorite.mockClear();

    rerender(
      <PlayerBar
        currentTrack={makeTrack({ id: "track-2" })}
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
      />,
    );
    await screen.findByRole("button", { name: en.player.add_favorite });
    expect(isFavorite).toHaveBeenCalledWith("track-2");
  });

  it("re-checks the current track when favorites-updated fires elsewhere (no stale heart)", async () => {
    renderPlayer();
    await screen.findByRole("button", { name: en.player.add_favorite });
    isFavorite.mockClear();
    isFavorite.mockResolvedValue(true);

    act(() => {
      window.dispatchEvent(new CustomEvent(FAVORITES_UPDATED_EVENT));
    });

    expect(isFavorite).toHaveBeenCalledWith("track-1");
    await screen.findByRole("button", { name: en.player.remove_favorite });
  });

  it("drops an in-flight favorites-updated re-check when the track changed (no cross-track heart race)", async () => {
    const { rerender } = renderPlayer();
    await screen.findByRole("button", { name: en.player.add_favorite });
    let resolveStale!: (liked: boolean) => void;
    isFavorite.mockImplementation((trackId: string) =>
      trackId === "track-1"
        ? new Promise<boolean>((res) => {
            resolveStale = res;
          })
        : Promise.resolve(false),
    );

    // favorites-updated fires while track-1 is still current → the re-check
    // starts and its response is held in flight.
    act(() => {
      window.dispatchEvent(new CustomEvent(FAVORITES_UPDATED_EVENT));
    });
    expect(resolveStale).toBeTypeOf("function");

    // The user moves on to track-2 while the track-1 re-check is pending.
    isFavorite.mockClear();
    rerender(
      <PlayerBar
        currentTrack={makeTrack({ id: "track-2" })}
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
      />,
    );
    await screen.findByRole("button", { name: en.player.add_favorite });

    // When the LATE track-1 response finally lands, it must NOT flip
    // track-2's heart (track-2 was never favorited — the old fixed
    // `() => false` stale-check let the stale `true` through here).
    await act(async () => {
      resolveStale(true);
      await Promise.resolve();
    });

    expect(
      screen.queryByRole("button", { name: en.player.remove_favorite }),
    ).toBeNull();
    expect(
      screen.queryByRole("button", { name: en.player.add_favorite }),
    ).not.toBeNull();
  });

  it("does not crash when favorites-updated fires with no current track", async () => {
    const { rerender } = renderPlayer();
    await screen.findByRole("button", { name: en.player.add_favorite });
    isFavorite.mockClear();

    rerender(
      <PlayerBar
        currentTrack={null}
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
      />,
    );

    expect(() => {
      act(() => {
        window.dispatchEvent(new CustomEvent(FAVORITES_UPDATED_EVENT));
      });
    }).not.toThrow();
    expect(isFavorite).not.toHaveBeenCalled();
  });

  it("ignores a second click while the first toggle is still in flight (no duplicate add)", async () => {
    let resolveAdd: (() => void) | undefined;
    addFavorite.mockImplementationOnce(
      () =>
        new Promise<void>((res) => {
          resolveAdd = res;
        }),
    );
    renderPlayer();
    const btn = await screen.findByRole("button", {
      name: en.player.add_favorite,
    });

    fireEvent.click(btn);
    fireEvent.click(btn);

    expect(addFavorite).toHaveBeenCalledTimes(1);
    act(() => {
      resolveAdd?.();
    });
    await screen.findByRole("button", { name: en.player.remove_favorite });
  });

  it("resets the toggle guard after completion so the next click can remove", async () => {
    renderPlayer();
    const btn = await screen.findByRole("button", {
      name: en.player.add_favorite,
    });
    fireEvent.click(btn);
    await screen.findByRole("button", { name: en.player.remove_favorite });
    expect(addFavorite).toHaveBeenCalledTimes(1);

    const removeBtn = screen.getByRole("button", {
      name: en.player.remove_favorite,
    });
    fireEvent.click(removeBtn);
    await screen.findByRole("button", { name: en.player.add_favorite });
    expect(removeFavorite).toHaveBeenCalledTimes(1);
    expect(removeFavorite).toHaveBeenCalledWith("track-1");
  });
});

describe("PlayerBar seekbar hover preview (tooltip + buffer preview + thumb idle)", () => {
  const BAR_WIDTH = 200;

  function mockBarRect() {
    const bar = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    const rect = {
      left: 0,
      right: BAR_WIDTH,
      top: 0,
      bottom: 10,
      width: BAR_WIDTH,
      height: 10,
      x: 0,
      y: 0,
      toJSON: () => {},
    } as DOMRect;
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(rect);
    return bar;
  }

  function hoverAt(bar: HTMLElement, clientX: number) {
    // Separate acts: React commits the pointerenter state (tooltip mounts)
    // before the first pointermove reads it — same ordering as real events.
    act(() => {
      fireEvent.pointerEnter(bar, { pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(bar, { clientX, pointerId: 1 });
    });
  }

  beforeEach(() => {
    fakeController.seek.mockClear();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows a tooltip with the duration at the hovered position and follows pointer moves", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const bar = mockBarRect();

    expect(screen.queryByTestId("seek-tooltip")).toBeNull();
    hoverAt(bar, 50); // 25% of 240s = 1:00
    expect(screen.getByTestId("seek-tooltip").textContent).toBe("1:00");

    act(() => {
      fireEvent.pointerMove(bar, { clientX: 100, pointerId: 1 });
    });
    expect(screen.getByTestId("seek-tooltip").textContent).toBe("2:00");
  });

  it("does not show the tooltip while the duration is 0 (metadata not loaded)", () => {
    renderPlayer();
    const bar = mockBarRect();
    hoverAt(bar, 100);
    expect(screen.queryByTestId("seek-tooltip")).toBeNull();
  });

  it("clamps the tooltip to the VIEWPORT so it can never be cut off at a window edge", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const bar = mockBarRect();
    // Half the tooltip's fallback width — the centred box overhangs its anchor
    // by this much on each side, so the anchor may never come closer than this
    // to either window edge.
    const halfWidth = 22;

    hoverAt(bar, 0); // raw anchor at the far-left edge -> clamped inward
    const tooltip = screen.getByTestId("seek-tooltip");
    expect(Number.parseFloat(tooltip.style.left)).toBeGreaterThanOrEqual(
      halfWidth,
    );
    expect(tooltip.textContent).toBe("0:00");

    act(() => {
      fireEvent.pointerMove(bar, { clientX: BAR_WIDTH, pointerId: 1 });
    });
    // The guarantee is now the WINDOW's edges, not the bar's: a bar that spans
    // the window has its 100% anchor exactly on the window edge, so the label
    // is allowed to sit at the bar's end as long as it stays on screen.
    expect(Number.parseFloat(tooltip.style.left)).toBeLessThanOrEqual(
      window.innerWidth - halfWidth,
    );
    expect(tooltip.textContent).toBe("4:00");
  });

  it("hides tooltip and buffer preview and returns the thumb to idle on pointerleave", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const bar = mockBarRect();
    hoverAt(bar, 150);

    expect(screen.getByTestId("seek-tooltip")).toBeTruthy();
    expect(screen.getByTestId("seek-thumb").className).toContain("opacity-100");

    act(() => {
      fireEvent.pointerLeave(bar, { pointerId: 1 });
    });

    expect(screen.queryByTestId("seek-tooltip")).toBeNull();
    expect(screen.queryByTestId("buffer-preview")).toBeNull();
    expect(screen.getByTestId("seek-thumb").className).toContain("opacity-0");
  });

  it("keeps the thumb hidden while idle and shows it on hover", () => {
    renderPlayer();
    expect(screen.getByTestId("seek-thumb").className).toContain("opacity-0");

    // Slice A: the thumb only shows for a seekable track (duration > 0).
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const bar = mockBarRect();
    act(() => {
      fireEvent.pointerEnter(bar, { pointerId: 1 });
    });

    expect(screen.getByTestId("seek-thumb").className).toContain("opacity-100");
  });

  it("shows the thumb immediately on pointerdown even without hover", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });

    expect(screen.getByTestId("seek-thumb").className).toContain("opacity-100");

    // Complete the drag so the window listeners are removed (no leak into
    // later tests in this file).
    act(() => {
      fireEvent.pointerUp(window, { clientX: 50, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
  });

  it("keeps the thumb visible while dragging and the tooltip does not break the drag", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerEnter(bar, { pointerId: 1 });
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    expect(screen.getByTestId("seek-thumb").className).toContain("opacity-100");

    act(() => {
      fireEvent.pointerMove(bar, { clientX: 100, pointerId: 1 });
    });
    expect(screen.getByTestId("seek-tooltip").className).toContain(
      "pointer-events-none",
    );

    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);
  });

  it("shows the buffer preview from the UI playhead to the hovered position when hovering ahead", () => {
    renderPlayer();
    // The playhead the preview must start at is the LAST timeupdate value —
    // the same one the blue fill is showing. The raw media clock
    // (getCurrentTime) may be up to ~200ms ahead of it while playing, so the
    // test feeds the playhead through the same channel as the fill.
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 10, duration: 100 });
    });
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // left includes the 2% negative-head pad (10-2 = 8 → clamp n/a here);
    // the padded strip hides under the fill drawn on top.
    expect(preview.style.left).toBe("8%");
    expect(preview.style.width).toBe("67%");
  });

  it("does not show the buffer preview when hovering before the playhead", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 50, duration: 100 });
    });
    const bar = mockBarRect();

    hoverAt(bar, 50); // 25% < playhead 50%

    expect(screen.getByTestId("buffer-preview").style.width).toBe("0%");
  });

  it("starts the preview at the last UI playhead when paused (no timeupdate drift)", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 30, duration: 100 });
    });
    // No further timeupdate (paused) — the preview must keep using the last
    // emitted playhead instead of drifting to the raw media clock.
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // 30% playhead with the 2% negative-head pad → head at 28%.
    expect(preview.style.left).toBe("28%");
    expect(preview.style.width).toBe("47%");
  });

  it("starts the preview at the drag position after a seek drag", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 200 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 100, pointerId: 1 }); // 50%
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // 50% drag position with the 2% negative-head pad → head at 48%.
    expect(preview.style.left).toBe("48%");
    expect(preview.style.width).toBe("27%");
  });

  it("starts the preview at the restored playhead when no timeupdate has fired", () => {
    renderPlayer({
      currentTrack: makeTrack({ restoreTime: 40, restoreDuration: 100 }),
    });
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // 40% restored playhead with the 2% negative-head pad → head at 38%.
    expect(preview.style.left).toBe("38%");
    expect(preview.style.width).toBe("37%");
  });

  it("BUG regression: buffer preview keeps only a small right corner (rounded-r-sm) so it reads as a continuous buffer run, not a round dot", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 10, duration: 100 });
    });
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // The preview tail matches the buffered segment's small right corner
    // (rounded-r-sm); the flat left edge joins the fill's convex cap at the
    // playhead — no round cap on the preview side of the seam.
    expect(preview.className).toContain("rounded-r-sm");
    expect(preview.className).not.toContain("rounded-l-full");
    expect(preview.className).not.toContain("rounded-full");
  });

  it("BUG regression: buffer preview sits inside the pill's overflow-hidden clip container", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 10, duration: 100 });
    });
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // The clip cuts the preview to the rail's rounded contour (the rail is the
    // shared 6px pill). It must NOT wrap the thumb: the thumb pokes out of the
    // track (translate-x-1/2) and would be cut by the clip.
    const clip = preview.parentElement as HTMLElement;
    expect(clip.className).toContain("overflow-hidden");
    expect(clip.className).toContain("rounded-full");
    expect(clip.contains(screen.getByTestId("seek-thumb"))).toBe(false);
  });

  it("BUG regression: preview head is padded 2% before the playhead (negative head, synced with bufferedRange)", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 40, duration: 100 });
    });
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // Flat head pulled back 2% (clamped >= 0) so it tucks UNDER the fill's
    // round cap — same negative-head design as the buffered segments; the
    // fill drawn on top covers the padded strip.
    expect(preview.style.left).toBe("38%");
    expect(preview.style.width).toBe("37%");
  });

  it("BUG regression: preview head pad clamps to 0 when the playhead is within 2% of the rail start", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 1, duration: 100 });
    });
    const bar = mockBarRect();

    hoverAt(bar, 150); // 75% of the bar

    const preview = screen.getByTestId("buffer-preview");
    // Clamped to the rail start: the clipper's rounded-full contour rounds
    // the flat head instead (segments behave identically from 0).
    expect(preview.style.left).toBe("0%");
    expect(preview.style.width).toBe("75%");
  });
});

describe("PlayerBar fill rounding at the buffer seam", () => {
  const BAR_WIDTH = 200;

  function mockBarRect() {
    const bar = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    const rect = {
      left: 0,
      right: BAR_WIDTH,
      top: 0,
      bottom: 10,
      width: BAR_WIDTH,
      height: 10,
      x: 0,
      y: 0,
      toJSON: () => {},
    } as DOMRect;
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(rect);
    return bar;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("BUG regression: fill is the shared full-pill (rounded-full, no per-side radius) at mid-track widths", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 50, duration: 100 });
    });

    const fill = screen.getByTestId("progress-fill");
    expect(fill.style.width).toBe("50%");
    // The rail is the 6px pill everywhere, so the fill is rounded ONLY as one
    // full-pill radius — never a 2px right corner, and never a conditional
    // toggle when the fill reaches the rail end.
    expect(fill.className).toContain("rounded-full");
    expect(fill.className).not.toContain("rounded-r-xs");
    expect(fill.className).not.toContain("rounded-r-full");
  });

  it("BUG regression: fill stays a full pill at the rail end (100%)", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 100, duration: 100 });
    });

    const fill = screen.getByTestId("progress-fill");
    expect(fill.style.width).toBe("100%");
    expect(fill.className).toContain("rounded-full");
    expect(fill.className).not.toContain("rounded-r-xs");
    expect(fill.className).not.toContain("rounded-r-full");
  });

  it("BUG regression: dragging the fill keeps the full-pill contour (drag path)", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: BAR_WIDTH, pointerId: 1 });
    });
    expect(screen.getByTestId("progress-fill").className).toContain(
      "rounded-full",
    );
    expect(screen.getByTestId("progress-fill").className).not.toContain(
      "rounded-r-xs",
    );

    act(() => {
      fireEvent.pointerUp(window, { clientX: BAR_WIDTH, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
  });

  it("BUG regression: restored session near 100% keeps the full-pill contour (restore path)", () => {
    renderPlayer({
      currentTrack: makeTrack({ restoreTime: 99.95, restoreDuration: 100 }),
    });

    const fill = screen.getByTestId("progress-fill");
    expect(fill.className).toContain("rounded-full");
    expect(fill.className).not.toContain("rounded-r-xs");
    expect(fill.className).not.toContain("rounded-r-full");
  });
});

describe("PlayerBar track cover in TrackInfo (full picture, no drplay://)", () => {
  let createObjectURLSpy: MockInstance<(obj: Blob | MediaSource) => string>;

  beforeEach(() => {
    mockedGetTrackMetadata.mockReset();
    useAuthStore.setState({ accessToken: "tok" });
    // jsdom does NOT implement URL.createObjectURL / revokeObjectURL (both
    // are undefined at runtime) — install observable spies so the blob URL
    // contract can be asserted.
    if (typeof URL.createObjectURL !== "function") {
      Object.defineProperty(URL, "createObjectURL", {
        configurable: true,
        writable: true,
        value: vi.fn(),
      });
    }
    if (typeof URL.revokeObjectURL !== "function") {
      Object.defineProperty(URL, "revokeObjectURL", {
        configurable: true,
        writable: true,
        value: vi.fn(),
      });
    }
    createObjectURLSpy = vi
      .spyOn(URL, "createObjectURL")
      .mockReturnValue("blob:mock-playerbar-cover");
    mockedGetTrackMetadata.mockResolvedValue({
      title: "Song",
      artist: "Artist",
      duration: 0,
      size: 0,
      pictureData: new Uint8Array([0x89, 0x50, 0x4e, 0x47]),
      pictureDataFull: new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8]),
      pictureFormat: "image/jpeg",
    } as never);
  });

  afterEach(() => {
    useAuthStore.setState({ accessToken: null });
    vi.restoreAllMocks();
  });

  it("renders the cover from the FULL picture bytes in the 48px track box (blob src, object-cover)", async () => {
    const { container } = renderPlayer();
    // TASK-3: no metadata request until the engine proves audio flows.
    await act(async () => {
      await Promise.resolve();
    });
    expect(mockedGetTrackMetadata).not.toHaveBeenCalled();
    emitFirstAudio("track-1");
    const img = await screen.findByAltText("Song");

    expect(img.getAttribute("src")).toBe("blob:mock-playerbar-cover");
    expect(img.className).toContain("object-cover");
    // The blob must be built from the FULL bytes (8), not the thumb (4).
    const blobArg = createObjectURLSpy.mock.calls[0]?.[0] as Blob;
    expect(blobArg).toBeInstanceOf(Blob);
    expect(blobArg.size).toBe(8);
    expect(blobArg.type).toBe("image/jpeg");
    expect(mockedGetTrackMetadata).toHaveBeenCalledWith(
      "track-1",
      "tok",
      undefined,
      undefined,
      expect.any(Object),
      false,
      // B5: the player bar is the playback path.
      "playback",
    );
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
    expect(container.querySelector("img")).not.toBeNull();
  });

  it("keeps the Music icon (no img) when metadata has no picture bytes", async () => {
    mockedGetTrackMetadata.mockResolvedValue({
      title: "Song",
      artist: "Artist",
      duration: 0,
      size: 0,
      pictureData: null,
      pictureDataFull: null,
      pictureFormat: undefined,
    } as never);
    const { container } = renderPlayer();
    emitFirstAudio("track-1");
    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });
    expect(container.querySelector("img")).toBeNull();
    expect(createObjectURLSpy).not.toHaveBeenCalled();
  });

  it("drops to the icon when the cover blob image errors (corrupt bytes)", async () => {
    const { container } = renderPlayer();
    emitFirstAudio("track-1");
    const img = await screen.findByAltText("Song");
    expect(img.getAttribute("src")).toBe("blob:mock-playerbar-cover");

    expect(() => fireEvent.error(img)).not.toThrow();

    expect(container.querySelector("img")).toBeNull();
    expect(createObjectURLSpy).toHaveBeenCalledTimes(1);
  });

  it("re-fetches metadata when the current track changes (cover follows the new track)", async () => {
    const { rerender } = renderPlayer();
    emitFirstAudio("track-1");
    await screen.findByAltText("Song");
    mockedGetTrackMetadata.mockClear();

    rerender(
      <PlayerBar
        currentTrack={makeTrack({ id: "track-2", title: "Song 2" })}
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
      />,
    );

    // TASK-3: the NEW track's own proof, not the previous track's event.
    emitFirstAudio("track-2");
    await screen.findByAltText("Song 2");
    expect(mockedGetTrackMetadata).toHaveBeenCalledWith(
      "track-2",
      "tok",
      undefined,
      undefined,
      expect.any(Object),
      false,
      "playback",
    );
    expect(screen.queryByAltText("Song")).toBeNull();
  });
});

describe("PlayerBar TrackInfo folds fetched tags into the store (tags fix)", () => {
  const REAL_METADATA = {
    title: "Real Title",
    artist: "Real Artist",
    duration: 0,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    size: 1000,
    v: 8,
  };
  const PLACEHOLDER_METADATA = {
    title: "Song",
    artist: "Unknown Artist",
    duration: 0,
    durationEstimated: true,
    pictureData: null,
    pictureDataFull: null,
    size: 1000,
    v: 9,
  };

  beforeEach(() => {
    mockedGetTrackMetadata.mockReset();
    useAuthStore.setState({ accessToken: "tok" });
  });

  afterEach(() => {
    useAuthStore.setState({ accessToken: null });
    usePlayerStore.setState({ currentTrack: null });
    vi.restoreAllMocks();
  });

  it("BUG regression: real metadata (v:8) replaces the filename title and empty artist in the store", async () => {
    usePlayerStore.setState({
      currentTrack: makeTrack({ title: "Song", artist: "" }),
    });
    mockedGetTrackMetadata.mockResolvedValue({ ...REAL_METADATA });
    renderPlayer({ currentTrack: makeTrack({ title: "Song", artist: "" }) });
    emitFirstAudio("track-1");

    await waitFor(() => {
      expect(usePlayerStore.getState().currentTrack?.title).toBe("Real Title");
    });
    expect(usePlayerStore.getState().currentTrack?.artist).toBe("Real Artist");
  });

  it("BUG regression: the PlayerBar title/artist TEXT updates to the fetched metadata (store wired like App)", async () => {
    usePlayerStore.setState({
      currentTrack: makeTrack({ title: "Song", artist: "" }),
    });
    mockedGetTrackMetadata.mockResolvedValue({ ...REAL_METADATA });
    render(<StoreWiredPlayerBar />);
    emitFirstAudio("track-1");

    expect(await screen.findByText("Real Title")).toBeTruthy();
    expect(screen.getByText("Real Artist")).toBeTruthy();
  });

  it("BUG regression: a v:9 placeholder entry leaves the store untouched (same reference)", async () => {
    usePlayerStore.setState({
      currentTrack: makeTrack({ title: "Song", artist: "" }),
    });
    const initialTrack = usePlayerStore.getState().currentTrack;
    mockedGetTrackMetadata.mockResolvedValue({ ...PLACEHOLDER_METADATA });
    renderPlayer({ currentTrack: makeTrack({ title: "Song", artist: "" }) });
    emitFirstAudio("track-1");

    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });
    expect(usePlayerStore.getState().currentTrack).toBe(initialTrack);
  });

  it("BUG regression: real entry with artist 'Unknown Artist' applies the title but keeps the empty artist", async () => {
    usePlayerStore.setState({
      currentTrack: makeTrack({ title: "Song", artist: "" }),
    });
    mockedGetTrackMetadata.mockResolvedValue({
      ...REAL_METADATA,
      artist: "Unknown Artist",
    });
    renderPlayer({ currentTrack: makeTrack({ title: "Song", artist: "" }) });
    emitFirstAudio("track-1");

    await waitFor(() => {
      expect(usePlayerStore.getState().currentTrack?.title).toBe("Real Title");
    });
    expect(usePlayerStore.getState().currentTrack?.artist).toBe("");
  });

  it("BUG regression: abort on unmount skips setState and logs no error (stale-guard via AbortController)", async () => {
    usePlayerStore.setState({
      currentTrack: makeTrack({ title: "Song", artist: "" }),
    });
    const captureErrorSpy = vi.spyOn(errorLog, "captureError");
    let resolveFetch!: (value: never) => void;
    mockedGetTrackMetadata.mockReturnValue(
      new Promise<never>((resolve) => {
        resolveFetch = resolve;
      }),
    );
    const { unmount } = renderPlayer({
      currentTrack: makeTrack({ title: "Song", artist: "" }),
    });
    emitFirstAudio("track-1");
    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });
    unmount();
    resolveFetch({ ...REAL_METADATA } as never);
    await act(async () => {
      await Promise.resolve();
    });
    expect(captureErrorSpy).not.toHaveBeenCalled();
    expect(usePlayerStore.getState().currentTrack?.title).toBe("Song");
  });
});

// The play intent commits the new track to the store SYNCHRONOUSLY
// (usePlayerTrackPlayback), while the previous track's metadata read can still
// resolve before React flushes the TrackInfo re-render (and therefore before
// useEffect cleanup aborts that read). The resolved tags then belong to a file
// that is no longer current and must never be painted onto the new track.
describe("PlayerBar TrackInfo ignores metadata that lands after the track changed (stale race)", () => {
  const REAL_A = {
    title: "Title A",
    artist: "Artist A",
    duration: 0,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    size: 1000,
    v: 8,
  };

  beforeEach(() => {
    mockedGetTrackMetadata.mockReset();
    useAuthStore.setState({ accessToken: "tok" });
    usePlayerStore.setState({ currentTrack: null });
  });

  afterEach(() => {
    useAuthStore.setState({ accessToken: null });
    usePlayerStore.setState({ currentTrack: null });
    vi.restoreAllMocks();
  });

  it("D (diagnostic): a hanging read for the old track never pins its title on the new track", async () => {
    // Every read hangs: A's metadata is still in flight at the switch, and B's
    // own read never settles either (so the bar can only use B's prop values).
    mockedGetTrackMetadata.mockImplementation(() => new Promise(() => {}));
    const trackA = makeTrack({
      id: "video-1",
      title: "One Piece - 0055 - ...",
      artist: "Artist A",
      originalName: "One Piece - 0055 - ....mkv",
    });
    const trackB = makeTrack({
      id: "flac-241",
      title: "ok_241",
      artist: "",
      originalName: "ok_241.flac",
    });

    const { rerender } = renderPlayer({ currentTrack: trackA });
    // A's read is open (and never settles) when the app switches tracks.
    emitFirstAudio("video-1");
    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });

    rerender(
      <PlayerBar
        currentTrack={trackB}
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
      />,
    );

    expect(screen.queryByText("One Piece - 0055 - ...")).toBeNull();
    expect(screen.getByText("ok_241")).toBeTruthy();
    expect(screen.getByText("Unknown artist")).toBeTruthy();
  });

  it("R: metadata resolved for the previous track after the switch never writes the store", async () => {
    const trackA = makeTrack({
      id: "track-1",
      title: "Filename A",
      artist: "Artist A prop",
    });
    const trackB = makeTrack({
      id: "track-2",
      title: "Title B",
      artist: "Artist B",
    });
    usePlayerStore.setState({ currentTrack: trackA });

    let resolveA!: (value: never) => void;
    mockedGetTrackMetadata.mockReturnValueOnce(
      new Promise<never>((resolve) => {
        resolveA = resolve;
      }),
    );

    renderPlayer({ currentTrack: trackA });
    emitFirstAudio("track-1");
    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });

    // The play intent commits B to the store SYNCHRONOUSLY, and the superseded
    // read for A settles before React flushes the re-render whose effect
    // cleanup would abort it. One act block keeps that interleaving.
    await act(async () => {
      usePlayerStore.getState().setCurrentTrack(trackB);
      resolveA({ ...REAL_A } as never);
      await Promise.resolve();
      await Promise.resolve();
    });

    expect(usePlayerStore.getState().currentTrack?.title).toBe("Title B");
    expect(usePlayerStore.getState().currentTrack?.artist).toBe("Artist B");
    expect(screen.queryByText("Title A")).toBeNull();
    expect(screen.queryByText("Artist A")).toBeNull();
  });
});

// Some files in a folder carry a COPIED tag title (the same `common.title` on
// several different files). That title is not trustworthy for the file being
// played, so the bar keeps the filename-derived title. The heuristic compares
// against the CURRENT queue and the in-RAM metadata cache only.
describe("PlayerBar TrackInfo falls back to the filename for a copied tag title", () => {
  const COPIED_TITLE = "One Piece - 0055 - ...";
  const REAL_METADATA = {
    title: COPIED_TITLE,
    artist: "Some Artist",
    duration: 0,
    durationEstimated: false,
    pictureData: null,
    pictureDataFull: null,
    size: 1000,
    v: 8,
  };

  function seedSiblingEntry(title: string, v = 8) {
    metadataCache.set("flac-237", {
      title,
      artist: "Some Artist",
      duration: 0,
      durationEstimated: false,
      pictureData: null,
      pictureDataFull: null,
      size: 1000,
      v,
    });
  }

  beforeEach(() => {
    mockedGetTrackMetadata.mockReset();
    mockedGetTrackMetadata.mockResolvedValue({ ...REAL_METADATA });
    useAuthStore.setState({ accessToken: "tok" });
    metadataCache.clear();
  });

  afterEach(() => {
    useAuthStore.setState({ accessToken: null });
    metadataCache.clear();
    usePlayerStore.setState({
      currentTrack: null,
      originalQueue: [],
      playbackQueue: [],
    });
    vi.restoreAllMocks();
  });

  async function settleOneFetch() {
    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }

  it("drops the title when another file in the SAME folder already carries it", async () => {
    const track = makeTrack({
      id: "flac-241",
      title: "ok_241",
      artist: "",
      parentId: "F",
      originalName: "ok_241.flac",
    });
    const sibling = makeTrack({
      id: "flac-237",
      title: "ok_237",
      artist: "",
      parentId: "F",
      originalName: "ok_237.flac",
    });
    usePlayerStore.setState({
      currentTrack: track,
      originalQueue: [track, sibling],
    });
    seedSiblingEntry(COPIED_TITLE);

    renderPlayer({ currentTrack: track });
    emitFirstAudio("flac-241");
    await settleOneFetch();

    expect(usePlayerStore.getState().currentTrack?.title).toBe("ok_241");
    expect(screen.getByText("ok_241")).toBeTruthy();
    expect(screen.queryByText(COPIED_TITLE)).toBeNull();
  });

  it("applies the title when the same-title file lives in a DIFFERENT folder", async () => {
    const track = makeTrack({
      id: "flac-241",
      title: "ok_241",
      artist: "",
      parentId: "F",
      originalName: "ok_241.flac",
    });
    const otherFolder = makeTrack({
      id: "flac-237",
      title: "ok_237",
      artist: "",
      parentId: "G",
      originalName: "ok_237.flac",
    });
    usePlayerStore.setState({
      currentTrack: track,
      originalQueue: [track, otherFolder],
    });
    seedSiblingEntry(COPIED_TITLE);

    renderPlayer({ currentTrack: track });
    emitFirstAudio("flac-241");

    await waitFor(() => {
      expect(usePlayerStore.getState().currentTrack?.title).toBe(COPIED_TITLE);
    });
    expect(await screen.findByText(COPIED_TITLE)).toBeTruthy();
  });

  it("applies the title when the sibling has only a placeholder (v9) entry", async () => {
    const track = makeTrack({
      id: "flac-241",
      title: "ok_241",
      artist: "",
      parentId: "F",
      originalName: "ok_241.flac",
    });
    const sibling = makeTrack({
      id: "flac-237",
      title: "ok_237",
      artist: "",
      parentId: "F",
      originalName: "ok_237.flac",
    });
    usePlayerStore.setState({
      currentTrack: track,
      originalQueue: [track, sibling],
    });
    seedSiblingEntry(COPIED_TITLE, 9);

    renderPlayer({ currentTrack: track });
    emitFirstAudio("flac-241");

    await waitFor(() => {
      expect(usePlayerStore.getState().currentTrack?.title).toBe(COPIED_TITLE);
    });
  });

  it("applies the title when the only matching cache row is the file itself", async () => {
    const track = makeTrack({
      id: "flac-241",
      title: "ok_241",
      artist: "",
      parentId: "F",
      originalName: "ok_241.flac",
    });
    usePlayerStore.setState({ currentTrack: track, originalQueue: [track] });
    // The playing file's own row: never a confirming sibling.
    metadataCache.set("flac-241", {
      title: COPIED_TITLE,
      artist: "Some Artist",
      duration: 0,
      durationEstimated: false,
      pictureData: null,
      pictureDataFull: null,
      size: 1000,
      v: 8,
    });

    renderPlayer({ currentTrack: track });
    emitFirstAudio("flac-241");

    await waitFor(() => {
      expect(usePlayerStore.getState().currentTrack?.title).toBe(COPIED_TITLE);
    });
  });

  it("applies the title when the folder id is missing", async () => {
    const track = makeTrack({
      id: "flac-241",
      title: "ok_241",
      artist: "",
      originalName: "ok_241.flac",
    });
    const sibling = makeTrack({
      id: "flac-237",
      title: "ok_237",
      artist: "",
      originalName: "ok_237.flac",
    });
    usePlayerStore.setState({
      currentTrack: track,
      originalQueue: [track, sibling],
    });
    seedSiblingEntry(COPIED_TITLE);

    renderPlayer({ currentTrack: track });
    emitFirstAudio("flac-241");

    await waitFor(() => {
      expect(usePlayerStore.getState().currentTrack?.title).toBe(COPIED_TITLE);
    });
  });
});

// B9: TrackInfo used to read the token with useAuthStore.getState() — a
// snapshot taken at render. A rotated token never re-ran the fetch effect, so
// a 401-pinned placeholder survived the refresh. The token must be a reactive
// selector dep: a new token re-arms the fetch (with the NEW bearer).
describe("PlayerBar TrackInfo re-fetches when the access token rotates (B9)", () => {
  beforeEach(() => {
    mockedGetTrackMetadata.mockReset();
    mockedGetTrackMetadata.mockResolvedValue({
      title: "Song",
      artist: "Artist",
      duration: 0,
      durationEstimated: false,
      pictureData: null,
      pictureDataFull: null,
      size: 1000,
      v: 8,
    });
    useAuthStore.setState({ accessToken: "tok" });
  });

  afterEach(() => {
    useAuthStore.setState({ accessToken: null });
    usePlayerStore.setState({ currentTrack: null });
    vi.restoreAllMocks();
  });

  it("token rotation re-runs the fetch with the NEW token (no stale snapshot)", async () => {
    renderPlayer();
    emitFirstAudio("track-1");
    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });
    expect(mockedGetTrackMetadata.mock.calls[0]?.[1]).toBe("tok");

    act(() => {
      useAuthStore.setState({ accessToken: "tok-2" });
    });
    // The re-armed effect defers again (TASK-3), so the engine's proof for the
    // same track re-opens the gate. Without the reactive token the effect
    // would never re-run and this event would trigger nothing.
    emitFirstAudio("track-1");

    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(2);
    });
    expect(mockedGetTrackMetadata.mock.calls[1]?.[1]).toBe("tok-2");
  });
});

describe("PlayerBar deferred metadata (TASK-3: out of the first-byte window)", () => {
  beforeEach(() => {
    mockedGetTrackMetadata.mockReset();
    mockedGetTrackMetadata.mockResolvedValue({
      title: "Song",
      artist: "Artist",
      duration: 0,
      size: 1000,
      pictureData: null,
      pictureDataFull: null,
      v: 8,
    } as never);
    useAuthStore.setState({ accessToken: "tok" });
  });

  afterEach(() => {
    useAuthStore.setState({ accessToken: null });
    usePlayerStore.setState({ currentTrack: null });
    vi.restoreAllMocks();
  });

  it("commit -> NO metadata request at all (the 1.5MB head read must not race mpv's first byte)", async () => {
    renderPlayer();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
      await Promise.resolve();
    });
    expect(mockedGetTrackMetadata).not.toHaveBeenCalled();
  });

  it("first-audio -> the request fires once, for THIS track", async () => {
    renderPlayer();
    emitFirstAudio("track-1");
    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });
    expect(mockedGetTrackMetadata).toHaveBeenCalledWith(
      "track-1",
      "tok",
      undefined,
      undefined,
      expect.any(Object),
      false,
      "playback",
    );
  });

  it("another track's first-audio does not open this track's gate", async () => {
    renderPlayer();
    emitFirstAudio("some-other-track");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mockedGetTrackMetadata).not.toHaveBeenCalled();
  });

  it("track switch before first-audio: the OLD track never fetches, the new one does on its own proof", async () => {
    const { rerender } = renderPlayer();
    rerender(
      <PlayerBar
        currentTrack={makeTrack({ id: "track-2", title: "Song 2" })}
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
      />,
    );
    emitFirstAudio("track-2");
    await waitFor(() => {
      expect(mockedGetTrackMetadata).toHaveBeenCalledTimes(1);
    });
    expect(mockedGetTrackMetadata.mock.calls.map((call) => call[0])).toEqual([
      "track-2",
    ]);
  });

  it("a late first-audio of the REPLACED track does not fetch it either", async () => {
    const { rerender } = renderPlayer();
    rerender(
      <PlayerBar
        currentTrack={makeTrack({ id: "track-2", title: "Song 2" })}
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
      />,
    );
    emitFirstAudio("track-1");
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
    expect(mockedGetTrackMetadata).not.toHaveBeenCalled();
  });
});

describe("PlayerBar queue toggle lives in the MoreMenu", () => {
  it("forwards isQueueOpen + onToggleQueue to the MoreMenu (no standalone queue button)", () => {
    const onToggleQueue = vi.fn();
    const { rerender } = renderPlayer({ isQueueOpen: false, onToggleQueue });

    const more = screen.getByTestId("playerbar-more-menu");
    expect(more.getAttribute("data-queue-open")).toBe("false");
    expect(more.getAttribute("data-queue-toggle")).toBe("true");
    // The "Play Queue" label lives inside the real menu, never as a bar button.
    expect(screen.queryByRole("button", { name: en.queue.open })).toBeNull();

    fireEvent.click(more);
    expect(onToggleQueue).toHaveBeenCalledTimes(1);

    rerender(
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
        isQueueOpen={true}
        onToggleQueue={onToggleQueue}
      />,
    );

    expect(more.getAttribute("data-queue-open")).toBe("true");
  });
});

describe("PlayerBar volume drag + mute (P2-01-3, P2-01-4)", () => {
  function volumeBar() {
    const bar = screen.getByTestId("volume-bar");
    const rect = {
      left: 0,
      right: 200,
      top: 0,
      bottom: 10,
      width: 200,
      height: 10,
      x: 0,
      y: 0,
      toJSON: () => {},
    } as DOMRect;
    vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(rect);
    return bar;
  }

  it("BUG regression: dragging while muted unmutes the engine (toggleMute) and applies the volume", () => {
    renderPlayer();
    fakeController.isMuted.mockReturnValue(true);
    const bar = volumeBar();
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });

    expect(fakeController.toggleMute).toHaveBeenCalledTimes(1);
    expect(fakeController.setVolume).toHaveBeenLastCalledWith(0.25);
  });

  it("BUG regression: the unmute toggle fires once per drag (idempotent across moves)", () => {
    renderPlayer();
    fakeController.isMuted.mockReturnValue(true);
    const bar = volumeBar();
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    expect(fakeController.toggleMute).toHaveBeenCalledTimes(1);

    // Engine is now unmuted — later moves in the same drag must not toggle again.
    fakeController.isMuted.mockReturnValue(false);
    act(() => {
      fireEvent.pointerMove(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.toggleMute).toHaveBeenCalledTimes(1);
    expect(fakeController.setVolume).toHaveBeenLastCalledWith(0.5);
  });

  it("dragging to 0 while muted does NOT unmute", () => {
    renderPlayer();
    fakeController.isMuted.mockReturnValue(true);
    const bar = volumeBar();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 0, pointerId: 1 });
    });

    expect(fakeController.toggleMute).not.toHaveBeenCalled();
    expect(fakeController.setVolume).toHaveBeenLastCalledWith(0);
  });

  it("a foreign pointer cannot drive the drag (owner pointerId only)", () => {
    renderPlayer();
    const bar = volumeBar();
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    expect(fakeController.setVolume).toHaveBeenLastCalledWith(0.25);

    act(() => {
      fireEvent.pointerMove(window, { clientX: 150, pointerId: 2 });
    });
    expect(fakeController.setVolume).toHaveBeenLastCalledWith(0.25);

    act(() => {
      fireEvent.pointerMove(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.setVolume).toHaveBeenLastCalledWith(0.5);
  });

  it("BUG regression: pointercancel ends the drag (no stuck active state, no leaked listeners)", () => {
    renderPlayer();
    const bar = volumeBar();
    const fill = bar.firstElementChild as HTMLElement;

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    expect(fill.className).toContain("!bg-brand-primary");

    act(() => {
      fireEvent.pointerCancel(window, { clientX: 100, pointerId: 1 });
    });
    expect(fill.className).not.toContain("!bg-brand-primary");

    const calls = fakeController.setVolume.mock.calls.length;
    act(() => {
      fireEvent.pointerMove(window, { clientX: 150, pointerId: 1 });
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 1 });
    });
    expect(fakeController.setVolume.mock.calls.length).toBe(calls);
  });

  it("R1.4: remount rehydrates volume/mute from the engine (logout→login)", () => {
    // Engine keeps volume/mute across release(); the slider must read them
    // back at mount instead of resetting to its 1/false defaults.
    fakeController.getVolume.mockReturnValue(0.4);
    fakeController.isMuted.mockReturnValue(true);
    const first = renderPlayer();
    const fill = (): HTMLElement =>
      screen.getByTestId("volume-bar").firstElementChild as HTMLElement;
    expect(fill().style.width).toBe("0%"); // muted engine → empty bar

    first.unmount();
    fakeController.isMuted.mockReturnValue(false); // re-login: engine still at 0.4
    renderPlayer();
    expect(fill().style.width).toBe("40%");
  });

  it("BUG regression: unmounting mid-drag removes the volume drag's window listeners (no leak)", () => {
    const addSpy = vi.spyOn(window, "addEventListener");
    const removeSpy = vi.spyOn(window, "removeEventListener");
    const { unmount } = renderPlayer();
    const bar = volumeBar();
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });

    // Identity of the listeners VolumeSlider registered on pointerdown — the
    // SeekBar's own unmount cleanup removes ITS listeners too, so asserting a
    // bare removeEventListener call would pass without the volume fix.
    const volumeMoveListener = addSpy.mock.calls.find(
      ([type]) => type === "pointermove",
    )?.[1];
    const volumeFinishListener = addSpy.mock.calls.find(
      ([type]) => type === "pointerup",
    )?.[1];
    expect(volumeMoveListener).toBeTruthy();

    removeSpy.mockClear();
    unmount();

    expect(removeSpy).toHaveBeenCalledWith("pointermove", volumeMoveListener);
    expect(removeSpy).toHaveBeenCalledWith("pointerup", volumeFinishListener);
    expect(removeSpy).toHaveBeenCalledWith(
      "pointercancel",
      volumeFinishListener,
    );
    addSpy.mockRestore();
    removeSpy.mockRestore();
  });
});

describe("TransportControls accessible names (P2-01-7 + P2-12-1 parity)", () => {
  it("labels the four icon-only transport buttons when idle", () => {
    renderPlayer({ isPlaying: false });

    expect(screen.getByRole("button", { name: en.player.prev })).toBeTruthy();
    expect(screen.getByRole("button", { name: en.player.next })).toBeTruthy();
    expect(screen.getByRole("button", { name: en.player.play })).toBeTruthy();
    expect(
      screen.getByRole("button", { name: en.player.play_mode }),
    ).toBeTruthy();
  });

  it("swaps the play button name to Pause while playing", () => {
    renderPlayer({ isPlaying: true });

    expect(screen.queryByRole("button", { name: en.player.play })).toBeNull();
    expect(screen.getByRole("button", { name: en.player.pause })).toBeTruthy();
  });
});

describe("PlayerBar seek row (in-flow read-out line above the content row)", () => {
  /** The bar's row 1: the wrapper that owns the seek row's top pad. */
  function seekRow(root: HTMLElement): HTMLElement {
    const row = root.querySelector<HTMLElement>(
      '[data-testid="playerbar-seek-row"]',
    );
    if (row === null) {
      throw new Error("PlayerBar seek row not found");
    }
    return row;
  }

  it("T7: the seek row is IN FLOW with a top pad, and the rail stays the shared pill", () => {
    const { container } = renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });

    const root = container.firstElementChild as HTMLElement;
    const row = seekRow(root);
    const rowClasses = row.className.split(" ");
    const rootClasses = root.className.split(" ");
    const rail = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    const railClasses = rail.className.split(" ");

    // Row 1 is the bar's own read-out line, but it is a FLOW child now: the
    // bar reserves the height and the line gets its own top pad. The old
    // `absolute inset-x-0 top-0` pin (which overlapped the content above the
    // bar) is exactly what this design replaced.
    expect(row.contains(rail)).toBe(true);
    expect(rootClasses).toContain("flex-col");
    expect(rowClasses).toContain("pt-1.5");
    expect(rowClasses).toContain("shrink-0");
    for (const pinned of [
      "absolute",
      "inset-x-0",
      "top-0",
      "left-0",
      "right-0",
    ]) {
      expect(rowClasses).not.toContain(pinned);
    }

    // The rail itself is untouched: the shared 6px pill, no hover growth.
    expect(railClasses).toContain("h-1.5");
    expect(railClasses).toContain("rounded-full");
    expect(railClasses).not.toContain("hover:h-1.5");
    expect(railClasses).not.toContain("transition-[height]");

    // The rail is in flow, so it keeps the roomy two-sided hit area; the
    // downward-only pad belongs to VideoPlayerBar's `variant="top"` rail,
    // which sits on an edge.
    expect(railClasses).toContain("before:-inset-y-[9px]");
    expect(railClasses).not.toContain("before:top-0");

    // Elapsed — rail — total on ONE vertical axis: the labels are centred
    // against the rail (the previous design top-aligned them against an edge).
    const innerRow = rail.parentElement as HTMLElement;
    const innerClasses = innerRow.className.split(" ");
    expect(innerClasses).toContain("items-center");
    expect(innerClasses).not.toContain("items-start");
    expect(innerClasses).not.toContain("absolute");
    expect(innerClasses).toContain("gap-3");
    expect(innerRow.firstElementChild).toBe(screen.getByTestId("seek-elapsed"));
    expect(innerRow.lastElementChild).toBe(screen.getByTestId("seek-total"));

    // Both labels are visible and carry the bar's own read-out paint: white in
    // the dark theme, gray in the light one (the bar's surface is WHITE there,
    // so a white label would vanish).
    for (const id of ["seek-elapsed", "seek-total"] as const) {
      const classes = screen.getByTestId(id).className.split(" ");
      expect(classes).not.toContain("hidden");
      expect(classes).toContain("text-gray-500");
      expect(classes).toContain("dark:text-white");
      expect(classes).toContain("leading-none");
    }
  });

  it("T7c: the taller bar pays for the seek row, so the content row keeps its 79px", () => {
    const { container } = renderPlayer();
    const root = container.firstElementChild as HTMLElement;
    const row = contentRow(root);
    const rootClasses = root.className.split(" ");

    // Height arithmetic (no top border on the root):
    //   h-[98px] = 18px seek row + 80px content row
    //   18px seek row = pt-1.5 (6px) + the labels' `leading-none` line (12px)
    // With the 1px top border removed, the content row grows from 79px to
    // 80px while the bar's total height stays 98px.
    expect(rootClasses).toContain("h-[98px]");
    expect(rootClasses).not.toContain("h-20");
    expect(rootClasses).toContain("flex-col");
    // The old `relative` stays: it is not load-bearing for the seek row any
    // more, but descendants (and the inline error surface) may rely on the
    // bar being a positioned ancestor.
    expect(rootClasses).toContain("relative");
    expect(rootClasses).not.toContain("justify-center");
    expect(row.className.split(" ")).toContain("flex-1");
    // The seek row is the row that carries the extra height, never the
    // content row.
    expect(seekRow(root).className.split(" ")).toContain("pt-1.5");
  });

  it("T7b: the seek row precedes the transport row in the DOM, and neither label lives in TransportControls", () => {
    const { container } = renderPlayer();
    const root = container.firstElementChild as HTMLElement;
    const row = contentRow(root);
    const play = screen.getByRole("button", { name: en.player.play });
    const transport = play.parentElement as HTMLElement;

    // Order matters: the seekbar row is the bar's FIRST line, the transport
    // row comes after it (the rejected d1f499cc pushed the labels below).
    expect(root.children[0]).toBe(seekRow(root));
    expect(root.children[1]).toBe(row);
    expect(seekRow(root).contains(screen.getByTestId("seek-elapsed"))).toBe(
      true,
    );
    expect(row.contains(transport)).toBe(true);

    // The read-out is the bar's own line, NOT a child of the transport group.
    expect(transport.contains(screen.getByTestId("seek-elapsed"))).toBe(false);
    expect(transport.contains(screen.getByTestId("seek-total"))).toBe(false);
    expect(transport.contains(screen.getByRole("slider"))).toBe(false);
  });
});

describe("PlayerBar buffering display identity (R2.1 — stale-track misattribution)", () => {
  // R2.3: the error/ended/play identity cases moved to
  // usePlayerPlaybackPolicy.test.ts together with the policy they guard; this
  // component keeps the identity filter on its display-only buffering
  // subscription.
  // Window under test: the store already points at the new track (B,
  // "track-1") while the engine is still finishing the old one (A,
  // "stale-track"). A's buffering must not spin B's loader.
  const stalePayload = { trackId: "stale-track", attempt: 1 };

  beforeEach(() => {
    loaderIcon.mockClear();
    pauseIcon.mockClear();
    usePlayerStore.setState({
      currentTrack: makeTrack(),
      isPlaying: true,
      brokenTrackIds: [],
      errorInfo: null,
    });
  });

  afterEach(() => {
    usePlayerStore.setState({
      currentTrack: null,
      isPlaying: false,
      brokenTrackIds: [],
      errorInfo: null,
      playMode: "normal",
    });
  });

  it("buffering of another track: never flips the current spinner", () => {
    renderPlayer({ isPlaying: true });

    act(() => {
      fakeController._emit("buffering", { isBuffering: true, ...stalePayload });
    });

    expect(loaderIcon).not.toHaveBeenCalled();
  });

  it("buffering of the current track: still promotes the spinner", () => {
    renderPlayer({ isPlaying: true });

    act(() => {
      fakeController._emit("buffering", {
        isBuffering: true,
        trackId: "track-1",
        attempt: 7,
      });
    });

    expect(loaderIcon).toHaveBeenCalled();
  });

  // UPDATED CONTRACT (U2 + engine pause/stall fix): the transport spinner
  // follows the ENGINE's signal — the single source of truth for "the engine
  // is waiting" (its startup loader is up for the whole load window, until
  // the playback chain is confirmed). The engine never raises it while the
  // user paused (src/lib/mpvAudio.pauseStall.test.ts), so a paused track
  // shows the Pause icon, never a spinner.
  it("the engine's buffering signal alone spins (the engine is the only truth)", () => {
    renderPlayer({ isPlaying: false });

    act(() => {
      fakeController._emit("buffering", {
        isBuffering: true,
        trackId: "track-1",
        attempt: 7,
      });
    });

    expect(loaderIcon).toHaveBeenCalled();
    expect(pauseIcon).not.toHaveBeenCalled();
  });

  it("a buffering engine never shows the Pause icon (playback is not confirmed yet)", () => {
    renderPlayer({ isPlaying: true });
    // The first render (before the engine reported anything) may still show
    // the Pause icon; what matters is that the buffering signal takes over.
    pauseIcon.mockClear();

    act(() => {
      fakeController._emit("buffering", {
        isBuffering: true,
        trackId: "track-1",
        attempt: 7,
      });
    });

    expect(loaderIcon).toHaveBeenCalled();
    expect(pauseIcon).not.toHaveBeenCalled();
  });
});

describe("PlayerBar 3-column layout (playerbar-3-column-layout)", () => {
  it("T1: the content ROW is the 3-column grid and the bar root has no top border", () => {
    const { container } = renderPlayer();
    const root = container.firstElementChild as HTMLElement;
    const rootClasses = root.className.split(" ");
    const rowClasses = contentRow(root).className.split(" ");

    // Row 2 owns the three columns; row 1 is the seek read-out line above it.
    expect(rowClasses).toContain("grid");
    expect(rowClasses).toContain("grid-cols-[1fr_auto_1fr]");
    expect(rootClasses).not.toContain("border-t");
    expect(rootClasses).not.toContain("border-gray-200");
    expect(rootClasses).not.toContain("dark:border-white/10");
    expect(rootClasses).toContain("px-4");
    expect(rootClasses).toContain("flex-col");
    expect(rootClasses).not.toContain("justify-between");
  });

  it("T2: TransportControls is a 3-cell grid — Play is the middle (index 1) of exactly 3 cells", () => {
    renderPlayer();
    const play = screen.getByRole("button", { name: en.player.play });
    const prev = screen.getByRole("button", { name: en.player.prev });
    const next = screen.getByRole("button", { name: en.player.next });
    const mode = screen.getByRole("button", { name: en.player.play_mode });

    const transport = play.parentElement as HTMLElement;
    expect(transport.className).toContain("grid-cols-[1fr_auto_1fr]");
    expect(transport.children).toHaveLength(3);
    expect(transport.children[1]).toBe(play);
    const leftCell = transport.children[0] as HTMLElement;
    const rightCell = transport.children[2] as HTMLElement;
    // Cell 0 = [breakpoint placeholder][Like wrapper][prev];
    // cell 2 = [next][mode]. The Like slot mirrors the mode button's 40px
    // box so both 1fr cells stay the same width.
    expect(leftCell.lastElementChild).toBe(prev);
    expect(rightCell.children).toHaveLength(2);
    expect(rightCell.children[0]).toBe(next);
    expect((rightCell.children[1] as HTMLElement).contains(mode)).toBe(true);
  });

  it("T3: the content row keeps exactly 3 children mapped to the columns in order (TrackInfo | Play | Utilities)", () => {
    const { container } = renderPlayer();
    const row = contentRow(container.firstElementChild as HTMLElement);
    const play = screen.getByRole("button", { name: en.player.play });
    const more = screen.getByTestId("playerbar-more-menu");

    // 3 columns => the row itself must own them as a grid.
    expect(row.className).toContain("grid");
    expect(row.children).toHaveLength(3);
    const leftColumn = row.children[0] as HTMLElement;
    const middleColumn = row.children[1] as HTMLElement;
    const rightColumn = row.children[2] as HTMLElement;
    expect(leftColumn.contains(screen.getByText("Song"))).toBe(true);
    expect(middleColumn.contains(play)).toBe(true);
    expect(rightColumn.contains(more)).toBe(true);
  });

  it("T4: TrackInfo and VolumeSlider roots drop the old w-[30%] columns (grid tracks own the widths)", () => {
    renderPlayer();
    const trackInfoRoot = (
      screen.getByText("Song").closest('[role="button"]') as HTMLElement
    ).parentElement as HTMLElement;
    // The volume root is the VolumeSlider wrapper: rail → icon group → root.
    const volumeRoot = screen.getByTestId("volume-bar").parentElement
      ?.parentElement as HTMLElement;

    // Sanity: the climb landed on the real column roots before asserting widths.
    expect(trackInfoRoot.className).toContain("justify-start");
    expect(volumeRoot.className).toContain("justify-end");
    expect(trackInfoRoot.className).not.toContain("w-[30%]");
    expect(volumeRoot.className).not.toContain("w-[30%]");
  });
});

describe("PlayerBar refinements v4 (playerbar-refinements-v4)", () => {
  it("T8: play-mode button sits AFTER next inside the transport, not in the utility cluster", () => {
    const { container } = renderPlayer();
    const root = container.firstElementChild as HTMLElement;
    const utilityCluster = contentRow(root).children[2] as HTMLElement;
    const play = screen.getByRole("button", { name: en.player.play });
    const mode = screen.getByRole("button", { name: en.player.play_mode });
    const next = screen.getByRole("button", { name: en.player.next });

    const transport = play.parentElement as HTMLElement;
    expect(transport.contains(mode)).toBe(true);
    expect(utilityCluster.contains(mode)).toBe(false);

    const rightCell = transport.children[2] as HTMLElement;
    const order = Array.from(rightCell.querySelectorAll<HTMLElement>("button"));
    expect(order.indexOf(next)).toBeLessThan(order.indexOf(mode));
  });

  it("T9: Like moves into the transport's left cell — no TrackInfo gap-2/ml-4 group", async () => {
    renderPlayer();
    const heart = await screen.findByRole("button", {
      name: en.player.add_favorite,
    });
    const wrapper = heart.parentElement as HTMLElement;
    const leftCell = wrapper.parentElement as HTMLElement;
    const play = screen.getByRole("button", { name: en.player.play });
    const transport = play.parentElement as HTMLElement;

    expect(leftCell).toBe(transport.children[0]);
    expect(wrapper.className.split(" ")).toContain("w-10");
    expect(wrapper.className.split(" ")).toContain("h-10");
    expect(wrapper.className.split(" ")).toContain("hidden");
    expect(wrapper.className.split(" ")).toContain("lg:flex");
    expect(wrapper.className.split(" ")).not.toContain("ml-4");
    expect(wrapper.className.split(" ")).not.toContain("gap-2");
    // Both side cells use the same gap utilities, so Like→Prev gets the same
    // 24px gap as Next→Mode (0.75rem at base, 1.5rem at sm+).
    for (const cell of [leftCell, transport.children[2] as HTMLElement]) {
      expect(cell.className.split(" ")).toContain("gap-3");
      expect(cell.className.split(" ")).toContain("sm:gap-6");
    }
    expect(wrapper.contains(screen.getByTestId("playerbar-more-menu"))).toBe(
      false,
    );
  });

  it("T10: PlayerBar volume rail is 125px (w-[125px], no w-24/w-32) so the icon cluster hugs the right edge", () => {
    renderPlayer();
    const bar = screen.getByTestId("volume-bar");
    expect(bar.className).toContain("w-[125px]");
    expect(bar.className).not.toContain("w-24");
    expect(bar.className).not.toContain("w-32");
  });
});

describe("PlayerBar right cluster (playerbar-right-cluster)", () => {
  it("orders the utilities: volume → more (queue action lives inside the menu)", () => {
    const { container } = renderPlayer();
    const root = container.firstElementChild as HTMLElement;
    const utilityCluster = contentRow(root).children[2] as HTMLElement;
    const mode = screen.getByRole("button", { name: en.player.play_mode });
    const rail = screen.getByTestId("volume-bar");
    const more = screen.getByTestId("playerbar-more-menu");

    expect(utilityCluster.children).toHaveLength(2);
    expect(utilityCluster.firstElementChild?.contains(rail)).toBe(true);
    const nodes = Array.from(
      utilityCluster.querySelectorAll("button, [data-testid='volume-bar']"),
    );
    expect(nodes.indexOf(rail)).toBeLessThan(nodes.indexOf(more));
    expect(utilityCluster.lastElementChild?.contains(more)).toBe(true);
    // The play-mode button lives in the centre transport group.
    expect(utilityCluster.contains(mode)).toBe(false);
    // No standalone queue button anywhere in the bar.
    expect(screen.queryByRole("button", { name: en.queue.open })).toBeNull();
  });

  it("tightens the icon↔rail gap to 8px while the outer cluster keeps its 16px", () => {
    renderPlayer();
    const rail = screen.getByTestId("volume-bar");
    const iconGroup = rail.parentElement as HTMLElement;
    const outer = iconGroup.parentElement as HTMLElement;

    expect(iconGroup.className.split(" ")).toContain("gap-2");
    expect(iconGroup.className.split(" ")).not.toContain("gap-4");
    expect(outer.className.split(" ")).toContain("gap-4");
  });

  it("keeps the MoreMenu outside the volume icon group (direct sibling, outermost)", () => {
    const { container } = renderPlayer();
    const root = container.firstElementChild as HTMLElement;
    const utilityCluster = contentRow(root).children[2] as HTMLElement;
    const rail = screen.getByTestId("volume-bar");
    const iconGroup = rail.parentElement as HTMLElement;
    const more = screen.getByTestId("playerbar-more-menu");
    const moreWrapper = more.parentElement as HTMLElement;

    expect(iconGroup.contains(more)).toBe(false);
    expect(moreWrapper.parentElement).toBe(utilityCluster);
    expect(utilityCluster.lastElementChild).toBe(moreWrapper);
    expect(moreWrapper.className.split(" ")).toContain("hidden");
    expect(moreWrapper.className.split(" ")).toContain("lg:block");
    expect(moreWrapper.className.split(" ")).toContain("shrink-0");
  });

  it("keeps the rail hidden below xl in the regular PlayerBar", () => {
    renderPlayer();
    const rail = screen.getByTestId("volume-bar");

    expect(rail.className).toContain("hidden");
    expect(rail.className).toContain("xl:flex");
  });

  it("renders the MoreMenu as the regular track menu", () => {
    renderPlayer();
    const more = screen.getByTestId("playerbar-more-menu");
    expect(more.getAttribute("data-track-id")).toBe("track-1");
    expect(more.getAttribute("data-player-bar-mode")).toBe("true");
  });

  it("renders neither the MoreMenu nor the Like without a current track (40px slot stays)", () => {
    renderPlayer({ currentTrack: null });
    expect(screen.queryByTestId("playerbar-more-menu")).toBeNull();
    expect(
      screen.queryByRole("button", { name: en.player.add_favorite }),
    ).toBeNull();

    // The Like wrapper keeps its 40px slot even with no track, so the left
    // cell still mirrors the right one and Play stays centred.
    const play = screen.getByRole("button", { name: en.player.play });
    const transport = play.parentElement as HTMLElement;
    const leftCell = transport.children[0] as HTMLElement;
    const likeWrapper = leftCell.children[1] as HTMLElement;
    expect(likeWrapper.className.split(" ")).toContain("w-10");
    expect(likeWrapper.className.split(" ")).toContain("h-10");
    expect(likeWrapper.children).toHaveLength(0);
  });

  it("keeps the play-mode button wired and styled for an active mode", () => {
    const onTogglePlayMode = vi.fn();
    renderPlayer({ playMode: "shuffle", onTogglePlayMode });
    const mode = screen.getByRole("button", { name: en.player.play_mode });
    expect(mode.className).toContain("text-brand-text");
    fireEvent.click(mode);
    expect(onTogglePlayMode).toHaveBeenCalledTimes(1);
  });

  it("moves the Like out of the left column into the transport's leading cell", async () => {
    const { container } = renderPlayer();
    const row = contentRow(container.firstElementChild as HTMLElement);
    const leftColumn = row.children[0] as HTMLElement;
    const middleColumn = row.children[1] as HTMLElement;
    const heart = await screen.findByRole("button", {
      name: en.player.add_favorite,
    });

    expect(leftColumn.contains(heart)).toBe(false);
    expect(middleColumn.contains(heart)).toBe(true);
    expect(leftColumn.contains(screen.getByTestId("playerbar-more-menu"))).toBe(
      false,
    );
  });

  it("renders exactly ONE play-mode button", () => {
    renderPlayer();
    expect(
      screen.getAllByRole("button", { name: en.player.play_mode }),
    ).toHaveLength(1);
  });
});

describe("PlayerBar centre transport group (playerbar-transport-group)", () => {
  it("orders the centre group: Like → prev → play → next → play mode", async () => {
    renderPlayer();
    const play = screen.getByRole("button", { name: en.player.play });
    const heart = await screen.findByRole("button", {
      name: en.player.add_favorite,
    });
    const transport = play.parentElement as HTMLElement;
    const labels = Array.from(transport.querySelectorAll("button")).map((b) =>
      b.getAttribute("aria-label"),
    );
    expect(labels).toEqual([
      en.player.add_favorite,
      en.player.prev,
      en.player.play,
      en.player.next,
      en.player.play_mode,
    ]);
    // Like is the FIRST button in the transport (its leading cell).
    expect(transport.querySelector("button")).toBe(heart);
  });

  it("gives Like → Prev → Play → Next → Mode the same gap utilities", async () => {
    renderPlayer();
    const play = screen.getByRole("button", { name: en.player.play });
    const transport = play.parentElement as HTMLElement;
    const leftCell = transport.children[0] as HTMLElement;
    const rightCell = transport.children[2] as HTMLElement;
    const prev = screen.getByRole("button", { name: en.player.prev });
    const heart = await screen.findByRole("button", {
      name: en.player.add_favorite,
    });

    // The grid gap and both in-cell gaps are the same utilities, so every
    // visible gap in the group is identical (0.75rem, sm 1.5rem).
    expect(transport.className).toContain("gap-x-3");
    expect(transport.className).toContain("sm:gap-x-6");
    for (const cell of [leftCell, rightCell]) {
      expect(cell.className.split(" ")).toContain("gap-3");
      expect(cell.className.split(" ")).toContain("sm:gap-6");
    }
    // Left cell: [placeholder][Like wrapper][Prev]. The Like sits in the SAME
    // cell as Prev, so their gap is the cell's gap (no TrackInfo column away).
    expect(leftCell.contains(heart)).toBe(true);
    expect(leftCell.lastElementChild).toBe(prev);
    expect(rightCell.children).toHaveLength(2);
  });

  it("keeps Play the middle cell with symmetric 1fr sides (Like slot mirrors the mode button)", async () => {
    renderPlayer();
    const play = screen.getByRole("button", { name: en.player.play });
    const transport = play.parentElement as HTMLElement;
    const leftCell = transport.children[0] as HTMLElement;
    const rightCell = transport.children[2] as HTMLElement;

    expect(transport.children[1]).toBe(play);
    // jsdom has no layout: assert the structural symmetry instead. Below lg
    // the heart is hidden and an invisible 40px box fills its slot; from lg
    // the heart's wrapper is that same 40px box. The mode button is p-2 (8px)
    // + w-6 icon (24px) + p-2 = 40px, so the two 1fr cells measure equally.
    const placeholder = leftCell.children[0] as HTMLElement;
    const likeWrapper = leftCell.children[1] as HTMLElement;
    expect(placeholder.getAttribute("aria-hidden")).toBe("true");
    expect(placeholder.className.split(" ")).toContain("lg:hidden");
    expect(placeholder.className.split(" ")).toContain("w-10");
    expect(placeholder.className.split(" ")).toContain("h-10");
    expect(placeholder.querySelector("button")).toBeNull();

    await screen.findByRole("button", { name: en.player.add_favorite });
    expect(likeWrapper.className.split(" ")).toContain("hidden");
    expect(likeWrapper.className.split(" ")).toContain("lg:flex");
    expect(likeWrapper.className.split(" ")).toContain("w-10");
    expect(likeWrapper.className.split(" ")).toContain("h-10");
    expect(likeWrapper.children).toHaveLength(1);

    const mode = screen.getByRole("button", { name: en.player.play_mode });
    expect(mode.className).toContain("p-2");
    expect(rightCell.contains(mode)).toBe(true);
  });
});
