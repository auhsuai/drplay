// @vitest-environment jsdom
import { act, cleanup, fireEvent, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioController } from "../../lib/AudioController";
import { SeekBar } from "./SeekBar";
import en from "../../locales/en/translation.json";
import {
  installFakeOn,
  setBuffered,
  makeTrack,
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

describe("SeekBar buffer bar", () => {
  it("BUG regression: buffer container is pinned full-width and transparent (segment children own the background)", () => {
    renderSeekBar(fakeController);
    const buffer = screen.getByTestId("buffer-fill");

    expect(buffer.className).toMatch(/\b(inset-0|w-full)\b|\bright-0\b/);
    expect(buffer.className).not.toMatch(/\bbg-/);
  });

  it("BUG regression: emitting progress renders a visible segment child (bg-gray-400 / dark:bg-gray-500) inside the transparent container", () => {
    renderSeekBar(fakeController);
    const buffer = screen.getByTestId("buffer-fill");
    expect(buffer.childElementCount).toBe(0);

    setBuffered(fakeController, [[0, 300]]);
    act(() => {
      fakeController._emit("progress");
    });

    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    const tokens = seg.className.split(" ");
    expect(tokens).toContain("bg-gray-400");
    expect(tokens).toContain("dark:bg-gray-500");
    expect(tokens).not.toContain("bg-gray-500");
    expect(tokens).not.toContain("dark:bg-gray-300");
    expect(seg.className).toContain("rounded-r-sm");
    expect(seg.className).not.toContain("rounded-l-full");
    expect(seg.className).not.toContain("rounded-full");
    expect(seg.style.left).toBe("0%");
    expect(seg.style.width).toBe("30%");
  });

  it("BUG regression: timeupdate re-renders the buffer bar from audio.buffered (progress race)", () => {
    renderSeekBar(fakeController);
    const buffer = screen.getByTestId("buffer-fill");
    expect(buffer.childElementCount).toBe(0);

    setBuffered(fakeController, [[0, 300]]);
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 10, duration: 1000 });
    });

    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    // Playhead 10: buffer only shows [10,300] ahead of the playhead.
    expect(seg.style.left).toBe("1%");
    expect(Number.parseFloat(seg.style.width)).toBeCloseTo(29, 6);
  });

  it("BUG regression: range starting at the timeupdate playhead renders from that playhead (drop filters use the playhead, not the raw clock)", () => {
    renderSeekBar(fakeController);
    const buffer = screen.getByTestId("buffer-fill");

    setBuffered(fakeController, [[50, 100]], 100, 60);
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 50, duration: 100 });
    });

    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    expect(seg.style.left).toBe("50%");
    expect(seg.style.width).toBe("50%");
  });

  it("unsubscribes the progress handler on unmount (no listener leak)", () => {
    const { unmount } = renderSeekBar(fakeController);
    expect(fakeController._handlers["progress"] ?? []).toHaveLength(1);

    unmount();

    expect(fakeController._handlers["progress"] ?? []).toHaveLength(0);
  });
});

