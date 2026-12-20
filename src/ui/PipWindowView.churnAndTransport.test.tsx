// @vitest-environment jsdom
import type { StateOverride} from "./pipWindowViewTestUtils";
import { BASE_STATE, SEGMENT, PROMPT, mountView, publish, transportButton, hasIcon, __hoisted } from "./pipWindowViewTestUtils";
//
// PiP chrome parity (Slice 3/3): the transport row and the top-bar icons are
// the last two places where the PiP window still shipped its own look. These
// tests pin the behaviours the full-screen surfaces already guarantee — the
// spinner/retry ladder, the download gate, ONE merged time read-out, and the
// 1s auto-hide — because "parity" that is not asserted drifts back at the next
// edit.
import { act, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PIP_EVENTS, type PipStatePayload } from "../lib/pipWindow";
import en from "../locales/en/translation.json";
const { mocks } = __hoisted();

describe("PipWindowView pip-state churn", () => {
  /**
   * Zero the render counter, so every assertion below is a DELTA.
   *
   * The count comes from the mocked `VideoSurface` (`videoSurfaceRenders`): it
   * is a child of `PipWindowView`, so it is invoked exactly once per PiP render
   * and can still be observed after the view's own `setState` commits — which a
   * wrapper element around the view cannot, because a child's state update does
   * not re-render its parent.
   */
  function resetRenderCount(): number {
    mocks.videoSurfaceRenders = 0;
    return mocks.videoSurfaceRenders;
  }

  it("does NOT re-render when a publish repeats the same content and playhead", async () => {
    await mountView();
    await publish({ currentTime: 42 }); // settle one real publish first

    const rendersAfterMount = resetRenderCount();

    const payload: PipStatePayload = {
      ...BASE_STATE,
      currentTime: 42,
      skipSegments: [SEGMENT],
      chapters: [{ start: 0, end: 30, kind: "intro", title: "Opening" }],
    };
    const handler = mocks.listenHandlers.get(PIP_EVENTS.state);
    if (handler === undefined) throw new Error("expected a pip-state listener");

    /**
     * One arrival, committed through act so React flushes what it decides to do.
     *
     * The payload is put through `structuredClone` on purpose — that is exactly
     * what Tauri's `emitTo` does to it. Without the clone this test would hand
     * the view main's OWN array objects, and a reference-only comparison would
     * look like it worked here while never bailing out in the real app (where
     * every publish arrives as a fresh clone).
     */
    const arrive = async (): Promise<void> => {
      await act(async () => {
        handler({ payload: structuredClone(payload) });
        await Promise.resolve();
      });
    };

    // First arrival applies the state: it must render (a real change).
    await arrive();
    expect(mocks.videoSurfaceRenders).toBeGreaterThan(rendersAfterMount);

    // The second, identical arrival must be a NO-OP: the playhead goes through
    // its own channel and every other field compares equal by VALUE, so React
    // gets the SAME state object back and bails out of the render entirely.
    // Before this fix `{...previous, ...payload}` allocated a new object on
    // every publish and re-rendered the whole window ~4x/s for a playhead that
    // never moved.
    const beforeSecond = mocks.videoSurfaceRenders;
    await arrive();
    expect(mocks.videoSurfaceRenders).toBe(beforeSecond);

    // ...and the values really are on screen, so the bail-out is not a dead
    // listener: the playhead reached the clock and the chapter band painted.
    expect(screen.getByTestId("pip-time-current").textContent).toBe("0:42");
    expect(screen.queryAllByTestId("chapter-marker")).toHaveLength(1);
  });

  it("re-renders when only a nested field inside an array changed", async () => {
    // The value compare is one level deep per entry, so it must still notice a
    // chapter whose TITLE moved while its geometry stayed. A reference compare
    // would miss this after a clone; a keys-only compare would miss it always.
    await mountView();
    await publish({
      currentTime: 10,
      chapters: [{ start: 0, end: 30, kind: "intro", title: "Opening" }],
    });

    const before = mocks.videoSurfaceRenders;
    await publish({
      chapters: [{ start: 0, end: 30, kind: "intro", title: "Cold open" }],
    });

    expect(mocks.videoSurfaceRenders).toBeGreaterThan(before);
    // The band's title is the hover read-out, so the new name is observable.
    expect(screen.getByTestId("chapter-marker").getAttribute("title")).toBe(
      "Cold open",
    );
  });

  it("re-renders for a REAL change on the non-playhead fields", async () => {
    await mountView();
    await publish({ currentTime: 10, volume: 0.5 });

    // Each of these is a different kind of real update the bail-out must not
    // swallow: a control's look (volume), a flag, a track switch, metadata
    // arriving, an error, the end of the video.
    for (const patch of [
      { volume: 0.2 },
      { isMuted: true },
      { isPlaying: true },
      { title: "Another video", trackId: "video-2" },
      { chapters: [{ start: 0, end: 30, kind: "intro", title: "Opening" }] },
      { hasError: true },
      { hasEnded: true },
    ] as StateOverride[]) {
      const before = mocks.videoSurfaceRenders;
      await publish({ ...patch });
      expect(mocks.videoSurfaceRenders).toBeGreaterThan(before);
    }

    // The prompt is its own gate (module flag + rendered pill), so it is
    // asserted through the DOM rather than only through the counter.
    await publish({ skipPrompt: PROMPT });
    expect(screen.getByTestId("skip-prompt")).toBeTruthy();
  });

  it("a playhead-only publish still moves the bar and the clock without a re-render", async () => {
    await mountView();
    await publish({ currentTime: 12, duration: 120 });

    const before = mocks.videoSurfaceRenders;
    await publish({ currentTime: 60 });

    // This is the strongest half of the fix: the position is not React state,
    // so the one field that always changes repaints its two leaves and nothing
    // else. The rail subtree (chapter bands, prompt, transport) is untouched.
    expect(mocks.videoSurfaceRenders).toBe(before);
    expect(screen.getByTestId("pip-time-current").textContent).toBe("1:00");
    // 60 / 120 seconds = 50% of the rail.
    expect(screen.getByTestId("progress-fill").style.width).toBe("50%");
    expect(screen.getByRole("slider").getAttribute("aria-valuetext")).toBe(
      "1:00",
    );
  });

  it("the seek echo shows the target immediately (patch on the playhead channel)", async () => {
    await mountView();
    await publish({ currentTime: 12, duration: 120 });
    expect(screen.getByTestId("pip-time-current").textContent).toBe("0:12");

    // The real `handleSeek` path: the bar's onSeek → `patchCurrentTime` +
    // `sendAction`. Driving the rail's pointer sequence is the honest test that
    // the optimistic echo still lands before main answers.
    const rail = screen.getByRole("slider");
    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue({
      left: 0,
      right: 1000,
      width: 1000,
      top: 600,
      bottom: 604,
      height: 4,
      x: 0,
      y: 600,
      toJSON: () => undefined,
    });
    act(() => {
      fireEvent.pointerDown(rail, { clientX: 750, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 750, pointerId: 1 });
    });

    // 75% of 120s = 90s, on the clock AND the fill, with no new publish.
    expect(screen.getByTestId("pip-time-current").textContent).toBe("1:30");
    expect(screen.getByTestId("progress-fill").style.width).toBe("75%");
    expect(mocks.emitTo).toHaveBeenCalledWith("main", PIP_EVENTS.action, {
      action: "seek",
      payload: 90,
    });
  });
});


