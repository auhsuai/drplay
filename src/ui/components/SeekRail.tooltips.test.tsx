// @vitest-environment jsdom
import {
  cleanup,
  act,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ClassifiedChapter } from "../../utils/chapters/types";
import en from "../../locales/en/translation.json";
import {
  makeSegment,
  makeChapter,
  renderHoverableRail,
  HarnessWithChapters,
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
