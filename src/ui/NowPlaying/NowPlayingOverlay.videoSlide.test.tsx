// @vitest-environment jsdom
/**
 * S4 integration: real NowPlayingOverlay + real NowPlayingView + real VideoSurface.
 *
 * Composition mode (native DComp host handles the slide): one start IPC and one
 * end IPC per slide, the render-thread video base rect stays at its RESTING
 * position (measured DOM rect minus the ancestor slide transform), NO per-frame
 * `video_host_set_rect` churn while the panel slides, the stage hole stays
 * <main>-relative, and there is no fixed backdrop DOM.
 *
 * Windowed fallback (start command returns false): Phase 2 per-frame translated
 * rect tracking keeps working.
 *
 * PiP: no native slide on the main composition host.
 */
import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";
import {
  NowPlayingOverlay,
  parseTranslateYDip,
  OVERLAY_SLIDE_LEAD_MS,
} from "../NowPlayingOverlay";
import {
  resetVideoHostSlideState,
  VIDEO_HOST_COMMANDS,
} from "../../lib/videoHost";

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
  startTime: number | null;
  target: Element;
  keyframes: Keyframe[];
  options: KeyframeAnimationOptions | undefined;
};
let animateMock: ReturnType<typeof vi.fn>;
let animations: AnimationStub[];
const originalAnimate = Object.getOwnPropertyDescriptor(
  Element.prototype,
  "animate",
);

/** Simulated viewport slide offset: the shell translates the video box AND
 *  <main> together (the fixed backdrop is gone). */
const BASE_RECT = { left: 100, top: 100, width: 800, height: 450 };
const VIEWPORT_HEIGHT = 800;
let slideOffsetY = VIEWPORT_HEIGHT;
let reducedMotion = false;
let nativeHandled = true;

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

function invokeCalls(command: string): Array<Record<string, unknown>> {
  return (
    tauriMocks.invoke.mock.calls as unknown as Array<
      [string, Record<string, unknown>]
    >
  )
    .filter((call) => call[0] === command)
    .map((call) => call[1]);
}

function rectCalls(): Array<Record<string, unknown>> {
  return invokeCalls(VIDEO_HOST_COMMANDS.setRect);
}

function visibleCalls(): boolean[] {
  return invokeCalls(VIDEO_HOST_COMMANDS.setVisible).map(
    (args) => args["visible"] as boolean,
  );
}

function slideStarts(): Array<Record<string, unknown>> {
  return invokeCalls(VIDEO_HOST_COMMANDS.slideStart);
}

function slideEnds(): Array<Record<string, unknown>> {
  return invokeCalls(VIDEO_HOST_COMMANDS.slideEnd);
}

function lastRect(): Record<string, unknown> | undefined {
  const calls = rectCalls();
  return calls[calls.length - 1];
}

function holeVar(name: string): string {
  return document.documentElement.style.getPropertyValue(name);
}

function curtainVar(): string {
  return document.documentElement.style.getPropertyValue(
    "--drplay-curtain-top",
  );
}

function curtainAnimations(): AnimationStub[] {
  return animations.filter((animation) =>
    animation.target.classList.contains("drplay-curtain-shell"),
  );
}

function panelAnimations(): AnimationStub[] {
  return animations.filter(
    (animation) =>
      animation.target.getAttribute("data-testid") ===
      "drplay-now-playing-shell",
  );
}

const AUDIO_TRACK: Track = {
  id: "a",
  title: "Song",
  artist: "",
  streamUrl: "/drive-stream/a",
  originalName: "Song.mp3",
};

function marked(): boolean {
  return document.documentElement.classList.contains("drplay-host-visible");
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

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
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
  resetVideoHostSlideState();
  document.documentElement.style.removeProperty("--drplay-curtain-top");
  document.documentElement.classList.remove("drplay-host-visible");
  tauriMocks.invoke.mockReset();
  tauriMocks.invoke.mockImplementation((command: string) => {
    if (command === VIDEO_HOST_COMMANDS.slideStart) {
      return Promise.resolve(nativeHandled);
    }
    if (command === VIDEO_HOST_COMMANDS.slideEnd) {
      return Promise.resolve(nativeHandled);
    }
    return Promise.resolve(undefined);
  });
  eventMocks.handlers.length = 0;
  storeState.errorInfo = null;
  storeState.currentTrack = null;
  slideOffsetY = VIEWPORT_HEIGHT;
  reducedMotion = false;
  nativeHandled = true;
  animations = [];
  animateMock = vi.fn(function (
    this: Element,
    keyframes: Keyframe[],
    options?: KeyframeAnimationOptions,
  ) {
    const animation: AnimationStub = {
      cancel: vi.fn(),
      onfinish: null,
      oncancel: null,
      startTime: null,
      target: this,
      keyframes,
      options,
    };
    animations.push(animation);
    return animation;
  });
  Element.prototype.animate = animateMock as unknown as Element["animate"];
  Object.defineProperty(window, "innerHeight", {
    value: VIEWPORT_HEIGHT,
    configurable: true,
    writable: true,
  });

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
      // The fixed inset-0 Now Playing shell: its translated top edge is the
      // curtain boundary (CSS px == DIP).
      if (this.getAttribute("data-testid") === "drplay-now-playing-shell") {
        return rect(0, slideOffsetY, 1024, VIEWPORT_HEIGHT);
      }
      return rect(0, 0, 0, 0);
    },
  );
});