describe("PipWindowView transport button", () => {
  it("becomes the retry affordance while the track has an error", async () => {
    await mountView();
    await publish({ hasError: true });

    const button = transportButton();
    expect(hasIcon(button, "refresh-cw")).toBe(true);
    expect(button.getAttribute("aria-label")).toBe("Retry");

    fireEvent.click(button);
    expect(mocks.emitTo).toHaveBeenCalledWith("main", PIP_EVENTS.action, {
      action: "retry",
      payload: undefined,
    });
  });

  it("spins while buffering without disabling the button", async () => {
    await mountView();
    await publish({ isBuffering: true, isPlaying: false });

    const button = transportButton();
    expect(hasIcon(button, "loader-circle")).toBe(true);
    expect(button.disabled).toBe(false);
    expect(hasIcon(button, "play")).toBe(false);
  });

  it("spins and disables itself during the download window", async () => {
    await mountView();
    await publish({ isDownloading: true, isPlaying: false });

    const button = transportButton();
    expect(hasIcon(button, "loader-circle")).toBe(true);
    expect(button.disabled).toBe(true);
  });

  it("prefers the retry icon over the spinner when the track errored", async () => {
    await mountView();
    await publish({ hasError: true, isBuffering: true });

    expect(hasIcon(transportButton(), "refresh-cw")).toBe(true);
    expect(hasIcon(transportButton(), "loader-circle")).toBe(false);
  });

  it("shows Pause while playing and toggles playback on click", async () => {
    await mountView();
    await publish({ isPlaying: true });

    const button = transportButton();
    expect(hasIcon(button, "pause")).toBe(true);
    expect(button.getAttribute("aria-label")).toBe("Pause");

    fireEvent.click(button);
    expect(mocks.emitTo).toHaveBeenCalledWith("main", PIP_EVENTS.action, {
      action: "togglePlay",
      payload: undefined,
    });
  });

  it("shows Play while paused", async () => {
    await mountView();
    await publish({ isPlaying: false });

    expect(hasIcon(transportButton(), "play")).toBe(true);
  });
});


