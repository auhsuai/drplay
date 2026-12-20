// @vitest-environment jsdom
import { audioMock, toastMock, mockedResolve, TRACK_ID, PARENT_ID, makeTrack, segment, store, setEveryCategory, resolveWith, mountAndLoad, emitFirstAudio, tick, chapterResolutionFor } from "./usePlayerSkipSegmentsTestUtils";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TrackSkipResolution } from "../../../utils/skipSegments/repository";
import { usePlayerStore } from "../../../store/playerStore";
import { __resetSkipSegmentsStoreForTest } from "../../../store/skipSegmentsStore";
import { usePlayerSkipSegments } from "./index";
import { loadChaptersForTrack } from "../../../utils/chapters/reader";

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

describe("usePlayerSkipSegments - the prompt gate is NOT the chapter gate", () => {
  beforeEach(() => {
    setEveryCategory("ask");
    audioMock.getDuration.mockReturnValue(1418.048);
  });

  /**
   * The guard that must survive any future "the chapters are already loaded, so
   * why wait?" optimisation.
   *
   * Chapters arriving early is a PAINT improvement. Opening the prompt early
   * would be a behaviour change: a track that has decoded no audio has an
   * unverified playhead, and offering a skip on it can seek a file that is still
   * buffering. So this test loads a full chapter list BEFORE `first-audio`, then
   * ticks inside the intro, and demands silence.
   */
  const INTRO_CHAPTER = {
    title: "Intro",
    start: 0,
    end: 26.151,
    duration: 1418.048,
    kind: "intro" as const,
    score: 10,
    reason: "exact:en:intro",
  };

  it("offers NO skip before first-audio even though the chapters are loaded", async () => {
    const module = await import("../../../utils/chapters/reader");
    const read = vi.mocked(module.loadChaptersForTrack);
    read.mockClear();
    read.mockResolvedValue({ status: "chapters", chapters: [INTRO_CHAPTER] });
    resolveWith([]);

    await mountAndLoad([], {
      ready: false,
      resolution: chapterResolutionFor([INTRO_CHAPTER]),
    });

    // The bands really are loaded — this is the whole point of the test.
    await waitFor(() => {
      expect(store().chapters.map((item) => item.title)).toEqual(["Intro"]);
    });
    expect(store().hasRealPlayback).toBe(false);

    // A tick deep inside the intro, from the engine's synthetic interpolator.
    tick(5, 1418.048);

    // No prompt, no seek: `first-audio` is what proves the stream is real.
    expect(store().activePrompt).toBeNull();
    expect(audioMock.seek).not.toHaveBeenCalled();

    // ...and the very next tick AFTER the engine confirms audio does offer it,
    // so this test cannot pass by the feature simply being broken.
    emitFirstAudio();
    tick(5.4, 1418.048);

    expect(store().activePrompt?.source).toBe("chapter");
    expect(store().activePrompt?.start).toBe(0);
  });

  it("does not AUTO-skip before first-audio even though the chapters are loaded", async () => {
    setEveryCategory("auto");
    const module = await import("../../../utils/chapters/reader");
    const read = vi.mocked(module.loadChaptersForTrack);
    read.mockClear();
    read.mockResolvedValue({ status: "chapters", chapters: [INTRO_CHAPTER] });
    resolveWith([]);

    await mountAndLoad([], {
      ready: false,
      resolution: chapterResolutionFor([INTRO_CHAPTER]),
    });
    await waitFor(() => {
      expect(store().chapters.map((item) => item.title)).toEqual(["Intro"]);
    });

    tick(5, 1418.048);

    // Auto mode is the more dangerous path: it MOVES the playhead. Loaded
    // chapters must not be enough to make it act.
    expect(audioMock.seek).not.toHaveBeenCalled();
    expect(store().skippedIds).toEqual([]);

    emitFirstAudio();
    tick(5.4, 1418.048);

    expect(audioMock.seek).toHaveBeenCalledWith(26.151);
  });
});

