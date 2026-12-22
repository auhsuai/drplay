// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSkipSegmentsStore } from "../../store/skipSegmentsStore";
import en from "../../locales/en/translation.json";
import {
  installFakeOn,
  setBuffered,
  mockBarRect,
  renderSeekBar,
} from "./SeekBar.testUtils";

vi.mock("react-i18next", () => {
  // Resolve keys against the real en resources so assertions read the
  // shipped copy instead of hard-coded fallbacks.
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
      t: (key: string, fallback?: string) => resolveKey(key) ?? fallback ?? key,
    }),
  };
});

const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn(() => Promise.resolve()),
}));
vi.mock("../../utils/errorLog", () => ({ captureError: captureErrorMock }));

const { fakeController } = vi.hoisted(() => {
  type Handler = (payload: unknown) => void;
  const fakeController = {
    on: vi.fn(),
    getDuration: vi.fn(() => 0),
    getCurrentTime: vi.fn(() => 0),
    getCurrentTrackId: vi.fn<() => string | null>(() => "track-1"),
    getBuffered: vi.fn(),
    seek: vi.fn(),
    _handlers: {} as Record<string, Handler[]>,
    _emit(event: string, payload?: unknown) {
      for (const h of fakeController._handlers[event] ?? []) h(payload);
    },
  };
  return { fakeController };
});

beforeEach(() => {
  fakeController.on.mockClear();
  fakeController.getDuration.mockClear();
  fakeController.getCurrentTrackId.mockClear();
  fakeController.getBuffered.mockClear();
  fakeController.seek.mockClear();
  captureErrorMock.mockClear();
  installFakeOn(fakeController);
  fakeController.getDuration.mockReturnValue(0);
  fakeController.getCurrentTrackId.mockReturnValue("track-1");
  setBuffered(fakeController, []);
  fakeController._handlers = {};
});

afterEach(() => {
  cleanup();
  fakeController._handlers = {};
});

describe('SeekBar variant "top" (PlayerBar rail)', () => {
  it("T1: shows both clocks in the `top` variant too — one read-out line everywhere", () => {
    const { container } = renderSeekBar(fakeController, { variant: "top" });
    const rail = screen.getByRole("slider");
    const startClock = rail.previousElementSibling as HTMLElement;
    const endClock = rail.nextElementSibling as HTMLElement;

    expect(startClock.tagName).toBe("SPAN");
    expect(endClock.tagName).toBe("SPAN");
    // Both clocks stay mounted (3 children) — the elapsed node is written
    // DOM-direct on the timeupdate/drag paths, so it must always exist, and
    // no variant may hide it: the labels are the bar's own line now.
    expect(container.firstElementChild?.children).toHaveLength(3);
    expect(startClock.className.split(" ")).not.toContain("hidden");
    expect(endClock.className.split(" ")).not.toContain("hidden");
  });

  it("T1b: default variant keeps both clocks visible too (no hidden class)", () => {
    renderSeekBar(fakeController);
    const rail = screen.getByRole("slider");
    expect(
      (rail.previousElementSibling as HTMLElement).className,
    ).not.toContain("hidden");
    expect((rail.nextElementSibling as HTMLElement).className).not.toContain(
      "hidden",
    );
  });

  it("T2: the `top` row pins itself to the caller's top edge (absolute inset-x-0 top-0)", () => {
    const { container } = renderSeekBar(fakeController, { variant: "top" });
    const root = container.firstElementChild as HTMLElement;
    const classes = root.className.split(" ");

    expect(classes).toContain("w-full");
    expect(classes).toContain("flex");
    // "Pinned to the bar's top edge" is a POSITION, not a padding trick: the
    // row takes no flow height, so the bar's own content row keeps the full
    // bar height, and the rail's top edge is the bar's top edge.
    expect(classes).toContain("absolute");
    expect(classes).toContain("inset-x-0");
    expect(classes).toContain("top-0");
  });

  it("T2b: the `top` row aligns to its TOP edge, so the rail sits on the bar edge with a 0px gap", () => {
    const { container } = renderSeekBar(fakeController, { variant: "top" });
    const classes = (
      container.firstElementChild as HTMLElement
    ).className.split(" ");

    // Centring the 6px pill inside a 16px label row is what left ~5px of bare
    // bar above it (the reported gap). Top alignment puts all three children
    // (elapsed, rail, total) at y=0 of the row, and the row is at y=0 of the
    // bar, so the rail's top edge IS the bar's top edge.
    expect(classes).toContain("items-start");
    expect(classes).not.toContain("items-center");
    // The zero gap is bought by ALIGNMENT, never by padding/margin/transform
    // compensation: any of those would re-introduce a hidden offset.
    for (const cls of classes) {
      expect(cls.startsWith("mt-")).toBe(false);
      expect(cls.startsWith("-mt-")).toBe(false);
      expect(cls.startsWith("pt-")).toBe(false);
      expect(cls.startsWith("-translate-y")).toBe(false);
    }
  });

  it("T2c: the in-flow variant stays in flow and centred (rail level with its labels)", () => {
    const { container } = renderSeekBar(fakeController);
    const classes = (
      container.firstElementChild as HTMLElement
    ).className.split(" ");

    expect(classes).toContain("items-center");
    expect(classes).not.toContain("items-start");
    expect(classes).not.toContain("absolute");
  });

  it("T3: the `top` variant differs ONLY in hit area — same pill rail, downward-only pad", () => {
    renderSeekBar(fakeController, { variant: "top" });
    const rail = screen.getByRole("slider");
    const classes = rail.className.split(" ");

    expect(classes).toContain("h-1.5");
    expect(classes).toContain("rounded-full");
    expect(classes).toContain("before:top-0");
    expect(classes).toContain("before:h-3");
    // No hover growth and no height transition anywhere in the app.
    expect(classes).not.toContain("hover:h-1.5");
    expect(classes).not.toContain("transition-[height]");
    expect(classes).not.toContain("-inset-y-[9px]");
  });

  it("T4: hover still shows the timestamp tooltip at the pointer position", () => {
    renderSeekBar(fakeController, { variant: "top" });
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerEnter(bar, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(bar, { clientX: 100, pointerId: 1 });
    });

    const tooltip = screen.getByTestId("seek-tooltip");
    expect(tooltip.textContent).toBe("2:00");
    expect(tooltip.style.left).toBe("100px");
  });

  it("T5: drag-to-seek on the top rail commits the same seek", () => {
    renderSeekBar(fakeController, { variant: "top" });
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });

    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);
  });

  it("T6: the buffer clipper and thumb stay direct children of the rail (structure contract)", () => {
    renderSeekBar(fakeController, { variant: "top" });
    const rail = screen.getByRole("slider");
    const bufferFill = screen.getByTestId("buffer-fill");

    expect(bufferFill.parentElement).toBe(rail);
    expect(screen.getByTestId("seek-thumb").parentElement).toBe(rail);
  });
});

