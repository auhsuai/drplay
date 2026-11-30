// @vitest-environment jsdom
/**
 * Contract of the playback timing bridge:
 * - every stage mark is recorded once, in arrival order, first write wins;
 * - the snapshot exposes deltas measured between consecutive stages;
 * - exactly ONE log entry is emitted per play attempt (errorLog caps at 100
 *   entries globally, so a chatty timeline would push real errors out);
 * - a new track resets the timeline and reports the previous attempt as
 *   superseded;
 * - a logging failure can never break playback.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const captureMock = vi.hoisted(() => ({ captureError: vi.fn() }));

vi.mock("../utils/errorLog", () => ({
  captureError: captureMock.captureError,
}));

import {
  __resetPlaybackTimingForTests,
  finishPlaybackTimeline,
  isTimelineFinishedFor,
  markPlayback,
  snapshotPlaybackTimeline,
  startPlaybackTimeline,
  type PlaybackStage,
  type PlaybackTimelineSnapshot,
} from "./playbackTiming";

function perf(snap: PlaybackTimelineSnapshot, stage: PlaybackStage): number {
  const mark = snap.marks[stage];
  if (mark === undefined) {
    throw new Error(`expected the ${stage} mark to be recorded`);
  }
  return mark.perf;
}

function messages(): string[] {
  return captureMock.captureError.mock.calls.map(
    (call) => (call[0] as { message: string }).message,
  );
}

beforeEach(() => {
  captureMock.captureError.mockReset();
  __resetPlaybackTimingForTests();
});

afterEach(() => {
  __resetPlaybackTimingForTests();
});

describe("playbackTiming marks", () => {
  it("records every stage in arrival order and no stage twice", () => {
    startPlaybackTimeline("track-a");
    const stages: PlaybackStage[] = [
      "token",
      "commit",
      "loadfile",
      "fileLoaded",
      "vo",
      "firstFrame",
    ];
    for (const stage of stages) markPlayback(stage);
    // A late duplicate of an already-recorded stage must not move it.
    const before = perf(snapshotPlaybackTimeline(), "commit");
    markPlayback("commit");

    const snap = snapshotPlaybackTimeline();
    expect(snap.trackId).toBe("track-a");
    expect(snap.active).toBe(true);
    expect(snap.finished).toBe(true);
    expect(Object.keys(snap.marks)).toEqual([
      "intent",
      "token",
      "commit",
      "loadfile",
      "fileLoaded",
      "vo",
      "firstFrame",
    ]);
    expect(perf(snap, "commit")).toBe(before);
    // Monotonic: performance.now() never runs backwards within a timeline.
    let previous = perf(snap, "intent");
    for (const stage of stages) {
      const current = perf(snap, stage);
      expect(current).toBeGreaterThanOrEqual(previous);
      previous = current;
    }
  });

  it("reports deltas between consecutive stages plus the total", () => {
    startPlaybackTimeline("track-b");
    markPlayback("token");
    markPlayback("commit");
    markPlayback("loadfile");
    markPlayback("fileLoaded");
    markPlayback("firstFrame");

    const snap = snapshotPlaybackTimeline();
    // Deltas are whole milliseconds (the log prints `${n}ms`), so compare
    // against the rounded difference of the raw marks.
    expect(snap.deltas.intentToToken).toBe(
      Math.round(perf(snap, "token") - perf(snap, "intent")),
    );
    expect(snap.deltas.tokenToCommit).toBe(
      Math.round(perf(snap, "commit") - perf(snap, "token")),
    );
    expect(snap.deltas.commitToLoadfile).toBe(
      Math.round(perf(snap, "loadfile") - perf(snap, "commit")),
    );
    expect(snap.deltas.loadfileToFileLoaded).toBe(
      Math.round(perf(snap, "fileLoaded") - perf(snap, "loadfile")),
    );
    expect(snap.deltas.fileLoadedToVo).toBeUndefined();
    expect(snap.deltas.voToFirstFrame).toBeUndefined();
    expect(snap.totalMs).toBe(
      Math.round(perf(snap, "firstFrame") - perf(snap, "intent")),
    );
  });

  it("ignores a mark that belongs to a different track", () => {
    startPlaybackTimeline("track-c");
    markPlayback("loadfile", { trackId: "track-other" });
    expect(snapshotPlaybackTimeline().marks.loadfile).toBeUndefined();
    markPlayback("loadfile", { trackId: "track-c" });
    expect(snapshotPlaybackTimeline().marks.loadfile).toBeDefined();
  });

  it("drops marks when no timeline is active", () => {
    markPlayback("loadfile");
    const snap = snapshotPlaybackTimeline();
    expect(snap.trackId).toBeNull();
    expect(snap.marks.loadfile).toBeUndefined();
    expect(messages()).toEqual([]);
  });
});

describe("playbackTiming single log entry", () => {
  it("emits exactly one entry for the whole attempt, even with many marks", () => {
    startPlaybackTimeline("track-d");
    markPlayback("token");
    markPlayback("commit");
    markPlayback("loadfile");
    markPlayback("fileLoaded");
    markPlayback("vo");
    markPlayback("firstFrame");
    // Extra marks and a second finish must stay silent.
    markPlayback("vo");
    finishPlaybackTimeline("late");

    expect(captureMock.captureError).toHaveBeenCalledTimes(1);
    const entry = captureMock.captureError.mock.calls[0]?.[0] as {
      level: string;
      source: string;
      message: string;
    };
    expect(entry.level).toBe("info");
    expect(entry.source).toBe("playbackTiming");
    expect(entry.message).toContain("playback-timing track=track-d");
    expect(entry.message).toMatch(/click→token=\d+ms/);
    expect(entry.message).toMatch(/token→commit=\d+ms/);
    expect(entry.message).toMatch(/commit→loadfile=\d+ms/);
    expect(entry.message).toMatch(/loadfile→file-loaded=\d+ms/);
    expect(entry.message).toMatch(/total=\d+ms/);
    expect(entry.message).toContain("reason=first-frame");
  });

  it("marks a missing stage as n/a instead of inventing a delta", () => {
    startPlaybackTimeline("track-e");
    markPlayback("token");
    markPlayback("firstFrame");

    const message = messages()[0] ?? "";
    expect(message).toContain("file-loaded→vo=n/a");
    expect(message).toContain("vo→first-frame=n/a");
    expect(message).toMatch(/total=\d+ms/);
  });

  it("emits on a watchdog finish when no first frame ever lands", () => {
    startPlaybackTimeline("track-f");
    markPlayback("token");
    markPlayback("commit");
    markPlayback("loadfile");
    finishPlaybackTimeline("load-deadline");

    expect(captureMock.captureError).toHaveBeenCalledTimes(1);
    expect(messages()[0]).toContain("reason=load-deadline");
  });

  it("emits once and resets cleanly when a new track supersedes the attempt", () => {
    startPlaybackTimeline("track-g");
    markPlayback("token");
    markPlayback("loadfile");

    const second = startPlaybackTimeline("track-h");

    expect(captureMock.captureError).toHaveBeenCalledTimes(1);
    expect(messages()[0]).toContain("playback-timing track=track-g");
    expect(messages()[0]).toContain("reason=supersede");

    const snap = snapshotPlaybackTimeline();
    expect(snap.trackId).toBe("track-h");
    expect(snap.attempt).toBe(second);
    expect(snap.active).toBe(true);
    expect(snap.finished).toBe(false);
    // No mark of the previous track may leak into the new attempt.
    expect(snap.marks.loadfile).toBeUndefined();
    expect(snap.marks.intent).toBeDefined();
  });

  it("does not emit for an attempt that never recorded a stage beyond intent", () => {
    // A guarded click (unplayable stream / superseded before the token)
    // must not spend an error-log slot.
    startPlaybackTimeline("track-i");
    finishPlaybackTimeline("blocked");
    const snap = snapshotPlaybackTimeline();
    expect(snap.finished).toBe(false);
    expect(messages()).toEqual([]);
  });

  it("does not open a second entry when the same track reloads after finishing", () => {
    // A recovery reload / deadline restart of the SAME track re-enters the
    // engine, which asks whether it may reopen the timeline. It must not: one
    // click owns one entry, or the 100-slot log is spent on playback noise.
    startPlaybackTimeline("track-reload");
    markPlayback("token");
    markPlayback("loadfile");
    markPlayback("firstFrame");
    expect(captureMock.captureError).toHaveBeenCalledTimes(1);

    expect(isTimelineFinishedFor("track-reload")).toBe(true);
    // The engine treats a finished timeline for the same track as "leave it".
    if (!isTimelineFinishedFor("track-reload"))
      startPlaybackTimeline("track-reload");
    markPlayback("loadfile");
    markPlayback("firstFrame");

    expect(captureMock.captureError).toHaveBeenCalledTimes(1);
  });

  it("reports a different track as not finished, so its own attempt still opens", () => {
    startPlaybackTimeline("track-old");
    markPlayback("token");
    markPlayback("firstFrame");
    expect(isTimelineFinishedFor("track-old")).toBe(true);
    expect(isTimelineFinishedFor("track-new")).toBe(false);
  });
});

describe("playbackTiming isolation", () => {
  it("never throws when the log sink throws", () => {
    captureMock.captureError.mockImplementation(() => {
      throw new Error("log sink down");
    });
    startPlaybackTimeline("track-j");
    expect(() => {
      markPlayback("token");
      markPlayback("firstFrame");
    }).not.toThrow();
    expect(snapshotPlaybackTimeline().finished).toBe(true);
  });

  it("exposes a read-only snapshot on window for devtools", () => {
    startPlaybackTimeline("track-k");
    markPlayback("token");
    const bridge = window.__drplayPlaybackTiming;
    expect(typeof bridge).toBe("function");
    const snap = bridge?.();
    expect(snap?.trackId).toBe("track-k");
    expect(snap?.marks.token).toBeDefined();
    // Reading the bridge must not consume or mutate the live timeline.
    expect(snapshotPlaybackTimeline().active).toBe(true);
  });
});
