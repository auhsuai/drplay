// @vitest-environment jsdom
import { audioMock, toastMock, mockedResolve, TRACK_ID, segment, resolution, store, setEveryCategory, resolveWith, mountAndLoad, tick } from "./usePlayerSkipSegmentsTestUtils";
import { act, cleanup } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { TrackSkipResolution } from "../../../utils/skipSegments/repository";
import { usePlayerStore } from "../../../store/playerStore";
import { __resetSkipSegmentsStoreForTest } from "../../../store/skipSegmentsStore";
import { dismissPrompt, skipPromptNow } from "./index";
import { applyChapterPrecedence, chapterCandidateId, END_GUARD_SECONDS } from "../../../utils/skipSegments/logic";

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