describe("SeekBar a11y slider", () => {
  it('exposes the rail as role="slider" with a bounded ARIA value range and Tab focusability', () => {
    renderSeekBar(fakeController);
    const bar = screen.getByRole("slider");
    expect(bar.getAttribute("aria-valuemin")).toBe("0");
    expect(bar.getAttribute("aria-valuemax")).toBe("100");
    expect(bar.getAttribute("aria-valuenow")).toBe("0");
    expect(bar.tabIndex).toBe(0);
  });

  it("gives the slider an accessible name", () => {
    renderSeekBar(fakeController);
    expect(screen.getByRole("slider").getAttribute("aria-label")).toBe(
      "Playback progress",
    );
  });

  it("syncs aria-valuenow to the seek position when a drag is committed", () => {
    vi.useFakeTimers();
    try {
      renderSeekBar(fakeController);
      act(() => {
        fakeController._emit("durationchange", { duration: 240 });
      });

      const bar = screen.getByRole("slider");
      const rect = {
        left: 0,
        right: 200,
        top: 0,
        bottom: 10,
        width: 200,
        height: 10,
        x: 0,
        y: 0,
        toJSON: () => {},
      } as DOMRect;
      vi.spyOn(bar, "getBoundingClientRect").mockReturnValue(rect);

      act(() => {
        fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
      });
      act(() => {
        fireEvent.pointerUp(window, { clientX: 50, pointerId: 1 });
      });
      // The drag release delay (150ms) commits isDragging before the mirror
      // re-renders — flush it so the fill width lands in aria-valuenow.
      act(() => {
        vi.advanceTimersByTime(150);
      });

      expect(bar.getAttribute("aria-valuenow")).toBe("25");
    } finally {
      vi.useRealTimers();
    }
  });

  it("syncs aria-valuetext with the formatted playhead time at the same fill write-point", () => {
    renderSeekBar(fakeController);
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 65, duration: 240 });
    });

    const rail = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    expect(rail.getAttribute("role")).toBe("slider");
    expect(rail.getAttribute("aria-valuetext")).toBe("1:05");
  });
});

describe("SeekBar rail hit area + degenerate geometry", () => {
  it("BUG regression: a zero-width rail is inert — no degenerate draw, no seek on release", () => {
    renderSeekBar(fakeController);
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });

    const rail = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
    const rect = {
      left: 0,
      right: 0,
      top: 0,
      bottom: 0,
      width: 0,
      height: 0,
      x: 0,
      y: 0,
      toJSON: () => {},
    } as DOMRect;
    vi.spyOn(rail, "getBoundingClientRect").mockReturnValue(rect);

    act(() => {
      fireEvent.pointerDown(rail, { clientX: 50, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerMove(window, { clientX: 150, pointerId: 1 });
    });
    act(() => {
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 1 });
    });

    expect(fakeController.seek).not.toHaveBeenCalled();
    expect(screen.getByTestId("progress-fill").style.width).toBe("0%");
  });

  it("keeps the 6px pill and only widens the HIT AREA (~22px) via a rail pseudo-element", () => {
    renderSeekBar(fakeController);
    const rail = screen.getByRole("slider");
    // One rail design everywhere: a 6px rounded track that never resizes under
    // the pointer. The hit area is independent of it and stays roomy on both
    // sides of an in-flow rail.
    expect(rail.className.split(" ")).toContain("h-1.5");
    expect(rail.className).toContain("rounded-full");
    expect(rail.className).not.toContain("hover:h-1.5");
    expect(rail.className).not.toContain("transition-[height]");
    expect(rail.className).toContain("before:content-['']");
    expect(rail.className).toContain("before:-inset-y-[9px]");
  });
});

describe("SeekBar active gating (NowPlaying closed view)", () => {
  it("BUG regression: emitting timeupdate while inactive does not move the fill", () => {
    renderSeekBar(fakeController, { active: false });
    expect(screen.getByTestId("progress-fill").style.width).toBe("0%");

    act(() => {
      fakeController._emit("timeupdate", { currentTime: 60, duration: 240 });
    });

    expect(screen.getByTestId("progress-fill").style.width).toBe("0%");
  });

  it("re-subscribes timeupdate when active flips back to true and moves the fill", () => {
    const { rerender } = renderSeekBar(fakeController, { active: false });
    expect(fakeController._handlers["timeupdate"] ?? []).toHaveLength(0);

    rerender(
      <SeekBar
        currentTrack={makeTrack()}
        audio={fakeController as unknown as AudioController}
        active={true}
      />,
    );
    expect(fakeController._handlers["timeupdate"] ?? []).toHaveLength(1);

    act(() => {
      fakeController._emit("timeupdate", { currentTime: 60, duration: 240 });
    });
    expect(screen.getByTestId("progress-fill").style.width).toBe("25%");
  });
});

