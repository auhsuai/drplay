// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

describe("SeekBar drag pointer ownership (S1 multi-touch)", () => {
  it("BUG regression (S1): a second finger landing mid-drag is ignored — its move/up must not seek and the owning finger stays in control", () => {
    renderSeekBar(fakeController);
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    // Second finger lands while finger 1 is dragging: registering a second
    // parallel listener set is the bug — it must be ignored wholesale.
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 150, pointerId: 2 });
    });
    act(() => {
      fireEvent.pointerMove(window, { clientX: 170, pointerId: 2 });
    });
    // Finger 2 lifts first: no seek may be committed from a foreign pointer.
    act(() => {
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 2 });
    });
    expect(fakeController.seek).not.toHaveBeenCalled();
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");

    // The owning finger keeps full control of the drag.
    act(() => {
      fireEvent.pointerMove(window, { clientX: 100, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });

    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);
  });

  it("BUG regression (S1): unmount mid multi-touch drag removes the active pointer's listeners too (no leaked stray seek)", () => {
    const { unmount } = renderSeekBar(fakeController);
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 150, pointerId: 2 });
    });
    unmount();

    // The still-registered owner set (finger 1) must have been removed with
    // the unmount, not orphaned by the overwritten cleanup refs.
    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 2 });
    });
    expect(fakeController.seek).not.toHaveBeenCalled();
  });

  it("BUG regression (S1): pointercancel from a foreign pointer is ignored — only the owning pointer reaches commit", () => {
    renderSeekBar(fakeController);
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      // No fireEvent.pointercancel helper exists — dispatch the native event
      // straight onto window where the drag listeners live.
      window.dispatchEvent(
        new PointerEvent("pointercancel", { clientX: 150, pointerId: 2 }),
      );
    });
    expect(fakeController.seek).not.toHaveBeenCalled();

    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);
  });

  it("BUG regression (S2): a rejected native seek is caught and logged, and the UI snaps back to the engine's real position", async () => {
    renderSeekBar(fakeController);
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    fakeController.getCurrentTime.mockReturnValueOnce(60);
    fakeController.seek.mockRejectedValueOnce(new Error("seek_to failed"));
    const bar = mockBarRect();

    // Commit a drag whose target (clamped to 240s) the native engine rejects.
    await act(async () => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
      fireEvent.pointerUp(window, { clientX: 240, pointerId: 1 });
      // Flush the rejection microtask chain inside act so the recovery
      // (restore + log) lands before the assertions below.
      await Promise.resolve();
    });

    // No unhandled rejection: the failure is logged warn-level with context.
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({ level: "warn", source: "SeekBar" }),
    );
    // Fill/clock restored to the engine's real position (60s of 240s) instead
    // of staying stranded at the failed seek target.
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");
    expect(screen.getByText("1:00")).toBeTruthy();
  });
});

describe("SeekBar drag failsafe (lost capture / blur / hard timeout)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    cleanup();
    fakeController._handlers = {};
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  function startDrag(): HTMLElement {
    renderSeekBar(fakeController);
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    return bar;
  }

  it("lostpointercapture mid-drag clears the drag guard immediately (bar unfreezes, stray pointerup cannot seek)", () => {
    const bar = startDrag();

    // Drag is live: a timeupdate must NOT move the fill (guard active).
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 60, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");

    // The browser dropped the capture without a pointerup (element removed,
    // pointer died). Idempotent: fire twice.
    act(() => {
      fireEvent.lostPointerCapture(bar, { pointerId: 1 });
      fireEvent.lostPointerCapture(bar, { pointerId: 1 });
    });

    // Guard cleared: the next timeupdate reaches the fill again.
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 120, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("50%");

    // The orphaned pointerup must not commit a seek (listeners torn down).
    act(() => {
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 1 });
    });
    expect(fakeController.seek).not.toHaveBeenCalled();
  });

  it("window blur mid-drag clears the drag guard immediately", () => {
    startDrag();

    act(() => {
      window.dispatchEvent(new Event("blur"));
    });

    act(() => {
      fakeController._emit("timeupdate", { currentTime: 60, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");

    act(() => {
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 1 });
    });
    expect(fakeController.seek).not.toHaveBeenCalled();
  });

  it("hard timeout: 2s after the last move the drag auto-clears (un-frozen bar, no stray seek)", () => {
    startDrag();

    // 1.5s after pointerdown: still dragging — guard must hold.
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 60, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");

    // A move re-arms the hard timeout...
    act(() => {
      fireEvent.pointerMove(window, { clientX: 100, pointerId: 1 });
    });
    act(() => {
      vi.advanceTimersByTime(1500);
    });
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 60, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("50%");

    // ...so only 2s past the LAST move clears it.
    act(() => {
      vi.advanceTimersByTime(500);
    });
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 90, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("37.5%");

    act(() => {
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 1 });
    });
    expect(fakeController.seek).not.toHaveBeenCalled();
  });

  it("normal commit is untouched: pointerup seeks, the 150ms release window holds, a trailing lostpointercapture is a no-op", () => {
    const bar = startDrag();

    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);

    // Browser fires lostpointercapture right after the implicit release —
    // it must not disturb the delayed clear.
    act(() => {
      fireEvent.lostPointerCapture(bar, { pointerId: 1 });
    });

    // Within the 150ms window stale timeupdates are still ignored...
    act(() => {
      vi.advanceTimersByTime(149);
    });
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 180, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("50%");

    // ...then the guard drops and the fill tracks the engine again.
    act(() => {
      vi.advanceTimersByTime(1);
    });
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 180, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("75%");
  });
});

