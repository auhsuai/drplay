// @vitest-environment jsdom
import {
  setBuffered,
  makeTrack,
  renderPlayer,
  __hoisted,
} from "./playerBarTestUtils";
import { act, fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { PlayerBar } from "./PlayerBar";
const { fakeController } = __hoisted();

describe("PlayerBar buffer bar", () => {
  it("BUG regression: renders audio.buffered segments in the buffer bar when AudioController emits progress", () => {
    renderPlayer();
    const buffer = screen.getByTestId("buffer-fill");
    expect(buffer.childElementCount).toBe(0);

    setBuffered([[0, 300]]);
    act(() => {
      fakeController._emit("progress");
    });

    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    // Playhead is 0, so the buffer is [0,300]: it only ever paints ahead of
    // the playhead.
    expect(seg.style.left).toBe("0%");
    expect(seg.style.width).toBe("30%");
    // Original HEAD buffer token: flat left head at playhead, rounded-r-sm tail.
    expect(seg.className).toContain("rounded-r-sm");
    expect(seg.className).not.toContain("rounded-r-full");
    expect(seg.className).not.toContain("rounded-l-full");
    expect(seg.className).not.toContain("rounded-full");
  });

  it("BUG regression: timeupdate re-renders the buffer bar from audio.buffered (progress race)", () => {
    renderPlayer();
    const buffer = screen.getByTestId("buffer-fill");
    expect(buffer.childElementCount).toBe(0);

    setBuffered([[0, 300]]);
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 10, duration: 1000 });
    });

    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    // Playhead 10: buffer only shows [10,300] ahead of the playhead.
    expect(seg.style.left).toBe("1%");
    expect(Number.parseFloat(seg.style.width)).toBeCloseTo(29, 6);
  });

  it("SPEC: buffer segment only paints ahead of the UI playhead (no part behind it, no negative-head pad)", () => {
    renderPlayer();
    const buffer = screen.getByTestId("buffer-fill");

    // Raw media clock reads 60s (getBuffered is unthrottled) while the UI
    // playhead — the throttled timeupdate the blue fill is drawn from — shows
    // 50s. Buffer must not show behind the playhead: only [50,100].
    setBuffered([[0, 100]], 100, 60);
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 50, duration: 100 });
    });

    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    expect(seg.style.left).toBe("50%");
    expect(seg.style.width).toBe("50%");
  });

  it("BUG regression: range starting at the UI playhead renders from that playhead (drop filters use the playhead, not the raw clock)", () => {
    renderPlayer();
    const buffer = screen.getByTestId("buffer-fill");

    // Raw media clock reads 60s (getBuffered is unthrottled) while the UI
    // playhead — the throttled timeupdate the blue fill is drawn from — shows
    // 50s. The range [50,100] starts exactly at the playhead, so it must NOT
    // be dropped as "ahead of the playhead" (start > currentTime).
    setBuffered([[50, 100]], 100, 60);
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 50, duration: 100 });
    });

    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    expect(seg.style.left).toBe("50%");
    expect(seg.style.width).toBe("50%");
  });

  it("BUG regression: buffer container is pinned full-width and transparent (segment children own the background)", () => {
    renderPlayer();
    const buffer = screen.getByTestId("buffer-fill");

    // Container must be pinned to the full progress-bar track (inset-0 / w-full
    // / right-0) — never a shrink-to-fit `absolute left-0` box whose width
    // computes to 0 (CSS2.1 §10.3.7), collapsing the child % segments.
    expect(buffer.className).toMatch(/\b(inset-0|w-full)\b|\bright-0\b/);
    // Container must be transparent — the buffered segment children created by
    // updateBufferBar() (bg-gray-400) are the visible part.
    expect(buffer.className).not.toMatch(/\bbg-/);
  });

  it("BUG regression: forward seek shows only the future buffered segment (pre-seek past range dropped)", () => {
    renderPlayer();
    const buffer = screen.getByTestId("buffer-fill");

    setBuffered(
      [
        [0, 30],
        [500, 510],
      ],
      1000,
      505,
    );
    // Move the UI playhead to the seek target (the seek's timeupdate precedes
    // the buffer redraw in the real flow) so the drop filters use the position
    // the fill shows, not the raw clock.
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 505, duration: 1000 });
    });
    act(() => {
      fakeController._emit("progress");
    });

    // Pre-seek [0,30] ends before currentTime=505 -> dropped entirely; [500,510]
    // spans the playhead -> only [505,510] stays ahead of the playhead.
    expect(buffer.childElementCount).toBe(1);
    expect((buffer.children[0] as HTMLElement).style.left).toBe("50.5%");
    expect((buffer.children[0] as HTMLElement).style.width).toBe("0.5%");
  });

  it("BUG regression: a fully-past buffered range is dropped while a range straddling the playhead is clipped at the playhead", () => {
    renderPlayer();
    const buffer = screen.getByTestId("buffer-fill");

    setBuffered(
      [
        [0, 100],
        [200, 300],
      ],
      1000,
      250,
    );
    // Move the UI playhead to the seek target (the seek's timeupdate precedes
    // the buffer redraw in the real flow) so the drop filters use the position
    // the fill shows, not the raw clock.
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 250, duration: 1000 });
    });
    act(() => {
      fakeController._emit("progress");
    });

    // [0,100] ends before currentTime=250 -> dropped; [200,300] straddles the
    // playhead -> clipped to [250,300] ahead of the playhead.
    expect(buffer.childElementCount).toBe(1);
    const seg = buffer.children[0] as HTMLElement;
    expect(seg.style.left).toBe("25%");
    expect(seg.style.width).toBe("5%");
  });

  it("clears the buffer bar when switching to a new track", () => {
    const { rerender } = renderPlayer();
    const buffer = screen.getByTestId("buffer-fill");

    setBuffered([[0, 300]]);
    act(() => {
      fakeController._emit("progress");
    });
    expect(buffer.childElementCount).toBe(1);

    rerender(
      <PlayerBar
        currentTrack={makeTrack({ id: "track-2" })}
        isPlaying={false}
        onTogglePlay={vi.fn()}
        onNextTrack={vi.fn()}
        onPrevTrack={vi.fn()}
        playMode="normal"
        onTogglePlayMode={vi.fn()}
        onExpandNowPlaying={vi.fn()}
        onSelectTrack={vi.fn()}
        isQueueOpen={false}
        onToggleQueue={vi.fn()}
      />,
    );
    expect(buffer.childElementCount).toBe(0);
  });

  it("unsubscribes the progress handler on unmount (no listener leak)", () => {
    const { unmount } = renderPlayer();
    expect(fakeController._handlers["progress"] ?? []).toHaveLength(1);

    unmount();

    expect(fakeController._handlers["progress"] ?? []).toHaveLength(0);
  });
});

