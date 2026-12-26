// @vitest-environment jsdom
/**
 * The video bar's `current / total` clock. It is a leaf that owns its state
 * and its engine subscriptions, so the 4/s timeupdate re-renders this span
 * only — never VideoPlayerBar or the native video surface.
 */
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AudioController } from "../../../lib/AudioController";
import type { Track } from "../../../types";
import { VideoTimeDisplay } from "./VideoTimeDisplay";

type Handler = (payload?: unknown) => void;

/** Controllable AudioController facade: records subscriptions per event. */
function createAudio() {
  const handlers: Record<string, Handler[]> = {};
  return {
    on: vi.fn((event: string, handler: Handler) => {
      (handlers[event] ??= []).push(handler);
      return () => {
        handlers[event] = (handlers[event] ?? []).filter((h) => h !== handler);
      };
    }),
    emit(event: string, payload?: unknown): void {
      for (const handler of handlers[event] ?? []) handler(payload);
    },
    live(event: string): number {
      return (handlers[event] ?? []).length;
    },
    getCurrentTime: vi.fn(() => 0),
    getDuration: vi.fn(() => 0),
    getCurrentTrackId: vi.fn<() => string | null>(() => null),
  };
}

type FakeAudio = ReturnType<typeof createAudio>;

function audioOf(fake: FakeAudio): AudioController {
  return fake as unknown as AudioController;
}

function track(overrides: Partial<Track> = {}): Track {
  return {
    id: "t1",
    title: "Video",
    artist: "",
    streamUrl: "/video/t1",
    originalName: "video.mkv",
    ...overrides,
  };
}

function renderDisplay(
  audio: FakeAudio,
  currentTrack: Track,
  active = true,
): ReturnType<typeof render> {
  return render(
    <VideoTimeDisplay
      currentTrack={currentTrack}
      audio={audioOf(audio)}
      active={active}
    />,
  );
}

function clockText(): string {
  return screen.getByTestId("video-time-display").textContent ?? "";
}

afterEach(() => {
  cleanup();
});

describe("VideoTimeDisplay engine seeding", () => {
  it("seeds from the engine when it is already on the current track", () => {
    const audio = createAudio();
    audio.getCurrentTrackId.mockReturnValue("t1");
    audio.getCurrentTime.mockReturnValue(75);
    audio.getDuration.mockReturnValue(750);

    renderDisplay(audio, track());

    expect(clockText()).toBe("1:15 / 12:30");
  });

  it("does NOT seed from another track's engine state (no leaked time)", () => {
    const audio = createAudio();
    audio.getCurrentTrackId.mockReturnValue("previous-video");
    audio.getCurrentTime.mockReturnValue(300);
    audio.getDuration.mockReturnValue(600);

    renderDisplay(audio, track({ restoreTime: 12, restoreDuration: 240 }));

    expect(clockText()).toBe("0:12 / 4:00");
  });
});

describe("VideoTimeDisplay live events", () => {
  it("advances the current time on timeupdate", () => {
    const audio = createAudio();
    audio.getCurrentTrackId.mockReturnValue("t1");
    audio.getCurrentTime.mockReturnValue(10);
    audio.getDuration.mockReturnValue(600);
    renderDisplay(audio, track());

    act(() => {
      audio.emit("timeupdate", { currentTime: 42, duration: 600 });
    });

    expect(clockText()).toBe("0:42 / 10:00");
  });

  it("updates the total on durationchange while paused (no timeupdate needed)", () => {
    const audio = createAudio();
    audio.getCurrentTrackId.mockReturnValue("t1");
    audio.getCurrentTime.mockReturnValue(75);
    audio.getDuration.mockReturnValue(750);
    renderDisplay(audio, track());

    act(() => {
      audio.emit("durationchange", { duration: 900 });
    });

    expect(clockText()).toBe("1:15 / 15:00");
  });

  it("formats durations over one hour", () => {
    const audio = createAudio();

    renderDisplay(audio, track({ restoreTime: 5025, restoreDuration: 9296 }));

    expect(clockText()).toBe("1:23:45 / 2:34:56");
  });
});