describe("SeekBar no-track guards (slice A: hover without a loaded track)", () => {
  it("T-A1: hover with no duration keeps the thumb hidden, cursor default and rail at rest (both variants)", () => {
    for (const variant of ["default", "top"] as const) {
      const { unmount } = renderSeekBar(fakeController, { variant });
      const rail = screen.getByTestId("buffer-fill")
        .parentElement as HTMLElement;

      act(() => {
        fireEvent.pointerEnter(rail, { pointerId: 1 });
      });

      const thumb = screen.getByTestId("seek-thumb");
      expect(thumb.className).not.toContain("opacity-100");
      expect(thumb.className).toContain("opacity-0");

      const classes = rail.className.split(" ");
      expect(classes).toContain("cursor-default");
      expect(classes).not.toContain("cursor-pointer");
      expect(classes).not.toContain("hover:h-1.5");
      expect(classes).toContain("scale-y-100");
      expect(classes).not.toContain("scale-y-[1.6667]");
      unmount();
    }
  });

  it("T-A2: with duration, hover reveals the thumb and thickens the rail symmetrically (both variants)", () => {
    for (const variant of ["default", "top"] as const) {
      const { unmount } = renderSeekBar(fakeController, { variant });
      act(() => {
        fakeController._emit("durationchange", { duration: 240 });
      });
      const rail = screen.getByTestId("buffer-fill")
        .parentElement as HTMLElement;

      act(() => {
        fireEvent.pointerEnter(rail, { pointerId: 1 });
      });

      const thumb = screen.getByTestId("seek-thumb");
      expect(thumb.className).toContain("opacity-100");
      expect(thumb.className).toContain("scale-100");

      const classes = rail.className.split(" ");
      expect(classes).toContain("cursor-pointer");
      expect(classes).not.toContain("cursor-default");
      // Both variants share the same symmetric hover growth, via scale only.
      expect(classes).toContain("scale-y-[1.6667]");
      expect(classes).toContain("h-1.5");
      expect(classes).not.toContain("hover:h-1.5");
      expect(classes).not.toContain("transition-[height]");
      unmount();
    }
  });

  it("T-A3: both variants keep the row edge-to-edge — no px-1.5 inset (slice A inset rejected)", () => {
    // Slice A2 reverses the slice A `px-1.5` padding: the user requires the
    // rail to touch both content-area edges, so the thumb overhang is solved
    // by clamping the thumb position (T-C1) instead of insetting the track.
    const top = renderSeekBar(fakeController, { variant: "top" });
    const topClasses = (
      top.container.firstElementChild as HTMLElement
    ).className.split(" ");
    expect(topClasses).toContain("inset-x-0");
    expect(topClasses).not.toContain("px-1.5");
    top.unmount();

    const fallback = renderSeekBar(fakeController);
    expect(
      (fallback.container.firstElementChild as HTMLElement).className.split(
        " ",
      ),
    ).not.toContain("px-1.5");
  });
});

describe("SeekBar thumb clamp inside the edge-to-edge rail (slice A2)", () => {
  it("T-C1: with a laid-out rail the thumb center is clamped to [halfThumb, width - halfThumb] in px (both variants)", () => {
    for (const variant of ["default", "top"] as const) {
      const { unmount } = renderSeekBar(fakeController, { variant });
      const rail = screen.getByTestId("buffer-fill")
        .parentElement as HTMLElement;
      // jsdom performs no layout (clientWidth is always 0): pin the rail
      // width so setFillWidth takes the absolute-px clamp path. 200px rail,
      // 12px thumb → the center is clamped to [6, 194].
      Object.defineProperty(rail, "clientWidth", {
        value: 200,
        configurable: true,
      });

      // duration 240s → currentTime maps 1:1 onto the percent.
      const cases: Array<[number, string]> = [
        [0, "6px"], // 0%: center 0 would overhang → clamp low
        [60, "50px"], // 25%: center 50, inside the clamp
        [120, "100px"], // 50%: center 100, inside the clamp
        [237.6, "194px"], // 99%: center ~198 → clamp high
        [240, "194px"], // 100%: center 200 → clamp high
      ];
      for (const [currentTime, expectedLeft] of cases) {
        act(() => {
          fakeController._emit("timeupdate", {
            currentTime,
            duration: 240,
          });
        });
        expect(screen.getByTestId("seek-thumb").style.left).toBe(expectedLeft);
      }
      unmount();
    }
  });

  it("T-C2: without layout (clientWidth 0) the thumb keeps the % fallback", () => {
    renderSeekBar(fakeController, { variant: "top" });
    // No clientWidth mock: jsdom reports 0, so the rail has no measurable
    // width and the legacy `${p}%` string must be written unchanged.
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 120, duration: 240 });
    });

    expect(screen.getByTestId("seek-thumb").style.left).toBe("50%");
  });
});