describe("PlayerBar seek-drag", () => {
  beforeEach(() => {
    fakeController.seek.mockClear();
  });

  function dragBar() {
    const bar = screen.getByTestId("buffer-fill").parentElement as HTMLElement;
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
    return bar;
  }

  it("BUG regression: updates the time text live while dragging (not only on commit)", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });

    const bar = dragBar();
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    expect(screen.getByText("1:00")).toBeTruthy();

    act(() => {
      fireEvent.pointerMove(window, { clientX: 100, pointerId: 1 });
    });
    expect(screen.getByText("2:00")).toBeTruthy();

    act(() => {
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);
  });

  it("BUG regression: pointercancel commits the seek and removes all window drag listeners (no leak)", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });

    const bar = dragBar();
    act(() => {
      fireEvent.pointerDown(bar, { clientX: 50, pointerId: 1 });
    });
    expect(fakeController.seek).not.toHaveBeenCalled();

    act(() => {
      fireEvent.pointerCancel(window, { clientX: 100, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);

    // Listeners removed — a late pointerup must not seek again.
    act(() => {
      fireEvent.pointerUp(window, { clientX: 150, pointerId: 1 });
    });
    expect(fakeController.seek).toHaveBeenCalledTimes(1);
  });
});

describe("PlayerBar seek redraws buffer bar immediately (no empty blink)", () => {
  beforeEach(() => {
    fakeController.seek.mockClear();
    // seekRelative guards on duration <= 0 (metadata not loaded) — these
    // seek tests need a loaded duration or the seek is a deliberate no-op.
    fakeController.getDuration.mockReturnValue(240);
  });

  it("BUG regression: drag commit (pointerup) redraws the buffer bar synchronously after seek", () => {
    renderPlayer();
    act(() => {
      fakeController._emit("timeupdate", { currentTime: 0, duration: 240 });
    });
    const buffer = screen.getByTestId("buffer-fill");

    setBuffered([[0, 300]]);
    act(() => {
      fakeController._emit("progress");
    });
    expect(buffer.childElementCount).toBe(1);

    const bar = buffer.parentElement as HTMLElement;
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
      fireEvent.pointerUp(window, { clientX: 100, pointerId: 1 });
    });

    expect(fakeController.seek).toHaveBeenCalledTimes(1);
    expect(fakeController.seek).toHaveBeenCalledWith(120);
    // Immediate redraw at seek time — the bar never flashes empty.
    expect(buffer.childElementCount).toBe(1);
  });
});
