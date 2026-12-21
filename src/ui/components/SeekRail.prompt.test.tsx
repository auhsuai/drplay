// @vitest-environment jsdom
import {
  cleanup,
  act,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { createRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SeekRail } from "./SeekRail";
import { SeekLabelHostContext } from "./seekLabelPlacement";
import {
  SEEK_PROMPT_GAP_PX,
  SEEK_PROMPT_STACKED_GAP_PX,
} from "./seekLabelPlacement";
import en from "../../locales/en/translation.json";
import {
  makeSegment,
  renderRail,
  renderHoverableRail,
  SeekRailHarness,
  markers,
} from "./SeekRail.testUtils";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the shipped
  // copy instead of hard-coded fallbacks.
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
      t: (
        key: string,
        options?: string | { defaultValue?: string },
      ): string => {
        const fallback =
          typeof options === "string" ? options : options?.defaultValue;
        return resolveKey(key) ?? fallback ?? key;
      },
    }),
  };
});

afterEach(() => {
  cleanup();
});

describe("SeekRail manual-mode prompt", () => {
  const promptSegment = makeSegment({ start: 40, end: 60, category: "intro" });

  it("renders a keyboard-reachable button centred on the band", () => {
    const onSkipPrompt = vi.fn();
    renderRail({ activePrompt: promptSegment, onSkipPrompt });

    const button = screen.getByRole("button", { name: "Skip this segment" });
    // A real <button> is Tab-reachable and Enter/Space-activatable for free.
    expect(button.tagName).toBe("BUTTON");
    expect(button.getAttribute("type")).toBe("button");

    // Centre of [40,60] on a 100s track = 50% of the rail. jsdom has no layout,
    // so the rail measures 0×0 and the anchor collapses to the label's half
    // width; what survives without layout is the centring transform and the
    // pointer contract (the real position is pinned in the portalled-label
    // suite, which stubs the rail's rect).
    const pill = screen.getByTestId("skip-prompt");
    expect(pill.className).toContain("-translate-x-1/2");
    expect(Number.isFinite(Number.parseFloat(pill.style.left))).toBe(true);
    // The CONTAINER is transparent to the pointer: it floats over the bar's own
    // time read-out, so an auto container swallowed presses meant for it. The
    // controls inside carry `pointer-events-auto` instead, so the pill's padding
    // falls through while both buttons stay clickable.
    expect(pill.className).toContain("pointer-events-none");
    expect(pill.className).not.toContain("pointer-events-auto");

    const skipButton = within(pill).getByRole("button", {
      name: en.skip_segments.prompt.skip,
    });
    expect(skipButton.className).toContain("pointer-events-auto");
  });

  it("shows the category label and the command's key", () => {
    renderRail({ activePrompt: promptSegment, onSkipPrompt: vi.fn() });

    expect(screen.getByText(en.skip_segments.category.intro)).toBeTruthy();
    expect(screen.getByText(en.skip_segments.prompt.key)).toBeTruthy();
  });

  it("prefers the user's own label and keeps the category beside it", () => {
    renderRail({
      activePrompt: makeSegment({
        start: 0,
        end: 10,
        category: "sponsor",
        label: "My sponsor read",
      }),
      onSkipPrompt: vi.fn(),
    });

    expect(screen.getByText("My sponsor read")).toBeTruthy();
    // The category is still named â€” it is what the band's colour means.
    expect(screen.getByText(en.skip_segments.category.sponsor)).toBeTruthy();
  });

  it("falls back to the category when the label is blank (whitespace-only override)", () => {
    renderRail({
      activePrompt: makeSegment({ category: "recap", label: "   " }),
      onSkipPrompt: vi.fn(),
    });

    // The category is shown once â€” as the primary text, not as a secondary
    // span beside an empty label.
    expect(screen.getByText(en.skip_segments.category.recap)).toBeTruthy();
  });

  it("calls onSkipPrompt when the button is clicked", () => {
    const onSkipPrompt = vi.fn();
    renderRail({ activePrompt: promptSegment, onSkipPrompt });

    fireEvent.click(screen.getByRole("button", { name: "Skip this segment" }));

    expect(onSkipPrompt).toHaveBeenCalledTimes(1);
  });

  it("does not render a prompt without an active prompt", () => {
    renderRail({ activePrompt: null, onSkipPrompt: vi.fn() });

    expect(screen.queryByTestId("skip-prompt")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Skip this segment" }),
    ).toBeNull();
  });

  it("stays a pure display when the consumer does not wire onSkipPrompt", () => {
    renderRail({ activePrompt: promptSegment });

    expect(screen.queryByTestId("skip-prompt")).toBeNull();
  });

  it("does not render a prompt when the track has no duration", () => {
    renderRail({
      duration: 0,
      activePrompt: promptSegment,
      onSkipPrompt: vi.fn(),
    });

    expect(screen.queryByTestId("skip-prompt")).toBeNull();
  });

  it("hides the prompt while playback readiness withholds it (canPrompt=false)", () => {
    renderRail({
      activePrompt: promptSegment,
      onSkipPrompt: vi.fn(),
      canPrompt: false,
    });

    expect(screen.queryByTestId("skip-prompt")).toBeNull();
    expect(
      screen.queryByRole("button", { name: "Skip this segment" }),
    ).toBeNull();
  });

  it("still paints the prompt when canPrompt is absent (back-compat for other callers)", () => {
    renderRail({ activePrompt: promptSegment, onSkipPrompt: vi.fn() });

    expect(screen.getByTestId("skip-prompt")).not.toBeNull();
  });

  it("keeps painting the MARKER bands while canPrompt is false (geometry, not an affordance)", () => {
    renderRail({
      segments: [makeSegment({ start: 10, end: 20 })],
      activePrompt: promptSegment,
      onSkipPrompt: vi.fn(),
      canPrompt: false,
    });

    expect(markers()).toHaveLength(1);
    expect(screen.queryByTestId("skip-prompt")).toBeNull();
  });

  it("clamps the anchor of a prompt on a segment at the track's end", () => {
    renderRail({
      activePrompt: makeSegment({ start: 95, end: 100 }),
      onSkipPrompt: vi.fn(),
    });

    // The anchor is a VIEWPORT pixel now that the pill is portalled (see
    // "floating labels escape the shell's clippers" for the full contract).
    // jsdom has no layout, so the rail measures 0×0 and the clamped anchor can
    // only be the label's half-width — the point here is that it is finite and
    // never negative, i.e. a band at the track's end cannot push it off screen.
    const left = Number.parseFloat(
      screen.getByTestId("skip-prompt").style.left,
    );
    expect(Number.isFinite(left)).toBe(true);
    expect(left).toBeGreaterThanOrEqual(0);
  });
});

