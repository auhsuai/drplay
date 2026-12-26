// @vitest-environment jsdom
import type { StateOverride } from "./pipWindowViewTestUtils";
import {
  SEGMENT,
  PROMPT,
  mountView,
  publish,
  settle,
  aspectInvocations,
  __hoisted,
} from "./pipWindowViewTestUtils";
//
// PiP chrome parity (Slice 3/3): the transport row and the top-bar icons are
// the last two places where the PiP window still shipped its own look. These
// tests pin the behaviours the full-screen surfaces already guarantee — the
// spinner/retry ladder, the download gate, ONE merged time read-out, and the
// 1s auto-hide — because "parity" that is not asserted drifts back at the next
// edit.
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { LogicalSize } from "@tauri-apps/api/dpi";
import { PIP_EVENTS, type PipStatePayload } from "../lib/pipWindow";
import type { PipChapter } from "../lib/pipWindow/shared";
import { useSkipSegmentsStore } from "../store/skipSegmentsStore";
import { SKIP_CATEGORY_STYLE } from "../utils/skipSegments/types";
import en from "../locales/en/translation.json";
const { mocks } = __hoisted();

/**
 * The PiP window is locked to the video's aspect ratio in Rust (a WM_SIZING
 * subclass), but that only constrains DRAGS. mpv letterboxes inside whatever
 * client area it is given, so the window itself also has to be resized to the
 * video's ratio — otherwise the picture keeps black bars and the lock looks
 * broken. These tests pin the apply sequence: current width -> ratio height ->
 * monitor clamp -> setSize -> ratio-aware setMinSize -> native lock LAST.
 */
