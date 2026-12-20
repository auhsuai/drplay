// @vitest-environment jsdom
import { audioMock, toastMock, mockedResolve, TRACK_ID, PARENT_ID, SEGMENTS_CHANGED, makeTrack, segment, resolution, store, setEveryCategory, resolveWith, deferred, mountAndLoad, emitFirstAudio, tick } from "./usePlayerSkipSegmentsTestUtils";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TrackSkipResolution } from "../../../utils/skipSegments/repository";
import { usePlayerStore } from "../../../store/playerStore";
import { __resetSkipSegmentsStoreForTest } from "../../../store/skipSegmentsStore";
import { usePlayerSkipSegments } from "./index";

beforeEach(() => {
  audioMock.on.mockReset();
  audioMock.seek.mockReset();
  audioMock.getDuration.mockReset();
  audioMock.getDuration.mockReturnValue(300);
  audioMock.handlers.clear();
  audioMock.on.mockImplementation(
    (event: string, handler: (payload: unknown) => void) => {
      const forEvent = audioMock.handlers.get(event) ?? new Set();
      forEvent.add(handler);
      audioMock.handlers.set(event, forEvent);
      return () => {
        forEvent.delete(handler);
      };
    },
  );

  mockedResolve.mockReset();
  resolveWith([]);
  toastMock.mockReset();
  localStorage.clear();
  __resetSkipSegmentsStoreForTest();
  usePlayerStore.setState({ currentTrack: null, isPlaying: false });
});

afterEach(() => {
  // No vitest globals here, so RTL auto-cleanup is not registered: a mounted
  // hook would keep its timeupdate subscription across tests.
  cleanup();
  usePlayerStore.setState({ currentTrack: null, isPlaying: false });
});

describe("usePlayerSkipSegments - loading", () => {
  it("resolves the segments of the new track with its parent folder", async () => {
    await mountAndLoad([segment()]);

    expect(mockedResolve).toHaveBeenCalledWith({
      trackId: TRACK_ID,
      parentId: PARENT_ID,
      // Chapters are read AFTER `first-audio`, so the first resolution runs with
      // none: the user's own segments must work from the first byte.
      chapters: [],
    });
    expect(store().segments.map((item) => item.id)).toEqual(["seg-1"]);
  });

  it("drops a resolution that arrives after the track already changed", async () => {
    // The first read hangs until this test settles it by hand.
    const first = deferred<TrackSkipResolution>();
    mockedResolve.mockImplementationOnce(() => first.promise);
    resolveWith([segment({ id: "seg-b" })]);

    renderHook(() => {
      usePlayerSkipSegments();
    });
    act(() => {
      usePlayerStore.setState({ currentTrack: makeTrack() });
    });
    await waitFor(() => {
      expect(mockedResolve).toHaveBeenCalledTimes(1);
    });

    // Track changes while the FIRST read is still in flight.
    act(() => {
      usePlayerStore.setState({ currentTrack: makeTrack({ id: "track-2" }) });
    });
    await waitFor(() => {
      expect(store().loadedTrackId).toBe("track-2");
    });

    // The stale answer lands now: it belongs to track-1 and must be discarded
    // instead of overwriting track-2's segments.
    await act(async () => {
      first.settle(resolution([segment({ id: "seg-stale" })]));
      await first.promise;
    });

    expect(store().segments.map((item) => item.id)).toEqual(["seg-b"]);
  });

  it("clamps a segment to the known duration and drops an emptied range", async () => {
    audioMock.getDuration.mockReturnValue(100);
    await mountAndLoad([
      segment({ id: "seg-long", start: 90, end: 140 }),
      segment({ id: "seg-past", start: 120, end: 160, category: "outro" }),
    ]);

    const byId = new Map(store().segments.map((item) => [item.id, item]));
    expect(byId.get("seg-long")?.end).toBe(100);
    // Fully past the end: clamping would give end <= start, so it is dropped
    // instead of becoming a zero-length (or inverted) range.
    expect(byId.has("seg-past")).toBe(false);
  });

  it("re-resolves when stored segments change, keeping the skip history", async () => {
    await mountAndLoad([segment()]);
    store().markSkipped("seg-1");

    resolveWith([segment({ id: "seg-2", start: 40, end: 50 })]);
    act(() => {
      window.dispatchEvent(new CustomEvent(SEGMENTS_CHANGED));
    });
    await waitFor(() => {
      expect(store().segments.map((item) => item.id)).toEqual(["seg-2"]);
    });
    // An edit is not a track load: re-resolving must not re-arm A2.
    expect(store().skippedIds).toEqual(["seg-1"]);
  });

  it("clears the per-track state when playback loses its track", async () => {
    await mountAndLoad([segment()]);

    act(() => {
      usePlayerStore.setState({ currentTrack: null });
    });

    expect(store().loadedTrackId).toBeNull();
    expect(store().segments).toEqual([]);
  });

  it("loads local segments for a Telegram track keyed by its raw peer:message id", async () => {
    resolveWith([
      segment({
        id: "seg-tg",
        scope: { kind: "file", trackId: "-1001:7" },
      }),
    ]);
    renderHook(() => {
      usePlayerSkipSegments();
    });
    act(() => {
      usePlayerStore.setState({
        currentTrack: makeTrack({
          id: "-1001:7",
          source: "telegram",
          parentId: "telegram--1001",
          streamUrl: "",
        }),
        isPlaying: true,
      });
    });
    await waitFor(() => {
      expect(store().loadedTrackId).toBe("-1001:7");
    });

    expect(mockedResolve).toHaveBeenCalledWith({
      trackId: "-1001:7",
      parentId: "telegram--1001",
      chapters: [],
    });
    expect(store().segments.map((item) => item.id)).toContain("seg-tg");
  });
});

