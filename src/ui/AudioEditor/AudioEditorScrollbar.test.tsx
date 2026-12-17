// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../utils/errorLog", () => ({
  captureError: vi.fn().mockResolvedValue(undefined),
}));

import { AudioEditorScreen } from "./AudioEditorScreen";

const VIEWPORT_WIDTH = 400;
// Sample project has no real source clips -> 20s content -> 960000 frames;
// initial zoom 80px/s -> 600 frames/px -> contentWidth 1600px; maxScroll 1200px.
const INITIAL_FRAMES_PER_PIXEL = 600;
const CONTENT_FRAMES = 960000n;
const CONTENT_WIDTH = 1600;
const MAX_SCROLL = 1200;
const THUMB_WIDTH_PCT = (VIEWPORT_WIDTH / CONTENT_WIDTH) * 100;
const TRAVEL_PCT = 100 - THUMB_WIDTH_PCT;

function rect(width: number, height = 300): DOMRect {
  return {
    left: 0,
    top: 0,
    width,
    height,
    right: width,
    bottom: height,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  };
}

function readEditorState(): {
  selection: unknown;
  selectedClipIds: string[];
} {
  const raw = screen.getByTestId("editor-edl-state").textContent ?? "{}";
  return JSON.parse(raw) as {
    selection: unknown;
    selectedClipIds: string[];
  };
}

function installPointerCapture(): {
  capture: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>;
} {
  const capture = vi.fn();
  const release = vi.fn();
  HTMLElement.prototype.setPointerCapture = capture;
  HTMLElement.prototype.releasePointerCapture = release;
  return { capture, release };
}

function scrollbar(): HTMLElement {
  return screen.getByRole("scrollbar");
}

function thumb(): HTMLElement {
  return screen.getByTestId("editor-scrollbar-thumb");
}

function valuenow(): number {
  return Number(scrollbar().getAttribute("aria-valuenow"));
}

function pct(value: string): number {
  return Number.parseFloat(value);
}

