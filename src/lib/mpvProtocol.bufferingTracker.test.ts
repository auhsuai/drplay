import { describe, expect, it, vi } from "vitest";
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));

import { BUFFERING_TIMEOUT_MS, SPINNER_DELAY_MS } from "./mpvProtocol";
import { BufferingTracker } from "./mpvPlaybackMachines";

describe("BufferingTracker settle rules (spinner contract guard)", () => {
  it("request(true) promotes at once — the load window has a spinner source", () => {
    vi.useFakeTimers();
    try {
      const emitted: boolean[] = [];
      const tracker = new BufferingTracker((b) => emitted.push(b));
      tracker.request(true); // playTrack path: immediate promote (S2)
      expect(emitted).toEqual([true]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("request() default keeps the 250ms display delay (seek anti-flash) and settles on two changed ticks", () => {
    vi.useFakeTimers();
    try {
      const emitted: boolean[] = [];
      const tracker = new BufferingTracker((b) => emitted.push(b));
      tracker.request(); // seek path
      vi.advanceTimersByTime(249);
      expect(emitted).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(emitted).toEqual([true]);

      tracker.onTimeTick(10);
      tracker.onTimeTick(10.5);
      expect(emitted).toEqual([true, false]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("BufferingTracker startup loader (chain-ready contract)", () => {
  it("a tick pair never settles the STARTUP loader — only a confirmed start does", () => {
    vi.useFakeTimers();
    try {
      const emitted: boolean[] = [];
      const tracker = new BufferingTracker((b) => emitted.push(b));
      tracker.request(true); // the load path
      expect(emitted).toEqual([true]);

      tracker.onTimeTick(1);
      tracker.onTimeTick(2); // changed pair — the seek rule, NOT the startup rule
      expect(emitted, "a time-pos pair dismissed the startup loader").toEqual([
        true,
      ]);
      expect(tracker.isShown()).toBe(true);

      tracker.onPlaybackStart(); // mpv's playback chain is up
      expect(emitted).toEqual([true, false]);
      expect(tracker.isShown()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the FIRST paused-for-cache=false dismisses nothing (it only says the property exists)", () => {
    vi.useFakeTimers();
    try {
      const emitted: boolean[] = [];
      const tracker = new BufferingTracker((b) => emitted.push(b));
      tracker.request(true);
      expect(emitted).toEqual([true]);

      tracker.reportMpvBuffering(false); // mpv pushes this right after a load
      expect(
        emitted,
        "the first paused-for-cache=false dismissed the startup loader",
      ).toEqual([true]);
      expect(tracker.isShown()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the 8s net never settles the STARTUP loader — a slow load keeps its spinner", () => {
    vi.useFakeTimers();
    try {
      const emitted: boolean[] = [];
      const tracker = new BufferingTracker((b) => emitted.push(b));
      tracker.request(true);

      vi.advanceTimersByTime(BUFFERING_TIMEOUT_MS * 3);
      expect(
        emitted,
        "the startup loader was lost to the seek safety net",
      ).toEqual([true]);
      expect(tracker.isShown()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a REAL cache stall that ends dismisses the startup loader", () => {
    vi.useFakeTimers();
    try {
      const emitted: boolean[] = [];
      const tracker = new BufferingTracker((b) => emitted.push(b));
      tracker.request(true);
      expect(emitted).toEqual([true]);

      tracker.reportMpvBuffering(true); // a genuine stall
      tracker.reportMpvBuffering(false); // mpv resumed
      expect(emitted).toEqual([true, false]);
      expect(tracker.isShown()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a stall in force HOLDS the loader: a confirmed start does not dismiss it", () => {
    vi.useFakeTimers();
    try {
      const emitted: boolean[] = [];
      const tracker = new BufferingTracker((b) => emitted.push(b));
      tracker.request(true);
      tracker.reportMpvBuffering(true); // mpv is still cache-paused

      tracker.onPlaybackStart();
      expect(
        emitted,
        "the confirmed start dismissed a loader that mpv still holds stalled",
      ).toEqual([true]);

      tracker.reportMpvBuffering(false); // the stall ends
      expect(emitted).toEqual([true, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("a seek after the startup loader owns the seek rules again (tick pair + 8s net)", () => {
    vi.useFakeTimers();
    try {
      const emitted: boolean[] = [];
      const tracker = new BufferingTracker((b) => emitted.push(b));
      tracker.request(true); // startup loader
      tracker.onPlaybackStart(); // confirmed start
      expect(emitted).toEqual([true, false]);

      tracker.request(); // a seek
      vi.advanceTimersByTime(SPINNER_DELAY_MS);
      expect(emitted).toEqual([true, false, true]);

      tracker.onTimeTick(5);
      tracker.onTimeTick(5.5);
      expect(emitted).toEqual([true, false, true, false]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("BufferingTracker stall rules (mpv paused-for-cache spin-hold)", () => {
  it("a changed tick pair never settles while mpv reports paused-for-cache=true; report(false) is the settle signal", () => {
    vi.useFakeTimers();
    try {
      const emitted: boolean[] = [];
      const tracker = new BufferingTracker((b) => emitted.push(b));
      tracker.request(); // a seek session (the tick-pair rule applies)
      vi.advanceTimersByTime(SPINNER_DELAY_MS);
      expect(emitted).toEqual([true]);

      tracker.reportMpvBuffering(true);
      tracker.onTimeTick(1);
      tracker.onTimeTick(2); // changed within 1s — the seek rule would settle here
      expect(emitted, "tick pair settled during a real stall").toEqual([true]);
      expect(tracker.isShown()).toBe(true);

      tracker.reportMpvBuffering(false); // mpv: stall over
      expect(emitted).toEqual([true, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the safety net re-arms while paused-for-cache=true instead of settling a shown spinner", () => {
    vi.useFakeTimers();
    try {
      const emitted: boolean[] = [];
      const tracker = new BufferingTracker((b) => emitted.push(b));
      tracker.request();
      vi.advanceTimersByTime(SPINNER_DELAY_MS);
      tracker.reportMpvBuffering(true);

      vi.advanceTimersByTime(BUFFERING_TIMEOUT_MS);
      expect(emitted, "safety net settled during the stall").toEqual([true]);
      vi.advanceTimersByTime(BUFFERING_TIMEOUT_MS); // re-armed net fires too
      expect(emitted).toEqual([true]);
      expect(tracker.isShown()).toBe(true);

      tracker.reportMpvBuffering(false);
      expect(emitted).toEqual([true, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("the safety net still settles a shown spinner when mpv is NOT buffering (no regression)", () => {
    vi.useFakeTimers();
    try {
      const emitted: boolean[] = [];
      const tracker = new BufferingTracker((b) => emitted.push(b));
      tracker.request();
      vi.advanceTimersByTime(SPINNER_DELAY_MS);
      expect(emitted).toEqual([true]);

      vi.advanceTimersByTime(BUFFERING_TIMEOUT_MS);
      expect(emitted).toEqual([true, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("report(false) re-opens tick-settle for the next request", () => {
    vi.useFakeTimers();
    try {
      const emitted: boolean[] = [];
      const tracker = new BufferingTracker((b) => emitted.push(b));
      tracker.request();
      vi.advanceTimersByTime(SPINNER_DELAY_MS);
      tracker.reportMpvBuffering(true);
      tracker.onTimeTick(1);
      tracker.onTimeTick(2); // blocked
      tracker.reportMpvBuffering(false); // shown -> settle
      expect(emitted).toEqual([true, false]);

      tracker.request();
      vi.advanceTimersByTime(SPINNER_DELAY_MS);
      tracker.onTimeTick(3);
      tracker.onTimeTick(3.5);
      expect(emitted).toEqual([true, false, true, false]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("cancel() drops the stall flag: a dead mpv report never blocks the next engine's ticks", () => {
    vi.useFakeTimers();
    try {
      const emitted: boolean[] = [];
      const tracker = new BufferingTracker((b) => emitted.push(b));
      tracker.request();
      vi.advanceTimersByTime(SPINNER_DELAY_MS);
      tracker.reportMpvBuffering(true);

      tracker.cancel(); // release path: silent
      vi.advanceTimersByTime(BUFFERING_TIMEOUT_MS + 1);
      expect(emitted).toEqual([true]);
      expect(tracker.isShown()).toBe(false);

      tracker.request();
      vi.advanceTimersByTime(SPINNER_DELAY_MS);
      tracker.onTimeTick(1);
      tracker.onTimeTick(2);
      expect(emitted).toEqual([true, true, false]);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe("BufferingTracker resetForTrack (track switch, silent session reset)", () => {
  it("clears pending/shown timers without emitting anything", () => {
    vi.useFakeTimers();
    try {
      const emitted: boolean[] = [];
      const tracker = new BufferingTracker((b) => emitted.push(b));

      tracker.request(); // pending: the 250ms anti-flash promote is armed
      tracker.resetForTrack();
      vi.advanceTimersByTime(SPINNER_DELAY_MS + 1);
      expect(emitted, "a pending promote fired after the reset").toEqual([]);
      expect(tracker.isShown()).toBe(false);

      tracker.request(true); // shown: track A's stall spinner
      tracker.reportMpvBuffering(true); // v4 flag + open-ended deadline re-arm
      tracker.resetForTrack();

      vi.advanceTimersByTime(BUFFERING_TIMEOUT_MS * 3);
      expect(emitted, "reset emitted a settle/transition").toEqual([true]);
      expect(tracker.isShown()).toBe(false); // no re-armed deadline survived
    } finally {
      vi.useRealTimers();
    }
  });

  it("drops the sticky paused-for-cache flag: the next track settles on its own ticks", () => {
    vi.useFakeTimers();
    try {
      const emitted: boolean[] = [];
      const tracker = new BufferingTracker((b) => emitted.push(b));
      tracker.request();
      vi.advanceTimersByTime(SPINNER_DELAY_MS);
      tracker.reportMpvBuffering(true); // track A stalled: flag now sticky

      tracker.resetForTrack(); // switch to B (beginTrack order: reset, then request)
      tracker.request(); // B's seek session
      vi.advanceTimersByTime(SPINNER_DELAY_MS);
      tracker.onTimeTick(1);
      tracker.onTimeTick(2); // B's own CHANGED tick pair
      expect(emitted).toEqual([true, true, false]); // settles — flag is gone
      expect(tracker.isShown()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });
});
