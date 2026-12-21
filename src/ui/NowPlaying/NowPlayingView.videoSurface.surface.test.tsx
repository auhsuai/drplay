// @vitest-environment jsdom
import { AUDIO, VIDEO, VIDEO_2, baseProps, visibleCalls, __hoisted } from "./nowPlayingViewVideoSurfaceTestUtils";
/**
 * VideoSurface INTEGRATION in the Now Playing view: which track kinds get the
 * surface at all, and the show/hide matrix the native host follows.
 */
import { act, fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";
import { NowPlayingView } from "./NowPlayingView";
const { audioMock, storeState } = __hoisted();

describe("the surface renders for video only", () => {
  it("an AUDIO track keeps the cover-art square and gets NO video surface", () => {
    const { container } = render(
      <NowPlayingView {...baseProps()} currentTrack={AUDIO} />,
    );

    expect(container.querySelector("[data-testid='video-surface']")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
    expect(container.querySelector(".lucide-music")).not.toBeNull();
    expect(visibleCalls()).toEqual([]);
  });

  it("a VIDEO track replaces it with the measured surface and shows the host", () => {
    const { container } = render(
      <NowPlayingView {...baseProps()} currentTrack={VIDEO} />,
    );

    expect(
      container.querySelector("[data-testid='video-surface']"),
    ).not.toBeNull();
    expect(container.querySelector(".lucide-music")).toBeNull();
    expect(visibleCalls()).toEqual([true]);
  });

  it("classification uses originalName (Drive name); a title-only track stays audio", () => {
    // "Movie" carries no video extension, so with no originalName the track is
    // audio and no surface is rendered. (originalName is simply absent — exact
    // OptionalPropertyTypes forbids spelling it as `undefined`.)
    const noOriginalName: Track = {
      id: "v",
      title: "Movie",
      artist: "",
      streamUrl: "/drive-stream/v",
    };
    const { container } = render(
      <NowPlayingView {...baseProps()} currentTrack={noOriginalName} />,
    );
    expect(container.querySelector("[data-testid='video-surface']")).toBeNull();
  });
});


// ---------------------------------------------------------------------------
// Fullscreen (TASK 1). Fullscreen is a REFINEMENT of the Now Playing overlay:
// the same surface, DrPlay's own controls, only bigger — never a second
// surface and never a top-level mpv window.
// ---------------------------------------------------------------------------
describe("fullscreen: a refinement of the Now Playing overlay", () => {
  function surfaceBox(container: HTMLElement): HTMLElement {
    const box = container.querySelector<HTMLElement>(
      "[data-testid='video-surface']",
    );
    if (!box) throw new Error("video surface not rendered");
    return box;
  }
  it("a VIDEO track offers the fullscreen toggle only from the bar, never the header; an AUDIO track has none", () => {
    const video = render(
      <NowPlayingView
        {...baseProps()}
        currentTrack={VIDEO}
        onToggleFullscreen={vi.fn()}
      />,
    );
    // The header toggle is gone (user decision); the bar keeps its own.
    expect(
      video.container.querySelector("[data-testid='fullscreen-toggle']"),
    ).toBeNull();
    expect(
      video.container.querySelector(
        "[data-testid='video-player-bar'] button[aria-label='player.fullscreen']",
      ),
    ).not.toBeNull();
    video.unmount();

    const audio = render(
      <NowPlayingView
        {...baseProps()}
        currentTrack={AUDIO}
        onToggleFullscreen={vi.fn()}
      />,
    );
    // Fullscreen exists for the VIDEO surface. Offer it for audio and it
    // enlarges the cover-art square, which is not what the user asked for.
    expect(
      audio.container.querySelector("[data-testid='fullscreen-toggle']"),
    ).toBeNull();
  });

  it("no track -> no fullscreen toggle (nothing to enlarge)", () => {
    const { container } = render(
      <NowPlayingView {...baseProps()} onToggleFullscreen={vi.fn()} />,
    );

    expect(
      container.querySelector("[data-testid='fullscreen-toggle']"),
    ).toBeNull();
  });

  it("entering fullscreen swaps the fill rounding and KEEPS the controls", () => {
    const props = baseProps();
    const { container, rerender } = render(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        onToggleFullscreen={vi.fn()}
      />,
    );

    const before = surfaceBox(container).className;
    // D3 media-player layout: the video fills its flow area in BOTH states,
    // square-cornered in windowed and fullscreen alike.
    expect(before).toContain("w-full");
    expect(before).toContain("h-full");
    expect(before).toContain("rounded-none");
    expect(before).not.toContain("rounded-xl");
    expect(before).not.toContain("aspect-video");
    expect(
      container.querySelector("[data-testid='video-player-bar']"),
    ).not.toBeNull();

    rerender(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        isFullscreen
        onToggleFullscreen={vi.fn()}
      />,
    );

    expect(surfaceBox(container).className).toContain("rounded-none");
    // DrPlay's own chrome is still there — fullscreen does not hide it.
    expect(container.querySelector("button.bg-brand-primary")).not.toBeNull();
    expect(
      container.querySelector(
        "[data-testid='video-player-bar'] button[aria-label='player.exit_fullscreen']",
      ),
    ).not.toBeNull();
    expect(
      container.querySelector("[data-testid='video-player-bar']"),
    ).not.toBeNull();
    // Still exactly ONE surface.
    expect(
      container.querySelectorAll("[data-testid='video-surface']"),
    ).toHaveLength(1);
  });

  it("fullscreen is reachable from the FLOATING BAR only (the header toggle is gone)", () => {
    const props = baseProps();
    const { container, rerender } = render(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        onToggleFullscreen={vi.fn()}
      />,
    );
    // The header control the user asked to remove is gone, in both states…
    expect(
      container.querySelector("[data-testid='fullscreen-toggle']"),
    ).toBeNull();

    rerender(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        isFullscreen
        onToggleFullscreen={vi.fn()}
      />,
    );
    expect(
      container.querySelector("[data-testid='fullscreen-toggle']"),
    ).toBeNull();

    // …and the bar still carries it, so fullscreen stays escapable.
    const bar = container.querySelector<HTMLElement>(
      "[data-testid='video-player-bar']",
    );
    if (!bar) throw new Error("video player bar not rendered");
    expect(
      bar.querySelector('button[aria-label="player.exit_fullscreen"]'),
    ).not.toBeNull();
  });

  it("the bar's fullscreen control still asks the owner to toggle (App owns the state)", () => {
    const onToggleFullscreen = vi.fn();
    const { container } = render(
      <NowPlayingView
        {...baseProps()}
        currentTrack={VIDEO}
        onToggleFullscreen={onToggleFullscreen}
      />,
    );
    const toggle = container.querySelector<HTMLButtonElement>(
      "[data-testid='video-player-bar'] button[aria-label='player.fullscreen']",
    );
    if (!toggle) throw new Error("bar fullscreen button not rendered");

    fireEvent.click(toggle);

    expect(onToggleFullscreen).toHaveBeenCalledTimes(1);
  });

  it("fullscreen NEVER toggles host visibility (same surface, same owner rule)", () => {
    const props = baseProps();
    const { rerender } = render(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        onToggleFullscreen={vi.fn()}
      />,
    );
    const afterEnter = visibleCalls();

    rerender(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        isFullscreen
        onToggleFullscreen={vi.fn()}
      />,
    );

    // No extra show/hide churn: the host was already up and stays up.
    expect(visibleCalls()).toEqual(afterEnter);
    expect(visibleCalls()).toEqual([true]);
  });

  it("leaving fullscreen restores the rounded fill and keeps the host up", () => {
    const props = baseProps();
    const { container, rerender } = render(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        isFullscreen
        onToggleFullscreen={vi.fn()}
      />,
    );
    expect(surfaceBox(container).className).toContain("rounded-none");

    rerender(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        onToggleFullscreen={vi.fn()}
      />,
    );

    expect(surfaceBox(container).className).toContain("rounded-none");
    expect(surfaceBox(container).className).not.toContain("rounded-xl");
    expect(surfaceBox(container).className).not.toContain("aspect-video");
    expect(visibleCalls()).toEqual([true]);
  });

  it("an errored video still shows the retry surface (no fullscreen offer is not an excuse to hide it)", () => {
    storeState.errorInfo = { code: "format_error", message: "x" };
    const { container } = render(
      <NowPlayingView
        {...baseProps()}
        currentTrack={VIDEO}
        onToggleFullscreen={vi.fn()}
      />,
    );
    expect(container.querySelector(".lucide-refresh-cw")).not.toBeNull();
    expect(visibleCalls()).toEqual([false]);
  });
});


describe("host visibility matrix", () => {
  /** Last state the host was put into; false when it was never touched. */
  function hostVisible(): boolean {
    const calls = visibleCalls();
    return calls.length === 0 ? false : (calls[calls.length - 1] ?? false);
  }

  const cases: Array<
    [
      string,
      {
        track: Track | null;
        isOpen?: boolean;
        locked?: boolean;
        error?: boolean;
      },
      boolean,
    ]
  > = [
    ["video + open + healthy", { track: VIDEO }, true],
    ["video + overlay closed", { track: VIDEO, isOpen: false }, false],
    ["audio + open", { track: AUDIO }, false],
    [
      "video + shell locked (login/folder modal)",
      { track: VIDEO, locked: true },
      false,
    ],
    ["video + error", { track: VIDEO, error: true }, false],
    ["no track", { track: null }, false],
  ];

  it.each(cases)("%s -> host visible = %s", (_label, cfg, expected) => {
    storeState.errorInfo = cfg.error
      ? { code: "network_interrupted", message: "x" }
      : null;
    render(
      <NowPlayingView
        {...baseProps()}
        currentTrack={cfg.track}
        isOpen={cfg.isOpen ?? true}
        isShellLocked={cfg.locked ?? false}
      />,
    );

    expect(hostVisible()).toBe(expected);
  });

  it("video -> video: the host STAYS (no hide/show churn, no flicker)", () => {
    const { rerender } = render(
      <NowPlayingView {...baseProps()} currentTrack={VIDEO} />,
    );
    rerender(<NowPlayingView {...baseProps()} currentTrack={VIDEO_2} />);

    expect(visibleCalls()).toEqual([true]);
  });

  it("video -> audio hides the host exactly once, then mpv's own video=no runs", () => {
    const { rerender } = render(
      <NowPlayingView {...baseProps()} currentTrack={VIDEO} />,
    );
    rerender(<NowPlayingView {...baseProps()} currentTrack={AUDIO} />);

    expect(visibleCalls()).toEqual([true, false]);
  });

  it("video -> no track (overlay empties) hides the host too", () => {
    const { rerender } = render(
      <NowPlayingView {...baseProps()} currentTrack={VIDEO} />,
    );
    rerender(<NowPlayingView {...baseProps()} currentTrack={null} />);

    expect(visibleCalls()).toEqual([true, false]);
  });

  it("audio -> video -> video: ONE show, no intermediate hide", () => {
    const { rerender } = render(
      <NowPlayingView {...baseProps()} currentTrack={AUDIO} />,
    );
    rerender(<NowPlayingView {...baseProps()} currentTrack={VIDEO} />);
    rerender(<NowPlayingView {...baseProps()} currentTrack={VIDEO_2} />);

    expect(visibleCalls()).toEqual([true]);
  });

  // UPDATED CONTRACT (D2b): this test used to assert [true, false, true] — the
  // old behaviour hid the host while the Media Information dialog was open
  // (native-child era: CSS could not cover a native child). Under the current
  // architecture the dialog is a React overlay above the video and the DComp
  // video composites below the webview, so the host must KEEP rendering for
  // the whole dialog lifetime. The `isMediaInfoOpen` prop no longer exists on
  // the view, so the assertion becomes: a healthy video stays shown, and
  // nothing about the dialog can churn it.
  it("media info dialog no longer hides the host: the video stays visible", () => {
    render(<NowPlayingView {...baseProps()} currentTrack={VIDEO} />);

    expect(visibleCalls()).toEqual([true]);
  });
});


// ---------------------------------------------------------------------------
// Ended state (TASK 4 / F5). `end-file` already reaches the app as the
// `ended` engine event (mpvProtocol -> mpvAudio -> AudioController.on("ended")),
// which is what drives auto-advance. The surface now listens to the SAME event
// so a finished video stops presenting a live-looking surface while the queue
// advances, instead of freezing on its last frame.
// ---------------------------------------------------------------------------
describe("ended: the surface stops looking live", () => {
  function spinner(container: HTMLElement): Element | null {
    return (
      container
        .querySelector("[data-testid='video-surface']")
        ?.querySelector("svg.lucide-loader-circle") ?? null
    );
  }

  /** Render a healthy, buffering, PLAYING video: the one state in which the
   *  placeholder's loading affordance is legitimately on. */
  function bufferingVideo(): {
    container: HTMLElement;
    rerender: (el: React.ReactElement) => void;
  } {
    storeState.currentTrack = VIDEO;
    const view = render(
      <NowPlayingView {...baseProps()} currentTrack={VIDEO} isPlaying />,
    );
    act(() => {
      audioMock._emit("buffering", {
        isBuffering: true,
        trackId: VIDEO.id,
        attempt: 1,
      });
    });
    return view;
  }

  it("the CURRENT track's `ended` hides the host (no frozen last frame)", () => {
    const { container } = bufferingVideo();
    expect(visibleCalls()).toEqual([true]);
    expect(spinner(container)).not.toBeNull();

    act(() => {
      audioMock._emit("ended", { trackId: VIDEO.id, attempt: 1 });
    });

    expect(visibleCalls()).toEqual([true, false]);
    expect(spinner(container)).toBeNull();
  });

  it("`ended` of ANOTHER track is ignored (identity guard, like buffering)", () => {
    const { container } = bufferingVideo();

    act(() => {
      audioMock._emit("ended", { trackId: "some-other-track", attempt: 9 });
    });

    expect(visibleCalls()).toEqual([true]);
    expect(spinner(container)).not.toBeNull();
  });

  it("a new track clears the ended state, so the next video plays normally", () => {
    const props = baseProps();
    const { container, rerender } = bufferingVideo();
    act(() => {
      audioMock._emit("ended", { trackId: VIDEO.id, attempt: 1 });
    });
    expect(visibleCalls()).toEqual([true, false]);
    expect(spinner(container)).toBeNull();

    storeState.currentTrack = VIDEO_2;
    rerender(<NowPlayingView {...props} currentTrack={VIDEO_2} isPlaying />);

    expect(visibleCalls()).toEqual([true, false, true]);
    // Still buffering (the engine never sent a settle for it here), so the
    // loading affordance is legitimately back.
    expect(spinner(container)).not.toBeNull();
  });

  it("an untagged `ended` (no identity) still ends the current surface", () => {
    storeState.currentTrack = VIDEO;
    render(<NowPlayingView {...baseProps()} currentTrack={VIDEO} isPlaying />);

    act(() => {
      audioMock._emit("ended");
    });

    expect(visibleCalls()).toEqual([true, false]);
  });

  it("paused playback that ends never spins in the first place (F2 + F5 together)", () => {
    storeState.currentTrack = VIDEO;
    const { container } = render(
      <NowPlayingView
        {...baseProps()}
        currentTrack={VIDEO}
        isPlaying={false}
      />,
    );
    // Paused and not buffering: no spinner before the track even finishes.
    expect(spinner(container)).toBeNull();

    act(() => {
      audioMock._emit("ended", { trackId: VIDEO.id, attempt: 1 });
    });

    expect(spinner(container)).toBeNull();
    expect(visibleCalls()).toEqual([true, false]);
  });
});