afterEach(() => {
  cleanup();
  resetVideoHostSlideState();
  if (originalAnimate) {
    Object.defineProperty(Element.prototype, "animate", originalAnimate);
  } else {
    delete (Element.prototype as { animate?: unknown }).animate;
  }
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, "matchMedia");
  Object.defineProperty(window, "innerHeight", {
    value: 768,
    configurable: true,
    writable: true,
  });
});

describe("parseTranslateYDip", () => {
  it("parses pixel and percentage translate values and rejects junk", () => {
    expect(parseTranslateYDip("0px 300px", 800)).toBe(300);
    expect(parseTranslateYDip("0 50%", 800)).toBe(400);
    expect(parseTranslateYDip("none", 800)).toBeNull();
    expect(parseTranslateYDip("0px", 800)).toBeNull();
    expect(parseTranslateYDip("0px calc(1px)", 800)).toBeNull();
  });
});

describe("S4 composition mode: native slide + resting base rect freeze", () => {
  it("open: one start IPC, WAAPI, resting rect only, no per-frame IPC, end snaps to 0", async () => {
    const { container, rerender } = render(
      <NowPlayingOverlay {...baseProps()} />,
    );
    await prepareFirstFrame();
    expect(
      container.querySelector("[data-testid='drplay-slide-backdrop']"),
    ).toBeNull();
    expect(visibleCalls()).toEqual([false]);

    // OPEN
    rerender(<NowPlayingOverlay {...baseProps()} isOpen />);
    expect(visibleCalls()).toEqual([false, true]);
    expect(marked()).toBe(true);
    expect(curtainVar()).toBe(`${String(VIEWPORT_HEIGHT)}px`);
    expect(
      container.querySelector("[data-testid='drplay-slide-backdrop']"),
    ).toBeNull();
    expect(bgLayer(container).style.clipPath).toContain("polygon(evenodd");

    // start IPC payload: open from viewport height to 0, 280ms, shared future
    // absolute begin time.
    expect(slideStarts()).toEqual([
      {
        direction: "open",
        fromDip: VIEWPORT_HEIGHT,
        toDip: 0,
        durationMs: 280,
        beginTimeEpochMs: expect.any(Number) as number,
      },
    ]);
    await flushMicrotasks();

    // Resting base rect (box - <main> origin): 100,100 (NOT translated 100,900).
    expect(lastRect()).toEqual({ x: 100, y: 100, w: 800, h: 450 });
    expect(holeVar("--drplay-hole-t")).toBe("100px");
    expect(holeVar("--drplay-backdrop-hole-t")).toBe("");

    // Mid-slide DOM movement: composition freeze = no per-frame rect IPC.
    const restingCount = rectCalls().length;
    slideOffsetY = 500;
    await flushFrame();
    await flushFrame();
    expect(rectCalls()).toHaveLength(restingCount);
    expect(holeVar("--drplay-hole-t")).toBe("100px");
    // Curtain tracks the panel top every frame (hide fraction 1 - top/H) with
    // no extra IPC.
    expect(curtainVar()).toBe("500px");

    // Open lands at rest: finish -> end IPC snaps slide_parent to 0; settled
    // rect is identical (deduped) and size unchanged.
    slideOffsetY = 0;
    const openAnimation = panelAnimations()[0];
    if (!openAnimation) throw new Error("no open animation");
    let slideEndsAtTransitionEnd = -1;
    const onTransitionEnd = (): void => {
      slideEndsAtTransitionEnd = slideEnds().length;
    };
    window.addEventListener("transitionend", onTransitionEnd);
    act(() => {
      openAnimation.onfinish?.();
    });
    window.removeEventListener("transitionend", onTransitionEnd);
    // The snap invoke ran synchronously BEFORE transitionend was dispatched.
    expect(slideEndsAtTransitionEnd).toBe(1);
    await flushMicrotasks();
    await flushFrame();
    expect(slideEnds()).toEqual([{ offsetDip: 0 }]);
    expect(lastRect()).toEqual({ x: 100, y: 100, w: 800, h: 450 });
    expect(holeVar("--drplay-hole-t")).toBe("100px");
    expect(curtainVar()).toBe("0px");

    // CLOSE: host lifetime stays active through the close slide.
    rerender(<NowPlayingOverlay {...baseProps()} />);
    expect(visibleCalls()).toEqual([false, true]);
    expect(marked()).toBe(true);
    expect(curtainVar()).toBe("0px");
    expect(
      container.querySelector("[data-testid='drplay-slide-backdrop']"),
    ).toBeNull();
    expect(slideStarts()).toHaveLength(2);
    expect(slideStarts()[1]).toEqual({
      direction: "close",
      fromDip: 0,
      toDip: VIEWPORT_HEIGHT,
      durationMs: 280,
      beginTimeEpochMs: expect.any(Number) as number,
    });
    await flushMicrotasks();
    const closeFreezeCount = rectCalls().length;

    // Mid-slide DOM movement: still frozen; curtain follows the panel top.
    slideOffsetY = 300;
    await flushFrame();
    await flushFrame();
    expect(rectCalls()).toHaveLength(closeFreezeCount);
    expect(curtainVar()).toBe("300px");

    // Close lands off-screen: finish snaps native slide to viewport height and
    // the final settled rect is sent once on the settle frame.
    slideOffsetY = VIEWPORT_HEIGHT;
    const closeAnimation = panelAnimations()[1];
    if (!closeAnimation) throw new Error("no close animation");
    act(() => {
      closeAnimation.onfinish?.();
    });
    expect(visibleCalls()).toEqual([false, true, false]);
    expect(marked()).toBe(false);
    expect(curtainVar()).toBe(`${String(VIEWPORT_HEIGHT)}px`);
    expect(
      container.querySelector("[data-testid='drplay-slide-backdrop']"),
    ).toBeNull();
    await flushMicrotasks();
    await flushFrame();
    expect(slideEnds()).toEqual([
      { offsetDip: 0 },
      { offsetDip: VIEWPORT_HEIGHT },
    ]);
    expect(lastRect()).toEqual({ x: 100, y: 900, w: 800, h: 450 });

    // No per-frame work while genuinely inactive after the settle frame.
    const settledCount = rectCalls().length;
    slideOffsetY = 400;
    await flushFrame();
    await flushFrame();
    expect(rectCalls()).toHaveLength(settledCount);
    expect(curtainVar()).toBe(`${String(VIEWPORT_HEIGHT)}px`);
  });

  it("rapid open -> close -> open continues from current DOM translate and replaces the native animation", async () => {
    const { rerender } = render(<NowPlayingOverlay {...baseProps()} />);
    await prepareFirstFrame();
    slideOffsetY = 0;

    rerender(<NowPlayingOverlay {...baseProps()} isOpen />);
    expect(curtainVar()).toBe(`${String(VIEWPORT_HEIGHT)}px`);
    await flushMicrotasks();
    // The open animation is mid-flight at translateY 300px.
    const styleMock = (translate: string): CSSStyleDeclaration =>
      ({
        translate,
        getPropertyValue: () => "",
      }) as unknown as CSSStyleDeclaration;
    const computedSpy = vi
      .spyOn(window, "getComputedStyle")
      .mockReturnValue(styleMock("0px 300px"));

    slideOffsetY = 300;
    rerender(<NowPlayingOverlay {...baseProps()} />);
    expect(slideStarts()).toHaveLength(2);
    expect(slideStarts()[1]).toEqual({
      direction: "close",
      fromDip: 300,
      toDip: VIEWPORT_HEIGHT,
      durationMs: 280,
      beginTimeEpochMs: expect.any(Number) as number,
    });
    expect(animateMock).toHaveBeenCalledTimes(2);
    const closeKeyframes = (
      animateMock.mock.calls as unknown as Array<
        [Keyframe[], KeyframeAnimationOptions]
      >
    )[1]?.[0];
    expect(closeKeyframes).toEqual([
      { translate: "0px 300px" },
      { translate: "0 100%" },
    ]);
    // The curtain starts from the superseded slide's current offset.
    expect(curtainVar()).toBe("300px");
    // Superseded cancel must not send an end snap that would kill the new slide.
    await flushMicrotasks();
    expect(slideEnds()).toEqual([]);

    // Rapid reopen from the close slide's current computed offset.
    computedSpy.mockReturnValue(styleMock("0px 500px"));
    slideOffsetY = 500;
    rerender(<NowPlayingOverlay {...baseProps()} isOpen />);
    expect(slideStarts()).toHaveLength(3);
    expect(slideStarts()[2]).toEqual({
      direction: "open",
      fromDip: 500,
      toDip: 0,
      durationMs: 280,
      beginTimeEpochMs: expect.any(Number) as number,
    });
    expect(curtainVar()).toBe("500px");
    await flushMicrotasks();
    expect(slideEnds()).toEqual([]);

    // A stale finish from the superseded close animation cannot hide the host
    // or clobber/stop the new slide's curtain tracker.
    const staleClose = panelAnimations()[1];
    if (!staleClose) throw new Error("no close animation");
    act(() => {
      staleClose.onfinish?.();
    });
    expect(marked()).toBe(true);
    expect(visibleCalls()).toEqual([false, true]);
    expect(curtainVar()).toBe("500px");
    slideOffsetY = 200;
    await flushFrame();
    expect(curtainVar()).toBe("200px");
  });

  it("reduced motion: no WAAPI, one snap IPC, no start IPC, final state correct", async () => {
    reducedMotion = true;
    const { container, rerender } = render(
      <NowPlayingOverlay {...baseProps()} />,
    );
    await prepareFirstFrame();

    slideOffsetY = 0;
    rerender(<NowPlayingOverlay {...baseProps()} isOpen />);
    expect(animations).toHaveLength(0);
    expect(slideStarts()).toEqual([]);
    expect(slideEnds()).toEqual([{ offsetDip: 0 }]);
    expect(visibleCalls()).toEqual([false, true]);
    expect(curtainVar()).toBe("0px");
    expect(
      container.querySelector("[data-testid='drplay-slide-backdrop']"),
    ).toBeNull();
    // No rAF loop in reduced motion: a moving shell rect cannot change the var.
    slideOffsetY = 400;
    await flushFrame();
    expect(curtainVar()).toBe("0px");

    slideOffsetY = VIEWPORT_HEIGHT;
    rerender(<NowPlayingOverlay {...baseProps()} />);
    expect(animations).toHaveLength(0);
    expect(slideEnds()).toEqual([
      { offsetDip: 0 },
      { offsetDip: VIEWPORT_HEIGHT },
    ]);
    expect(visibleCalls()).toEqual([false, true, false]);
    expect(marked()).toBe(false);
    expect(curtainVar()).toBe(`${String(VIEWPORT_HEIGHT)}px`);
    slideOffsetY = 200;
    await flushFrame();
    expect(curtainVar()).toBe(`${String(VIEWPORT_HEIGHT)}px`);
    expect(
      container.querySelector("[data-testid='drplay-slide-backdrop']"),
    ).toBeNull();
  });

  it("no WAAPI: snap IPC and immediate hide on close, no backdrop", async () => {
    delete (Element.prototype as { animate?: unknown }).animate;
    const { container, rerender } = render(
      <NowPlayingOverlay {...baseProps()} />,
    );
    await prepareFirstFrame();
    slideOffsetY = 0;
    rerender(<NowPlayingOverlay {...baseProps()} isOpen />);
    expect(slideStarts()).toEqual([]);
    expect(slideEnds()).toEqual([{ offsetDip: 0 }]);
    expect(curtainVar()).toBe("0px");

    slideOffsetY = VIEWPORT_HEIGHT;
    rerender(<NowPlayingOverlay {...baseProps()} />);
    expect(visibleCalls()).toEqual([false, true, false]);
    expect(marked()).toBe(false);
    expect(curtainVar()).toBe(`${String(VIEWPORT_HEIGHT)}px`);
    expect(slideEnds()).toEqual([
      { offsetDip: 0 },
      { offsetDip: VIEWPORT_HEIGHT },
    ]);
    expect(
      container.querySelector("[data-testid='drplay-slide-backdrop']"),
    ).toBeNull();
  });

  it("PiP active: no native slide start/end; no fixed backdrop DOM", async () => {
    const { container, rerender } = render(
      <NowPlayingOverlay {...baseProps()} isOpen isPipActive />,
    );
    await prepareFirstFrame();
    expect(curtainVar()).toBe("0px");
    slideOffsetY = 0;
    rerender(<NowPlayingOverlay {...baseProps()} isPipActive />);
    expect(curtainVar()).toBe("0px");
    slideOffsetY = 300;
    await flushFrame();
    expect(curtainVar()).toBe("300px");
    await flushMicrotasks();
    expect(slideStarts()).toEqual([]);
    expect(slideEnds()).toEqual([]);
    expect(
      container.querySelector("[data-testid='drplay-slide-backdrop']"),
    ).toBeNull();
  });

  it("resting mount publishes the curtain boundary and unmount cleans it up", () => {
    const closed = render(<NowPlayingOverlay {...baseProps()} />);
    expect(curtainVar()).toBe(`${String(VIEWPORT_HEIGHT)}px`);
    closed.unmount();
    expect(curtainVar()).toBe(`${String(VIEWPORT_HEIGHT)}px`);

    // Open at mount (direct caller): Home clipped away, never behind the hole.
    const open = render(<NowPlayingOverlay {...baseProps()} isOpen />);
    expect(curtainVar()).toBe("0px");
    open.unmount();
    expect(curtainVar()).toBe("0px");
  });

  it("unmount mid-slide stops the curtain loop and settles the boundary", async () => {
    const { rerender, unmount } = render(
      <NowPlayingOverlay {...baseProps()} />,
    );
    await prepareFirstFrame();
    slideOffsetY = 0;
    rerender(<NowPlayingOverlay {...baseProps()} isOpen />);
    slideOffsetY = 300;
    await flushFrame();
    expect(curtainVar()).toBe("300px");
    unmount();
    expect(curtainVar()).toBe("0px");
    slideOffsetY = 400;
    await flushFrame();
    expect(curtainVar()).toBe("0px");
  });
});

