// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { createRef, useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SeekRail } from "./SeekRail";
import type { SeekRailProps } from "./SeekRail";
import { useSeekHover } from "./useSeekHover";
import { SeekLabelHostContext } from "./seekLabelPlacement";
import {
  SEEK_PROMPT_GAP_PX,
  SEEK_PROMPT_STACKED_GAP_PX,
} from "./seekLabelPlacement";
import {
  SKIP_CATEGORY_LABEL_KEYS,
  SKIP_CATEGORY_STYLE,
} from "../../utils/skipSegments/types";
import type {
  ActiveSkipSegment,
  SkipCategory,
} from "../../utils/skipSegments/types";
import type { ClassifiedChapter } from "../../utils/chapters/types";
import en from "../../locales/en/translation.json";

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

/** The exact percent strings are asserted below, so the numbers are named. */
const DURATION = 100;

function makeSegment(
  overrides: Partial<ActiveSkipSegment> = {},
): ActiveSkipSegment {
  return {
    id: "segment-1",
    scope: { kind: "file", trackId: "track-1" },
    start: 10,
    end: 20,
    category: "intro",
    enabled: true,
    createdAt: 0,
    updatedAt: 0,
    source: "file",
    ...overrides,
  };
}

/** One classified chapter; `kind: null` means main content (never painted). */
function makeChapter(
  overrides: Partial<ClassifiedChapter> = {},
): ClassifiedChapter {
  return {
    title: "Chapter",
    start: 0,
    end: 10,
    duration: DURATION,
    kind: "intro",
    score: 8,
    reason: "exact:en:intro",
    ...overrides,
  };
}

/**
 * SeekRail takes six refs and four pointer handlers because it is a pure
 * presentational shell: the owning bar owns the drag/hover machines. The harness
 * supplies throwaway ones so the tests only exercise the segment layer.
 */
function renderRail(overrides: Partial<SeekRailProps> = {}) {
  const noop = () => undefined;
  function Harness() {
    const progressBarRef = useRef<HTMLDivElement>(null);
    const bufferFillRef = useRef<HTMLDivElement>(null);
    const progressFillRef = useRef<HTMLDivElement>(null);
    const thumbRef = useRef<HTMLDivElement>(null);
    const tooltipRef = useRef<HTMLDivElement>(null);
    const bufferPreviewRef = useRef<HTMLDivElement>(null);
    return (
      <SeekRail
        progressBarRef={progressBarRef}
        bufferFillRef={bufferFillRef}
        progressFillRef={progressFillRef}
        thumbRef={thumbRef}
        tooltipRef={tooltipRef}
        bufferPreviewRef={bufferPreviewRef}
        isHovering={false}
        isDragging={false}
        duration={DURATION}
        onPointerDown={noop}
        onPointerEnter={noop}
        onPointerMove={noop}
        onPointerLeave={noop}
        {...overrides}
      />
    );
  }
  return render(<Harness />);
}

/**
 * Render the rail with the REAL hover machine attached.
 *
 * The plain `renderRail` harness stubs the pointer handlers (the rail is a
 * presentational shell), so nothing ever writes the tooltip's text or position.
 * The clipping fix is precisely about where that write lands, so these tests
 * need `useSeekHover` — the hook that owns the per-pointermove writes — wired to
 * the same refs the rail renders into.
 */
function renderHoverableRail(
  overrides: Partial<SeekRailProps> = {},
): ReturnType<typeof render> {
  function Harness() {
    const progressBarRef = useRef<HTMLDivElement>(null);
    const bufferFillRef = useRef<HTMLDivElement>(null);
    const progressFillRef = useRef<HTMLDivElement>(null);
    const thumbRef = useRef<HTMLDivElement>(null);
    const tooltipRef = useRef<HTMLDivElement>(null);
    const bufferPreviewRef = useRef<HTMLDivElement>(null);
    const playheadRef = useRef(0);
    const duration = overrides.duration ?? DURATION;
    const hover = useSeekHover({
      progressBarRef,
      tooltipRef,
      bufferPreviewRef,
      playheadRef,
      duration,
      // The hook owns the tooltip's TEXT, and the rail only supplies the node —
      // so a chapter title reaches the tooltip through here, not through a prop.
      chapters: overrides.chapters,
    });
    return (
      <SeekRail
        progressBarRef={progressBarRef}
        bufferFillRef={bufferFillRef}
        progressFillRef={progressFillRef}
        thumbRef={thumbRef}
        tooltipRef={tooltipRef}
        bufferPreviewRef={bufferPreviewRef}
        isHovering={hover.isHovering}
        isDragging={false}
        duration={duration}
        onPointerDown={() => undefined}
        onPointerEnter={hover.handlePointerEnter}
        onPointerMove={hover.handlePointerMove}
        onPointerLeave={hover.handlePointerLeave}
        {...overrides}
      />
    );
  }
  return render(<Harness />);
}

