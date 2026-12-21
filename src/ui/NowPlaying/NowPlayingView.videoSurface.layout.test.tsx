// @vitest-environment jsdom
import { AUDIO, VIDEO, baseProps } from "./nowPlayingViewVideoSurfaceTestUtils";
/**
 * VideoSurface INTEGRATION in the Now Playing view: which track kinds get the
 * surface at all, and the show/hide matrix the native host follows.
 */
import { fireEvent, render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { NowPlayingView } from "./NowPlayingView";

// ---------------------------------------------------------------------------
// Volume in the player surface (TASK 3 / F3). The PlayerBar collapses to h-0
// while the overlay is open, so during full-screen playback there was no way
// to change volume at all. The EXISTING VolumeSlider is reused (not a second
// control), and the PlayerBar keeps its own untouched.
// ---------------------------------------------------------------------------
describe("volume is reachable in the player surface", () => {
  it("renders the shared VolumeSlider rail inside the video bar (default responsive form)", () => {
    const { container } = render(
      <NowPlayingView {...baseProps()} currentTrack={VIDEO} />,
    );
    // Same data-testid as the PlayerBar's, so it is provably the same control.
    const rail = container.querySelector<HTMLElement>(
      "[data-testid='volume-bar']",
    );
    expect(rail).not.toBeNull();
    // D3/§33: the video bar keeps VolumeSlider's DEFAULT responsive rail
    // (appears from the xl breakpoint up) — the mute icon stays clickable.
    expect(rail?.className).toContain("hidden");
    expect(rail?.className).toContain("xl:flex");
  });

  it("is present for AUDIO too — the whole surface lacked volume, not just video", () => {
    const { container } = render(
      <NowPlayingView {...baseProps()} currentTrack={AUDIO} />,
    );
    const rail = container.querySelector<HTMLElement>(
      "[data-testid='volume-bar']",
    );
    expect(rail).not.toBeNull();
    // Audio keeps the old alwaysShowRail contract: no hidden rail.
    expect(rail?.className).not.toContain("hidden");
  });

  it("stays present in fullscreen", () => {
    const { container } = render(
      <NowPlayingView
        {...baseProps()}
        currentTrack={VIDEO}
        isFullscreen
        onToggleFullscreen={vi.fn()}
      />,
    );
    expect(
      container.querySelector("[data-testid='volume-bar']"),
    ).not.toBeNull();
  });
});


// ---------------------------------------------------------------------------
// Media-player video layout (D3 / spec §15/§16/§34). Video mode becomes a
// single column: the video fills the flexible area, ONE horizontal bar with
// every control sits at the bottom. Audio mode is untouched.
// ---------------------------------------------------------------------------
describe("video mode uses the horizontal media-player layout (D3)", () => {
  function surface(container: HTMLElement): HTMLElement {
    const box = container.querySelector<HTMLElement>(
      "[data-testid='video-surface']",
    );
    if (!box) throw new Error("video surface not rendered");
    return box;
  }

  it("renders the bottom bar and drops the stacked info/controls/seekbar", () => {
    const { container } = render(
      <NowPlayingView
        {...baseProps()}
        currentTrack={VIDEO}
        onToggleFullscreen={vi.fn()}
      />,
    );

    expect(
      container.querySelector("[data-testid='video-player-bar']"),
    ).not.toBeNull();
    // The old vertical stack (big title/artist block) is gone…
    expect(container.querySelector("h1")).toBeNull();
    // …and the ONE seekbar lives inside the bar, not standalone.
    expect(
      container.querySelectorAll("[data-testid='seekbar-stub']"),
    ).toHaveLength(1);
    expect(
      container.querySelector(
        "[data-testid='video-player-bar'] [data-testid='seekbar-stub']",
      ),
    ).not.toBeNull();
  });

  it("puts the video in the flexible area directly above the bar (flex-1 min-h-0)", () => {
    const { container } = render(
      <NowPlayingView
        {...baseProps()}
        currentTrack={VIDEO}
        onToggleFullscreen={vi.fn()}
      />,
    );

    const area = surface(container).parentElement;
    if (!area) throw new Error("video area not found");
    expect(area.className).toContain("flex-1");
    expect(area.className).toContain("min-h-0");
    // The bar is the area's NEXT sibling: no overlap with the native rect.
    expect(area.nextElementSibling).toBe(
      container.querySelector("[data-testid='video-player-bar']"),
    );
    // No aspect-video on the fill surface (spec §16).
    expect(surface(container).className).not.toContain("aspect-video");
  });

  it("keeps the same structure in fullscreen (bar stays at the bottom, §17)", () => {
    const { container } = render(
      <NowPlayingView
        {...baseProps()}
        currentTrack={VIDEO}
        isFullscreen
        onToggleFullscreen={vi.fn()}
      />,
    );

    const area = surface(container).parentElement;
    if (!area) throw new Error("video area not found");
    expect(area.className).toContain("flex-1");
    expect(area.className).toContain("min-h-0");
    expect(
      container.querySelector("[data-testid='video-player-bar']"),
    ).not.toBeNull();
  });

  // Slice 1 (B): the bar floats over the video in fullscreen, so the video
  // area keeps the FULL height in both chrome states — the surface's measured
  // box is byte-identical whether the bar is painted or hidden, which is what
  // keeps the native host rect from churn-ing on every reveal.
  it("fullscreen: the bar is out of flow so the video area keeps the full height", () => {
    const { container } = render(
      <NowPlayingView
        {...baseProps()}
        currentTrack={VIDEO}
        isFullscreen
        onToggleFullscreen={vi.fn()}
      />,
    );

    const bar = container.querySelector<HTMLElement>(
      "[data-testid='video-player-bar']",
    );
    if (!bar) throw new Error("video player bar not rendered");
    expect(bar.className).toContain("absolute");

    // The area is the ONLY in-flow sibling of the bar now: nothing below the
    // video is reserved, so it stretches over the whole column.
    const area = surface(container).parentElement;
    if (!area) throw new Error("video area not found");
    expect(area.className).toContain("flex-1");
    expect(area.className).toContain("min-h-0");
    expect(area.nextElementSibling).toBe(bar);
  });

  it("fullscreen: hiding the chrome does not change the video area at all", () => {
    const props = baseProps();
    const { container, rerender } = render(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        isFullscreen
        onToggleFullscreen={vi.fn()}
      />,
    );

    const areaBefore = surface(container).parentElement?.className ?? "";
    rerender(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        isFullscreen
        onToggleFullscreen={vi.fn()}
        chromeVisible={false}
      />,
    );
    const areaHidden = surface(container).parentElement?.className ?? "";

    expect(areaHidden).toBe(areaBefore);
  });

  it("windowed mode still shows the bar (chrome visibility never hides it outside fullscreen)", () => {
    const { container } = render(
      <NowPlayingView
        {...baseProps()}
        currentTrack={VIDEO}
        onToggleFullscreen={vi.fn()}
        chromeVisible={false}
      />,
    );

    const bar = container.querySelector<HTMLElement>(
      "[data-testid='video-player-bar']",
    );
    if (!bar) throw new Error("video player bar not rendered");
    expect(bar.className).not.toContain("pointer-events-none");
    expect(bar.className).not.toContain("absolute");
  });

  it("pointer movement on the video area asks the owner to reveal the chrome", () => {
    const onRevealChrome = vi.fn();
    const { container } = render(
      <NowPlayingView
        {...baseProps()}
        currentTrack={VIDEO}
        isFullscreen
        onToggleFullscreen={vi.fn()}
        onRevealChrome={onRevealChrome}
      />,
    );

    fireEvent.pointerMove(surface(container));

    expect(onRevealChrome).toHaveBeenCalled();
  });

  it("opening the More menu routes to the owner with the section AND the trigger anchor", () => {
    // Menu open/close is owned in App (it holds the React menu state and the
    // chrome suspension), so the bar only has to route the request. What must
    // hold here: the request still reaches the owner with the right section,
    // now carrying the measured trigger anchor (Slice 2), and no
    // fullscreen-only listener is introduced by the bar itself.
    // Old assertion: `expect(onOpenPlayerMenu).toHaveBeenCalledWith("full")`
    // — superseded because the anchor is now part of the call.
    const onOpenPlayerMenu = vi.fn();
    const { container } = render(
      <NowPlayingView
        {...baseProps()}
        currentTrack={VIDEO}
        isFullscreen
        onToggleFullscreen={vi.fn()}
        onOpenPlayerMenu={onOpenPlayerMenu}
      />,
    );

    const more = container.querySelector<HTMLButtonElement>(
      "[data-testid='video-player-bar'] button[aria-label='player.more']",
    );
    if (!more) throw new Error("More button not rendered");
    fireEvent.click(more);

    expect(onOpenPlayerMenu).toHaveBeenCalledWith("full", {
      kind: "button",
      rect: expect.anything() as DOMRect,
      trigger: more,
    });
  });

  it("paused playback does not pin the fullscreen chrome visible", () => {
    const props = baseProps();
    const { container } = render(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        isFullscreen
        isPlaying={false}
        onToggleFullscreen={vi.fn()}
        chromeVisible={false}
      />,
    );

    // Nothing in the bar may reintroduce visibility because playback is paused:
    // the hidden state is the CSS mechanism alone.
    const bar = container.querySelector<HTMLElement>(
      "[data-testid='video-player-bar']",
    );
    if (!bar) throw new Error("video player bar not rendered");
    expect(bar.className).toContain("opacity-0");
    expect(bar.className).toContain("pointer-events-none");
  });

  it("AUDIO mode never renders the video bar — the old stacked layout is intact", () => {
    const { container } = render(
      <NowPlayingView {...baseProps()} currentTrack={AUDIO} />,
    );

    expect(
      container.querySelector("[data-testid='video-player-bar']"),
    ).toBeNull();
    // The stacked info block (big title) is still there for audio.
    expect(container.querySelector("h1")).not.toBeNull();
  });
});


// ---------------------------------------------------------------------------
// F3: the video column must give the picture the whole content area. Measured
// live: toggling fullscreen flipped `isFullscreen` but the measured rect stayed
// byte-identical (x:12 y:56 w:1000 h:639) because BOTH states shared one fixed
// class on the video column — `pt-14 px-3 pb-2` — and the bar eats the
// remaining height. That band only reserved space for the video header, so it
// is gone in BOTH states; the collapse chevron now floats above the picture and
// follows the fullscreen chrome, and the exit toggle stays reachable.
// ---------------------------------------------------------------------------
describe("F3: fullscreen really enlarges the video surface", () => {
  /** The video column wrapper: surface -> flex area -> column. */
  function videoColumn(container: HTMLElement): HTMLElement {
    const area = container.querySelector<HTMLElement>(
      "[data-testid='video-surface']",
    )?.parentElement;
    const column = area?.parentElement;
    if (!column) throw new Error("video column not rendered");
    return column;
  }

  function backButton(container: HTMLElement): HTMLElement {
    const button = container.querySelector<HTMLElement>(
      'button[aria-label="common.close"]',
    );
    if (!button) throw new Error("close button not rendered");
    return button;
  }

  /** The positioned wrapper that owns the chevron's chrome classes. */
  function backWrapper(container: HTMLElement): HTMLElement {
    const wrapper = backButton(container).parentElement;
    if (!wrapper) throw new Error("close wrapper not rendered");
    return wrapper;
  }

  /** Outermost wrapper under <main> for the AUDIO branch, reached from the
   *  cover-art icon so the assertion does not depend on class strings. */
  function audioColumn(container: HTMLElement): HTMLElement {
    let el = container.querySelector(".lucide-music");
    while (el && el.parentElement?.tagName !== "MAIN") el = el.parentElement;
    if (!el) throw new Error("audio column not rendered");
    return el as HTMLElement;
  }

  it("windowed: the video column reserves no header band and the close chevron is present", () => {
    const { container } = render(
      <NowPlayingView
        {...baseProps()}
        currentTrack={VIDEO}
        onToggleFullscreen={vi.fn()}
      />,
    );

    // The reserved header band (`pt-14 px-3 pb-2`) is gone: the video viewport
    // fills the whole content area in windowed mode too.
    expect(videoColumn(container).className).not.toContain("pt-14");
    expect(videoColumn(container).className).not.toContain("px-3");
    expect(videoColumn(container).className).not.toContain("pb-2");
    expect(backButton(container)).toBeTruthy();
    // Windowed ignores chromeVisible: the chevron is always painted.
    expect(backWrapper(container).className).toContain("opacity-100");
    expect(backWrapper(container).className).not.toContain(
      "pointer-events-none",
    );
  });

  it("fullscreen: the header band stays gone; the chevron is present and follows the chrome", () => {
    const props = baseProps();
    const { container, rerender } = render(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        onToggleFullscreen={vi.fn()}
      />,
    );
    const before = videoColumn(container).className;

    rerender(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        isFullscreen
        onToggleFullscreen={vi.fn()}
      />,
    );
    const after = videoColumn(container).className;

    // No reserved header band in EITHER mode, so the picture gets the whole
    // content area in both; the surface stays the column's `flex-1 min-h-0`
    // child.
    expect(after).not.toContain("pt-14");
    expect(after).not.toContain("px-3");
    expect(after).not.toContain("pb-2");
    expect(before).not.toContain("pt-14");
    expect(before).not.toContain("px-3");
    expect(before).not.toContain("pb-2");
    expect(backButton(container)).toBeTruthy();
    expect(backWrapper(container).className).toContain("opacity-100");

    // Hidden chrome → the SAME fade + pointer-events policy as the bar.
    rerender(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        isFullscreen
        chromeVisible={false}
        onToggleFullscreen={vi.fn()}
      />,
    );
    const wrapper = backWrapper(container);
    expect(wrapper.className).toContain("opacity-0");
    expect(wrapper.className).toContain("pointer-events-none");
    // …but you can still LEAVE fullscreen, from the floating bar.
    expect(
      container.querySelector(
        "[data-testid='video-player-bar'] button[aria-label='player.exit_fullscreen']",
      ),
    ).not.toBeNull();
  });

  it("the measured surface survives the toggle — the rect synchroniser keeps its box", () => {
    const props = baseProps();
    const { container, rerender } = render(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        onToggleFullscreen={vi.fn()}
      />,
    );
    expect(
      container.querySelectorAll("[data-testid='video-surface']"),
    ).toHaveLength(1);

    rerender(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        isFullscreen
        onToggleFullscreen={vi.fn()}
      />,
    );
    expect(
      container.querySelectorAll("[data-testid='video-surface']"),
    ).toHaveLength(1);

    rerender(
      <NowPlayingView
        {...props}
        currentTrack={VIDEO}
        onToggleFullscreen={vi.fn()}
      />,
    );
    expect(
      container.querySelectorAll("[data-testid='video-surface']"),
    ).toHaveLength(1);
  });

  it("AUDIO fullscreen is untouched — the padding change is video-only", () => {
    const props = baseProps();
    const { container, rerender } = render(
      <NowPlayingView {...props} currentTrack={AUDIO} />,
    );
    const before = audioColumn(container).className;

    rerender(
      <NowPlayingView
        {...props}
        currentTrack={AUDIO}
        isFullscreen
        onToggleFullscreen={vi.fn()}
      />,
    );

    // The audio wrapper is byte-identical before and after fullscreen: the
    // video column's geometry change must not leak into the audio branch.
    expect(audioColumn(container).className).toBe(before);
    expect(before).toContain("p-6");
    expect(before).not.toContain("p-0");
    expect(container.querySelector("[data-testid='video-surface']")).toBeNull();
    // Audio keeps its back button: its fullscreen layout still reserves the
    // top band for it.
    expect(backButton(container)).not.toBeNull();
  });
});
