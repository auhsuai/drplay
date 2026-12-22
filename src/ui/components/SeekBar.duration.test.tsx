// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AudioController } from "../../lib/AudioController";
import type { Track } from "../../types";
import { SeekBar } from "./SeekBar";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, fallback?: string) => fallback ?? key,
  }),
}));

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
    getCurrentTrackId: vi.fn<() => string | null>(() => null),
    getBuffered: vi.fn(),
    seek: vi.fn(),
    _handlers: {} as Record<string, Handler[]>,
    _emit(event: string, payload?: unknown) {
      for (const h of fakeController._handlers[event] ?? []) h(payload);
    },
  };
  return { fakeController };
});

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: "track-1",
    title: "Song",
    artist: "Artist",
    streamUrl: "/drive-stream/track-1",
    ...overrides,
  };
}

function renderBar(track: Track = makeTrack()) {
  return render(
    <SeekBar
      currentTrack={track}
      audio={fakeController as unknown as AudioController}
    />,
  );
}

function total(): string {
  return screen.getByTestId("seek-total").textContent ?? "";
}

beforeEach(() => {
  fakeController.on.mockClear();
  fakeController.getDuration.mockClear();
  fakeController.getCurrentTime.mockClear();
  fakeController.getCurrentTrackId.mockClear();
  fakeController.getBuffered.mockClear();
  fakeController.seek.mockClear();
  captureErrorMock.mockClear();
  fakeController.on.mockImplementation(
    (event: string, handler: (payload: unknown) => void) => {
      (fakeController._handlers[event] ??= []).push(handler);
      return () => {
        fakeController._handlers[event] = (
          fakeController._handlers[event] ?? []
        ).filter((h) => h !== handler);
      };
    },
  );
  fakeController.getDuration.mockReturnValue(0);
  fakeController.getCurrentTime.mockReturnValue(0);
  fakeController.getCurrentTrackId.mockReturnValue("track-1");
  fakeController.getBuffered.mockReturnValue({
    duration: 0,
    currentTime: 0,
    buffered: { length: 0, start: () => 0, end: () => 0 },
  });
  fakeController._handlers = {};
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  fakeController._handlers = {};
});

describe("SeekBar duration identity + stabilization", () => {
  it("estimate -> true sequence does not flicker the anchored total", () => {
    renderBar(makeTrack({ restoreDuration: 180 }));
    expect(total()).toBe("3:00");

    act(() => {
      fakeController._emit("durationchange", {
        trackId: "track-1",
        duration: 178.5,
      });
    });
    expect(total()).toBe("3:00");

    act(() => {
      fakeController._emit("durationchange", {
        trackId: "track-1",
        duration: 180,
      });
    });
    expect(total()).toBe("3:00");
  });

  it("without an anchor: 180 -> 178.5 -> 180 inside the window does not flicker", () => {
    renderBar();
    act(() => {
      fakeController._emit("durationchange", {
        trackId: "track-1",
        duration: 180,
      });
    });
    expect(total()).toBe("3:00");

    act(() => {
      fakeController._emit("durationchange", {
        trackId: "track-1",
        duration: 178.5,
      });
    });
    expect(total()).toBe("3:00");

    act(() => {
      fakeController._emit("durationchange", {
        trackId: "track-1",
        duration: 180,
      });
    });
    expect(total()).toBe("3:00");
  });

  it("accepts a small engine correction once it stays stable for 1s", () => {
    vi.useFakeTimers();
    renderBar(makeTrack({ restoreDuration: 180 }));

    act(() => {
      fakeController._emit("durationchange", {
        trackId: "track-1",
        duration: 178.5,
      });
    });
    expect(total()).toBe("3:00");

    vi.advanceTimersByTime(1000);
    act(() => {
      fakeController._emit("durationchange", {
        trackId: "track-1",
        duration: 178.5,
      });
    });
    expect(total()).toBe("2:58");
  });

  it("accepts a genuine large correction immediately (180 -> 200)", () => {
    renderBar(makeTrack({ restoreDuration: 180 }));
    act(() => {
      fakeController._emit("durationchange", {
        trackId: "track-1",
        duration: 200,
      });
    });
    expect(total()).toBe("3:20");
  });

  it("ignores timeupdate/durationchange tagged with a foreign trackId", () => {
    renderBar(makeTrack({ restoreDuration: 180 }));

    act(() => {
      fakeController._emit("durationchange", {
        trackId: "other",
        duration: 400,
      });
      fakeController._emit("timeupdate", {
        trackId: "other",
        currentTime: 90,
        duration: 400,
      });
    });

    expect(total()).toBe("3:00");
    expect(screen.getByTestId("seek-elapsed").textContent).not.toBe("1:30");
  });

  it("rapid A -> B switch never shows A's duration (foreign event ignored, seed guarded)", () => {
    const { rerender } = renderBar(
      makeTrack({ id: "A", restoreDuration: 100 }),
    );
    expect(total()).toBe("1:40");

    // Engine is still on A when the UI already switched to B.
    fakeController.getCurrentTrackId.mockReturnValue("A");
    fakeController.getDuration.mockReturnValue(100);
    rerender(
      <SeekBar
        currentTrack={makeTrack({ id: "B" })}
        audio={fakeController as unknown as AudioController}
      />,
    );
    expect(total()).toBe("0:00");

    act(() => {
      fakeController._emit("durationchange", { trackId: "A", duration: 100 });
      fakeController._emit("timeupdate", {
        trackId: "A",
        currentTime: 50,
        duration: 100,
      });
    });
    expect(total()).toBe("0:00");

    fakeController.getCurrentTrackId.mockReturnValue("B");
    act(() => {
      fakeController._emit("durationchange", { trackId: "B", duration: 180 });
    });
    expect(total()).toBe("3:00");
  });

  it("seeds from getDuration() only when the engine track matches the current track", () => {
    fakeController.getCurrentTrackId.mockReturnValue("other-track");
    fakeController.getDuration.mockReturnValue(300);
    renderBar();
    expect(total()).toBe("0:00");
  });

  it("seeds from getDuration() when the engine reports the current track", () => {
    fakeController.getCurrentTrackId.mockReturnValue("track-1");
    fakeController.getDuration.mockReturnValue(300);
    renderBar();
    expect(total()).toBe("5:00");
  });

  it("engine duration 0 keeps the restoreDuration fallback", () => {
    renderBar(makeTrack({ restoreDuration: 200 }));
    act(() => {
      fakeController._emit("durationchange", {
        trackId: "track-1",
        duration: 0,
      });
      fakeController._emit("timeupdate", {
        trackId: "track-1",
        currentTime: 10,
        duration: 0,
      });
    });
    expect(total()).toBe("3:20");
  });
});