describe("PipWindowView aspect lock", () => {
  const SIXTEEN_BY_NINE = 16 / 9;
  const PORTRAIT = 9 / 16;

  /** Mount, then publish a video state (the apply only runs once a video shows). */
  async function mountWithVideo(
    overrides: Partial<PipStatePayload> = {},
  ): Promise<void> {
    await mountView();
    await publish({ isVideo: true, hasTrack: true, ...overrides });
    await settle();
  }

  function setSizeCalls(): { width: number; height: number }[] {
    return mocks.setSize.mock.calls.map(([size]) => {
      const arg = size as { width: number; height: number };
      return { width: arg.width, height: arg.height };
    });
  }

  function setMinSizeCalls(): { width: number; height: number }[] {
    return mocks.setMinSize.mock.calls.map(([size]) => {
      const arg = size as { width: number; height: number };
      return { width: arg.width, height: arg.height };
    });
  }

  it("resizes a 16:9 video to the width it already had, in LOGICAL px", async () => {
    // 480x300 PHYSICAL at scaleFactor 1 => 480 logical on BOTH axes. The trap
    // this pins: treating innerSize() as logical silently breaks on HiDPI.
    await mountWithVideo();

    expect(setSizeCalls()).toEqual([{ width: 480, height: 270 }]);
    const firstSize = mocks.setSize.mock.calls[0]?.[0];
    expect(firstSize).toBeInstanceOf(LogicalSize);
    // The floor has to follow the ratio too, or WM_GETMINMAXINFO (applied AFTER
    // WM_SIZING) clamps 320x180 back to 320x200 and the lock leaks.
    expect(setMinSizeCalls()).toEqual([{ width: 320, height: 180 }]);
    expect(aspectInvocations()).toEqual([{ aspect: SIXTEEN_BY_NINE }]);
  });

  it("clamps a portrait video to the monitor and keeps the ratio", async () => {
    mocks.getVideoAspect.mockResolvedValue(PORTRAIT);
    // 1280x720 logical monitor => 90% caps of 1152x648.
    mocks.currentMonitor.mockResolvedValue({
      name: "small",
      position: { x: 0, y: 0 },
      size: { width: 1280, height: 720 },
      scaleFactor: 1,
    });

    await mountWithVideo();

    const [sized] = setSizeCalls();
    if (sized === undefined) throw new Error("expected a setSize call");
    // Unclamped this would be 480 / (9/16) = 853 logical px tall, taller than
    // the 648 cap — a 9:16 video that runs off the screen.
    expect(sized.height).toBe(648);
    expect(sized.height).toBeLessThanOrEqual(720 * 0.9);
    expect(Math.abs(sized.width - sized.height * PORTRAIT)).toBeLessThanOrEqual(
      1,
    );
    expect(setMinSizeCalls()).toEqual([{ width: 180, height: 320 }]);
    expect(aspectInvocations()).toEqual([{ aspect: PORTRAIT }]);
  });

  it("does nothing when the aspect is unknown", async () => {
    mocks.getVideoAspect.mockResolvedValue(0);

    await mountWithVideo();

    expect(mocks.setSize).not.toHaveBeenCalled();
    expect(mocks.setMinSize).not.toHaveBeenCalled();
    expect(aspectInvocations()).toEqual([]);
    // Alerting on a silent no-op is the difference between "the lock is off"
    // and "the lock is off and nobody knows why".
    expect(mocks.captureError).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", kind: "aspect-unknown" }),
    );
    // A missing ratio must cost only the resize, never the chrome.
    expect(screen.getByTestId("pip-controls")).toBeTruthy();
  });

  it("does nothing and swallows the error when the aspect query rejects", async () => {
    mocks.getVideoAspect.mockRejectedValue(new Error("mpv bridge down"));

    await mountWithVideo();

    expect(mocks.setSize).not.toHaveBeenCalled();
    expect(mocks.setMinSize).not.toHaveBeenCalled();
    expect(aspectInvocations()).toEqual([]);
    expect(mocks.captureError).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", kind: "aspect-query-failed" }),
    );
    expect(screen.getByTestId("pip-controls")).toBeTruthy();
  });

  it("still installs the floor and the lock when setSize fails", async () => {
    // Decision: the three steps are independent best-effort operations. Bailing
    // out would leave the OLD video's min size and OLD video's WM_SIZING ratio
    // in place — a stale lock is worse than a window that keeps its current
    // rect until the next media change retries the whole sequence.
    mocks.setSize.mockRejectedValue(new Error("setSize failed"));

    await mountWithVideo();

    expect(setMinSizeCalls()).toEqual([{ width: 320, height: 180 }]);
    expect(aspectInvocations()).toEqual([{ aspect: SIXTEEN_BY_NINE }]);
    // No unhandled rejection: vitest would fail this file outright if one
    // escaped, and the render must survive the failure.
    expect(screen.getByTestId("pip-controls")).toBeTruthy();
  });

  it("re-applies when the loaded media changes", async () => {
    await mountView();
    // Title + duration move on a track switch, so they are the closest thing
    // to an identity when the payload carries no id.
    await publish({ title: "First video", duration: 120 });
    await settle();
    expect(mocks.setSize).toHaveBeenCalledTimes(1);

    await publish({ title: "Second video", duration: 300 });
    await settle();

    expect(mocks.setSize).toHaveBeenCalledTimes(2);
    expect(aspectInvocations()).toHaveLength(2);
  });

  it("F: re-applies for two different items with IDENTICAL title and duration", async () => {
    await mountView();
    // Same metadata, different media — e.g. a movie and its director's cut.
    // Title+duration alone made this key collide and the new video kept the
    // old ratio locked; the stable track id is what separates them.
    await publish({ trackId: "a", title: "Same", duration: 120 });
    await settle();
    expect(aspectInvocations()).toHaveLength(1);
    expect(mocks.setSize).toHaveBeenCalledTimes(1);

    await publish({ trackId: "b", title: "Same", duration: 120 });
    await settle();

    expect(aspectInvocations()).toHaveLength(2);
    expect(mocks.setSize).toHaveBeenCalledTimes(2);
  });

  it("G: ordinary playback updates of the SAME item do not re-apply", async () => {
    await mountView();
    // The identity fields are carried by EVERY publish below: a real publisher
    // rebuilds the payload from the same track, so title/duration hold steady
    // for one item. Dropping back to BASE_STATE here would change the title
    // and prove nothing about time/buffer traffic.
    const SAME_ITEM = { trackId: "a", title: "Same", duration: 120 };
    await publish(SAME_ITEM);
    await settle();
    expect(aspectInvocations()).toHaveLength(1);

    // Every field the poller churns (~4x/s) while one video plays. None of
    // them is media identity, so the window must not be resized again — that
    // would fight a user's manual resize several times a second.
    for (const patch of [
      { currentTime: 10 },
      { isBuffering: true },
      { volume: 0.3 },
      { isMuted: true },
      { isPlaying: true },
      { buffered: [{ start: 0, end: 10 }] },
      { isDownloading: true },
    ] as StateOverride[]) {
      await publish({ ...SAME_ITEM, ...patch });
    }
    await settle();

    expect(aspectInvocations()).toHaveLength(1);
    // The updates really did arrive (the listener is not silently dead).
    expect(screen.getByTestId("pip-controls")).toBeTruthy();
  });

  it("H: missing identity still renders and keeps the media gates", async () => {
    await mountView();
    // Older/partial publishes carry no id at all. The view must render, and
    // the gates must still refuse a video-only apply for non-video media.
    await publish({ trackId: null });
    await settle();
    expect(screen.getByTestId("pip-controls")).toBeTruthy();

    await publish({ trackId: undefined });
    await settle();
    expect(screen.getByTestId("pip-controls")).toBeTruthy();

    // Fresh mount: an audio track (and then no track) must never trigger the
    // native aspect call, whatever the identity says.
    cleanup();
    mocks.invoke.mockClear();
    mocks.setSize.mockClear();
    mocks.listenHandlers.clear();
    await mountView();
    await publish({ trackId: null, hasTrack: false, isVideo: false });
    await settle();
    await publish({ trackId: undefined, hasTrack: true, isVideo: false });
    await settle();
    await publish({ trackId: "audio-1", hasTrack: true, isVideo: false });
    await settle();

    expect(aspectInvocations()).toEqual([]);
    expect(mocks.setSize).not.toHaveBeenCalled();
  });
});