/**
 * The rail with REAL refs and NO hover machine.
 *
 * `renderRail` uses throwaway refs inside a closure, which is fine for painting
 * but useless when a test has to rerender the same rail with different props and
 * read what the placement hook wrote: the prompt's anchor lives on the DOM node
 * the ref points at, and a fresh closure per render would never re-place it.
 * `isHovering` is a plain prop here for the same reason — the test drives it, not
 * the pointer.
 */
function SeekRailHarness({
  isHovering,
  activePrompt,
  onSkipPrompt,
}: {
  isHovering: boolean;
  activePrompt: ActiveSkipSegment | null;
  onSkipPrompt: () => void;
}): React.JSX.Element {
  const progressBarRef = useRef<HTMLDivElement>(null);
  const bufferFillRef = useRef<HTMLDivElement>(null);
  const progressFillRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const bufferPreviewRef = useRef<HTMLDivElement>(null);
  return (
    <SeekRail
      progressBarRef={progressBarRef}
      bufferFillRef={bufferFillRef}
      progressFillRef={progressFillRef}
      thumbRef={thumbRef}
      tooltipRef={tooltipRef}
      bufferPreviewRef={bufferPreviewRef}
      isHovering={isHovering}
      isDragging={false}
      duration={DURATION}
      onPointerDown={() => undefined}
      onPointerEnter={() => undefined}
      onPointerMove={() => undefined}
      onPointerLeave={() => undefined}
      activePrompt={activePrompt}
      onSkipPrompt={onSkipPrompt}
    />
  );
}

function markers(): HTMLElement[] {
  return screen.queryAllByTestId("skip-marker");
}
function chapterMarkers(): HTMLElement[] {
  return screen.queryAllByTestId("chapter-marker");
}

function fillClipper(): HTMLElement {
  return screen.getByTestId("progress-fill").parentElement as HTMLElement;
}

afterEach(() => {
  cleanup();
});