describe("usePlayerSkipSegments - chapter precedence toast (Part D)", () => {
  /** A resolution whose file segment was dropped by chapter metadata. */
  function suppressedResolution(): TrackSkipResolution {
    return {
      active: [],
      chapterSuppressed: [
        {
          segment: segment({ id: "seg-1", start: 10, end: 20 }),
          chapter: { title: "Intro", start: 8, end: 22 },
          reason: "chapter-metadata",
        },
      ],
      fileSegmentCount: 1,
      folderLevelCount: 0,
    };
  }

  /** The toasts emitted so far that carry the suppression wording. */
  function suppressionToasts(): unknown[] {
    return toastMock.mock.calls.filter((call) =>
      JSON.stringify(call[0]).includes("skip_segment.chapter_wins"),
    );
  }

  it("fires exactly ONE toast per suppressed segment, not one per tick", async () => {
    mockedResolve.mockResolvedValue(suppressedResolution());
    renderHook(() => {
      usePlayerSkipSegments();
    });
    act(() => {
      usePlayerStore.setState({ currentTrack: makeTrack(), isPlaying: true });
    });
    await waitFor(() => {
      expect(store().loadedTrackId).toBe(TRACK_ID);
    });
    emitFirstAudio();

    // Several ticks INSIDE the suppressed range — the shape of a user actually
    // watching through it (the tick runs ~5/s in the app).
    tick(11);
    tick(12);
    tick(13);
    tick(14);

    expect(suppressionToasts()).toHaveLength(1);
  });

  it("does not toast on load, only when the playhead reaches the segment", async () => {
    mockedResolve.mockResolvedValue(suppressedResolution());
    renderHook(() => {
      usePlayerSkipSegments();
    });
    act(() => {
      usePlayerStore.setState({ currentTrack: makeTrack(), isPlaying: true });
    });
    await waitFor(() => {
      expect(store().loadedTrackId).toBe(TRACK_ID);
    });
    emitFirstAudio();

    // Resolved, published... and silent: a toast about a segment the user never
    // reaches is noise.
    expect(suppressionToasts()).toHaveLength(0);

    tick(11);

    expect(suppressionToasts()).toHaveLength(1);
  });

  it("stays silent for a suppressed segment whose category is off", async () => {
    store().setCategoryAction("intro", "off");
    mockedResolve.mockResolvedValue(suppressedResolution());
    renderHook(() => {
      usePlayerSkipSegments();
    });
    act(() => {
      usePlayerStore.setState({ currentTrack: makeTrack(), isPlaying: true });
    });
    await waitFor(() => {
      expect(store().loadedTrackId).toBe(TRACK_ID);
    });
    emitFirstAudio();

    tick(11);
    tick(12);

    // It was never going to act, so explaining that metadata outranks it would
    // be noise about a non-event.
    expect(suppressionToasts()).toHaveLength(0);
  });

  it("re-arms the once-per-load rule on the next load", async () => {
    mockedResolve.mockResolvedValue(suppressedResolution());
    renderHook(() => {
      usePlayerSkipSegments();
    });
    act(() => {
      usePlayerStore.setState({ currentTrack: makeTrack(), isPlaying: true });
    });
    await waitFor(() => {
      expect(store().loadedTrackId).toBe(TRACK_ID);
    });
    emitFirstAudio();
    tick(11);
    expect(suppressionToasts()).toHaveLength(1);

    // A DIFFERENT load (the same track id would not be a new load at all — the
    // hook watches identity): the explanation is owed again, because the state
    // that produced it was reset.
    mockedResolve.mockResolvedValue({
      ...suppressedResolution(),
      chapterSuppressed: [
        {
          segment: segment({ id: "seg-2", start: 10, end: 20 }),
          chapter: { title: "Intro", start: 8, end: 22 },
          reason: "chapter-metadata",
        },
      ],
    });
    act(() => {
      usePlayerStore.setState({ currentTrack: makeTrack({ id: "track-2" }) });
    });
    await waitFor(() => {
      expect(store().chapterSuppressedSegments.map((s) => s.id)).toEqual([
        "seg-2",
      ]);
    });
    emitFirstAudio("track-2");
    tick(11, 300, "track-2");

    expect(suppressionToasts()).toHaveLength(2);
  });

  it("still NEVER seeks on a suppressed segment", async () => {
    mockedResolve.mockResolvedValue(suppressedResolution());
    renderHook(() => {
      usePlayerSkipSegments();
    });
    act(() => {
      usePlayerStore.setState({ currentTrack: makeTrack(), isPlaying: true });
    });
    await waitFor(() => {
      expect(store().loadedTrackId).toBe(TRACK_ID);
    });
    emitFirstAudio();

    tick(11);
    tick(12);

    // Suppressed means not active: no jump, and the user's row is untouched.
    expect(audioMock.seek).not.toHaveBeenCalled();
    expect(store().chapterSuppressedSegments).toHaveLength(1);
  });

  it("resolves local Telegram segments but never reads Drive chapters for Telegram tracks", async () => {
    mockedResolve.mockClear();
    vi.mocked(loadChaptersForTrack).mockClear();
    renderHook(() => {
      usePlayerSkipSegments();
    });
    act(() => {
      usePlayerStore.setState({
        currentTrack: makeTrack({
          id: "-1001:42",
          source: "telegram",
          streamUrl: "tg-stream://-1001/42",
        }),
        isPlaying: true,
      });
    });
    await waitFor(() => {
      expect(store().loadedTrackId).toBe("-1001:42");
    });

    expect(mockedResolve).toHaveBeenCalledWith({
      trackId: "-1001:42",
      parentId: PARENT_ID,
      chapters: [],
    });
    expect(loadChaptersForTrack).not.toHaveBeenCalled();
  });
});