describe("SeekBar rail design is identical on every variant", () => {
  /** The tokens that make up the BAR itself — not the layout around it. */
  function railDesign(): string[] {
    const rail = screen.getByRole("slider");
    return rail.className
      .split(" ")
      .filter((c) =>
        [
          "h-1",
          "h-1.5",
          "hover:h-1.5",
          "transition-[height]",
          "bg-gray-300",
          "dark:bg-[#2A2A2A]",
          "rounded-full",
        ].includes(c),
      );
  }

  it("the full-screen bar and the PlayerBar bar are the same design", () => {
    const { unmount } = renderSeekBar(fakeController);
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const fullScreen = railDesign();
    unmount();

    const top = renderSeekBar(fakeController, { variant: "top" });
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    expect(railDesign()).toEqual(fullScreen);
    top.unmount();
  });

  it("only the hit-area direction still differs — the rail look never does", () => {
    const { unmount } = renderSeekBar(fakeController);
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const fullScreen = screen.getByRole("slider").className.split(" ");
    unmount();

    renderSeekBar(fakeController, { variant: "top" });
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const topClasses = screen.getByRole("slider").className.split(" ");

    // A rail pinned to the bar's top edge must not steal clicks from above.
    expect(fullScreen).toContain("before:-inset-y-[9px]");
    expect(topClasses).toContain("before:top-0");
    expect(topClasses).toContain("before:h-3");
    expect(topClasses).not.toContain("before:-inset-y-[9px]");
    // ...and both draw the identical 6px pill.
    for (const design of [fullScreen, topClasses]) {
      expect(design).toContain("h-1.5");
      expect(design).toContain("rounded-full");
      expect(design).not.toContain("h-1");
      expect(design).not.toContain("hover:h-1.5");
      expect(design).not.toContain("transition-[height]");
    }
  });

  it("the full-screen bar still shows both clocks — only the bar changed", () => {
    renderSeekBar(fakeController);
    const rail = screen.getByRole("slider");

    // Layout is untouched by the unification.
    expect(
      (rail.previousElementSibling as HTMLElement).className,
    ).not.toContain("hidden");
    expect((rail.nextElementSibling as HTMLElement).className).not.toContain(
      "hidden",
    );
    expect(rail.className.split(" ")).toContain("h-1.5");
  });
});