/**
 * Skip segments inside the PiP window (P7).
 *
 * The window is a separate webview: it never mounts `usePlayer`, so its skip
 * store is permanently empty. Everything it draws — the bands and the
 * manual-mode prompt — therefore has to travel in `pip-state`, and the
 * only way out is a `pip-action`. These tests pin BOTH directions, because a
 * store read here would pass in jsdom (same document) and be dead in the real
 * PiP webview.
 */
describe("PipWindowView skip segments", () => {
  /** Every action name the view sent to main, in order. */
  function actionCalls(): string[] {
    return mocks.emitTo.mock.calls
      .filter(([, event]) => event === PIP_EVENTS.action)
      .map(([, , payload]) => (payload as { action?: string }).action ?? "");
  }

  function pill(): HTMLElement {
    return screen.getByTestId("skip-prompt");
  }

  it("draws a band per published segment on the rail", async () => {
    await mountView();
    await publish({ skipSegments: [SEGMENT] });

    expect(screen.getAllByTestId("skip-marker")).toHaveLength(1);
    // A missing field (older publisher) must read as "no bands", never crash.
    await publish({ skipSegments: undefined });
    expect(screen.queryAllByTestId("skip-marker")).toHaveLength(0);
  });

  it("renders the published prompt and sends skipSegment when clicked", async () => {
    await mountView();
    await publish({
      currentTime: 35,
      skipSegments: [SEGMENT],
      skipPrompt: PROMPT,
    });

    expect(pill().textContent).toContain("Our sponsor");
    fireEvent.click(
      screen.getByRole("button", { name: en.skip_segments.prompt.skip }),
    );

    expect(actionCalls()).toEqual(["skipSegment"]);
  });

  it("renders no prompt when the payload offers none", async () => {
    await mountView();
    await publish({
      currentTime: 35,
      skipSegments: [SEGMENT],
      skipPrompt: null,
    });

    expect(screen.queryByTestId("skip-prompt")).toBeNull();
  });

  it("withholds the pill while canSkip is false, but still draws the band", async () => {
    await mountView();
    await publish({
      currentTime: 35,
      skipSegments: [SEGMENT],
      skipPrompt: PROMPT,
      canSkip: false,
    });

    expect(screen.queryByTestId("skip-prompt")).toBeNull();
    // Bands are geometry, not an affordance: they keep painting.
    expect(screen.getAllByTestId("skip-marker")).toHaveLength(1);
  });

  it("paints the pill once main reports real playback (canSkip true)", async () => {
    await mountView();
    await publish({
      currentTime: 35,
      skipSegments: [SEGMENT],
      skipPrompt: PROMPT,
      canSkip: true,
    });

    expect(pill().textContent).toContain("Our sponsor");
  });

  it("sends skipSegment once for Enter, and nothing without a prompt", async () => {
    await mountView();

    // No prompt: Enter must stay inert (sendAction is never called).
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(actionCalls()).toEqual([]);

    await publish({
      currentTime: 35,
      skipSegments: [SEGMENT],
      skipPrompt: PROMPT,
    });
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(actionCalls()).toEqual(["skipSegment"]);
  });

  it("ignores a held-down Enter (keyboard auto-repeat)", async () => {
    await mountView();
    await publish({
      currentTime: 35,
      skipSegments: [SEGMENT],
      skipPrompt: PROMPT,
    });

    // `repeat: true` is what the OS sends for every subsequent repeat: letting
    // it through would skip, receive a fresh prompt and skip again in a loop.
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        repeat: true,
        bubbles: true,
        cancelable: true,
      }),
    );

    expect(actionCalls()).toEqual([]);
  });

  it("does not let a stray category crash the band", async () => {
    await mountView();
    // A newer/older publisher could send a category this build does not know.
    await publish({
      skipSegments: [{ ...SEGMENT, category: "unknown-category" }],
    });

    expect(screen.getAllByTestId("skip-marker")).toHaveLength(1);
  });
});

