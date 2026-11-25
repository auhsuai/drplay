// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../types";
import type { ActiveSkipSegment } from "../../utils/skipSegments/types";
import type { TrackSkipResolution } from "../../utils/skipSegments/repository";
import { usePlayerStore } from "../../store/playerStore";
import {
  __resetSkipSegmentsStoreForTest,
  useSkipSegmentsStore,
} from "../../store/skipSegmentsStore";
import {
  dismissPrompt,
  skipPromptNow,
  usePlayerSkipSegments,
} from "./usePlayerSkipSegments";
import { resolveSegmentsForTrack } from "../../utils/skipSegments/repository";

// The engine is a facade singleton; the hook only uses `on`/`seek`/
// `getDuration`, so a recording fake is enough to observe every decision.
const { audioMock, toastMock } = vi.hoisted(() => {
  type Handler = (payload: unknown) => void;
  const audioMock = {
    on: vi.fn(),
    seek: vi.fn(),
    getDuration: vi.fn(() => 0),
    getCurrentTime: vi.fn(() => 0),
    handlers: new Map<string, Set<Handler>>(),
    emit(event: string, payload?: unknown) {
      for (const handler of [...(audioMock.handlers.get(event) ?? [])]) {
        handler(payload);
      }
    },
    listenerCount(event: string): number {
      return (audioMock.handlers.get(event) ?? new Set<Handler>()).size;
    },
  };
  const toastMock = vi.fn<(event: unknown) => void>();
  return { audioMock, toastMock };
});

vi.mock("../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

// The repository is the only async boundary here; its behaviour is covered by
// repository.test.ts, so this file observes ORDER and STALENESS instead.
vi.mock("../../utils/skipSegments/repository", () => ({
  SKIP_SEGMENTS_CHANGED_EVENT: "skip-segments-changed",
  resolveSegmentsForTrack: vi.fn(),
}));

vi.mock("i18next", () => ({
  default: { t: (key: string) => `t:${key}` },
}));

vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));

vi.mock("../../player/playerUiBus", () => ({
  emitPlayerUi: (kind: string, payload?: unknown) => {
    toastMock({ kind, payload });
  },
}));

const mockedResolve = vi.mocked(resolveSegmentsForTrack);

const TRACK_ID = "track-1";
const PARENT_ID = "folder-1";
const SEGMENTS_CHANGED = "skip-segments-changed";

function makeTrack(overrides: Partial<Track> = {}): Track {
  return {
    id: TRACK_ID,
    title: "Episode",
    artist: "Network",
    streamUrl: "/drive-stream/track-1",
    parentId: PARENT_ID,
    ...overrides,
  };
}

function segment(
  overrides: Partial<ActiveSkipSegment> = {},
): ActiveSkipSegment {
  return {
    id: "seg-1",
    scope: { kind: "file", trackId: TRACK_ID },
    start: 10,
    end: 20,
    category: "intro",
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
    source: "file",
    ...overrides,
  };
}

function resolution(active: ActiveSkipSegment[]): TrackSkipResolution {
  return { active, fileSegmentCount: active.length, folderLevelCount: 0 };
}

function store() {
  return useSkipSegmentsStore.getState();
}

function resolveWith(active: ActiveSkipSegment[]) {
  mockedResolve.mockResolvedValue(resolution(active));
}

/** A promise the test settles by hand, so an await can be held open. */
function deferred<T>() {
  let settle: (value: T) => void = () => undefined;
  const promise = new Promise<T>((resolve) => {
    settle = resolve;
  });
  return { promise, settle };
}

/**
 * Mount the hook and load a track.
 *
 * `ready` defaults to true because most tests describe a track that HAS started
 * playing: without `first-audio` the hook is gated shut (that is the bug fix),
 * so a test that wants the gate open has to say the engine produced audio.
 */
async function mountAndLoad(
  active: ActiveSkipSegment[] = [],
  { ready = true }: { ready?: boolean } = {},
) {
  resolveWith(active);
  const view = renderHook(() => {
    usePlayerSkipSegments();
  });
  act(() => {
    usePlayerStore.setState({ currentTrack: makeTrack(), isPlaying: true });
  });
  await waitFor(() => {
    expect(store().loadedTrackId).toBe(TRACK_ID);
  });
  if (ready) emitFirstAudio();
  return view;
}

/** The engine's proof that real audio flowed for the current load. */
function emitFirstAudio(trackId = TRACK_ID) {
  act(() => {
    audioMock.emit("first-audio", { trackId });
  });
}

