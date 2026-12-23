// @vitest-environment jsdom
/**
 * Integration: real NowPlayingOverlay + real NowPlayingView + real VideoSurface.
 *
 * Pins Phase 2's visible result: the native host stays alive through the open
 * AND close slides, per-frame `video_host_set_rect` tracks the moving video,
 * the fixed backdrop's evenodd hole follows the viewport-relative rect while
 * the stage hole stays <main>-relative, and the close slide hides the host
 * only at its final frame (or immediately under reduced motion / no WAAPI).
 *
 * Per-frame tracking is best effort, not frame-exact with WebView2.
 */
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";
import { NowPlayingOverlay } from "../NowPlayingOverlay";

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
vi.mock("../components/VideoPlayerBar", () => ({
  VideoPlayerBar: () => <div data-testid="video-player-bar" />,
}));

const VIDEO: Track = {
  id: "v",
  title: "Movie",
  artist: "",
  streamUrl: "/drive-stream/v",
  originalName: "Movie.mkv",
};

function baseProps() {
  return {
    isOpen: false,
    currentTrack: VIDEO,
    isPlaying: true,
    onTogglePlay: vi.fn(),
    onNextTrack: vi.fn(),
    onPrevTrack: vi.fn(),
    playMode: "normal" as const,
    onTogglePlayMode: vi.fn(),
    onBack: vi.fn(),
    token: "tok",
    isShellLocked: false,
  };
}

type AnimationStub = {
  cancel: ReturnType<typeof vi.fn>;
  onfinish: (() => void) | null;
  oncancel: (() => void) | null;
};
let animateMock: ReturnType<typeof vi.fn>;
let animations: AnimationStub[];
const originalAnimate = Object.getOwnPropertyDescriptor(
  Element.prototype,
  "animate",
);

/** Simulated viewport slide offset: the shell translates the video box AND
 *  <main> together; the fixed backdrop does not translate. */
const BASE_RECT = { left: 100, top: 100, width: 800, height: 450 };
let slideOffsetY = 800;
let reducedMotion = false;

function rect(
  left: number,
  top: number,
  width: number,
  height: number,
): DOMRect {
  return {
    left,
    top,
    width,
    height,
    right: left + width,
    bottom: top + height,
    x: left,
    y: top,
    toJSON: () => ({}),
  };
}

function rectCalls(): Array<Record<string, unknown>> {
  return (
    tauriMocks.invoke.mock.calls as unknown as Array<
      [string, Record<string, unknown>]
    >
  )
    .filter((call) => call[0] === "video_host_set_rect")
    .map((call) => call[1]);
}

function visibleCalls(): boolean[] {
  return (
    tauriMocks.invoke.mock.calls as unknown as Array<
      [string, Record<string, unknown>]
    >
  )
    .filter((call) => call[0] === "video_host_set_visible")
    .map((call) => call[1]["visible"] as boolean);
}

function lastRect(): Record<string, unknown> | undefined {
  const calls = rectCalls();
  return calls[calls.length - 1];
}

function holeVar(name: string): string {
  return document.documentElement.style.getPropertyValue(name);
}

function marked(): boolean {
  return document.documentElement.classList.contains("drplay-host-visible");
}

function backdrop(container: HTMLElement): HTMLElement | null {
  return container.querySelector<HTMLElement>(
    "[data-testid='drplay-slide-backdrop']",
  );
}

function bgLayer(container: HTMLElement): HTMLElement {
  const layer = container.querySelector<HTMLElement>(
    "[data-testid='drplay-player-bg']",
  );
  if (!layer) throw new Error("player background layer not rendered");
  return layer;
}

/** Let the component's rAF-coalesced measurement run. */
async function flushFrame(): Promise<void> {
  await act(async () => {
    await new Promise<void>((resolve) => {
      window.requestAnimationFrame(() => {
        resolve();
      });
    });
  });
}

