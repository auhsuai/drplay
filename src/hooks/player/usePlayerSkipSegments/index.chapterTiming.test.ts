// @vitest-environment jsdom
import { audioMock, toastMock, mockedResolve, TRACK_ID, makeTrack, segment, store, resolveWith, mountAndLoad, emitFirstAudio, tick } from "./usePlayerSkipSegmentsTestUtils";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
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

describe("usePlayerSkipSegments - chapter read timing (Part A)", () => {
  /** The mocked reader, so the ORDER of the read against first-audio is visible. */
  async function readerMock() {
    const module = await import("../../../utils/chapters/reader");
    return vi.mocked(module.loadChaptersForTrack);
  }

  it("reads the chapters on the LOAD, not on first-audio", async () => {
    const read = await readerMock();
    read.mockClear();
    resolveWith([]);

    await mountAndLoad([], { ready: false });

    // The reported bug: the video played for several seconds before the bands
    // appeared, because the read only started at `first-audio` (the first REAL
    // time-pos push, i.e. after the first decoded frame). It must start with the
    // load — BEFORE any audio has been confirmed.
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
    });
    expect(store().hasRealPlayback).toBe(false);

    // And `first-audio` must not cause a SECOND read of a settled answer: that
    // would be a wasted round trip to Drive on every play.
    emitFirstAudio();
    await act(async () => {
      await Promise.resolve();
    });
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("does not read before a track exists", async () => {
    const read = await readerMock();
    read.mockClear();

    renderHook(() => {
      usePlayerSkipSegments();
    });
    await act(async () => {
      await Promise.resolve();
    });

    // No track, so nothing to read and no reason to spend a request.
    expect(read).not.toHaveBeenCalled();

    act(() => {
      usePlayerStore.setState({ currentTrack: makeTrack(), isPlaying: true });
    });
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
    });
  });

  it("reads with the track's own identity, the UI locale and the player duration", async () => {
    const read = await readerMock();
    read.mockClear();
    audioMock.getDuration.mockReturnValue(1418.048);
    resolveWith([]);

    await mountAndLoad([], { ready: false });

    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
    });
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({
        trackId: TRACK_ID,
        containerHint: undefined,
        // The player's OWN length, so the Rust reader does not spend two extra
        // Drive round trips reading the file's Info for a value in hand.
        trackDuration: 1418.048,
      }),
    );
  });

  it("forwards the track's Drive modifiedTime to the chapter read", async () => {
    const read = await readerMock();
    read.mockClear();
    resolveWith([]);

    // The player path used to pass `undefined` here, because `Track` carried no
    // `modifiedTime`: only `size` could vary, so a re-encode that landed on the
    // SAME byte count served the previous file's chapter list forever. Both
    // version fields of the cache key must reach the read for a player load,
    // exactly as they already do for the folder scan.
    const view = renderHook(() => {
      usePlayerSkipSegments();
    });
    act(() => {
      usePlayerStore.setState({
        currentTrack: makeTrack({
          size: 4096,
          modifiedTime: "2026-05-01T00:00:00.000Z",
        }),
        isPlaying: true,
      });
    });

    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
    });
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({
        trackId: TRACK_ID,
        fileSize: 4096,
        modifiedTime: "2026-05-01T00:00:00.000Z",
      }),
    );
    view.unmount();
  });

  it("omits modifiedTime when the track does not carry one", async () => {
    const read = await readerMock();
    read.mockClear();
    resolveWith([]);

    // A Track whose source genuinely lacked the value (an older persisted row,
    // a listing that does not ask Drive for it) must stay cacheable on the
    // "unknown" form rather than crash or invent a timestamp.
    await mountAndLoad([], { ready: false });
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
    });
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ trackId: TRACK_ID, modifiedTime: undefined }),
    );
  });

  it("sends NO duration when the engine has not reported one yet", async () => {
    const read = await readerMock();
    read.mockClear();
    // 0 is what `getDuration()` reports before mpv pushes the property. It is
    // not a track length, so it must travel as "unknown" and let the reader fall
    // back to the file's own Info.
    audioMock.getDuration.mockReturnValue(0);
    resolveWith([]);

    await mountAndLoad([], { ready: false });

    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
    });
    expect(read).toHaveBeenCalledWith(
      expect.objectContaining({ trackDuration: undefined }),
    );
  });

  it("retries ONCE at first-audio when the early read could not ask", async () => {
    const read = await readerMock();
    read.mockClear();
    // "no-port": the proxy was not up when the load-time read ran.
    read.mockResolvedValue({ status: "skipped", reason: "no-port" });
    resolveWith([]);

    await mountAndLoad([], { ready: false });
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
    });

    // By `first-audio` the proxy is certainly up, so this is the one moment a
    // second attempt is both cheap and likely to succeed.
    read.mockResolvedValue({ status: "none", reason: "no_chapters" });
    emitFirstAudio();

    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(2);
    });

    // A THIRD first-audio (a re-emit) must not re-arm it: one retry per load.
    emitFirstAudio();
    await act(async () => {
      await Promise.resolve();
    });
    expect(read).toHaveBeenCalledTimes(2);
  });

  it("does not retry at first-audio when the early read already answered", async () => {
    const read = await readerMock();
    read.mockClear();
    read.mockResolvedValue({ status: "none", reason: "no_chapters" });
    resolveWith([]);

    await mountAndLoad([], { ready: false });
    await waitFor(() => {
      expect(read).toHaveBeenCalledTimes(1);
    });

    emitFirstAudio();
    await act(async () => {
      await Promise.resolve();
    });

    // "This file has no chapters" is a verdict, not a transient failure: asking
    // again would return the same answer and cost a round trip.
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("publishes the chapters into the store and re-resolves the segments", async () => {
    const read = await readerMock();
    const chapter = {
      title: "Opening",
      start: 5,
      end: 95,
      duration: 300,
      kind: "intro" as const,
      score: 10,
      reason: "exact:en:opening",
    };
    read.mockResolvedValue({ status: "chapters", chapters: [chapter] });
    resolveWith([]);

    await mountAndLoad([], { ready: false });

    await waitFor(() => {
      expect(store().chapters.map((item) => item.title)).toEqual(["Opening"]);
    });
    // The re-resolve is what applies the metadata precedence (Part D), so the
    // resolver must run again after the read lands.
    await waitFor(() => {
      expect(mockedResolve.mock.calls.length).toBeGreaterThanOrEqual(2);
    });
    expect(mockedResolve).toHaveBeenLastCalledWith(
      expect.objectContaining({ chapters: [chapter] }),
    );
  });

  it("keeps the chapters when a re-resolution started BEFORE the read landed", async () => {
    // The early read now RACES the DB read, so this ordering is legal and must
    // not lose the bands: the DB answer was computed against an empty chapter
    // list, and the chapter answer arrives while it is in flight.
    const read = await readerMock();
    const chapter = {
      title: "Opening",
      start: 5,
      end: 95,
      duration: 300,
      kind: "intro" as const,
      score: 10,
      reason: "exact:en:opening",
    };
    read.mockResolvedValue({ status: "chapters", chapters: [chapter] });

    // Every DB read is held open by hand, so the chapter read certainly lands
    // while one is in flight.
    const pending: Array<(value: TrackSkipResolution) => void> = [];
    mockedResolve.mockImplementation(
      () =>
        new Promise<TrackSkipResolution>((resolve) => {
          pending.push(resolve);
        }),
    );

    renderHook(() => {
      usePlayerSkipSegments();
    });
    act(() => {
      usePlayerStore.setState({ currentTrack: makeTrack(), isPlaying: true });
    });
    await waitFor(() => {
      expect(pending.length).toBeGreaterThanOrEqual(1);
    });

    // The chapter read lands and republishes into the store.
    await waitFor(() => {
      expect(store().chapters.map((item) => item.title)).toEqual(["Opening"]);
    });

    // Now the STALE DB answer settles: it was computed with no chapters, so
    // publishing it would wipe `segments` back to the pre-chapter view and
    // nothing would re-run until the user edited a row.
    await act(async () => {
      for (const settle of pending.splice(0)) {
        settle({
          active: [],
          chapterSuppressed: [],
          fileSegmentCount: 0,
          folderLevelCount: 0,
        });
      }
      await Promise.resolve();
    });
    // The discarded answer triggers the re-take, which must carry the chapters.
    await waitFor(() => {
      expect(mockedResolve).toHaveBeenLastCalledWith(
        expect.objectContaining({ chapters: [chapter] }),
      );
    });
    expect(store().chapters.map((item) => item.title)).toEqual(["Opening"]);
  });

  it("drops a read that lands after the track changed", async () => {
    const read = await readerMock();
    let settle: (value: unknown) => void = () => undefined;
    read.mockImplementation(
      () =>
        new Promise((resolve) => {
          settle = resolve;
        }) as never,
    );
    resolveWith([]);

    await mountAndLoad([], { ready: false });

    // The user skips to the next track while the read is still in flight.
    resolveWith([]);
    act(() => {
      usePlayerStore.setState({ currentTrack: makeTrack({ id: "track-2" }) });
    });
    await waitFor(() => {
      expect(store().loadedTrackId).toBe("track-2");
    });

    act(() => {
      settle({
        status: "chapters",
        chapters: [
          {
            title: "Stale",
            start: 0,
            end: 10,
            duration: 300,
            kind: "intro",
            score: 10,
            reason: "exact:en:intro",
          },
        ],
      });
    });

    // Painting the previous episode's chapters on the new one is exactly the bug
    // the stale guards exist to prevent.
    expect(store().chapters).toEqual([]);
  });

  it("keeps playing when the read reports a failure", async () => {
    const read = await readerMock();
    read.mockRejectedValue(new Error("reader blew up"));
    resolveWith([segment()]);

    await mountAndLoad([segment()], { ready: false });
    emitFirstAudio();
    tick(10.2);

    // A decoration failure must never cost the feature that works.
    await waitFor(() => {
      expect(read).toHaveBeenCalled();
    });
    expect(store().chapters).toEqual([]);
    expect(audioMock.seek).toHaveBeenCalledWith(20);
  });

  afterEach(async () => {
    const read = await readerMock();
    read.mockReset();
    read.mockResolvedValue({ status: "none", reason: "no_chapters" });
  });
});