describe("SeekRail prompt dismiss", () => {
  it("renders no dismiss control when the consumer does not wire one", () => {
    renderRail({
      duration: 100,
      segments: [makeSegment({ start: 10, end: 20 })],
      activePrompt: makeSegment({ start: 10, end: 20 }),
      onSkipPrompt: vi.fn(),
      canPrompt: true,
    });

    expect(screen.getByTestId("skip-prompt")).toBeTruthy();
    expect(screen.queryByTestId("skip-prompt-dismiss")).toBeNull();
  });

  it("puts a dismiss control to the right of the skip action and fires it", () => {
    const onDismissPrompt = vi.fn();
    renderRail({
      duration: 100,
      segments: [makeSegment({ start: 10, end: 20 })],
      activePrompt: makeSegment({ start: 10, end: 20 }),
      onSkipPrompt: vi.fn(),
      onDismissPrompt,
      canPrompt: true,
    });

    const pill = screen.getByTestId("skip-prompt");
    const skipButton = within(pill).getByRole("button", {
      name: en.skip_segments.prompt.skip,
    });
    const dismissButton = screen.getByTestId("skip-prompt-dismiss");

    // Reading order: the primary affordance first, dismissal after it.
    expect(
      skipButton.compareDocumentPosition(dismissButton) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();

    fireEvent.click(dismissButton);
    expect(onDismissPrompt).toHaveBeenCalledTimes(1);
  });

  it("renders exactly the skip and dismiss controls, with no undo affordance", () => {
    // Guard against the removed "undo the last skip" control coming back: the
    // prompt row was widened to hold it once, so the row's shape is pinned here
    // and the label it used no longer ships.
    renderRail({
      duration: 100,
      segments: [makeSegment({ start: 10, end: 20 })],
      activePrompt: makeSegment({ start: 10, end: 20 }),
      onSkipPrompt: vi.fn(),
      onDismissPrompt: vi.fn(),
      canPrompt: true,
    });

    const pill = screen.getByTestId("skip-prompt");
    // Two controls, and only two: the primary skip action and the ✕ dismiss.
    expect(within(pill).getAllByRole("button")).toHaveLength(2);
    expect(
      within(pill).getByRole("button", {
        name: en.skip_segments.prompt.skip,
      }),
    ).toBeTruthy();
    expect(
      within(pill).getByRole("button", {
        name: en.skip_segments.prompt.dismiss,
      }),
    ).toBe(screen.getByTestId("skip-prompt-dismiss"));
    // The removed control's label must not survive in the shipped copy either:
    // a leftover key is how the affordance would get re-added unnoticed.
    expect(en.skip_segments.prompt).not.toHaveProperty("undo");
  });
});

describe("SeekRail hover tooltip vs skip prompt", () => {
  /**
   * Both labels hang above the rail, so they used to be mutually exclusive: the
   * pill won and the read-out was dropped.
   *
   * That guard is wrong now. Every classified chapter is a skip candidate, and a
   * chapter list TILES the track — so with a category on `ask` a prompt is
   * offered at essentially every instant, and "hide the tooltip while a prompt
   * is up" means "hide the tooltip for the whole track". That is the reported
   * "no tooltip at all".
   *
   * They are stacked instead: the tooltip stays at its natural gap, the pill is
   * lifted clear of it. Neither occludes the other.
   */
  it("keeps the read-out visible while the prompt is offered, and stacks the pill above it", () => {
    const onSkipPrompt = vi.fn();
    renderRail({
      duration: 100,
      segments: [makeSegment({ start: 10, end: 20 })],
      activePrompt: makeSegment({ start: 10, end: 20 }),
      onSkipPrompt,
      isHovering: true,
    });

    // BOTH are painted: the prompt is an action, the tooltip is the position.
    expect(screen.getByTestId("skip-prompt")).toBeTruthy();
    expect(screen.getByTestId("seek-tooltip")).toBeTruthy();
  });

  it("gives the pill a taller gap when the read-out is also up, so it cannot overlap it", () => {
    // jsdom has no layout: every rail reports an all-zero rect, so `bottom`
    // collapses to `innerHeight + gap` and the gap itself is what the assertion
    // can read exactly. That is the quantity under test anyway.
    const promptSegment = makeSegment({ start: 40, end: 60 });
    const { rerender } = render(
      <SeekLabelHostContext.Provider value={{ element: null, enabled: true }}>
        <SeekRailHarness
          isHovering
          activePrompt={promptSegment}
          onSkipPrompt={vi.fn()}
        />
      </SeekLabelHostContext.Provider>,
    );

    const stackedBottom = Number.parseFloat(
      screen.getByTestId("skip-prompt").style.bottom,
    );
    expect(stackedBottom).toBe(window.innerHeight + SEEK_PROMPT_STACKED_GAP_PX);

    // Same prompt, pointer no longer on the rail: the pill drops back to its
    // natural gap, because there is no read-out to clear.
    rerender(
      <SeekLabelHostContext.Provider value={{ element: null, enabled: true }}>
        <SeekRailHarness
          isHovering={false}
          activePrompt={promptSegment}
          onSkipPrompt={vi.fn()}
        />
      </SeekLabelHostContext.Provider>,
    );
    const naturalBottom = Number.parseFloat(
      screen.getByTestId("skip-prompt").style.bottom,
    );

    expect(screen.queryByTestId("seek-tooltip")).toBeNull();
    expect(naturalBottom).toBe(window.innerHeight + SEEK_PROMPT_GAP_PX);

    // The lift is exactly the tooltip's own slot, derived from its geometry:
    // gap + rendered height + separation. A hand-tuned second constant would
    // silently stop clearing the label as soon as the label style changed.
    expect(stackedBottom - naturalBottom).toBe(
      SEEK_PROMPT_STACKED_GAP_PX - SEEK_PROMPT_GAP_PX,
    );
  });

  it("still shows the hover tooltip when no prompt is offered", () => {
    renderRail({ duration: 100, isHovering: true });

    expect(screen.getByTestId("seek-tooltip")).toBeTruthy();
    expect(screen.queryByTestId("skip-prompt")).toBeNull();
  });
});

describe("SeekRail floating labels escape the shell's clippers", () => {
  /**
   * The bug this pins: both labels used to be `absolute bottom-full` children of
   * the rail, and every ancestor the shell offers clips (App root, shell grid,
   * `#content-area`, the content row — all `overflow-hidden`). In a windowed app
   * that cut the label off, and at 0% / 100% of an edge-to-edge rail it removed
   * half of it. A `position: fixed` label portalled out of the rail cannot be
   * clipped by ancestor overflow at all; the assertions below are the guarantee
   * that both properties (out-of-tree + viewport clamping) actually hold.
   */
  const VIEWPORT_WIDTH = 1024;
  /** Half the fallback label width — the overhang of a centred box. */
  const HALF_LABEL = 22;

  /** A rail far from the window's left edge, so rail-space and viewport-space differ. */
  function mockRailRect(): HTMLElement {
    const rail = screen.getByRole("slider");
    const rect = {
      left: 300,
      right: 500,
      top: 600,
      bottom: 604,
      width: 200,
      height: 4,
      x: 300,
      y: 600,
      toJSON: () => undefined,
    } as DOMRect;
    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(rect);
    return rail;
  }

  /** The rail's rect but pinned to the window's edges, as the "top" variant is. */
  function mockEdgeToEdgeRailRect(): HTMLElement {
    const rail = screen.getByRole("slider");
    const rect = {
      left: 0,
      right: VIEWPORT_WIDTH,
      top: 600,
      bottom: 604,
      width: VIEWPORT_WIDTH,
      height: 4,
      x: 0,
      y: 600,
      toJSON: () => undefined,
    } as DOMRect;
    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(rect);
    return rail;
  }

  function hoverAt(rail: HTMLElement, clientX: number) {
    act(() => {
      fireEvent.pointerEnter(rail, { clientX, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX, pointerId: 1 });
    });
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("renders the tooltip OUTSIDE the rail, in the document body", () => {
    const { container } = renderRail({
      duration: 100,
      isHovering: true,
    });
    const rail = screen.getByRole("slider");
    const tooltip = screen.getByTestId("seek-tooltip");

    // The whole point: an ancestor of the rail can no longer clip it, because it
    // is not below the rail any more.
    expect(rail.contains(tooltip)).toBe(false);
    expect(container.contains(tooltip)).toBe(false);
    expect(document.body.contains(tooltip)).toBe(true);
  });

  it("renders the skip prompt OUTSIDE the rail too (the same clipping ancestors)", () => {
    renderRail({
      duration: 100,
      activePrompt: makeSegment({ start: 40, end: 60 }),
      onSkipPrompt: vi.fn(),
    });
    const rail = screen.getByRole("slider");
    const pill = screen.getByTestId("skip-prompt");

    expect(rail.contains(pill)).toBe(false);
    expect(document.body.contains(pill)).toBe(true);
    // A portalled pill no longer needs to stop the rail's pointerdown — it is
    // not a descendant, so the rail's own gesture handlers never see the press.
    const buttons = within(pill).getAllByRole("button");
    expect(buttons.length).toBeGreaterThan(0);
    for (const button of buttons) {
      expect(button.className).toContain("pointer-events-auto");
    }
  });

  it("positions the tooltip in VIEWPORT coordinates, not rail-relative ones", () => {
    renderHoverableRail({ duration: 100 });
    const rail = mockRailRect();

    hoverAt(rail, 400); // rail 300..500 -> its 50% mark

    const tooltip = screen.getByTestId("seek-tooltip");
    // Rail-relative would be 100px; the fixed label lives in the viewport, so
    // the anchor must include the rail's own left offset.
    expect(Number.parseFloat(tooltip.style.left)).toBe(400);
    // And it hangs ABOVE the rail: the rail's top edge is 600px from the top, so
    // the label's bottom edge is that far from the bottom plus the gap.
    expect(Number.parseFloat(tooltip.style.bottom)).toBe(
      window.innerHeight - 600 + 8,
    );
  });

  it.each([
    ["0%", 0],
    ["100%", VIEWPORT_WIDTH],
  ])(
    "keeps the tooltip fully on screen at the edge-to-edge rail's %s",
    (_label, clientX) => {
      renderHoverableRail({ duration: 100 });
      const rail = mockEdgeToEdgeRailRect();

      hoverAt(rail, clientX);

      const left = Number.parseFloat(
        screen.getByTestId("seek-tooltip").style.left,
      );
      // The old rail-space clamp allowed exactly 0 and `width` here, i.e. half a
      // label outside the window at either end.
      expect(left).toBeGreaterThanOrEqual(HALF_LABEL);
      expect(left).toBeLessThanOrEqual(VIEWPORT_WIDTH - HALF_LABEL);
    },
  );

  it("keeps the skip prompt fully on screen for a band at the track's end", () => {
    renderHoverableRail({
      duration: 100,
      activePrompt: makeSegment({ start: 95, end: 100 }),
      onSkipPrompt: vi.fn(),
    });
    mockEdgeToEdgeRailRect();

    const left = Number.parseFloat(
      screen.getByTestId("skip-prompt").style.left,
    );
    expect(left).toBeGreaterThanOrEqual(HALF_LABEL);
    expect(left).toBeLessThanOrEqual(VIEWPORT_WIDTH - HALF_LABEL);
  });

  it("paints NOTHING when the rail's owner is hidden (collapsed PlayerBar)", () => {
    // The PlayerBar collapses to `h-0 … inert` while Now Playing is open. An
    // in-tree label used to inherit that invisibility; a portal escapes the
    // subtree, so it would float over the overlay instead — invisible behind the
    // opaque panel yet still focusable. The host context is what withholds it.
    render(
      <SeekLabelHostContext.Provider value={{ element: null, enabled: false }}>
        <SeekRail
          progressBarRef={createRef<HTMLDivElement>()}
          bufferFillRef={createRef<HTMLDivElement>()}
          progressFillRef={createRef<HTMLDivElement>()}
          thumbRef={createRef<HTMLDivElement>()}
          tooltipRef={createRef<HTMLDivElement>()}
          bufferPreviewRef={createRef<HTMLDivElement>()}
          isHovering
          isDragging={false}
          duration={100}
          activePrompt={makeSegment({ start: 40, end: 60 })}
          onSkipPrompt={vi.fn()}
          onPointerDown={() => undefined}
          onPointerEnter={() => undefined}
          onPointerMove={() => undefined}
          onPointerLeave={() => undefined}
        />
      </SeekLabelHostContext.Provider>,
    );

    expect(screen.queryByTestId("seek-tooltip")).toBeNull();
    expect(screen.queryByTestId("skip-prompt")).toBeNull();
  });
});