async function prepareFirstFrame(): Promise<void> {
  storeState.currentTrack = { id: VIDEO.id, title: VIDEO.id };
  act(() => {
    audioMock._emit("buffering", {
      isBuffering: false,
      trackId: VIDEO.id,
      attempt: 1,
    });
  });
  await act(async () => {
    await Promise.resolve();
    for (const handler of eventMocks.handlers) handler();
  });
}

beforeEach(() => {
  tauriMocks.invoke.mockReset();
  tauriMocks.invoke.mockResolvedValue(undefined);
  eventMocks.handlers.length = 0;
  storeState.errorInfo = null;
  storeState.currentTrack = null;
  slideOffsetY = 800;
  reducedMotion = false;
  animations = [];
  animateMock = vi.fn(() => {
    const animation: AnimationStub = {
      cancel: vi.fn(),
      onfinish: null,
      oncancel: null,
    };
    animations.push(animation);
    return animation;
  });
  Element.prototype.animate = animateMock as unknown as Element["animate"];

  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(): void {}
      unobserve(): void {}
      disconnect(): void {}
    },
  );
  (window as unknown as { matchMedia: unknown }).matchMedia = (
    query: string,
  ) => ({
    matches: query.includes("prefers-reduced-motion") ? reducedMotion : false,
    media: query,
    addEventListener: () => {},
    removeEventListener: () => {},
  });
  Object.defineProperty(window, "devicePixelRatio", {
    value: 1,
    configurable: true,
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      if (this.tagName === "MAIN") return rect(0, slideOffsetY, 1024, 768);
      if (this.getAttribute("data-testid") === "video-surface") {
        return rect(
          BASE_RECT.left,
          BASE_RECT.top + slideOffsetY,
          BASE_RECT.width,
          BASE_RECT.height,
        );
      }
      return rect(0, 0, 0, 0);
    },
  );
});

afterEach(() => {
  cleanup();
  if (originalAnimate) {
    Object.defineProperty(Element.prototype, "animate", originalAnimate);
  } else {
    delete (Element.prototype as { animate?: unknown }).animate;
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "matchMedia");
});