describe("AudioEditor horizontal scrollbar", () => {
  let rectWidth = VIEWPORT_WIDTH;

  beforeEach(() => {
    localStorage.clear();
    rectWidth = VIEWPORT_WIDTH;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      () => rect(rectWidth),
    );
  });

  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it("renders the horizontal scrollbar inside the editor surface with proportional thumb", () => {
    render(<AudioEditorScreen />);
    const bar = scrollbar();
    const surface = screen.getByTestId("editor-surface");
    const workspace = screen.getByTestId("editor-workspace");

    // The scrollbar lives inside the editor's bordered tracks/waveform surface,
    // not outside it, and there is exactly one scrollbar for the editor.
    expect(surface).toContainElement(bar);
    expect(
      document.getElementById("editor-timeline")?.parentElement,
    ).toContainElement(bar);
    expect(workspace.querySelectorAll('[role="scrollbar"]')).toHaveLength(1);
    expect(surface.parentElement?.children).toHaveLength(1);
    expect(screen.getByTestId("editor-root").className).toContain(
      "overflow-hidden",
    );

    expect(bar).toHaveAttribute("aria-orientation", "horizontal");
    expect(bar).toHaveAttribute("aria-controls", "editor-timeline");
    expect(bar).toHaveAccessibleName(/timeline horizontal scroll/i);
    expect(bar).toHaveAttribute("aria-valuemin", "0");
    expect(bar).toHaveAttribute("aria-valuemax", String(MAX_SCROLL));
    expect(valuenow()).toBe(0);

    expect(pct(thumb().style.width)).toBeCloseTo(THUMB_WIDTH_PCT, 3);
    expect(pct(thumb().style.left)).toBeCloseTo(0, 3);
  });

  it("keeps thumb synced with wheel scrolling and clamps at both edges", () => {
    render(<AudioEditorScreen />);
    const lanes = screen.getByTestId("editor-lanes");

    fireEvent.wheel(lanes, { deltaX: 100, clientX: 10 });
    expect(valuenow()).toBe(100);
    expect(pct(thumb().style.left)).toBeCloseTo(
      (100 / MAX_SCROLL) * TRAVEL_PCT,
      3,
    );
    // Wheel scroll must not change selection or playhead.
    expect(readEditorState().selection).toBeNull();
    expect(readEditorState().selectedClipIds).toEqual([]);
    expect(screen.getByTestId("editor-playhead-frame")).toHaveTextContent(
      "86400",
    );

    // Shift+wheel uses deltaY as horizontal scroll.
    fireEvent.wheel(lanes, { deltaY: 60, shiftKey: true, clientX: 10 });
    expect(valuenow()).toBe(160);

    // Overshoot clamps at max; negative clamps at 0.
    fireEvent.wheel(lanes, { deltaX: 10000, clientX: 10 });
    expect(valuenow()).toBe(MAX_SCROLL);
    expect(pct(thumb().style.left)).toBeCloseTo(TRAVEL_PCT, 3);

    fireEvent.wheel(lanes, { deltaX: -10000, clientX: 10 });
    expect(valuenow()).toBe(0);
    expect(pct(thumb().style.left)).toBeCloseTo(0, 3);
  });

  it("drags the thumb with pointer capture, updates shared scroll state and cleans up", () => {
    render(<AudioEditorScreen />);
    const { capture, release } = installPointerCapture();
    const bar = scrollbar();
    const thumbEl = thumb();

    fireEvent.pointerDown(thumbEl, {
      button: 0,
      pointerId: 7,
      clientX: 0,
      clientY: 10,
    });
    expect(capture).toHaveBeenCalledWith(7);

    // 100px drag on the 400px track scrolls 100 * contentWidth / trackWidth = 400px.
    fireEvent.pointerMove(thumbEl, {
      pointerId: 7,
      clientX: 100,
      clientY: 10,
    });
    expect(valuenow()).toBe(400);
    expect(pct(thumb().style.left)).toBeCloseTo(
      (400 / MAX_SCROLL) * TRAVEL_PCT,
      3,
    );

    // Overshoot clamps at the right edge.
    fireEvent.pointerMove(thumbEl, {
      pointerId: 7,
      clientX: 1000,
      clientY: 10,
    });
    expect(valuenow()).toBe(MAX_SCROLL);
    expect(pct(thumb().style.left)).toBeCloseTo(TRAVEL_PCT, 3);

    // Reverse far past the left edge clamps at 0.
    fireEvent.pointerMove(thumbEl, {
      pointerId: 7,
      clientX: -1000,
      clientY: 10,
    });
    expect(valuenow()).toBe(0);

    fireEvent.pointerUp(thumbEl, {
      pointerId: 7,
      clientX: 0,
      clientY: 10,
    });
    expect(release).toHaveBeenCalledWith(7);

    // After release, further pointer moves do not scroll.
    fireEvent.pointerMove(thumbEl, {
      pointerId: 7,
      clientX: 200,
      clientY: 10,
    });
    expect(valuenow()).toBe(0);

    // Dragging the scrollbar must never touch selection/clip/playhead state.
    expect(readEditorState().selection).toBeNull();
    expect(readEditorState().selectedClipIds).toEqual([]);
    expect(screen.getByTestId("editor-playhead-frame")).toHaveTextContent(
      "86400",
    );
    // A drag on the thumb must not bubble a track click into the track handler.
    expect(bar.getAttribute("aria-valuenow")).toBe("0");
  });

  it("cleans up an active thumb drag on pointer cancel", () => {
    render(<AudioEditorScreen />);
    const { release } = installPointerCapture();
    const thumbEl = thumb();

    fireEvent.pointerDown(thumbEl, {
      button: 0,
      pointerId: 9,
      clientX: 0,
      clientY: 10,
    });
    fireEvent.pointerMove(thumbEl, {
      pointerId: 9,
      clientX: 50,
      clientY: 10,
    });
    expect(valuenow()).toBe(200);

    fireEvent.pointerCancel(thumbEl, { pointerId: 9 });
    expect(release).toHaveBeenCalledWith(9);
    fireEvent.pointerMove(thumbEl, {
      pointerId: 9,
      clientX: 150,
      clientY: 10,
    });
    expect(valuenow()).toBe(200);
  });

  it("clicking the track centers the thumb at the click ratio without selection", () => {
    render(<AudioEditorScreen />);
    const bar = scrollbar();
    // Thumb width 400 * 0.25 = 100px; travel 300px.
    // Click x=300 -> ratio (300 - 50) / 300 = 0.833333 -> 1000px.
    fireEvent.pointerDown(bar, {
      button: 0,
      pointerId: 11,
      clientX: 300,
      clientY: 10,
    });
    expect(valuenow()).toBe(1000);
    expect(pct(thumb().style.left)).toBeCloseTo(
      (1000 / MAX_SCROLL) * TRAVEL_PCT,
      3,
    );
    expect(readEditorState().selection).toBeNull();
    expect(screen.getByTestId("editor-playhead-frame")).toHaveTextContent(
      "86400",
    );

    fireEvent.pointerDown(bar, {
      button: 0,
      pointerId: 12,
      clientX: 0,
      clientY: 10,
    });
    expect(valuenow()).toBe(0);
  });

  it("supports keyboard scrolling on the focused scrollbar and syncs the thumb", () => {
    render(<AudioEditorScreen />);
    const bar = scrollbar();
    expect(bar.tabIndex).toBe(0);

    fireEvent.keyDown(bar, { key: "ArrowRight" });
    // 10% of the 400px viewport = 40px.
    expect(valuenow()).toBe(40);
    expect(pct(thumb().style.left)).toBeCloseTo(
      (40 / MAX_SCROLL) * TRAVEL_PCT,
      3,
    );

    fireEvent.keyDown(bar, { key: "End" });
    expect(valuenow()).toBe(MAX_SCROLL);
    expect(pct(thumb().style.left)).toBeCloseTo(TRAVEL_PCT, 3);

    fireEvent.keyDown(bar, { key: "Home" });
    expect(valuenow()).toBe(0);

    fireEvent.keyDown(bar, { key: "PageDown" });
    // 90% of viewport = 360px.
    expect(valuenow()).toBe(360);
    fireEvent.keyDown(bar, { key: "PageUp" });
    expect(valuenow()).toBe(0);

    fireEvent.keyDown(bar, { key: "ArrowLeft" });
    expect(valuenow()).toBe(0);
  });

  it("recomputes thumb size/position when zoom changes and when the viewport resizes", () => {
    const callbacks: Array<() => void> = [];
    class FakeResizeObserver {
      constructor(cb: () => void) {
        callbacks.push(cb);
      }
      observe(): void {}
      disconnect(): void {}
      unobserve(): void {}
    }
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);

    render(<AudioEditorScreen />);
    expect(pct(thumb().style.width)).toBeCloseTo(THUMB_WIDTH_PCT, 3);

    // Ctrl+= zooms in 1.25x: fpp 600 -> 480, content 2000px, maxScroll 1600px.
    act(() => {
      window.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: "=",
          ctrlKey: true,
          bubbles: true,
        }),
      );
    });
    expect(scrollbar()).toHaveAttribute("aria-valuemax", "1600");
    expect(pct(thumb().style.width)).toBeCloseTo(
      (VIEWPORT_WIDTH / (CONTENT_WIDTH * 1.25)) * 100,
      3,
    );

    // Resize viewport 400 -> 600: content 2000px, maxScroll 1400px, thumb 30%.
    rectWidth = 600;
    act(() => {
      for (const cb of callbacks) cb();
    });
    expect(scrollbar()).toHaveAttribute("aria-valuemax", "1400");
    expect(pct(thumb().style.width)).toBeCloseTo(30, 3);
    // Initial zoom kept viewStartFrame 17280 (anchor at playhead 144px),
    // scrollX = 17280/480 = 36px -> left = 36/1400 * (100 - 30).
    expect(pct(thumb().style.left)).toBeCloseTo((36 / 1400) * 70, 3);
    expect(INITIAL_FRAMES_PER_PIXEL).toBe(600);
    expect(CONTENT_FRAMES).toBe(960000n);
  });
});