describe("S4 sync: one absolute begin time for native, panel and curtain", () => {
  function harness(
    props: ReturnType<typeof baseProps> & { isPipActive?: boolean },
  ) {
    return (
      <>
        <div className="drplay-curtain-shell" data-testid="curtain-shell" />
        <NowPlayingOverlay {...props} />
      </>
    );
  }

  function expectSharedSchedule(
    start: Record<string, unknown>,
    panel: AnimationStub,
    curtain: AnimationStub,
    epochBefore: number,
    epochAfter: number,
  ): void {
    const begin = start["beginTimeEpochMs"];
    expect(typeof begin).toBe("number");
    if (typeof begin !== "number") throw new Error("missing beginTimeEpochMs");
    expect(begin).toBeGreaterThanOrEqual(
      epochBefore + OVERLAY_SLIDE_LEAD_MS - 1,
    );
    expect(begin).toBeLessThanOrEqual(epochAfter + OVERLAY_SLIDE_LEAD_MS + 1);
    // DOM timeline startTime must describe the same instant as the native
    // epoch deadline: timeOrigin + startTime === beginTimeEpochMs.
    expect(panel.startTime).not.toBeNull();
    expect(panel.startTime).toBeCloseTo(begin - performance.timeOrigin, 3);
    expect(curtain.startTime).toBe(panel.startTime);
    expect(panel.startTime).toBeGreaterThan(performance.now());
  }

  it("open: native IPC, panel WAAPI and curtain WAAPI share the future deadline", async () => {
    const { rerender } = render(harness(baseProps()));
    await prepareFirstFrame();
    slideOffsetY = VIEWPORT_HEIGHT;

    const epochBefore = performance.timeOrigin + performance.now();
    rerender(harness({ ...baseProps(), isOpen: true }));
    const epochAfter = performance.timeOrigin + performance.now();

    const starts = slideStarts();
    expect(starts).toHaveLength(1);
    const start = starts[0];
    if (!start) throw new Error("no slide start");
    expect(start).toMatchObject({
      direction: "open",
      fromDip: VIEWPORT_HEIGHT,
      toDip: 0,
      durationMs: 280,
    });
    const panel = panelAnimations()[0];
    const curtain = curtainAnimations()[0];
    if (!panel || !curtain) throw new Error("missing WAAPI animations");
    expectSharedSchedule(start, panel, curtain, epochBefore, epochAfter);
  });

  it("close and rapid toggle: every start gets a fresh shared deadline; panel+curtain stay locked", async () => {
    const { rerender } = render(harness(baseProps()));
    await prepareFirstFrame();
    slideOffsetY = VIEWPORT_HEIGHT;

    rerender(harness({ ...baseProps(), isOpen: true }));
    const openStart = slideStarts()[0];
    if (!openStart) throw new Error("no open start");
    const openPanel = panelAnimations()[0];
    const openCurtain = curtainAnimations()[0];
    if (!openPanel || !openCurtain) throw new Error("no open animations");
    const openBegin = openStart["beginTimeEpochMs"] as number;
    expect(openPanel.startTime).toBeCloseTo(
      openBegin - performance.timeOrigin,
      3,
    );
    expect(openCurtain.startTime).toBe(openPanel.startTime);

    // Rapid close while the open slide is still in its scheduled lead window.
    const closeBefore = performance.timeOrigin + performance.now();
    rerender(harness({ ...baseProps(), isOpen: false }));
    const closeAfter = performance.timeOrigin + performance.now();
    expect(openPanel.cancel).toHaveBeenCalledTimes(1);
    expect(openCurtain.cancel).toHaveBeenCalledTimes(1);

    const closeStart = slideStarts()[1];
    if (!closeStart) throw new Error("no close start");
    const closePanel = panelAnimations()[1];
    const closeCurtain = curtainAnimations()[1];
    if (!closePanel || !closeCurtain) throw new Error("no close animations");
    expectSharedSchedule(
      closeStart,
      closePanel,
      closeCurtain,
      closeBefore,
      closeAfter,
    );
    expect(closeStart["beginTimeEpochMs"] as number).toBeGreaterThanOrEqual(
      openBegin,
    );
  });

  it("windowed fallback: DOM and curtain still use the shared deadline sent to native", async () => {
    nativeHandled = false;
    const { rerender } = render(harness(baseProps()));
    await prepareFirstFrame();
    slideOffsetY = VIEWPORT_HEIGHT;

    const epochBefore = performance.timeOrigin + performance.now();
    rerender(harness({ ...baseProps(), isOpen: true }));
    const epochAfter = performance.timeOrigin + performance.now();

    const start = slideStarts()[0];
    const panel = panelAnimations()[0];
    const curtain = curtainAnimations()[0];
    if (!start || !panel || !curtain)
      throw new Error("missing fallback slide data");
    expectSharedSchedule(start, panel, curtain, epochBefore, epochAfter);
    await flushMicrotasks();
    // Native refused the slide -> geometry falls back, no end snap on finish.
    const ipcCount = rectCalls().length;
    slideOffsetY = 0;
    act(() => {
      panel.onfinish?.();
    });
    await flushMicrotasks();
    await flushFrame();
    expect(slideEnds()).toEqual([]);
    expect(rectCalls().length).toBeGreaterThanOrEqual(ipcCount);
  });
});