describe("SeekBar interleaved layout (time spans on both sides of the bar)", () => {
  it("renders start time before the bar and end time after the bar (no both-times-on-one-side regression)", () => {
    const { container } = renderSeekBar(fakeController);
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });

    const bar = screen.getByRole("slider");
    // The bar's siblings within the flex row are the two time spans — the
    // start clock on the left, the end duration on the right. This asserts
    // DOM ORDER, which text queries can't: the split regression stacked both
    // spans before the bar and no old test caught it.
    expect(bar.previousElementSibling?.tagName).toBe("SPAN");
    expect(bar.nextElementSibling?.tagName).toBe("SPAN");
    expect(bar.nextElementSibling?.textContent).toBe("4:00");
    expect(container.firstElementChild?.firstElementChild?.tagName).toBe(
      "SPAN",
    );
    expect(container.firstElementChild?.lastElementChild?.tagName).toBe("SPAN");
  });
});

describe("SeekBar hover tooltip edge-stop race", () => {
  it("BUG regression: tooltip shows the correct time when pointerenter + pointermove land in the same commit (no '0:00' stuck)", () => {
    renderSeekBar(fakeController);
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    // Raw dispatches inside ONE act: React cannot commit the tooltip mount
    // between them, so the move runs while tooltipRef is still null — the
    // exact edge-stop sequence from the bug report. (fireEvent wraps each
    // dispatch in its own act flush, which would commit between the two and
    // hide the race. The enter side uses pointerover because React
    // synthesizes onPointerEnter from pointerover/pointerout — a raw
    // pointerenter never reaches the React handler.)
    act(() => {
      bar.dispatchEvent(
        new PointerEvent("pointerover", {
          bubbles: true,
          clientX: 100,
          pointerId: 1,
        }),
      );
      bar.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          clientX: 100,
          pointerId: 1,
        }),
      );
    });

    // 100px of 200px = 50% of 240s = 2:00 — not the "0:00" placeholder.
    const tooltip = screen.getByTestId("seek-tooltip");
    expect(tooltip.textContent).toBe("2:00");
    expect(tooltip.style.left).toBe("100px");
  });

  it("BUG regression: tooltip shows the correct time on pointerenter alone (cursor stops without any move)", () => {
    renderSeekBar(fakeController);
    act(() => {
      fakeController._emit("durationchange", { duration: 240 });
    });
    const bar = mockBarRect();

    act(() => {
      fireEvent.pointerEnter(bar, { clientX: 10, pointerId: 1 });
    });

    // 10px of 200px = 5% of 240s = 0:12, left clamped to half the tooltip
    // width (22px fallback) so the edge stays inside the rail.
    const tooltip = screen.getByTestId("seek-tooltip");
    expect(tooltip.textContent).toBe("0:12");
    expect(tooltip.style.left).toBe("22px");
  });

  it("hover moves after commit keep updating the tooltip (pre-existing behavior)", () => {
    renderSeekBar(fakeController);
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
    expect(screen.getByTestId("seek-tooltip").textContent).toBe("2:00");
    act(() => {
      fireEvent.pointerMove(bar, { clientX: 150, pointerId: 1 });
    });
    expect(screen.getByTestId("seek-tooltip").textContent).toBe("3:00");
  });

  it("hover with duration=0 renders no tooltip and does not crash (same root cause variant)", () => {
    renderSeekBar(fakeController);
    const bar = mockBarRect();

    // pointerover: React synthesizes onPointerEnter from it (see above).
    act(() => {
      bar.dispatchEvent(
        new PointerEvent("pointerover", {
          bubbles: true,
          clientX: 100,
          pointerId: 1,
        }),
      );
      bar.dispatchEvent(
        new PointerEvent("pointermove", {
          bubbles: true,
          clientX: 100,
          pointerId: 1,
        }),
      );
    });

    expect(screen.queryByTestId("seek-tooltip")).toBeNull();
  });
});