describe("VideoTimeDisplay guards", () => {
  it("renders --:-- for an unknown total and never emits NaN/Infinity", () => {
    const audio = createAudio();
    renderDisplay(audio, track());

    expect(clockText()).toBe("0:00 / --:--");

    act(() => {
      audio.emit("timeupdate", {
        currentTime: Number.NaN,
        duration: Number.POSITIVE_INFINITY,
      });
      audio.emit("durationchange", { duration: Number.NaN });
    });

    expect(clockText()).toBe("0:00 / --:--");
    expect(clockText()).not.toMatch(/NaN|Infinity/);
  });

  it("resets on a track change and ignores a late event tagged with the old track", () => {
    const audio = createAudio();
    audio.getCurrentTrackId.mockReturnValue("a");
    audio.getCurrentTime.mockReturnValue(50);
    audio.getDuration.mockReturnValue(100);

    const { rerender } = render(
      <VideoTimeDisplay
        currentTrack={track({ id: "a", restoreTime: 10, restoreDuration: 100 })}
        audio={audioOf(audio)}
      />,
    );
    expect(clockText()).toBe("0:50 / 1:40");

    rerender(
      <VideoTimeDisplay
        currentTrack={track({ id: "b", restoreTime: 3, restoreDuration: 200 })}
        audio={audioOf(audio)}
      />,
    );
    expect(clockText()).toBe("0:03 / 3:20");

    act(() => {
      audio.emit("timeupdate", {
        trackId: "a",
        currentTime: 500,
        duration: 600,
      });
    });

    expect(clockText()).toBe("0:03 / 3:20");
  });

  it("drops foreign track events but accepts untagged ones", () => {
    const audio = createAudio();
    renderDisplay(audio, track());

    act(() => {
      audio.emit("durationchange", { trackId: "other", duration: 111 });
      audio.emit("timeupdate", {
        trackId: "other",
        currentTime: 60,
        duration: 111,
      });
    });
    expect(clockText()).toBe("0:00 / --:--");

    act(() => {
      audio.emit("timeupdate", { currentTime: 30, duration: 120 });
    });
    expect(clockText()).toBe("0:30 / 2:00");
  });

  it("keeps the restoreDuration fallback when the engine reports duration 0", () => {
    const audio = createAudio();
    renderDisplay(audio, track({ restoreTime: 10, restoreDuration: 200 }));
    expect(clockText()).toBe("0:10 / 3:20");

    act(() => {
      audio.emit("durationchange", { duration: 0 });
      audio.emit("timeupdate", { currentTime: 15, duration: 0 });
    });

    expect(clockText()).toBe("0:15 / 3:20");
  });

  it("never renders non-finite or negative time values", () => {
    const audio = createAudio();
    renderDisplay(audio, track({ restoreTime: -5, restoreDuration: -1 }));

    expect(clockText()).toBe("0:00 / --:--");
    expect(clockText()).not.toMatch(/NaN|Infinity/);

    act(() => {
      audio.emit("timeupdate", { currentTime: -5, duration: 100 });
    });
    expect(clockText()).toBe("0:00 / 1:40");

    act(() => {
      audio.emit("timeupdate", { currentTime: 20, duration: Number.NaN });
      audio.emit("durationchange", { duration: -100 });
      audio.emit("timeupdate", {
        currentTime: Number.POSITIVE_INFINITY,
        duration: 100,
      });
    });
    expect(clockText()).toBe("0:20 / 1:40");
    expect(clockText()).not.toMatch(/NaN|Infinity|-\d/);
  });
});