describe("SeekRail skip-segment marker layer", () => {
  it("renders no band when no segments are passed (the default for every existing caller)", () => {
    renderRail();
    expect(markers()).toHaveLength(0);
    expect(screen.queryByTestId("skip-marker-layer")).toBeNull();
  });

  it("renders no band for an empty segment list", () => {
    renderRail({ segments: [] });
    expect(markers()).toHaveLength(0);
  });

  it("renders one band at the exact percentages of a known duration", () => {
    renderRail({ segments: [makeSegment({ start: 10, end: 20 })] });

    const bands = markers();
    expect(bands).toHaveLength(1);
    expect(bands[0]?.style.left).toBe("10%");
    expect(bands[0]?.style.width).toBe("10%");
  });

  it("renders one band per segment, each carrying its own category bar class", () => {
    const categories = ["intro", "sponsor", "outro"] as const;
    renderRail({
      segments: [
        makeSegment({ id: "a", start: 0, end: 10, category: categories[0] }),
        makeSegment({ id: "b", start: 20, end: 30, category: categories[1] }),
        makeSegment({ id: "c", start: 40, end: 50, category: categories[2] }),
      ],
    });

    const bands = markers();
    expect(bands).toHaveLength(3);
    // Assert the class SUBSTRING: the static string is the contract, and an
    // exact whole-string compare would break on an unrelated utility added to
    // the band later.
    categories.forEach((category, index) => {
      const bar = SKIP_CATEGORY_STYLE[category].bar;
      // The class map is two tokens (light + dark) â€” both must be present.
      for (const token of bar.split(" ")) {
        expect(bands[index]?.className).toContain(token);
      }
    });
  });

  it("renders no band when the track has no duration (nothing positionable)", () => {
    renderRail({
      duration: 0,
      segments: [makeSegment({ start: 0, end: 10 })],
    });

    expect(markers()).toHaveLength(0);
    expect(screen.queryByTestId("skip-marker-layer")).toBeNull();
  });

  it("clamps a segment whose end exceeds the duration into the rail", () => {
    renderRail({ segments: [makeSegment({ start: 90, end: 400 })] });

    const band = markers()[0] as HTMLElement;
    expect(band.style.left).toBe("90%");
    // 400s of a 100s track would be 310% â€” clamped to the rail's end.
    expect(band.style.width).toBe("10%");

    for (const band of markers()) {
      expect(Number.parseFloat(band.style.left)).toBeGreaterThanOrEqual(0);
      expect(Number.parseFloat(band.style.left)).toBeLessThanOrEqual(100);
      expect(Number.parseFloat(band.style.width)).toBeGreaterThanOrEqual(0);
      expect(
        Number.parseFloat(band.style.left) +
          Number.parseFloat(band.style.width),
      ).toBeLessThanOrEqual(100);
    }
  });

  it("clamps a segment that starts before zero (stale row from a longer file)", () => {
    renderRail({ segments: [makeSegment({ start: -50, end: 20 })] });

    const band = markers()[0] as HTMLElement;
    expect(band.style.left).toBe("0%");
    expect(band.style.width).toBe("20%");
  });

  it("does not render a zero-width segment (clamping emptied it)", () => {
    renderRail({
      segments: [
        makeSegment({ id: "empty", start: 40, end: 40 }),
        makeSegment({ id: "outside", start: 200, end: 300 }),
        makeSegment({ id: "visible", start: 0, end: 10 }),
      ],
    });

    // Both unusable ranges are dropped, not painted as invisible divs.
    expect(markers()).toHaveLength(1);
  });

  it("keeps the bands inert (pointer-events-none on the band and its clipper)", () => {
    renderRail({ segments: [makeSegment()] });

    expect(markers()[0]?.className).toContain("pointer-events-none");
    expect(screen.getByTestId("skip-marker-layer").className).toContain(
      "pointer-events-none",
    );
  });

  it("BUG regression: clips the marker layer to the rail pill so bands cannot show square rail-end corners", () => {
    renderRail({ segments: [makeSegment({ start: 0, end: 20 })] });

    const layer = screen.getByTestId("skip-marker-layer");
    expect(layer.className).toContain("overflow-hidden");
    expect(layer.className).toContain("rounded-full");
  });

  it("BUG regression: marker bands carry the rail's full radius on their trailing corners (flat head kept for the fill seam)", () => {
    renderRail({ segments: [makeSegment({ start: 0, end: 20 })] });

    const band = markers()[0] as HTMLElement;
    expect(band.className).toContain("rounded-r-full");
    expect(band.className).not.toContain("rounded-r-sm");
    expect(band.className).not.toContain("rounded-l-full");
  });

  it("BUG regression: chapter bands carry the same full trailing radius as the rail", () => {
    renderRail({ chapters: [makeChapter({ start: 0, end: 20 })] });

    const band = chapterMarkers()[0] as HTMLElement;
    expect(band.className).toContain("rounded-r-full");
    expect(band.className).not.toContain("rounded-r-sm");
    expect(band.className).not.toContain("rounded-l-full");
  });

  it("draws the marker layer BEFORE the fill clipper, so the fill covers the played part", () => {
    renderRail({ segments: [makeSegment()] });

    const layer = screen.getByTestId("skip-marker-layer");
    const clipper = fillClipper();

    expect(layer.compareDocumentPosition(clipper)).toBe(
      // B's implementation-specific "A precedes B" bit: the order is the
      // contract â€” bands advertise what is COMING, so a band under the played
      // part must be covered by the fill, not drawn over it.
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });

  it("BUG regression: draws the buffer layer AFTER the marker layer so buffered ranges stay visible over skip bands", () => {
    renderRail({ segments: [makeSegment()] });

    const buffer = screen.getByTestId("buffer-fill");
    const layer = screen.getByTestId("skip-marker-layer");

    expect(layer.compareDocumentPosition(buffer)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });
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

describe("SeekRail category label keys", () => {
  it("translates every category the style map can paint", () => {
    for (const category of Object.keys(SKIP_CATEGORY_STYLE) as SkipCategory[]) {
      const key = SKIP_CATEGORY_LABEL_KEYS[category];
      expect(key.startsWith("skip_segments.category.")).toBe(true);
      // The key must exist in the shipped resources, otherwise the pill would
      // fall back to the generic label for that category.
      const resolved = (
        en.skip_segments.category as Record<string, string | undefined>
      )[category];
      expect(resolved).toBeTruthy();
    }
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

describe("SeekRail chapter bands", () => {
  it("paints a band for a classified chapter, at its exact percentages", () => {
    renderRail({
      chapters: [makeChapter({ start: 0, end: 10, kind: "intro" })],
    });

    const bands = chapterMarkers();
    expect(bands).toHaveLength(1);
    expect(bands[0]?.style.left).toBe("0%");
    expect(bands[0]?.style.width).toBe("10%");
  });

  it("paints NOTHING for a null-kind chapter (main content is not a skip)", () => {
    renderRail({
      chapters: [
        makeChapter({ start: 10, end: 90, kind: null }),
        makeChapter({ start: 90, end: 100, kind: null }),
      ],
    });

    // `Parte A` painted as a skip band is the exact bug the classifier prevents.
    expect(chapterMarkers()).toHaveLength(0);
    expect(screen.queryByTestId("skip-marker-layer")).toBeNull();
  });

  it("paints only the classified ones and counts them", () => {
    renderRail({
      chapters: [
        makeChapter({ start: 0, end: 10, kind: "intro" }),
        makeChapter({ start: 10, end: 80, kind: null }),
        makeChapter({ start: 80, end: 90, kind: "outro" }),
        makeChapter({ start: 90, end: 95, kind: "sponsor" }),
        makeChapter({ start: 95, end: 100, kind: null }),
      ],
    });

    expect(chapterMarkers()).toHaveLength(3);
    // ... and the layer itself is drawn, since some chapters painted.
    expect(screen.getByTestId("skip-marker-layer")).toBeTruthy();
  });

  it("reuses the category bar class for the chapter's kind", () => {
    renderRail({
      chapters: [makeChapter({ start: 0, end: 10, kind: "sponsor" })],
    });

    const bar = SKIP_CATEGORY_STYLE.sponsor.bar;
    for (const token of bar.split(" ")) {
      expect(chapterMarkers()[0]?.className).toContain(token);
    }
  });

  it("paints chapter bands even when there is no user segment", () => {
    renderRail({ chapters: [makeChapter()] });

    expect(markers()).toHaveLength(0);
    expect(chapterMarkers()).toHaveLength(1);
  });

  it("does NOT paint a chapter CANDIDATE as a user band (one band per chapter)", () => {
    // `segments` is the one list the player acts on, so it now also carries a
    // candidate per classified chapter. Its BAND comes from `chapters`, which is
    // the only list that knows the title and which chapters never paint at all.
    // Painting the candidate here too would draw every metadata band twice.
    renderRail({
      segments: [
        {
          ...makeSegment({ id: "chapter:track-1:0:intro", start: 5, end: 25 }),
          source: "chapter",
        },
      ],
      chapters: [makeChapter({ start: 5, end: 25, kind: "intro" })],
    });

    expect(markers()).toHaveLength(0);
    expect(chapterMarkers()).toHaveLength(1);
    // The chapter band carries the title; a candidate band would not have one.
    expect(chapterMarkers()[0]?.getAttribute("title")).toBe("Chapter");
  });

  it("paints BOTH kinds of band in the SAME layer, chapters AFTER segments", () => {
    renderRail({
      segments: [makeSegment({ start: 10, end: 20 })],
      chapters: [makeChapter({ start: 20, end: 30, kind: "outro" })],
    });

    // One layer, not two: the chapter band must not be a second marker system.
    expect(screen.getAllByTestId("skip-marker-layer")).toHaveLength(1);
    const layer = screen.getByTestId("skip-marker-layer");
    const segmentBand = within(layer).getByTestId("skip-marker");
    const chapterBand = within(layer).getByTestId("chapter-marker");

    // Later in DOM order = painted on top: metadata outranks the user's drawing
    // wherever the two overlap.
    expect(
      segmentBand.compareDocumentPosition(chapterBand) &
        Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("drops an unmeasurable chapter band instead of painting a zero-width node", () => {
    renderRail({
      chapters: [
        makeChapter({ start: 40, end: 40, kind: "intro" }),
        makeChapter({ start: 200, end: 300, kind: "outro" }),
        makeChapter({ start: 0, end: 10, kind: "recap" }),
      ],
    });

    expect(chapterMarkers()).toHaveLength(1);
  });

  it("paints no chapter band when the track has no duration", () => {
    renderRail({ duration: 0, chapters: [makeChapter()] });

    expect(chapterMarkers()).toHaveLength(0);
    expect(screen.queryByTestId("skip-marker-layer")).toBeNull();
  });

  it("clamps a chapter whose bounds exceed the duration into the rail", () => {
    renderRail({
      chapters: [makeChapter({ start: 90, end: 400, kind: "outro" })],
    });

    const band = chapterMarkers()[0] as HTMLElement;
    expect(band.style.left).toBe("90%");
    expect(band.style.width).toBe("10%");
  });

  it("keeps the chapter bands inert like the segment bands", () => {
    renderRail({ chapters: [makeChapter()] });

    expect(chapterMarkers()[0]?.className).toContain("pointer-events-none");
  });

  it("carries the chapter title as a tooltip attribute (hover still works)", () => {
    renderRail({
      chapters: [makeChapter({ title: "Opening — «Hikari E»", kind: "intro" })],
    });

    expect(chapterMarkers()[0]?.getAttribute("title")).toBe(
      "Opening — «Hikari E»",
    );
  });

  it("renders no chapter band without the prop (every existing caller)", () => {
    renderRail();

    expect(chapterMarkers()).toHaveLength(0);
  });
});

describe("SeekRail hover tooltip chapter title", () => {
  /**
   * The tooltip's text is written DOM-direct per pointermove, so these tests
   * drive the REAL hover machine (the same harness the clipping suite uses) and
   * read the node's textContent.
   *
   * The fixtures are full `ClassifiedChapter`s with `kind: null` (main content):
   * that is exactly what a title-only chapter list produces, and it also proves
   * the rail paints NO band for them while the tooltip still names them.
   */
  const chapters: ClassifiedChapter[] = [
    makeChapter({ title: "Parte A", start: 0, end: 40, kind: null }),
    makeChapter({
      title: 'Opening 03 — "Hikari E" — オープニング',
      start: 40,
      end: 60,
      kind: null,
    }),
    makeChapter({ title: "Parte B", start: 60, end: 100, kind: null }),
  ];

  /** Hover at a fraction of the rail and return the tooltip's text. */
  function hoverAtFraction(fraction: number): string | null {
    const rail = screen.getByRole("slider");
    const rect = {
      left: 0,
      right: 1000,
      width: 1000,
      top: 600,
      bottom: 604,
      height: 4,
      x: 0,
      y: 600,
      toJSON: () => undefined,
    } as DOMRect;
    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(rect);
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: fraction * 1000, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: fraction * 1000, pointerId: 1 });
    });
    return screen.getByTestId("seek-tooltip").textContent;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("shows 'mm:ss - Title' for a position inside a named chapter", () => {
    renderHoverableRail({ duration: 100, chapters });

    // 50% of a 100s track = 0:50, inside the middle chapter.
    expect(hoverAtFraction(0.5)).toBe(
      '0:50 - Opening 03 — "Hikari E" — オープニング',
    );
  });

  it("shows the title for a MAIN-CONTENT chapter too (positional read-out)", () => {
    renderHoverableRail({ duration: 100, chapters });

    expect(hoverAtFraction(0.2)).toBe("0:20 - Parte A");
  });

  it("shows the plain time where no chapter covers the position", () => {
    renderHoverableRail({
      duration: 100,
      // A gap between 40 and 60 leaves 50% uncovered.
      chapters: [
        makeChapter({ title: "Parte A", start: 0, end: 40, kind: null }),
        makeChapter({ title: "Parte B", start: 60, end: 100, kind: null }),
      ],
    });

    expect(hoverAtFraction(0.5)).toBe("0:50");
  });

  it("shows the plain time when the caller passes no chapters", () => {
    renderHoverableRail({ duration: 100 });

    expect(hoverAtFraction(0.5)).toBe("0:50");
  });

  it("never renders a dangling separator for an untitled chapter", () => {
    renderHoverableRail({
      duration: 100,
      chapters: [makeChapter({ title: "   ", start: 0, end: 100, kind: null })],
    });

    expect(hoverAtFraction(0.5)).toBe("0:50");
  });

  it("re-applies the title when the chapters arrive while hovering", () => {
    // A read that lands mid-hover must show its title without the user moving:
    // the layout effect re-runs on the chapters identity.
    const { rerender } = render(<HarnessWithChapters chapters={undefined} />);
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
      fireEvent.pointerEnter(rail, { clientX: 500, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: 500, pointerId: 1 });
    });
    expect(screen.getByTestId("seek-tooltip").textContent).toBe("0:50");

    rerender(<HarnessWithChapters chapters={chapters} />);

    expect(screen.getByTestId("seek-tooltip").textContent).toBe(
      '0:50 - Opening 03 — "Hikari E" — オープニング',
    );
  });

  /**
   * The user's actual screen: a chaptered file, a category on `ask`, so a prompt
   * is offered at the position under the pointer.
   *
   * The tooltip must still be there AND be the thing in the DOM body, not a node
   * inside the rail — the clipping fix and the read-out have to hold together.
   */
  it("shows 'mm:ss - Title' in the body even while a chapter prompt is offered", () => {
    renderHoverableRail({
      duration: 100,
      chapters,
      // The prompt the tick would offer at 50s: the chapter under the pointer.
      activePrompt: makeSegment({
        id: "chapter:track-1:40:intro",
        start: 40,
        end: 60,
        category: "intro",
      }),
      onSkipPrompt: vi.fn(),
      canPrompt: true,
    });

    const text = hoverAtFraction(0.5);

    expect(text).toBe('0:50 - Opening 03 — "Hikari E" — オープニング');
    const tooltip = screen.getByTestId("seek-tooltip");
    expect(document.body.contains(tooltip)).toBe(true);
    expect(screen.getByRole("slider").contains(tooltip)).toBe(false);
    // The pill is up at the same time, and above the read-out rather than on top
    // of it.
    const pill = screen.getByTestId("skip-prompt");
    expect(Number.parseFloat(pill.style.bottom)).toBeGreaterThan(
      Number.parseFloat(tooltip.style.bottom),
    );
  });
});

/**
 * BUG C — the report's "no tooltip in the Preview region".
 *
 * Verified against the user's REAL numbers rather than a guess:
 * `Ending` 1314.547 → 1385.551, `Preview` 1385.551 → 1418.016, track duration
 * 1418.048. That file has a 0.032s tail AFTER the last chapter ends, which is
 * the one region where a bare time (no chapter title) is the CORRECT read-out.
 *
 * So this suite pins three facts and invents no fix:
 * 1. the tooltip paints inside `Preview` and names it;
 * 2. it paints inside `Ending` too, including while a skip prompt is offered
 *    (that mutual exclusion was the previous "no tooltip at all" bug and is
 *    already fixed — this is the regression test that keeps it fixed);
 * 3. the final 32ms legitimately falls back to a bare time, because no chapter
 *    covers it. That is correct behaviour, not a defect — see the evidence in
 *    the test itself.
 */
describe("BUG C — tooltip over the user's real closing chapters", () => {
  const USER_DURATION = 1418.048;
  const ENDING = { title: "Ending 08", start: 1314.547, end: 1385.551 };
  const PREVIEW = { title: "Adelanto", start: 1385.551, end: 1418.016 };
  const userChapters: ClassifiedChapter[] = [
    makeChapter({ ...ENDING, duration: USER_DURATION, kind: "outro" }),
    makeChapter({ ...PREVIEW, duration: USER_DURATION, kind: "preview" }),
  ];

  /** Hover at an absolute TIME on the user's track, returning the read-out. */
  function hoverAtTime(time: number): string | null {
    const rail = screen.getByRole("slider");
    // The rect's WIDTH must be the duration exactly: `useSeekHover` resolves the
    // read-out as `(clientX / width) * duration`, so any other width would shift
    // the sampled instant off the boundary being asserted.
    const rect = {
      left: 0,
      right: USER_DURATION,
      width: USER_DURATION,
      top: 600,
      bottom: 604,
      height: 4,
      x: 0,
      y: 600,
      toJSON: () => undefined,
    } as DOMRect;
    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(rect);
    act(() => {
      fireEvent.pointerEnter(rail, { clientX: time, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(rail, { clientX: time, pointerId: 1 });
    });
    return screen.getByTestId("seek-tooltip").textContent;
  }

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("names Preview across its whole range, including its very first instant", () => {
    renderHoverableRail({ duration: USER_DURATION, chapters: userChapters });

    // The half-open convention matters here: 1385.551 is Preview's start and
    // Ending's exclusive end, so the instant resolves to Preview, not Ending.
    expect(hoverAtTime(1385.551)).toBe("23:05 - Adelanto");
    expect(hoverAtTime(1400)).toBe("23:20 - Adelanto");
    // 1418.0 is still inside [1385.551, 1418.016).
    expect(hoverAtTime(1418)).toBe("23:38 - Adelanto");
  });

  it("names Ending across its own range", () => {
    renderHoverableRail({ duration: USER_DURATION, chapters: userChapters });

    expect(hoverAtTime(1314.547)).toBe("21:54 - Ending 08");
    expect(hoverAtTime(1350)).toBe("22:30 - Ending 08");
    // The instant Ending ends belongs to Preview.
    expect(hoverAtTime(1385.55)).toBe("23:05 - Ending 08");
  });

  it("keeps the read-out while a skip pill is offered over Preview", () => {
    // The user's configuration (every category on auto) never offers a pill, but
    // `ask` produces one over this exact region — and that mutual exclusion was
    // the earlier "no tooltip at all" bug. This pins the fix at the real range.
    renderHoverableRail({
      duration: USER_DURATION,
      chapters: userChapters,
      activePrompt: makeSegment({
        id: "chapter:track-1:1385.551:preview",
        start: PREVIEW.start,
        end: PREVIEW.end,
        category: "preview",
      }),
      onSkipPrompt: vi.fn(),
      canPrompt: true,
    });

    expect(hoverAtTime(1400)).toBe("23:20 - Adelanto");
    // Both labels are painted, and the pill is lifted clear of the read-out.
    expect(screen.getByTestId("skip-prompt")).toBeTruthy();
    const tooltip = screen.getByTestId("seek-tooltip");
    expect(document.body.contains(tooltip)).toBe(true);
    expect(
      Number.parseFloat(screen.getByTestId("skip-prompt").style.bottom),
    ).toBeGreaterThan(Number.parseFloat(tooltip.style.bottom));
  });

  it("falls back to the bare time in the 0.032s tail after the last chapter", () => {
    // THIS is the only position on the user's file where no title appears, and
    // it is CORRECT: no chapter covers [1418.016, 1418.048). The read-out is a
    // positional answer ("what is at this instant"), and at an instant no
    // chapter describes, a bare timestamp is the honest answer — inventing the
    // previous chapter's title would claim 0.032s of content is `Adelanto`.
    renderHoverableRail({ duration: USER_DURATION, chapters: userChapters });

    expect(hoverAtTime(1418.02)).toBe("23:38");
    // The boundary that matters: one millisecond earlier still names Preview, so
    // the bare time really is confined to the chapter-less tail.
    expect(hoverAtTime(1418.01)).toBe("23:38 - Adelanto");
  });
});

/** The hoverable harness with a chapters prop the caller can swap mid-test. */
function HarnessWithChapters({
  chapters,
}: {
  chapters: readonly ClassifiedChapter[] | undefined;
}): React.JSX.Element {
  const progressBarRef = useRef<HTMLDivElement>(null);
  const bufferFillRef = useRef<HTMLDivElement>(null);
  const progressFillRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);
  const tooltipRef = useRef<HTMLDivElement>(null);
  const bufferPreviewRef = useRef<HTMLDivElement>(null);
  const playheadRef = useRef(0);
  const hover = useSeekHover({
    progressBarRef,
    tooltipRef,
    bufferPreviewRef,
    playheadRef,
    duration: DURATION,
    chapters,
  });
  return (
    <SeekRail
      progressBarRef={progressBarRef}
      bufferFillRef={bufferFillRef}
      progressFillRef={progressFillRef}
      thumbRef={thumbRef}
      tooltipRef={tooltipRef}
      bufferPreviewRef={bufferPreviewRef}
      isHovering={hover.isHovering}
      isDragging={false}
      duration={DURATION}
      onPointerDown={() => undefined}
      onPointerEnter={hover.handlePointerEnter}
      onPointerMove={hover.handlePointerMove}
      onPointerLeave={hover.handlePointerLeave}
    />
  );
}