describe("NowPlayingOverlay phase 2: video lives through the slide", () => {
  it("tracks per-frame rects during open AND close, keeps both holes aligned, hides only at the final frame", async () => {
    const { container, rerender } = render(
      <NowPlayingOverlay {...baseProps()} />,
    );
    await prepareFirstFrame();
    expect(backdrop(container)).toBeNull();
    expect(visibleCalls()).toEqual([false]);

    // OPEN: lifetime active immediately; backdrop present; host shown.
    rerender(<NowPlayingOverlay {...baseProps()} isOpen />);
    expect(visibleCalls()).toEqual([false, true]);
    expect(marked()).toBe(true);
    expect(backdrop(container)).not.toBeNull();
    expect(bgLayer(container).style.clipPath).toContain("polygon(evenodd");

    // Open slide frames: box moves up; stage hole stays <main>-relative while
    // the fixed backdrop hole follows viewport coordinates.
    slideOffsetY = 500;
    await flushFrame();
    expect(lastRect()).toEqual({ x: 100, y: 600, w: 800, h: 450 });
    expect(holeVar("--drplay-hole-t")).toBe("100px");
    expect(holeVar("--drplay-backdrop-hole-t")).toBe("600px");
    expect(holeVar("--drplay-backdrop-hole-b")).toBe("1050px");

    slideOffsetY = 200;
    await flushFrame();
    expect(lastRect()).toEqual({ x: 100, y: 300, w: 800, h: 450 });
    expect(holeVar("--drplay-backdrop-hole-t")).toBe("300px");
    expect(holeVar("--drplay-hole-t")).toBe("100px");

    // Open settles at rest: the settled rect is sent.
    slideOffsetY = 0;
    const openAnimation = animations[0];
    if (!openAnimation) throw new Error("no open animation");
    act(() => {
      openAnimation.onfinish?.();
    });
    await flushFrame();
    await flushFrame();
    expect(lastRect()).toEqual({ x: 100, y: 100, w: 800, h: 450 });
    expect(holeVar("--drplay-backdrop-hole-t")).toBe("100px");

    // CLOSE: raw isOpen false, but host lifetime stays active through the slide.
    rerender(<NowPlayingOverlay {...baseProps()} />);
    expect(visibleCalls()).toEqual([false, true]);
    expect(marked()).toBe(true);
    expect(backdrop(container)).not.toBeNull();
    const closeAnimation = animations[animations.length - 1];
    if (!closeAnimation) throw new Error("no close animation");

    slideOffsetY = 300;
    await flushFrame();
    expect(lastRect()).toEqual({ x: 100, y: 400, w: 800, h: 450 });
    expect(holeVar("--drplay-backdrop-hole-t")).toBe("400px");
    expect(holeVar("--drplay-hole-t")).toBe("100px");

    slideOffsetY = 800;
    await flushFrame();
    expect(lastRect()).toEqual({ x: 100, y: 900, w: 800, h: 450 });
    expect(holeVar("--drplay-backdrop-hole-t")).toBe("900px");
    // Still visible until the close animation ends.
    expect(visibleCalls()).toEqual([false, true]);

    act(() => {
      closeAnimation.onfinish?.();
    });
    // Final frame: host hidden once, marker off, backdrop gone.
    expect(visibleCalls()).toEqual([false, true, false]);
    expect(marked()).toBe(false);
    expect(backdrop(container)).toBeNull();

    // No per-frame work while genuinely inactive: a moved box with no
    // transition sends nothing.
    const settledCount = rectCalls().length;
    slideOffsetY = 400;
    await flushFrame();
    expect(rectCalls()).toHaveLength(settledCount);
  });

  it("reduced motion: close hides immediately with no close slide and no backdrop", async () => {
    reducedMotion = true;
    const { container, rerender } = render(
      <NowPlayingOverlay {...baseProps()} />,
    );
    await prepareFirstFrame();
    slideOffsetY = 0;
    rerender(<NowPlayingOverlay {...baseProps()} isOpen />);
    expect(visibleCalls()).toEqual([false, true]);
    expect(backdrop(container)).not.toBeNull();
    expect(animations).toHaveLength(0);

    rerender(<NowPlayingOverlay {...baseProps()} />);
    expect(visibleCalls()).toEqual([false, true, false]);
    expect(backdrop(container)).toBeNull();
    expect(marked()).toBe(false);
  });

  it("no WAAPI: close hides immediately with no close slide and no backdrop", async () => {
    delete (Element.prototype as { animate?: unknown }).animate;
    const { container, rerender } = render(
      <NowPlayingOverlay {...baseProps()} />,
    );
    await prepareFirstFrame();
    slideOffsetY = 0;
    rerender(<NowPlayingOverlay {...baseProps()} isOpen />);
    expect(visibleCalls()).toEqual([false, true]);
    expect(backdrop(container)).not.toBeNull();

    rerender(<NowPlayingOverlay {...baseProps()} />);
    expect(visibleCalls()).toEqual([false, true, false]);
    expect(backdrop(container)).toBeNull();
    expect(marked()).toBe(false);
  });

  it("rapid open -> close -> open keeps the video alive; a stale close finish cannot hide it", async () => {
    const { container, rerender } = render(
      <NowPlayingOverlay {...baseProps()} />,
    );
    await prepareFirstFrame();
    slideOffsetY = 0;

    rerender(<NowPlayingOverlay {...baseProps()} isOpen />);
    rerender(<NowPlayingOverlay {...baseProps()} />);
    const closeAnimation = animations[animations.length - 1];
    if (!closeAnimation) throw new Error("no close animation");
    expect(visibleCalls()).toEqual([false, true]);

    rerender(<NowPlayingOverlay {...baseProps()} isOpen />);
    expect(visibleCalls()).toEqual([false, true]);
    expect(marked()).toBe(true);
    expect(backdrop(container)).not.toBeNull();

    act(() => {
      closeAnimation.onfinish?.();
    });
    expect(visibleCalls()).toEqual([false, true]);
    expect(marked()).toBe(true);
    expect(backdrop(container)).not.toBeNull();
  });
});
