// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { useRef } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SeekRail } from "./SeekRail";
import type { SeekRailProps } from "./SeekRail";
import {
  SKIP_CATEGORY_LABEL_KEYS,
  SKIP_CATEGORY_STYLE,
} from "../../utils/skipSegments/types";
import type {
  ActiveSkipSegment,
  SkipCategory,
} from "../../utils/skipSegments/types";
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

function markers(): HTMLElement[] {
  return screen.queryAllByTestId("skip-marker");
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

  it("draws the marker layer AFTER the buffer layer (buffer stays the bottom-most band)", () => {
    renderRail({ segments: [makeSegment()] });

    const buffer = screen.getByTestId("buffer-fill");
    const layer = screen.getByTestId("skip-marker-layer");

    expect(buffer.compareDocumentPosition(layer)).toBe(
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

    // Centre of [40,60] on a 100s track = 50%.
    const pill = screen.getByTestId("skip-prompt");
    expect(pill.style.left).toBe("50%");
    expect(pill.className).toContain("-translate-x-1/2");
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

    const left = Number.parseFloat(
      screen.getByTestId("skip-prompt").style.left,
    );
    expect(left).toBeGreaterThanOrEqual(0);
    expect(left).toBeLessThanOrEqual(100);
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
  it("stands the hover tooltip down while the prompt is offered", () => {
    const onSkipPrompt = vi.fn();
    renderRail({
      duration: 100,
      segments: [makeSegment({ start: 10, end: 20 })],
      activePrompt: makeSegment({ start: 10, end: 20 }),
      onSkipPrompt,
      isHovering: true,
    });

    // Both anchor to `bottom-full` above the rail, so showing them together
    // stacked the time read-out behind (and partly occluded by) the pill.
    expect(screen.getByTestId("skip-prompt")).toBeTruthy();
    expect(screen.queryByTestId("seek-tooltip")).toBeNull();
  });

  it("still shows the hover tooltip when no prompt is offered", () => {
    renderRail({ duration: 100, isHovering: true });

    expect(screen.getByTestId("seek-tooltip")).toBeTruthy();
    expect(screen.queryByTestId("skip-prompt")).toBeNull();
  });
});
