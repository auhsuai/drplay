// @vitest-environment jsdom
import {
  firstFrame,
  loadStarted,
  AUDIO,
  VIDEO,
  VIDEO_2,
  baseProps,
  visibleCalls,
  __hoisted,
} from "./nowPlayingViewVideoSurfaceTestUtils";
/**
 * VideoSurface INTEGRATION in the Now Playing view: which track kinds get the
 * surface at all, and the show/hide matrix the native host follows.
 */
import { act, render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { NowPlayingView } from "./NowPlayingView";
const { tauriMocks, eventMocks, audioMock, storeState } = __hoisted();

// ---------------------------------------------------------------------------
// S4 (libmpv composition plumbing): the page background must not paint over
// the video rect while the native host is visible, or the DComp visual (which
// composites BELOW the webview) could never show. The background moves off
// <main> onto a dedicated layer that clips the host rect out (evenodd hole)
// and only WHILE the host is shown — host-hidden states keep the exact old
// placeholder look, and audio mode is untouched.
// ---------------------------------------------------------------------------
describe("S4: host transparency — the player background clips the video rect", () => {
  function bgLayer(container: HTMLElement): HTMLElement | null {
    return container.querySelector<HTMLElement>(
      "[data-testid='drplay-player-bg']",
    );
  }

  it("video track: the background lives on the layer, not inline on <main>", () => {
    const { container } = render(
      <NowPlayingView {...baseProps()} currentTrack={VIDEO} />,
    );

    const layer = bgLayer(container);
    expect(layer).not.toBeNull();
    expect(layer?.style.background).toContain("var(--player-bg-solid)");
    const main = container.querySelector<HTMLElement>("main");
    expect(main?.getAttribute("style") ?? "").not.toContain("background");
  });

  it("no frame yet: the layer does NOT punch the hole; the first frame opens it", async () => {
    const { container } = render(
      <NowPlayingView {...baseProps()} currentTrack={VIDEO} />,
    );
    // The load must be announced first: the readiness is keyed on
    // (track, attempt), so the view only waits for a frame of a load it knows.
    loadStarted(VIDEO.id, 1);

    // Host is already shown, but nothing has been presented: punching the hole
    // here is what let the (transparent) shell show through the empty rect.
    expect(bgLayer(container)?.style.clipPath ?? "").toBe("");

    await firstFrame();

    const clip = bgLayer(container)?.style.clipPath ?? "";
    expect(clip).toContain("polygon(evenodd");
    // Unset variables must resolve to a zero-size hole (no transparency).
    expect(clip).toContain("var(--drplay-hole-l, 0px)");
    expect(clip).toContain("var(--drplay-hole-b, 0px)");
  });

  it("host hidden (shell locked): no hole — the layer paints the full background", () => {
    const { container } = render(
      <NowPlayingView {...baseProps()} currentTrack={VIDEO} isShellLocked />,
    );

    expect(bgLayer(container)).not.toBeNull();
    expect(bgLayer(container)?.style.clipPath ?? "").toBe("");
  });

  it("audio track: no layer, and the inline background stays on <main>", () => {
    const { container } = render(
      <NowPlayingView {...baseProps()} currentTrack={AUDIO} />,
    );

    expect(bgLayer(container)).toBeNull();
    const main = container.querySelector<HTMLElement>("main");
    expect(main?.style.background).toContain("var(--player-bg-solid)");
  });
});

// ---------------------------------------------------------------------------
// U3/U4: the first-frame readiness belongs to ONE LOAD, not to one track.
//
// The engine mints an ATTEMPT id per load and publishes it with the buffering
// event it raises at the start of every load. Keying the readiness on
// (track, attempt) is what makes a RE-LOAD of the same track (retry,
// load-deadline restart, replay after end-file) drop the previous attempt's
// answer: the new load has no frame of its own yet, and reusing the old one
// left the video rect unpainted (a transparent hole) with no startup spinner.
// ---------------------------------------------------------------------------
describe("the first-frame readiness belongs to one LOAD", () => {
  function bgLayer(container: HTMLElement): HTMLElement | null {
    return container.querySelector<HTMLElement>(
      "[data-testid='drplay-player-bg']",
    );
  }
  function surfaceBox(container: HTMLElement): HTMLElement {
    const box = container.querySelector<HTMLElement>(
      "[data-testid='video-surface']",
    );
    if (!box) throw new Error("video surface not rendered");
    return box;
  }
  function spinner(container: HTMLElement): Element | null {
    return (
      container
        .querySelector("[data-testid='video-surface']")
        ?.querySelector("svg.lucide-loader-circle") ?? null
    );
  }
  /** The engine confirmed the playback chain: its buffering signal is over. */
  function loadSettled(trackId: string, attempt: number): void {
    storeState.currentTrack = { id: trackId, title: trackId };
    act(() => {
      audioMock._emit("buffering", { isBuffering: false, trackId, attempt });
    });
  }

  it("a RE-LOAD of the same track drops the previous load's readiness", async () => {
    const { container } = render(
      <NowPlayingView {...baseProps()} currentTrack={VIDEO} isPlaying />,
    );
    loadStarted(VIDEO.id, 1);
    await firstFrame();
    // Load #1 presented a frame: the hole is punched, the backdrop is gone.
    expect(bgLayer(container)?.style.clipPath ?? "").toContain(
      "polygon(evenodd",
    );
    expect(surfaceBox(container).className).not.toContain("bg-black");

    // The SAME track is loaded again (retry / load-deadline restart / replay
    // after end-file). The engine mints a new attempt, and that load has no
    // frame yet: the previous load's readiness must not survive it.
    loadStarted(VIDEO.id, 2);

    expect(bgLayer(container)?.style.clipPath ?? "").toBe("");
    expect(surfaceBox(container).className).toContain("bg-black");
  });

  it("the surface keeps the spinner after the engine settled but before the first frame", () => {
    const { container } = render(
      <NowPlayingView {...baseProps()} currentTrack={VIDEO} isPlaying />,
    );
    loadStarted(VIDEO.id, 1);
    loadSettled(VIDEO.id, 1);

    // The engine confirmed the playback (no buffering) and the intent window
    // is over, but this load has presented no frame yet: the surface must
    // still spin, or the user stares at an empty video rect.
    expect(spinner(container)).not.toBeNull();
  });

  it("a track switch never reuses the previous track's readiness", async () => {
    const props = baseProps();
    const { container, rerender } = render(
      <NowPlayingView {...props} currentTrack={VIDEO} isPlaying />,
    );
    loadStarted(VIDEO.id, 1);
    await firstFrame();
    expect(bgLayer(container)?.style.clipPath ?? "").toContain(
      "polygon(evenodd",
    );

    loadStarted(VIDEO_2.id, 2);
    rerender(<NowPlayingView {...props} currentTrack={VIDEO_2} isPlaying />);

    expect(bgLayer(container)?.style.clipPath ?? "").toBe("");
    expect(surfaceBox(container).className).toContain("bg-black");
  });

  it("an AUDIO track never subscribes to the frame signal (no listener, no pull)", () => {
    render(<NowPlayingView {...baseProps()} currentTrack={AUDIO} />);

    // Audio has no frame to wait for: it must not spend a listener and an
    // IPC round trip on the video-only signal.
    expect(eventMocks.handlers).toHaveLength(0);
    const pulls = (
      tauriMocks.invoke.mock.calls as unknown as Array<[string]>
    ).filter((call) => call[0] === "video_host_first_frame_presented");
    expect(pulls).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// S4d: the invariant the App.css shell rule leans on.
//
// `html.drplay-host-visible aside, #content-area, #content-area *` set
// `background-color: transparent` (S4b), so the ONLY thing that makes the
// webview alpha=0 inside the video rect — which is what lets the DComp visual
// show through at all — is that the marker class is on. It is safe to drop the
// shell's paint ONLY while the overlay's own background layer repaints the
// identical background over the whole viewport, and that layer lives INSIDE the
// overlay (NowPlayingView), which is translated off-screen when closed. So the
// class must follow `isOpen` exactly: on while open (shell transparent => video
// visible), off while closed (shell keeps its own background). Any drift either
// way is a full-window hole, so it is asserted here rather than trusted.
// ---------------------------------------------------------------------------
describe("S4e: the host follows the overlay lifetime (not raw isOpen)", () => {
  function marked(): boolean {
    return document.documentElement.classList.contains("drplay-host-visible");
  }

  it("is active through the open slide and stays active through the close slide, then hides at the final frame", () => {
    const props = baseProps();
    const { rerender } = render(
      <NowPlayingView {...props} currentTrack={VIDEO} isOpen isOverlayActive />,
    );
    expect(visibleCalls()).toEqual([true]);
    expect(marked()).toBe(true);

    // Close starts: raw isOpen is false, but the lifetime is still active.
    rerender(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        isOpen={false}
        isOverlayActive
      />,
    );
    expect(visibleCalls()).toEqual([true]);
    expect(marked()).toBe(true);

    // Close slide ends: the lifetime flips off and the host hides once.
    rerender(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        isOpen={false}
        isOverlayActive={false}
      />,
    );
    expect(visibleCalls()).toEqual([true, false]);
    expect(marked()).toBe(false);
  });

  it("inactive lifetime keeps the host hidden even when raw isOpen is true", () => {
    const props = baseProps();
    const { rerender } = render(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        isOpen
        isOverlayActive={false}
      />,
    );
    expect(visibleCalls()).toEqual([false]);
    expect(marked()).toBe(false);

    rerender(
      <NowPlayingView {...props} currentTrack={VIDEO} isOpen isOverlayActive />,
    );
    expect(visibleCalls()).toEqual([false, true]);
    expect(marked()).toBe(true);
  });

  it("existing gates still hide during the active lifetime (error / shell lock / PiP)", () => {
    const props = baseProps();
    const { rerender } = render(
      <NowPlayingView {...props} currentTrack={VIDEO} isOpen isOverlayActive />,
    );
    expect(visibleCalls()).toEqual([true]);

    // Closing slide, then the shell locks: the gate still hides immediately.
    rerender(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        isOpen={false}
        isOverlayActive
        isShellLocked
      />,
    );
    const afterLock = visibleCalls();
    expect(afterLock[afterLock.length - 1]).toBe(false);
    expect(marked()).toBe(false);

    // PiP takes ownership of the surface even during the active lifetime.
    rerender(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        isOpen={false}
        isOverlayActive
        isPipActive
      />,
    );
    const afterPip = visibleCalls();
    expect(afterPip[afterPip.length - 1]).toBe(false);
    expect(marked()).toBe(false);
  });

  it("omitted prop keeps the direct-caller contract (follows isOpen)", () => {
    const props = baseProps();
    const { rerender } = render(
      <NowPlayingView {...props} currentTrack={VIDEO} isOpen />,
    );

    expect(visibleCalls()).toEqual([true]);
    expect(marked()).toBe(true);

    rerender(<NowPlayingView {...props} currentTrack={VIDEO} isOpen={false} />);
    expect(visibleCalls()).toEqual([true, false]);
    expect(marked()).toBe(false);
  });
});

describe("S4d: the host marker class follows the overlay", () => {
  function marked(): boolean {
    return document.documentElement.classList.contains("drplay-host-visible");
  }

  it("is OFF for a VIDEO track while the overlay is CLOSED", () => {
    render(
      <NowPlayingView {...baseProps()} currentTrack={VIDEO} isOpen={false} />,
    );

    expect(marked()).toBe(false);
    expect(visibleCalls()).toEqual([false]);
  });

  it("follows isOpen: off -> on -> off", () => {
    const props = baseProps();
    const { rerender } = render(
      <NowPlayingView {...props} currentTrack={VIDEO} isOpen={false} />,
    );
    expect(marked()).toBe(false);

    rerender(<NowPlayingView {...props} currentTrack={VIDEO} isOpen />);
    expect(marked()).toBe(true);

    rerender(<NowPlayingView {...props} currentTrack={VIDEO} isOpen={false} />);
    expect(marked()).toBe(false);
    expect(visibleCalls()).toEqual([false, true, false]);
  });

  it("is OFF after unmount (an audio track swaps the surface out mid-playback)", () => {
    const { unmount } = render(
      <NowPlayingView {...baseProps()} currentTrack={VIDEO} />,
    );
    expect(marked()).toBe(true);

    unmount();

    expect(marked()).toBe(false);
  });
});
