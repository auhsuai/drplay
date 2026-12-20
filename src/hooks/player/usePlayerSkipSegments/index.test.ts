// @vitest-environment jsdom
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Track } from "../../../types";
import type { ActiveSkipSegment } from "../../../utils/skipSegments/types";
import { SKIP_CATEGORY_ORDER } from "../../../utils/skipSegments/types";
import type { TrackSkipResolution } from "../../../utils/skipSegments/repository";
import { usePlayerStore } from "../../../store/playerStore";
import {
  __resetSkipSegmentsStoreForTest,
  useSkipSegmentsStore,
} from "../../../store/skipSegmentsStore";
import {
  dismissPrompt,
  skipPromptNow,
  usePlayerSkipSegments,
} from "./index";
import { resolveSegmentsForTrack } from "../../../utils/skipSegments/repository";
import { loadChaptersForTrack } from "../../../utils/chapters/reader";
import {
  applyChapterPrecedence,
  chapterCandidateId,
  END_GUARD_SECONDS,
} from "../../../utils/skipSegments/logic";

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

vi.mock("../../../lib/AudioController", () => ({
  AudioController: { getInstance: () => audioMock },
}));

// The repository is the only async boundary here; its behaviour is covered by
// repository.test.ts, so this file observes ORDER and STALENESS instead.
vi.mock("../../../utils/skipSegments/repository", () => ({
  SKIP_SEGMENTS_CHANGED_EVENT: "skip-segments-changed",
  resolveSegmentsForTrack: vi.fn(),
}));

vi.mock("i18next", () => ({
  default: { t: (key: string) => `t:${key}` },
}));

vi.mock("../../../utils/errorLog", () => ({ captureError: vi.fn() }));

// Chapters are decoration: this file observes the skip DECISION, not the read.
// The read's own cache/language behaviour is covered by
// `utils/chapters/reader.test.ts`.
vi.mock("../../../utils/chapters/reader", () => ({
  containerHintForTrack: () => undefined,
  // `mockResolvedValue` rather than an `async` factory: the factory must produce
  // a promise the TEST can re-point per case, and eslint rightly refuses an
  // `async` arrow with nothing to await.
  loadChaptersForTrack: vi.fn(() =>
    Promise.resolve({ status: "none", reason: "no_chapters" }),
  ),
}));