describe("SeekBar pill contour on every variant (unified rail design)", () => {
  function renderWithHover(variant: "default" | "top") {
    renderSeekBar(fakeController, { variant });
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const rail = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    act(() => {
      fireEvent.pointerEnter(rail, { pointerId: 1 });
    });
    const fill = screen.getByTestId("progress-fill");
    return {
      rail,
      bufferClip: screen.getByTestId("buffer-fill"),
      fill,
      fillClip: fill.parentElement as HTMLElement,
      previewClip: screen.getByTestId("buffer-preview")
        .parentElement as HTMLElement,
    };
  }

  it("top variant: rail, buffer clip, fill and both clippers are the same rounded pill", () => {
    const { rail, bufferClip, fill, fillClip, previewClip } =
      renderWithHover("top");

    for (const el of [rail, bufferClip, fill, fillClip, previewClip]) {
      expect(el.className).toContain("rounded-full");
    }
    expect(rail.className.split(" ")).toContain("h-1.5");
    // The pills must still cut their children to the rail contour.
    expect(fillClip.className).toContain("overflow-hidden");
    expect(previewClip.className).toContain("overflow-hidden");
  });

  it("default variant draws exactly the same pill — the rail look is shared", () => {
    const { rail, bufferClip, fill, fillClip, previewClip } =
      renderWithHover("default");

    for (const el of [rail, bufferClip, fill, fillClip, previewClip]) {
      expect(el.className).toContain("rounded-full");
    }
    expect(rail.className.split(" ")).toContain("h-1.5");
    expect(rail.className).not.toContain("hover:h-1.5");
  });

  it("skip-segment bands get the rail's pill contour (full trailing radius + rounded-full marker clip) and the buffer paints above them", () => {
    useSkipSegmentsStore.setState({
      segments: [
        {
          id: "seg-1",
          scope: { kind: "file", trackId: "track-1" },
          start: 0,
          end: 120,
          category: "intro",
          enabled: true,
          createdAt: 0,
          updatedAt: 0,
          source: "file",
        },
      ],
      activePrompt: null,
      hasRealPlayback: true,
    });
    try {
      renderSeekBar(fakeController);
      act(() => {
        fakeController._emit("durationchange", { duration: 240 });
      });
      const layer = screen.getByTestId("skip-marker-layer");
      const bands = screen.getAllByTestId("skip-marker");
      expect(layer.className).toContain("overflow-hidden");
      expect(layer.className).toContain("rounded-full");
      // The flat head is kept so the fill's convex cap meets it flush at the
      // seam; the trailing corners use the SAME full radius as the rail pill.
      expect(bands[0]?.className).toContain("rounded-r-full");
      expect(bands[0]?.className).not.toContain("rounded-r-sm");
      expect(bands[0]?.className).not.toContain("rounded-l-full");
      const buffer = screen.getByTestId("buffer-fill");
      expect(layer.compareDocumentPosition(buffer)).toBe(
        Node.DOCUMENT_POSITION_FOLLOWING,
      );
    } finally {
      useSkipSegmentsStore.setState({ segments: [], activePrompt: null });
    }
  });
});