describe("VideoTimeDisplay duration stabilization", () => {
  it("holds the restoreDuration anchor for a small engine delta", () => {
    const audio = createAudio();
    audio.getCurrentTrackId.mockReturnValue("t1");
    audio.getCurrentTime.mockReturnValue(10);
    audio.getDuration.mockReturnValue(178.5);

    renderDisplay(audio, track({ restoreDuration: 180 }));
    expect(clockText()).toBe("0:10 / 3:00");

    act(() => {
      audio.emit("durationchange", { trackId: "t1", duration: 180 });
    });
    expect(clockText()).toBe("0:10 / 3:00");
  });

  it("without an anchor: 180 -> 178.5 -> 180 inside the window does not flicker", () => {
    const audio = createAudio();
    audio.getCurrentTrackId.mockReturnValue("t1");
    renderDisplay(audio, track());

    act(() => {
      audio.emit("durationchange", { trackId: "t1", duration: 180 });
    });
    expect(clockText()).toBe("0:00 / 3:00");

    act(() => {
      audio.emit("durationchange", { trackId: "t1", duration: 178.5 });
    });
    expect(clockText()).toBe("0:00 / 3:00");

    act(() => {
      audio.emit("durationchange", { trackId: "t1", duration: 180 });
    });
    expect(clockText()).toBe("0:00 / 3:00");
  });

  it("accepts a genuine large correction immediately", () => {
    const audio = createAudio();
    audio.getCurrentTrackId.mockReturnValue("t1");
    renderDisplay(audio, track({ restoreDuration: 180 }));

    act(() => {
      audio.emit("durationchange", { trackId: "t1", duration: 200 });
    });
    expect(clockText()).toBe("0:00 / 3:20");
  });

  it("accepts a small correction after the stability window", () => {
    vi.useFakeTimers();
    try {
      const audio = createAudio();
      audio.getCurrentTrackId.mockReturnValue("t1");
      renderDisplay(audio, track({ restoreDuration: 180 }));

      act(() => {
        audio.emit("durationchange", { trackId: "t1", duration: 178.5 });
      });
      expect(clockText()).toBe("0:00 / 3:00");

      vi.advanceTimersByTime(1000);
      act(() => {
        audio.emit("durationchange", { trackId: "t1", duration: 178.5 });
      });
      expect(clockText()).toBe("0:00 / 2:58");
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("VideoTimeDisplay subscription lifecycle", () => {
  it("unsubscribes every handler it registered on unmount", () => {
    const audio = createAudio();
    const { unmount } = renderDisplay(audio, track());

    expect(audio.live("durationchange")).toBe(1);
    expect(audio.live("timeupdate")).toBe(1);

    unmount();

    expect(audio.live("durationchange")).toBe(0);
    expect(audio.live("timeupdate")).toBe(0);
  });

  it("when inactive: no timeupdate, durationchange stays live, seeded value visible", () => {
    const audio = createAudio();
    audio.getCurrentTrackId.mockReturnValue("t1");
    audio.getCurrentTime.mockReturnValue(75);
    audio.getDuration.mockReturnValue(750);

    renderDisplay(audio, track(), false);

    expect(clockText()).toBe("1:15 / 12:30");
    expect(audio.live("timeupdate")).toBe(0);
    expect(audio.live("durationchange")).toBe(1);

    act(() => {
      audio.emit("timeupdate", { currentTime: 99, duration: 750 });
    });
    expect(clockText()).toBe("1:15 / 12:30");

    act(() => {
      audio.emit("durationchange", { duration: 900 });
    });
    expect(clockText()).toBe("1:15 / 15:00");
  });
});

describe("VideoTimeDisplay stableSlots (PlayerBar audio read-out)", () => {
  function renderStable(
    audio: FakeAudio,
    currentTrack: Track,
  ): ReturnType<typeof render> {
    return render(
      <VideoTimeDisplay
        currentTrack={currentTrack}
        audio={audioOf(audio)}
        stableSlots
        className="dark:text-gray-400"
      />,
    );
  }

  it("keeps the default single-text layout and muted look when stableSlots/tone are omitted", () => {
    const audio = createAudio();
    renderDisplay(audio, track({ restoreDuration: 600 }));

    const root = screen.getByTestId("video-time-display");
    expect(root.textContent).toBe("0:00 / 10:00");
    expect(root.children).toHaveLength(0);
    expect(screen.queryByTestId("video-time-current")).toBeNull();
    expect(screen.queryByTestId("video-time-total")).toBeNull();
    expect(root.style.minWidth).toBe("");
    const classes = root.className.split(" ");
    expect(classes).toContain("text-gray-500");
    expect(classes).not.toContain("text-gray-900");
    expect(classes).not.toContain("dark:text-white");
  });

  it("switches to the primary text colour only when tone='primary' (PlayerBar audio)", () => {
    const audio = createAudio();
    render(
      <VideoTimeDisplay
        currentTrack={track({ restoreDuration: 600 })}
        audio={audioOf(audio)}
        tone="primary"
      />,
    );
    const classes = screen
      .getByTestId("video-time-display")
      .className.split(" ");
    expect(classes).toContain("text-gray-900");
    expect(classes).toContain("dark:text-white");
    expect(classes).not.toContain("text-gray-500");
  });

  it("renders fixed right/left slots with an exact ' / ' separator and appends the caller class", () => {
    const audio = createAudio();
    renderStable(audio, track({ restoreTime: 75, restoreDuration: 750 }));

    const root = screen.getByTestId("video-time-display");
    const current = screen.getByTestId("video-time-current");
    const total = screen.getByTestId("video-time-total");
    const separator = screen.getByTestId("video-time-separator");

    expect(root.textContent).toBe("1:15 / 12:30");
    expect(current.textContent).toBe("1:15");
    expect(total.textContent).toBe("12:30");
    expect(separator.textContent).toBe(" / ");
    expect(separator.className).toContain("whitespace-pre");
    expect(current.className).toContain("inline-block");
    expect(current.className).toContain("text-right");
    expect(total.className).toContain("inline-block");
    expect(total.className).toContain("text-left");
    expect(separator.previousElementSibling).toBe(current);
    expect(separator.nextElementSibling).toBe(total);

    const rootClasses = root.className.split(" ");
    expect(rootClasses).toContain("tabular-nums");
    expect(rootClasses).toContain("whitespace-nowrap");
    expect(rootClasses).toContain("shrink-0");
    expect(rootClasses).toContain("text-gray-500");
    expect(rootClasses).toContain("dark:text-gray-400");
  });

  it.each([
    ["under 10 minutes", 240, "4:00", "max(52px, 5ch)"],
    ["9:59 total", 599, "9:59", "max(52px, 5ch)"],
    ["10:00 total", 600, "10:00", "max(52px, 5ch)"],
    ["over 10 minutes", 754, "12:34", "max(52px, 5ch)"],
    ["over 1 hour", 3723, "1:02:03", "max(52px, 7ch)"],
    ["9:59:59 total", 35999, "9:59:59", "max(52px, 7ch)"],
    ["10:00:00 total", 36000, "10:00:00", "max(52px, 8ch)"],
    ["over 10 hours", 36001, "10:00:01", "max(52px, 8ch)"],
  ])(
    "reserves both slots from the track duration — %s (%s)",
    (_label, duration, totalText, expectedWidth) => {
      const audio = createAudio();
      renderStable(audio, track({ restoreDuration: duration }));

      expect(screen.getByTestId("video-time-total").textContent).toBe(
        totalText,
      );
      expect(screen.getByTestId("video-time-current").style.minWidth).toBe(
        expectedWidth,
      );
      expect(screen.getByTestId("video-time-total").style.minWidth).toBe(
        expectedWidth,
      );
    },
  );

  it.each([
    {
      label: "9:59 → 10:00",
      duration: 600,
      from: 599,
      to: 600,
      before: "9:59",
      after: "10:00",
      total: "10:00",
      width: "max(52px, 5ch)",
    },
    {
      label: "59:59 → 1:00:00",
      duration: 3600,
      from: 3599,
      to: 3600,
      before: "59:59",
      after: "1:00:00",
      total: "1:00:00",
      width: "max(52px, 7ch)",
    },
    {
      label: "9:59:59 → 10:00:00",
      duration: 36000,
      from: 35999,
      to: 36000,
      before: "9:59:59",
      after: "10:00:00",
      total: "10:00:00",
      width: "max(52px, 8ch)",
    },
  ])(
    "does not resize the slots or move the slash across $label",
    ({ duration, from, to, before, after, total, width }) => {
      const audio = createAudio();
      renderStable(
        audio,
        track({ restoreTime: from, restoreDuration: duration }),
      );

      const currentBefore = screen.getByTestId("video-time-current");
      const totalBefore = screen.getByTestId("video-time-total");
      const separator = screen.getByTestId("video-time-separator");
      expect(currentBefore.textContent).toBe(before);
      expect(totalBefore.textContent).toBe(total);
      expect(currentBefore.style.minWidth).toBe(width);
      expect(totalBefore.style.minWidth).toBe(width);

      act(() => {
        audio.emit("timeupdate", { currentTime: to, duration });
      });

      expect(screen.getByTestId("video-time-current").textContent).toBe(after);
      expect(screen.getByTestId("video-time-total").textContent).toBe(total);
      expect(screen.getByTestId("video-time-current").style.minWidth).toBe(
        width,
      );
      expect(screen.getByTestId("video-time-total").style.minWidth).toBe(width);
      expect(screen.getByTestId("video-time-separator")).toBe(separator);
      expect(separator.previousElementSibling).toBe(currentBefore);
      expect(separator.nextElementSibling).toBe(totalBefore);
      expect(separator.textContent).toBe(" / ");
    },
  );
});