vi.mock("../../../player/playerUiBus", () => ({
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
  return {
    active,
    chapterSuppressed: [],
    fileSegmentCount: active.length,
    folderLevelCount: 0,
  };
}

function store() {
  return useSkipSegmentsStore.getState();
}

/** Put every category on `action`, the per-category replacement for the old mode. */
function setEveryCategory(action: "off" | "ask" | "auto"): void {
  for (const category of SKIP_CATEGORY_ORDER) {
    store().setCategoryAction(category, action);
  }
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
 *
 * `resolution` overrides the whole resolution the repository reports, for cases
 * whose `active` list must be BUILT rather than hand-written (a chapter-derived
 * candidate, say). It is applied AFTER the default `resolveWith`, because that
 * helper is what the other tests use and it would otherwise overwrite this one.
 */
async function mountAndLoad(
  active: ActiveSkipSegment[] = [],
  {
    ready = true,
    resolution: override,
  }: { ready?: boolean; resolution?: TrackSkipResolution } = {},
) {
  resolveWith(active);
  if (override !== undefined) mockedResolve.mockResolvedValue(override);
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

describe("usePlayerSkipSegments - chapters are skip candidates (the reported bug)", () => {
  /**
   * The user's exact situation, reproduced end to end through the REAL tick:
   *
   * - a file with `Intro` / `Opening` / `Parte A` / `Parte B` / `Ending` /
   *   `Adelanto`, i.e. chapters that TILE the whole track;
   * - every category on "Ask me";
   * - NOT ONE user-drawn segment;
   * - the bands painted on the rail.
   *
   * Before the fix `resolveSegmentsForTrack` returned an empty `active` here —
   * chapters were only ever used to SUPPRESS the user's own rows — so the tick
   * had nothing to offer and nothing to skip. The bands were decoration.
   */
  const CHAPTERS = [
    { title: "Intro", start: 0, end: 26.151, kind: "intro" },
    {
      title: 'Opening 03 - "Hikari E"',
      start: 26.151,
      end: 110.544,
      kind: "intro",
    },
    { title: "Parte A", start: 110.544, end: 710.543, kind: null },
    { title: "Parte B", start: 710.543, end: 1314.547, kind: null },
    { title: "Ending 08", start: 1314.547, end: 1385.551, kind: "outro" },
    { title: "Adelanto", start: 1385.551, end: 1418.016, kind: "preview" },
  ];

  /** The id the resolver mints for a chapter, so the test can assert on it. */
  function chapterId(start: number, kind: string | null): string {
    return chapterCandidateId({ trackId: TRACK_ID, start, kind });
  }

  /**
   * A resolution with the user's real chapters and no user rows.
   *
   * The repository is mocked in this file (its own behaviour is covered by
   * `repository.test.ts`), so the resolution is built with the REAL
   * `applyChapterPrecedence` — the same function the repository calls. That keeps
   * the two halves honest: the hook is exercised against whatever the resolver
   * actually produces, not against a hand-written shape.
   */
  function chapterResolution(): TrackSkipResolution {
    const precedence = applyChapterPrecedence([], CHAPTERS, TRACK_ID);
    return {
      active: precedence.active,
      chapterSuppressed: precedence.suppressed,
      fileSegmentCount: 0,
      folderLevelCount: 0,
    };
  }

  /** The track's real length, so no late chapter is clamped away. */
  const TRACK_DURATION = 1418.048;

  beforeEach(() => {
    // The user's setting: every category on "Ask me".
    setEveryCategory("ask");
    // A real episode length. The suite default of 300s would clamp `Ending` and
    // `Adelanto` out of the resolution as "past the duration", which is a
    // DIFFERENT test (see "drops a chapter that lies past the track duration").
    audioMock.getDuration.mockReturnValue(TRACK_DURATION);
  });

  /** One tick at a real playhead, against the real track duration. */
  function trackTick(currentTime: number) {
    tick(currentTime, TRACK_DURATION);
  }

  it("skips BOTH of the user's closing chapters in sequence (Ending then Preview)", async () => {
    // THE REPORTED CASE, end to end through the real tick: the file's last two
    // chapters are adjacent, every category is on `auto`, and only the FIRST of
    // the two was skipped.
    //
    // `Ending` 1314.547 → 1385.551 is an outro; `Preview` 1385.551 → 1418.016 is
    // the preview, ending 0.032s before the 1418.048s track. Two independent
    // defects conspired:
    //  A) the end guard REFUSED the preview because it ends within 50ms of the
    //     duration, so %Preview never skipped at all;
    //  B) after the Ending skip the tick recorded the OBSERVED pre-seek playhead
    //     as `previousTime`, so the next tick saw a ~70s "delta" and treated a
    //     player-initiated jump as a user seek.
    await mountAndLoad([], { resolution: chapterResolution() });
    setEveryCategory("auto");

    // 0. Playback is already running just before the ending (inside `Parte B`,
    //    main content, so there is nothing to act on). This makes the FIRST skip
    //    a natural entry rather than the first-tick bypass.
    trackTick(1314.3);
    expect(audioMock.seek).not.toHaveBeenCalled();

    // 1. Natural playback enters the ending: skip to its end, which is exactly
    //    where the preview begins.
    trackTick(1315);
    expect(audioMock.seek).toHaveBeenLastCalledWith(1385.551);
    expect(store().skippedIds).toEqual([chapterId(1314.547, "outro")]);

    // 2. The player reports its landing on the next tick. The engine snaps the
    //    clock to the seek target and force-emits it (mpvAudio's seek-ack path),
    //    so this tick arrives at exactly 1385.551 — the instant `Ending` ends
    //    and `Preview` begins (half-open ranges). Without fix B this tick is
    //    compared against 1315 and refused as a 70s "user seek".
    trackTick(1385.551);

    // 3. The preview is skipped too, clamped just short of the duration.
    expect(audioMock.seek).toHaveBeenCalledTimes(2);
    // Named constants rather than indexing the mock's `any[][]` call log: the
    // destination is exactly `duration - END_GUARD_SECONDS`, which is what both
    // bounds below restate.
    const previewTarget = TRACK_DURATION - END_GUARD_SECONDS;
    expect(audioMock.seek).toHaveBeenNthCalledWith(2, previewTarget);
    expect(previewTarget).toBeGreaterThanOrEqual(TRACK_DURATION - 0.05);
    expect(previewTarget).toBeLessThan(TRACK_DURATION);
    expect(previewTarget).toBeGreaterThan(1385.551);
    expect(store().skippedIds).toEqual([
      chapterId(1314.547, "outro"),
      chapterId(1385.551, "preview"),
    ]);
    expect(store().activePrompt).toBeNull();
  });

  it("skips THREE contiguous auto chapters in order (the adjacency chain)", async () => {
    // Bug B's minimal proof: back-to-back segments where each skip lands exactly
    // on the next one's start. The player reports the seek target on the next
    // tick; that must count as a natural entry for the NEW segment, not as a
    // 10s "user seek".
    await mountAndLoad([], {
      resolution: resolution([
        segment({ id: "chain-1", start: 10, end: 20, category: "intro" }),
        segment({ id: "chain-2", start: 20, end: 30, category: "sponsor" }),
        segment({ id: "chain-3", start: 30, end: 40, category: "recap" }),
      ]),
    });
    setEveryCategory("auto");

    tick(10.2);
    expect(audioMock.seek).toHaveBeenLastCalledWith(20);
    expect(store().skippedIds).toEqual(["chain-1"]);

    tick(20.05);
    expect(audioMock.seek).toHaveBeenLastCalledWith(30);
    expect(store().skippedIds).toEqual(["chain-1", "chain-2"]);

    tick(30.05);
    expect(audioMock.seek).toHaveBeenLastCalledWith(40);
    expect(store().skippedIds).toEqual(["chain-1", "chain-2", "chain-3"]);
    expect(audioMock.seek).toHaveBeenCalledTimes(3);
  });

  it("still refuses after a REAL user seek forward (the seek rule survives)", async () => {
    // The contrast case for Bug B: a jump that the PLAYER did not perform is
    // still a deliberate landing. The tick sees a playhead that moved ~70s
    // without a skip having happened, which is exactly a user scrub.
    await mountAndLoad([], { resolution: chapterResolution() });
    setEveryCategory("auto");

    // Watch the track from its opening (nothing to skip there — main content).
    trackTick(400);
    expect(audioMock.seek).not.toHaveBeenCalled();

    // The user drags the playhead into the ending. No skip happened on the
    // previous tick, so `previousTime` is the real 400s playhead and
    // delta ≈ 915s: not a natural entry, so this tick must refuse.
    trackTick(1315);
    expect(audioMock.seek).not.toHaveBeenCalled();
    expect(store().skippedIds).toEqual([]);
  });

  it("treats a user seek BACKWARD as a deliberate landing too", async () => {
    // Same rule, negative delta: scrubbing backwards into a chapter must not be
    // undone by an auto-skip.
    await mountAndLoad([], { resolution: chapterResolution() });
    setEveryCategory("auto");

    trackTick(400);
    trackTick(200);
    expect(audioMock.seek).not.toHaveBeenCalled();

    // Backwards into the intro without any skip in between.
    trackTick(10);
    expect(audioMock.seek).not.toHaveBeenCalled();
  });

  it("offers a chapter prompt inside a classified chapter with NO user segments", async () => {
    await mountAndLoad([], { resolution: chapterResolution() });

    // Inside `Intro` [0, 26.151).
    trackTick(5);

    expect(store().activePrompt?.source).toBe("chapter");
    expect(store().activePrompt?.id).toBe(chapterId(0, "intro"));
    expect(store().activePrompt?.end).toBe(26.151);
    expect(audioMock.seek).not.toHaveBeenCalled();
  });

  it("skipPromptNow seeks to the CHAPTER's end", async () => {
    await mountAndLoad([], { resolution: chapterResolution() });
    trackTick(5);

    act(() => {
      skipPromptNow();
    });

    expect(audioMock.seek).toHaveBeenCalledWith(26.151);
    expect(store().skippedIds).toEqual([chapterId(0, "intro")]);
    expect(store().activePrompt).toBeNull();
  });

  it("auto-skips a chapter whose category is auto", async () => {
    await mountAndLoad([], { resolution: chapterResolution() });
    setEveryCategory("auto");

    trackTick(5);

    expect(audioMock.seek).toHaveBeenCalledWith(26.151);
    expect(store().skippedIds).toEqual([chapterId(0, "intro")]);
    expect(store().activePrompt).toBeNull();
  });

  it("NEVER offers or skips a main-content chapter (the Parte A case)", async () => {
    await mountAndLoad([], { resolution: chapterResolution() });

    // 400s is deep inside `Parte A` [110.544, 710.543): main content.
    trackTick(400);

    expect(store().activePrompt).toBeNull();
    expect(audioMock.seek).not.toHaveBeenCalled();
  });

  it("maps a chapter to ITS OWN category's action, not a global mode", async () => {
    await mountAndLoad([], { resolution: chapterResolution() });
    // Only outros act on their own; previews keep asking. Both are chapters, so
    // this is the per-category map doing the work — not a global mode.
    store().setCategoryAction("outro", "auto");

    // `Ending 08` is an outro [1314.547, 1385.551): the auto path takes it.
    trackTick(1350);
    expect(audioMock.seek).toHaveBeenCalledWith(1385.551);
    expect(store().skippedIds).toEqual([chapterId(1314.547, "outro")]);
    expect(store().activePrompt).toBeNull();

    // `Adelanto` is a preview [1385.551, 1418.016) and stays on `ask`.
    trackTick(1390);
    expect(store().activePrompt?.id).toBe(chapterId(1385.551, "preview"));
  });

  it("applies the end clamp to a chapter instead of refusing the skip", async () => {
    await mountAndLoad([], { resolution: chapterResolution() });
    setEveryCategory("auto");

    // `Adelanto` ends 0.032s before the track does, i.e. INSIDE
    // `END_GUARD_SECONDS`. The guard exists so we never land on the very end
    // (that races the player's own `ended`), not to keep the preview playing:
    // the skip still happens, its DESTINATION moves just short of the end.
    trackTick(1390);

    expect(audioMock.seek).toHaveBeenCalledWith(TRACK_DURATION - 0.05);
    expect(store().skippedIds).toEqual([chapterId(1385.551, "preview")]);
    expect(store().activePrompt).toBeNull();
  });

  it("drops a chapter that lies past the track duration", async () => {
    // The reader can report a chapter from a longer cut; the hook clamps the
    // resolution into the real duration, so it cannot become a candidate.
    audioMock.getDuration.mockReturnValue(100);
    await mountAndLoad([], {
      resolution: {
        active: applyChapterPrecedence(
          [],
          [
            { title: "Intro", start: 0, end: 20, kind: "intro" },
            { title: "Ghost", start: 200, end: 300, kind: "outro" },
          ],
          TRACK_ID,
        ).active,
        chapterSuppressed: [],
        fileSegmentCount: 0,
        folderLevelCount: 0,
      },
    });
    setEveryCategory("ask");

    expect(store().segments.map((item) => item.start)).toEqual([0]);

    tick(250);
    expect(store().activePrompt).toBeNull();
  });

  it("never AUTO-skips the same chapter twice in one load (A2)", async () => {
    await mountAndLoad([], { resolution: chapterResolution() });
    setEveryCategory("auto");

    // Natural forward entry into `Intro`.
    tick(5, TRACK_DURATION);

    expect(audioMock.seek).toHaveBeenCalledWith(26.151);
    expect(store().skippedIds).toEqual([chapterId(0, "intro")]);

    // The user deliberately seeks back into the chapter. `skippedIds` is what
    // stops auto-skip from undoing that seek forever — the whole reason A2
    // exists. (The PROMPT path is deliberately different: another test proves a
    // dismissed chapter stays quiet, and `ask` keeps offering the pill on a
    // re-entry, exactly like a user-drawn segment does.)
    tick(7, TRACK_DURATION);

    expect(audioMock.seek).toHaveBeenCalledTimes(1);
    expect(store().skippedIds).toEqual([chapterId(0, "intro")]);
  });

  it("does not offer a chapter the user dismissed this load", async () => {
    await mountAndLoad([], { resolution: chapterResolution() });
    setEveryCategory("ask");

    tick(5);
    act(() => {
      dismissPrompt();
    });
    expect(store().suppressedIds).toEqual([chapterId(0, "intro")]);
    expect(audioMock.seek).not.toHaveBeenCalled();

    tick(7);
    expect(store().activePrompt).toBeNull();
  });

  it("reports a chapter that outranked a user segment, ONE toast per load", async () => {
    const userSegment = segment({ id: "seg-1", start: 10, end: 20 });
    const precedence = applyChapterPrecedence(
      [userSegment],
      [{ title: "Intro", start: 0, end: 26.151, kind: "intro" }],
      TRACK_ID,
    );
    await mountAndLoad([], {
      resolution: {
        active: precedence.active,
        chapterSuppressed: precedence.suppressed,
        fileSegmentCount: 1,
        folderLevelCount: 0,
      },
    });
    setEveryCategory("ask");

    // The user's row is reported suppressed...
    expect(store().chapterSuppressedSegments.map((item) => item.id)).toEqual([
      "seg-1",
    ]);
    // ...and the CHAPTER is what the player offers.
    tick(11);
    expect(store().activePrompt?.source).toBe("chapter");
    expect(store().activePrompt?.id).toBe(chapterId(0, "intro"));

    // One toast, not one per tick.
    const suppressionToasts = toastMock.mock.calls.filter((call) =>
      JSON.stringify(call[0]).includes("skip_segment.chapter_wins"),
    );
    expect(suppressionToasts).toHaveLength(1);

    tick(12);
    tick(13);
    expect(
      toastMock.mock.calls.filter((call) =>
        JSON.stringify(call[0]).includes("skip_segment.chapter_wins"),
      ),
    ).toHaveLength(1);
  });
});

describe("usePlayerSkipSegments - ASK mode", () => {
  beforeEach(() => {
    setEveryCategory("ask");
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

/** A resolution built from classified chapters, using the real precedence. */
function chapterResolutionFor(
  chapters: ReadonlyArray<{
    title: string;
    start: number;
    end: number;
    kind: string | null;
  }>,
): TrackSkipResolution {
  const precedence = applyChapterPrecedence([], chapters, TRACK_ID);
  return {
    active: precedence.active,
    chapterSuppressed: precedence.suppressed,
    fileSegmentCount: 0,
    folderLevelCount: 0,
  };
}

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