describe("SeekBar time labels at both edges (stable width)", () => {
  /** Every label the bar paints, left-to-right. */
  function labels() {
    return {
      elapsed: screen.getByTestId("seek-elapsed"),
      total: screen.getByTestId("seek-total"),
      rail: screen.getByRole("slider"),
    };
  }

  it("mounts BOTH labels on both variants, elapsed at the left edge and total at the right", () => {
    for (const variant of ["default", "top"] as const) {
      const { unmount } = renderSeekBar(fakeController, { variant });
      const { elapsed, total, rail } = labels();

      expect(elapsed.textContent).toBe("0:00");
      expect(total.textContent).toBe("0:00");
      // DOM ORDER is the layout contract: label → rail → label.
      expect(rail.previousElementSibling).toBe(elapsed);
      expect(rail.nextElementSibling).toBe(total);
      expect(elapsed.className).toContain("text-left");
      expect(elapsed.className).not.toContain("text-right");
      expect(total.className).toContain("text-right");
      expect(total.className).not.toContain("text-left");
      // No variant hides a label — the elapsed node is written DOM-direct.
      expect(elapsed.className.split(" ")).not.toContain("hidden");
      expect(total.className.split(" ")).not.toContain("hidden");
      unmount();
    }
  });

  it("sizes BOTH labels from the formatted total (10:00 → max(52px, 5ch))", () => {
    renderSeekBar(fakeController);
    act(() => {
      fakeController._emit("durationchange", { duration: 600 });
    });
    const { elapsed, total } = labels();

    expect(total.textContent).toBe("10:00");
    expect(elapsed.style.minWidth).toBe("max(52px, 5ch)");
    expect(total.style.minWidth).toBe("max(52px, 5ch)");
  });

  it("does NOT resize either label when the total settles 9:59 → 10:00 after the stability window", () => {
    // A 1s correction is small (< 3s), so it is accepted only once the new
    // engine value has held for the shared stability window.
    vi.useFakeTimers();
    try {
      renderSeekBar(fakeController);
      act(() => {
        fakeController._emit("durationchange", { duration: 599 });
      });
      const before = [
        labels().elapsed.style.minWidth,
        labels().total.style.minWidth,
      ];
      expect(labels().total.textContent).toBe("9:59");

      act(() => {
        fakeController._emit("durationchange", { duration: 600 });
      });
      expect(labels().total.textContent).toBe("9:59");

      vi.advanceTimersByTime(1000);
      act(() => {
        fakeController._emit("durationchange", { duration: 600 });
      });

      expect(labels().total.textContent).toBe("10:00");
      expect([
        labels().elapsed.style.minWidth,
        labels().total.style.minWidth,
      ]).toEqual(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("widens both labels when the track gains an hour (1:02:03 → 7ch)", () => {
    renderSeekBar(fakeController);
    act(() => {
      fakeController._emit("durationchange", { duration: 3723 });
    });
    const { elapsed, total } = labels();

    expect(total.textContent).toBe("1:02:03");
    expect(elapsed.style.minWidth).toBe("max(52px, 7ch)");
    expect(total.style.minWidth).toBe("max(52px, 7ch)");
  });
});

describe("SeekBar showClocks gate (a bar that already owns the read-out)", () => {
  it("hides BOTH labels but keeps the nodes mounted (refs are written DOM-direct)", () => {
    renderSeekBar(fakeController, { showClocks: false });
    const elapsed = screen.getByTestId("seek-elapsed");
    const total = screen.getByTestId("seek-total");
    const rail = screen.getByRole("slider");

    // Same DOM places as when visible — only the paint is cut.
    expect(rail.previousElementSibling).toBe(elapsed);
    expect(rail.nextElementSibling).toBe(total);
    expect(elapsed.className.split(" ")).toContain("hidden");
    expect(total.className.split(" ")).toContain("hidden");
    // The reserved width travels with the node, hidden or not.
    expect(elapsed.style.minWidth).toBe("max(52px, 5ch)");
    expect(total.style.minWidth).toBe("max(52px, 5ch)");
  });

  it("still receives the timeupdate writes while hidden (the ref node exists)", () => {
    renderSeekBar(fakeController, { showClocks: false });
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 65, duration: 240 });
    });

    expect(screen.getByTestId("seek-elapsed").textContent).toBe("1:05");
  });

  it("shows both labels by default (every bar that has no read-out of its own)", () => {
    renderSeekBar(fakeController);
    expect(
      screen.getByTestId("seek-elapsed").className.split(" "),
    ).not.toContain("hidden");
    expect(screen.getByTestId("seek-total").className.split(" ")).not.toContain(
      "hidden",
    );
  });
});

describe("SeekBar clockClassName opt-in (caller-owned read-out paint)", () => {
  it("applies the caller's class to BOTH labels", () => {
    renderSeekBar(fakeController, {
      clockClassName: "leading-none dark:text-white",
    });
    for (const testId of ["seek-elapsed", "seek-total"] as const) {
      const classes = screen.getByTestId(testId).className.split(" ");
      expect(classes).toContain("dark:text-white");
      expect(classes).toContain("leading-none");
      // The shared base typography is still there — the opt-in ADDS a class,
      // it does not replace the read-out style.
      expect(classes).toContain("text-gray-500");
    }
  });

  it("does not change the default label paint when no class is passed", () => {
    renderSeekBar(fakeController);
    for (const testId of ["seek-elapsed", "seek-total"] as const) {
      const classes = screen.getByTestId(testId).className.split(" ");
      expect(classes).not.toContain("dark:text-white");
      expect(classes).not.toContain("leading-none");
      expect(classes).toContain("text-gray-500");
    }
  });
});