/** One `timeupdate` push, wrapped in act because it commits store state. */
function tick(currentTime: number, duration = 300, trackId = TRACK_ID) {
  act(() => {
    audioMock.emit("timeupdate", { currentTime, duration, trackId });
  });
}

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

  it("does not skip a disabled category (A6)", async () => {
    await mountAndLoad([segment()]);
    store().setCategoryEnabled("intro", false);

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

  it("drops a prompt left open when the user switches manual -> auto", async () => {
    // Manual mode writes the prompt; auto mode never does, so the tick is the
    // only place that can notice the leftover and clear it.
    store().setMode("manual");
    await mountAndLoad([segment()]);
    tick(10.2);
    expect(store().activePrompt?.id).toBe("seg-1");

    store().setMode("auto");
    tick(10.6);

    expect(store().activePrompt).toBeNull();
    expect(audioMock.seek).toHaveBeenCalledWith(20);
  });
});

describe("usePlayerSkipSegments - MANUAL mode", () => {
  beforeEach(() => {
    store().setMode("manual");
  });

  it("shows the prompt inside a segment and never seeks (M1/M3)", async () => {
    await mountAndLoad([segment()]);

    tick(10.2);
    expect(store().activePrompt?.id).toBe("seg-1");
    expect(audioMock.seek).not.toHaveBeenCalled();

    tick(20.5);
    expect(store().activePrompt).toBeNull();
  });

  it("skipPromptNow seeks to the prompt end and clears it (M2)", async () => {
    await mountAndLoad([segment()]);
    tick(10.2);

    act(() => {
      skipPromptNow();
    });

    expect(audioMock.seek).toHaveBeenCalledWith(20);
    expect(store().activePrompt).toBeNull();
    expect(store().skippedIds).toEqual(["seg-1"]);
    // The user ASKED for this skip, so it must not be suppressed.
    expect(store().suppressedIds).toEqual([]);
  });

  it("skipPromptNow is a no-op without a prompt", async () => {
    await mountAndLoad([segment()]);

    act(() => {
      skipPromptNow();
    });

    expect(audioMock.seek).not.toHaveBeenCalled();
  });

  it("offers the prompt again every time the playhead re-enters a skipped range", async () => {
    await mountAndLoad([segment()]);
    tick(10.2);
    act(() => {
      skipPromptNow();
    });
    expect(store().skippedIds).toEqual(["seg-1"]);
    expect(store().activePrompt).toBeNull();

    // Leaving the range and coming back must offer it again: "already skipped"
    // is NOT a reason to hide the affordance. Only an explicit dismissal
    // suppresses a segment for this load.
    tick(25);
    expect(store().activePrompt).toBeNull();
    tick(12);
    expect(store().activePrompt?.id).toBe("seg-1");

    // A second full cycle behaves the same - there is no one-shot rule.
    tick(25);
    tick(11);
    expect(store().activePrompt?.id).toBe("seg-1");
  });

  it("dismissPrompt hides the pill and suppresses the segment for this load", async () => {
    await mountAndLoad([segment()]);
    tick(10.2);
    expect(store().activePrompt?.id).toBe("seg-1");

    act(() => {
      dismissPrompt();
    });

    // No seek: dismissing is not skipping.
    expect(audioMock.seek).not.toHaveBeenCalled();
    expect(store().activePrompt).toBeNull();
    expect(store().suppressedIds).toEqual(["seg-1"]);
    expect(store().skippedIds).toEqual([]);

    // Suppressed means suppressed: leaving and re-entering stays quiet.
    tick(25);
    tick(12);
    expect(store().activePrompt).toBeNull();
  });

  it("dismissPrompt is a no-op without a prompt", async () => {
    await mountAndLoad([segment()]);

    act(() => {
      dismissPrompt();
    });

    expect(store().suppressedIds).toEqual([]);
  });

  it("skipPromptNow still works while paused (M4)", async () => {
    await mountAndLoad([segment()]);
    tick(10.2);
    usePlayerStore.setState({ isPlaying: false });

    act(() => {
      skipPromptNow();
    });

    expect(audioMock.seek).toHaveBeenCalledWith(20);
  });
});

describe("usePlayerSkipSegments - readiness gate", () => {
  beforeEach(() => {
    store().setMode("manual");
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
    store().setMode("auto");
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
    store().setMode("auto");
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

describe("usePlayerSkipSegments - lifecycle", () => {
  it("ignores a timeupdate tagged with another track", async () => {
    await mountAndLoad([segment()]);

    tick(10.2, 300, "other-track");

    expect(audioMock.seek).not.toHaveBeenCalled();
    expect(store().skippedIds).toEqual([]);
  });

  it("removes the engine listener on unmount", async () => {
    const view = await mountAndLoad([segment()]);
    expect(audioMock.listenerCount("timeupdate")).toBe(1);

    view.unmount();

    expect(audioMock.listenerCount("timeupdate")).toBe(0);
  });

  it("stops listening for segment edits on unmount", async () => {
    const view = await mountAndLoad([segment()]);
    view.unmount();

    const callsAfterUnmount = mockedResolve.mock.calls.length;
    window.dispatchEvent(new CustomEvent(SEGMENTS_CHANGED));

    expect(mockedResolve.mock.calls.length).toBe(callsAfterUnmount);
  });
});