describe("S4 windowed fallback: per-frame rect tracking stays alive", () => {
  it("start returns false: per-frame translated rects on open AND close, no end IPC, no backdrop", async () => {
    nativeHandled = false;
    const { container, rerender } = render(
      <NowPlayingOverlay {...baseProps()} />,
    );
    await prepareFirstFrame();
    expect(
      container.querySelector("[data-testid='drplay-slide-backdrop']"),
    ).toBeNull();

    slideOffsetY = VIEWPORT_HEIGHT;
    rerender(<NowPlayingOverlay {...baseProps()} isOpen />);
    expect(slideStarts()).toEqual([
      {
        direction: "open",
        fromDip: VIEWPORT_HEIGHT,
        toDip: 0,
        durationMs: 280,
        beginTimeEpochMs: expect.any(Number) as number,
      },
    ]);
    expect(visibleCalls()).toEqual([false, true]);
    expect(marked()).toBe(true);
    expect(curtainVar()).toBe(`${String(VIEWPORT_HEIGHT)}px`);
    await flushMicrotasks();

    // Fallback tracks translated rects frame by frame; the curtain tracks the
    // same DOM slide with no extra IPC.
    slideOffsetY = 500;
    await flushFrame();
    expect(lastRect()).toEqual({ x: 100, y: 600, w: 800, h: 450 });
    expect(holeVar("--drplay-hole-t")).toBe("100px");
    expect(holeVar("--drplay-backdrop-hole-t")).toBe("");
    expect(curtainVar()).toBe("500px");

    slideOffsetY = 200;
    await flushFrame();
    expect(lastRect()).toEqual({ x: 100, y: 300, w: 800, h: 450 });
    expect(curtainVar()).toBe("200px");

    slideOffsetY = 0;
    const openAnimation = panelAnimations()[0];
    if (!openAnimation) throw new Error("no open animation");
    act(() => {
      openAnimation.onfinish?.();
    });
    await flushMicrotasks();
    await flushFrame();
    await flushFrame();
    expect(lastRect()).toEqual({ x: 100, y: 100, w: 800, h: 450 });
    expect(slideEnds()).toEqual([]);
    expect(curtainVar()).toBe("0px");

    // CLOSE in fallback.
    rerender(<NowPlayingOverlay {...baseProps()} />);
    expect(visibleCalls()).toEqual([false, true]);
    expect(marked()).toBe(true);
    expect(curtainVar()).toBe("0px");
    await flushMicrotasks();
    slideOffsetY = 300;
    await flushFrame();
    expect(lastRect()).toEqual({ x: 100, y: 400, w: 800, h: 450 });
    expect(curtainVar()).toBe("300px");
    slideOffsetY = VIEWPORT_HEIGHT;
    await flushFrame();
    expect(lastRect()).toEqual({ x: 100, y: 900, w: 800, h: 450 });
    expect(curtainVar()).toBe(`${String(VIEWPORT_HEIGHT)}px`);

    const closeAnimation = panelAnimations()[1];
    if (!closeAnimation) throw new Error("no close animation");
    act(() => {
      closeAnimation.onfinish?.();
    });
    await flushMicrotasks();
    await flushFrame();
    expect(visibleCalls()).toEqual([false, true, false]);
    expect(marked()).toBe(false);
    expect(slideEnds()).toEqual([]);
    expect(curtainVar()).toBe(`${String(VIEWPORT_HEIGHT)}px`);
    expect(
      container.querySelector("[data-testid='drplay-slide-backdrop']"),
    ).toBeNull();
  });
});