describe("usePlayerSkipSegments - AUTO mode", () => {
  it("skips to the segment end on the tick that enters it, exactly once", async () => {
    await mountAndLoad([segment()]);

    tick(10.2);
    expect(audioMock.seek).toHaveBeenCalledWith(20);
    expect(store().skippedIds).toEqual(["seg-1"]);
    // ONE toast for the skip: a toast per tick would be a burst.
    expect(toastMock).toHaveBeenCalledTimes(1);

    // A2: still inside the same segment, no second jump.
    tick(10.6);
    expect(audioMock.seek).toHaveBeenCalledTimes(1);
    expect(toastMock).toHaveBeenCalledTimes(1);
  });

  it("does not skip while paused (A1)", async () => {
    await mountAndLoad([segment()]);
    usePlayerStore.setState({ isPlaying: false });

    tick(10.2);

    expect(audioMock.seek).not.toHaveBeenCalled();
  });

  it("does not skip a segment the user dismissed (C1)", async () => {
    await mountAndLoad([segment()]);
    store().suppress("seg-1");

    tick(10.2);

    expect(audioMock.seek).not.toHaveBeenCalled();
  });

  it("does not auto-skip a category that is not on auto (A6)", async () => {
    await mountAndLoad([segment()]);
    // `ask` means "offer it", which is the prompt path; `off` never acts.
    store().setCategoryAction("intro", "ask");

    tick(10.2);

    expect(audioMock.seek).not.toHaveBeenCalled();
  });

  it("does not skip after a deliberate seek into a segment (A4)", async () => {
    await mountAndLoad([segment()]);

    tick(5);
    tick(45);
    tick(15);

    expect(audioMock.seek).not.toHaveBeenCalled();
  });

  it("drops a prompt left open when the user switches the category ask -> auto", async () => {
    // The `ask` setting writes the prompt; `auto` never does, so the tick is the
    // only place that can notice the leftover and clear it.
    store().setCategoryAction("intro", "ask");
    await mountAndLoad([segment()]);
    tick(10.2);
    expect(store().activePrompt?.id).toBe("seg-1");

    store().setCategoryAction("intro", "auto");
    tick(10.6);

    expect(store().activePrompt).toBeNull();
    expect(audioMock.seek).toHaveBeenCalledWith(20);
  });
});

describe("usePlayerSkipSegments - readiness gate", () => {
  beforeEach(() => {
    setEveryCategory("ask");
  });

  it("offers no prompt before the engine reports real audio", async () => {
    await mountAndLoad([segment()], { ready: false });

    tick(10.2);

    expect(store().hasRealPlayback).toBe(false);
    expect(store().activePrompt).toBeNull();
    expect(audioMock.seek).not.toHaveBeenCalled();
  });

  it("offers the prompt once the engine reports real audio", async () => {
    await mountAndLoad([segment()], { ready: false });
    tick(10.2);
    expect(store().activePrompt).toBeNull();

    emitFirstAudio();
    // The very next tick sees the flag; no second tick of latency.
    tick(10.4);

    expect(store().hasRealPlayback).toBe(true);
    expect(store().activePrompt?.id).toBe("seg-1");
  });

  it("ignores a first-audio tagged with ANOTHER track", async () => {
    await mountAndLoad([segment()], { ready: false });

    emitFirstAudio("other-track");
    tick(10.2);

    expect(store().hasRealPlayback).toBe(false);
    expect(store().activePrompt).toBeNull();
  });

  it("does not auto-skip before real audio, and does after", async () => {
    setEveryCategory("auto");
    await mountAndLoad([segment()], { ready: false });

    tick(10.2);
    expect(audioMock.seek).not.toHaveBeenCalled();
    expect(toastMock).not.toHaveBeenCalled();
    expect(store().skippedIds).toEqual([]);

    emitFirstAudio();
    tick(10.4);

    expect(audioMock.seek).toHaveBeenCalledWith(20);
    expect(toastMock).toHaveBeenCalledTimes(1);
  });

  it("treats the first tick after readiness as a load start (gated ticks do not count)", async () => {
    // The gated tick jumps far ahead. If it advanced `previousTimeRef`, the
    // first real tick would look like a deliberate backwards seek (A4) and the
    // skip would be suppressed. The gate leaves the tick state alone, so the
    // real tick still bypasses the natural-entry test as a first tick does.
    setEveryCategory("auto");
    await mountAndLoad([segment()], { ready: false });
    tick(45);

    emitFirstAudio();
    tick(15);

    expect(audioMock.seek).toHaveBeenCalledWith(20);
  });

  it("clears readiness on a track change", async () => {
    await mountAndLoad([segment()], { ready: false });
    emitFirstAudio();
    expect(store().hasRealPlayback).toBe(true);

    resolveWith([]);
    act(() => {
      usePlayerStore.setState({ currentTrack: makeTrack({ id: "track-2" }) });
    });
    await waitFor(() => {
      expect(store().loadedTrackId).toBe("track-2");
    });

    expect(store().hasRealPlayback).toBe(false);
  });

  it("removes the first-audio listener on unmount", async () => {
    const view = await mountAndLoad([segment()], { ready: false });
    expect(audioMock.listenerCount("first-audio")).toBe(1);

    view.unmount();

    expect(audioMock.listenerCount("first-audio")).toBe(0);
  });
});