/**
 * The transport trio used to sit in the bottom gradient bar, i.e. in a corner
 * of a window whose whole job is playing one video. Play/pause must be the
 * thing the eye lands on, so the trio moved to a centred overlay. These tests
 * pin the MOVE (not just the presence) — the buttons still exist, still carry
 * the same labels, but they must no longer live in the bottom bar row.
 */
describe("PipWindowView centred transport trio", () => {
  function centreGroup(): HTMLElement {
    return screen.getByTestId("pip-transport-center");
  }

  function bottomBar(): HTMLElement {
    return screen.getByTestId("pip-bottom-bar");
  }

  it("renders prev/play/next inside the centred overlay, out of the bottom bar", async () => {
    await mountView();

    const centre = centreGroup();
    const play = transportButton();
    const prev = screen.getByRole("button", { name: en.player.prev });
    const next = screen.getByRole("button", { name: en.player.next });

    expect(centre.contains(play)).toBe(true);
    expect(centre.contains(prev)).toBe(true);
    expect(centre.contains(next)).toBe(true);
    // The clock is chrome of the bottom row and must NOT travel with them.
    expect(centre.contains(screen.getByTestId("pip-time-display"))).toBe(false);
    // Sibling of the bottom bar: both are direct children of the chrome node.
    expect(centre.parentElement).toBe(bottomBar().parentElement);
    expect(bottomBar().contains(play)).toBe(false);
    expect(bottomBar().contains(prev)).toBe(false);
    expect(bottomBar().contains(next)).toBe(false);
  });

  it("hides and reappears with the rest of the chrome", async () => {
    vi.useFakeTimers();
    await mountView();

    const controls = screen.getByTestId("pip-controls");
    // Living inside `pip-controls` is what makes it inherit opacity-0 + inert.
    expect(controls.contains(centreGroup())).toBe(true);

    act(() => {
      vi.advanceTimersByTime(1_100);
    });

    expect(controls.className).toContain("opacity-0");
    expect(controls.contains(centreGroup())).toBe(true);
  });

  it("keeps the trio usable in the compact layout", async () => {
    // Same trigger as the compact time-display test: the height is read once
    // by the state initializer, so the spy has to be installed before mount.
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(300);
    await mountView();

    expect(centreGroup().contains(transportButton())).toBe(true);
    expect(screen.getByRole("button", { name: en.player.prev })).toBeTruthy();
    expect(screen.getByRole("button", { name: en.player.next })).toBeTruthy();
  });
});


describe("PipWindowView merged time display", () => {
  it("renders ONE 'current / total' read-out", async () => {
    await mountView();
    await publish({ currentTime: 12, duration: 120 });

    const display = screen.getByTestId("pip-time-display");
    expect(display.textContent).toBe("0:12 / 2:00");
    // The seek bar no longer draws its own clocks, so this is the only one.
    expect(screen.queryAllByTestId("pip-time-display")).toHaveLength(1);
  });

  it("falls back to --:-- before a duration is known", async () => {
    await mountView();
    await publish({ currentTime: 0, duration: 0 });

    expect(screen.getByTestId("pip-time-display").textContent).toBe(
      "0:00 / --:--",
    );
  });

  it("keeps the read-out in compact layout", async () => {
    // The compact row drops the seek bar, so without the merged display the
    // window would have no time read-out at all.
    vi.spyOn(window, "innerHeight", "get").mockReturnValue(300);
    await mountView();
    await publish({ currentTime: 12, duration: 120 });

    expect(screen.getByTestId("pip-time-display").textContent).toBe(
      "0:12 / 2:00",
    );
  });
});