describe("S4f curtain clip WAAPI (Home chrome stays static/visible)", () => {
  function harness(
    props: ReturnType<typeof baseProps> & { isPipActive?: boolean },
  ) {
    return (
      <>
        <div className="drplay-curtain-shell" data-testid="curtain-shell" />
        <NowPlayingOverlay {...props} />
      </>
    );
  }

  function styleMock(translate: string): CSSStyleDeclaration {
    return {
      translate,
      getPropertyValue: () => "",
    } as unknown as CSSStyleDeclaration;
  }

  it("open/close: panel + curtain clip WAAPI same tick; finish cancels clip and leaves final vars", async () => {
    const { rerender } = render(harness(baseProps()));
    await prepareFirstFrame();
    slideOffsetY = VIEWPORT_HEIGHT;

    rerender(harness({ ...baseProps(), isOpen: true }));
    // Created synchronously in the insertion effect (before any frame/flush).
    expect(panelAnimations()).toHaveLength(1);
    expect(curtainAnimations()).toHaveLength(1);
    const openCurtain = curtainAnimations()[0];
    if (!openCurtain) throw new Error("no curtain animation");
    expect(openCurtain.target.getAttribute("data-testid")).toBe(
      "curtain-shell",
    );
    expect(openCurtain.keyframes).toEqual([
      { clipPath: "inset(0 0 0% 0)" },
      { clipPath: "inset(0 0 100% 0)" },
    ]);
    expect(openCurtain.options).toMatchObject({
      duration: 280,
      easing: "cubic-bezier(0.4, 0, 0.2, 1)",
      fill: "both",
    });

    slideOffsetY = 500;
    await flushFrame();
    expect(curtainVar()).toBe("500px");

    slideOffsetY = 0;
    const openPanel = panelAnimations()[0];
    if (!openPanel) throw new Error("no open panel animation");
    act(() => {
      openPanel.onfinish?.();
    });
    expect(openCurtain.cancel).toHaveBeenCalledTimes(1);
    expect(curtainVar()).toBe("0px");
    await flushMicrotasks();
    expect(curtainAnimations()).toHaveLength(1);

    // CLOSE: starts at 100% clipped -> 0%, close easing.
    rerender(harness({ ...baseProps(), isOpen: false }));
    expect(curtainAnimations()).toHaveLength(2);
    const closeCurtain = curtainAnimations()[1];
    if (!closeCurtain) throw new Error("no close curtain animation");
    expect(closeCurtain.keyframes).toEqual([
      { clipPath: "inset(0 0 100% 0)" },
      { clipPath: "inset(0 0 0% 0)" },
    ]);
    expect(closeCurtain.options).toMatchObject({
      duration: 280,
      easing: "cubic-bezier(0.4, 0, 1, 1)",
      fill: "both",
    });
    slideOffsetY = 300;
    await flushFrame();
    expect(curtainVar()).toBe("300px");

    slideOffsetY = VIEWPORT_HEIGHT;
    const closePanel = panelAnimations()[1];
    if (!closePanel) throw new Error("no close panel animation");
    act(() => {
      closePanel.onfinish?.();
    });
    expect(closeCurtain.cancel).toHaveBeenCalledTimes(1);
    expect(curtainVar()).toBe(`${String(VIEWPORT_HEIGHT)}px`);
  });

  it("rapid toggle cancels/replaces curtain clip from the current offset; stale finish does not cancel the new clip", async () => {
    const { rerender } = render(harness(baseProps()));
    await prepareFirstFrame();
    slideOffsetY = 0;
    rerender(harness({ ...baseProps(), isOpen: true }));
    const firstCurtain = curtainAnimations()[0];
    if (!firstCurtain) throw new Error("no first curtain animation");

    const computedSpy = vi
      .spyOn(window, "getComputedStyle")
      .mockReturnValue(styleMock("0px 300px"));
    slideOffsetY = 300;
    rerender(harness({ ...baseProps(), isOpen: false }));
    expect(firstCurtain.cancel).toHaveBeenCalledTimes(1);
    expect(curtainAnimations()).toHaveLength(2);
    const secondCurtain = curtainAnimations()[1];
    if (!secondCurtain) throw new Error("no second curtain animation");
    // 300 of 800 => hide 0.625 => 62.5% bottom inset at start, close ends 0%.
    expect(secondCurtain.keyframes).toEqual([
      { clipPath: "inset(0 0 62.5% 0)" },
      { clipPath: "inset(0 0 0% 0)" },
    ]);
    await flushMicrotasks();
    expect(slideEnds()).toEqual([]);

    computedSpy.mockReturnValue(styleMock("0px 500px"));
    slideOffsetY = 500;
    rerender(harness({ ...baseProps(), isOpen: true }));
    expect(secondCurtain.cancel).toHaveBeenCalledTimes(1);
    expect(curtainAnimations()).toHaveLength(3);
    const thirdCurtain = curtainAnimations()[2];
    if (!thirdCurtain) throw new Error("no third curtain animation");
    // 500 of 800 => hide 0.375 => 37.5% at start, open ends 100%.
    expect(thirdCurtain.keyframes).toEqual([
      { clipPath: "inset(0 0 37.5% 0)" },
      { clipPath: "inset(0 0 100% 0)" },
    ]);
    await flushMicrotasks();
    expect(slideEnds()).toEqual([]);

    const staleClose = panelAnimations()[1];
    if (!staleClose) throw new Error("no stale close panel animation");
    act(() => {
      staleClose.onfinish?.();
    });
    expect(thirdCurtain.cancel).not.toHaveBeenCalled();
    expect(curtainVar()).toBe("500px");
    slideOffsetY = 200;
    await flushFrame();
    expect(curtainVar()).toBe("200px");
    expect(curtainAnimations()).toHaveLength(3);
  });

  it("reduced motion + curtain shell: no WAAPI at all, vars snap to final", async () => {
    reducedMotion = true;
    const { rerender } = render(harness(baseProps()));
    await prepareFirstFrame();
    slideOffsetY = 0;
    rerender(harness({ ...baseProps(), isOpen: true }));
    expect(animations).toHaveLength(0);
    expect(curtainVar()).toBe("0px");

    slideOffsetY = VIEWPORT_HEIGHT;
    rerender(harness(baseProps()));
    expect(animations).toHaveLength(0);
    expect(curtainVar()).toBe(`${String(VIEWPORT_HEIGHT)}px`);
  });

  it("no WAAPI + curtain shell: no clip WAAPI, vars snap to final", async () => {
    delete (Element.prototype as { animate?: unknown }).animate;
    const { rerender } = render(harness(baseProps()));
    await prepareFirstFrame();
    slideOffsetY = 0;
    rerender(harness({ ...baseProps(), isOpen: true }));
    expect(animations).toHaveLength(0);
    expect(curtainVar()).toBe("0px");

    slideOffsetY = VIEWPORT_HEIGHT;
    rerender(harness(baseProps()));
    expect(animations).toHaveLength(0);
    expect(curtainVar()).toBe(`${String(VIEWPORT_HEIGHT)}px`);
  });

  it("audio track (no host-visible marker): curtain clip still runs", async () => {
    const audioProps = { ...baseProps(), currentTrack: AUDIO_TRACK };
    const { rerender } = render(harness(audioProps));
    await prepareFirstFrame();
    slideOffsetY = VIEWPORT_HEIGHT;
    rerender(harness({ ...audioProps, isOpen: true }));
    expect(marked()).toBe(false);
    expect(curtainAnimations()).toHaveLength(1);
    slideOffsetY = 500;
    await flushFrame();
    expect(curtainVar()).toBe("500px");
  });

  it("PiP active: curtain clip runs; no native slide IPC", async () => {
    const { rerender } = render(harness(baseProps()));
    await prepareFirstFrame();
    slideOffsetY = VIEWPORT_HEIGHT;
    rerender(harness({ ...baseProps(), isOpen: true, isPipActive: true }));
    expect(slideStarts()).toEqual([]);
    expect(curtainAnimations()).toHaveLength(1);
    expect(curtainAnimations()[0]?.keyframes).toEqual([
      { clipPath: "inset(0 0 0% 0)" },
      { clipPath: "inset(0 0 100% 0)" },
    ]);

    slideOffsetY = 0;
    const pipPanel = panelAnimations()[0];
    if (!pipPanel) throw new Error("no PiP panel animation");
    act(() => {
      pipPanel.onfinish?.();
    });
    expect(slideEnds()).toEqual([]);
  });

  it("windowed fallback + curtain shell: clip WAAPI runs, finish does not snap, vars settle", async () => {
    nativeHandled = false;
    const { rerender } = render(harness(baseProps()));
    await prepareFirstFrame();
    slideOffsetY = VIEWPORT_HEIGHT;
    rerender(harness({ ...baseProps(), isOpen: true }));
    expect(curtainAnimations()).toHaveLength(1);
    await flushMicrotasks();
    slideOffsetY = 500;
    await flushFrame();

    slideOffsetY = 0;
    const panel = panelAnimations()[0];
    if (!panel) throw new Error("no panel animation");
    act(() => {
      panel.onfinish?.();
    });
    expect(slideEnds()).toEqual([]);
    expect(curtainAnimations()[0]?.cancel).toHaveBeenCalledTimes(1);
  });

  it("unmount mid-slide cancels the curtain clip animation and publishes the final vars", async () => {
    const { rerender, unmount } = render(harness(baseProps()));
    await prepareFirstFrame();
    slideOffsetY = 0;
    rerender(harness({ ...baseProps(), isOpen: true }));
    const curtain = curtainAnimations()[0];
    if (!curtain) throw new Error("no curtain animation");
    slideOffsetY = 300;
    await flushFrame();

    unmount();
    expect(curtain.cancel).toHaveBeenCalledTimes(1);
    expect(curtainVar()).toBe("0px");
  });
});