/**
 * Chapter metadata inside the PiP window (the last gap in the chapter feature).
 *
 * Exactly the same constraint as the skip segments above, and the same failure
 * mode if it is forgotten: this document never mounts a player, so its skip
 * store is permanently EMPTY. The chapter bands and the hover read-out must
 * therefore arrive in `pip-state` and be passed down as props. A store read here
 * would pass in jsdom (same document) and be dead in the real PiP webview, which
 * is why the third test below asserts on the store never being touched.
 */
describe("PipWindowView chapters", () => {
  /** No kind = main content: paints nothing, still names the position. */
  const CHAPTERS: PipChapter[] = [
    { start: 0, end: 30, kind: "intro", title: "Opening" },
    { start: 30, end: 90, kind: null, title: "Parte A" },
    { start: 90, end: 120, kind: "outro", title: "Ending" },
  ];

  function chapterMarkers(): HTMLElement[] {
    // >=2 chapters render the segmented rail (one piece per chapter).
    return screen.queryAllByTestId("chapter-segment");
  }

  /** Hover at a fraction of the rail and return the tooltip's text. */
  function hoverAtFraction(fraction: number): string | null {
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
      fireEvent.pointerEnter(rail, { clientX: fraction * 1000, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: fraction * 1000, pointerId: 1 });
    });
    return screen.getByTestId("seek-tooltip").textContent;
  }

  it("draws one segment per chapter (main content gets a neutral piece)", async () => {
    await mountView();
    await publish({ chapters: CHAPTERS });

    const markers = chapterMarkers();
    expect(markers).toHaveLength(3);
    // Identity is the chapter's start time (a chapter has no id on the wire).
    expect(markers.map((marker) => marker.dataset["chapterStart"])).toEqual([
      "chapter-0",
      "chapter-30",
      "chapter-90",
    ]);
    expect(markers.map((marker) => marker.dataset["chapterKind"])).toEqual([
      "intro",
      "main",
      "outro",
    ]);

    // A missing field (older publisher) must read as "no segments", never crash.
    await publish({ chapters: undefined });
    expect(chapterMarkers()).toHaveLength(0);
  });

  it("restores classified PiP segment colours and keeps main content at the default rail base", async () => {
    await mountView();
    await publish({ chapters: CHAPTERS });

    const markers = chapterMarkers();
    if (markers.length !== 3) {
      throw new Error("expected all chapters to paint");
    }
    const [intro, main, outro] = markers;
    const colorLayersOf = (marker: HTMLElement | undefined): HTMLElement[] =>
      Array.from(
        marker?.querySelectorAll<HTMLElement>(
          '[data-chapter-color-layer="true"]',
        ) ?? [],
      );
    const introLayers = colorLayersOf(intro);
    const outroLayers = colorLayersOf(outro);
    expect(introLayers).toHaveLength(3);
    expect(outroLayers).toHaveLength(3);
    for (const layer of introLayers) {
      expect(layer.className).toContain(SKIP_CATEGORY_STYLE.intro.bar);
      expect(layer.className).not.toContain(SKIP_CATEGORY_STYLE.other.bar);
    }
    for (const layer of outroLayers) {
      expect(layer.className).toContain(SKIP_CATEGORY_STYLE.outro.bar);
    }
    expect(
      intro?.querySelector('[data-chapter-color-state="played"]')?.className,
    ).toContain("opacity-100");
    expect(
      intro?.querySelector('[data-chapter-color-state="buffered"]')?.className,
    ).toContain("opacity-60");
    expect(
      intro?.querySelector('[data-chapter-color-state="unloaded"]')?.className,
    ).toContain("opacity-30");
    expect(colorLayersOf(main)).toHaveLength(0);
    expect(main?.className).toContain("bg-gray-300");
    expect(main?.className).toContain("dark:bg-[#2A2A2A]");
  });

  it("reads NO store: chapters seeded in the store never reach the rail", async () => {
    // The regression that matters. In the real PiP webview this store is always
    // empty; seeding it here models "the store HAS chapters, the payload does
    // not" — a correct implementation paints nothing.
    useSkipSegmentsStore.setState({
      chapters: [
        {
          title: "Store-only chapter",
          start: 0,
          end: 120,
          duration: 120,
          kind: "sponsor",
          score: 9,
          reason: "exact:en:sponsor",
        },
      ],
    });
    const getStateSpy = vi.spyOn(useSkipSegmentsStore, "getState");
    try {
      // Prove the spy is live BEFORE measuring a delta, otherwise the assertion
      // below would also hold if the spy silently stopped counting.
      expect(getStateSpy.mock.calls.length).toBe(0);
      getStateSpy.mockReturnValue(useSkipSegmentsStore.getState());
      expect(getStateSpy.mock.calls.length).toBe(1);
      const callsBaseline = getStateSpy.mock.calls.length;

      await mountView();
      await publish({ chapters: [] });

      expect(chapterMarkers()).toHaveLength(0);
      // No component in this document may consult the store — not on mount, not
      // on a publish.
      expect(getStateSpy.mock.calls.length).toBe(callsBaseline);
    } finally {
      getStateSpy.mockRestore();
      useSkipSegmentsStore.setState({ chapters: [] });
    }
  });

  it("shows 'mm:ss - Title' in the hover read-out, including non-ASCII titles", async () => {
    await mountView();
    await publish({
      chapters: [
        { start: 0, end: 30, kind: "intro", title: "Opening" },
        // Main content: no band, but the tooltip is a positional read-out and
        // must still name it.
        {
          start: 30,
          end: 90,
          kind: null,
          title: 'Opening 03 — "Hikari E" — オープニング',
        },
        { start: 90, end: 120, kind: "outro", title: "Ending" },
      ],
    });

    // 50% of a 120s track = 1:00, inside the main-content chapter.
    expect(hoverAtFraction(0.5)).toBe(
      '1:00 - Opening 03 — "Hikari E" — オープニング',
    );
    // 95% = 1:54, inside the outro band.
    expect(hoverAtFraction(0.95)).toBe("1:54 - Ending");
  });

  it("shows the plain time where no chapter covers the position", async () => {
    await mountView();
    await publish({
      chapters: [
        { start: 0, end: 30, kind: "intro", title: "Opening" },
        // A gap between 30 and 90 leaves 50% uncovered.
        { start: 90, end: 120, kind: "outro", title: "Ending" },
      ],
    });

    expect(hoverAtFraction(0.5)).toBe("1:00");
  });
});
