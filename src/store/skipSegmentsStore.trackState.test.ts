// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ActiveSkipSegment } from "../utils/skipSegments/types";
import {
  __resetSkipSegmentsStoreForTest,
  useSkipSegmentsStore,
} from "./skipSegmentsStore";
import { segment, state } from "./skipSegmentsStore.testUtils";

// captureError writes to IndexedDB, which this environment has no database for,
// and the payload (one warn per hydration) is part of the read contract.
const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn<(input: { message: string }) => Promise<void>>(
    async () => {},
  ),
}));

vi.mock("../utils/errorLog", () => ({ captureError: captureErrorMock }));

beforeEach(() => {
  localStorage.clear();
  captureErrorMock.mockReset();
  __resetSkipSegmentsStoreForTest();
});

describe("skipSegmentsStore — per-track state", () => {
  it("starts empty with a null loaded track", () => {
    expect(state().segments).toEqual([]);
    expect(state().loadedTrackId).toBeNull();
    expect(state().activePrompt).toBeNull();
  });

  it("setResolved publishes the resolved segments for the current track", () => {
    state().resetForTrack("track-1");
    state().setResolved("track-1", [segment()]);

    expect(state().loadedTrackId).toBe("track-1");
    expect(state().segments.map((item) => item.id)).toEqual(["seg-1"]);
  });

  /**
   * The store's contract is "ONE list the player acts on". A chapter candidate
   * must therefore arrive through `setResolved` like any other segment — not in a
   * parallel array the tick has to merge, which is how the two would drift.
   */
  it("carries chapter candidates in the SAME list as user segments", () => {
    const chapterCandidate: ActiveSkipSegment = {
      ...segment({ id: "chapter:track-1:0:intro", start: 0, end: 26 }),
      source: "chapter",
    };
    state().resetForTrack("track-1");
    state().setResolved("track-1", [chapterCandidate, segment()]);

    expect(state().segments.map((item) => item.source)).toEqual([
      "chapter",
      "file",
    ]);
    // `setPrompt` must accept a chapter candidate unchanged: the prompt is typed
    // as a plain segment, so the chapter's own range and category travel with it.
    state().setPrompt(chapterCandidate);
    expect(state().activePrompt?.source).toBe("chapter");
    expect(state().activePrompt?.end).toBe(26);
  });

  it("treats a chapter candidate as a distinct prompt id from a user row", () => {
    // The ids must not collide, or dismissing one would silence the other.
    const chapter = {
      ...segment({ id: "chapter:track-1:0:intro", start: 0, end: 26 }),
      source: "chapter" as const,
    };
    state().setPrompt(chapter);
    state().setPrompt(segment({ id: "seg-1", start: 10, end: 20 }));

    expect(state().activePrompt?.id).toBe("seg-1");
  });

  it("resetForTrack clears per-load state but keeps the user's preferences", () => {
    state().setResolved("track-1", [segment()]);
    state().markSkipped("seg-1");
    state().suppress("seg-2");
    state().setPrompt(segment({ id: "seg-3" }));
    state().setCategoryAction("sponsor", "off");

    state().resetForTrack("track-2");

    const next = state();
    expect(next.loadedTrackId).toBe("track-2");
    expect(next.segments).toEqual([]);
    expect(next.skippedIds).toEqual([]);
    expect(next.suppressedIds).toEqual([]);
    expect(next.activePrompt).toBeNull();
    // Preferences are global: a new track must not silently reset them.
    expect(next.categoryActions.sponsor).toBe("off");
  });

  it("clear() drops the segments and the load markers but keeps preferences", () => {
    state().setResolved("track-1", [segment()]);
    state().markSkipped("seg-1");
    state().setCategoryAction("intro", "ask");

    state().clear();

    expect(state().loadedTrackId).toBeNull();
    expect(state().segments).toEqual([]);
    expect(state().skippedIds).toEqual([]);
    expect(state().categoryActions.intro).toBe("ask");
  });

  it("markSkipped is idempotent so a second tick cannot duplicate the id", () => {
    state().markSkipped("seg-1");
    state().markSkipped("seg-1");

    expect(state().skippedIds).toEqual(["seg-1"]);
  });

  it("suppress is idempotent (A2 / C1)", () => {
    state().suppress("seg-1");
    state().suppress("seg-1");

    expect(state().suppressedIds).toEqual(["seg-1"]);
  });

  it("has no undo state: the ✕ dismiss replaced it", () => {
    // Guard against re-adding "undo the last skip" — the feature was removed
    // deliberately, and the ✕ dismiss covers the same need without per-skip
    // state. A `lastSkipped` key reappearing here means it came back.
    expect("lastSkipped" in state()).toBe(false);
    expect("setLastSkipped" in state()).toBe(false);
  });

  it("setPrompt(null) clears the prompt", () => {
    state().setPrompt(segment());
    state().setPrompt(null);

    expect(state().activePrompt).toBeNull();
  });

  it("setPrompt with the same segment does not replace the state object (hot path)", () => {
    const current = segment();
    state().setPrompt(current);
    const before = useSkipSegmentsStore.getState();

    state().setPrompt(current);

    // The timeupdate tick runs ~5x/s: an unchanged prompt must be a no-op, not
    // a new state object that re-renders every subscriber.
    expect(useSkipSegmentsStore.getState()).toBe(before);
  });

  it("setPrompt adopts a re-resolved range for the same id (edit while prompting)", () => {
    state().setPrompt(segment({ end: 20 }));
    state().setPrompt(segment({ end: 24 }));

    expect(state().activePrompt?.end).toBe(24);
  });

  it("every action returns a NEW state object for a real change", () => {
    const before = useSkipSegmentsStore.getState();

    state().setResolved("track-1", [segment()]);

    const after = useSkipSegmentsStore.getState();
    expect(after).not.toBe(before);
    // Immutability: the previous snapshot must stay untouched, or a subscriber
    // holding it would observe the mutation it never subscribed to.
    expect(before.segments).toEqual([]);
    expect(before.loadedTrackId).toBeNull();
  });
});

describe("skipSegmentsStore — playback readiness", () => {
  it("starts with no real playback", () => {
    expect(state().hasRealPlayback).toBe(false);
  });

  it("markRealPlayback records the engine's proof for this load", () => {
    state().markRealPlayback();

    expect(state().hasRealPlayback).toBe(true);
  });

  it("markRealPlayback is idempotent (no new state object on a repeat push)", () => {
    state().markRealPlayback();
    const before = useSkipSegmentsStore.getState();

    state().markRealPlayback();

    // The rails subscribe per-field: a duplicate write would re-render them for
    // a value that did not change.
    expect(useSkipSegmentsStore.getState()).toBe(before);
  });

  it("setResolved does NOT count as real playback (a library read is not audio)", () => {
    state().resetForTrack("track-1");
    state().setResolved("track-1", [segment()]);

    expect(state().hasRealPlayback).toBe(false);
  });

  it("resetForTrack clears real playback for the new load", () => {
    state().resetForTrack("track-1");
    state().markRealPlayback();
    expect(state().hasRealPlayback).toBe(true);

    state().resetForTrack("track-2");

    expect(state().hasRealPlayback).toBe(false);
  });

  it("clear() clears real playback (no track, no audio)", () => {
    state().resetForTrack("track-1");
    state().markRealPlayback();

    state().clear();

    expect(state().hasRealPlayback).toBe(false);
  });
});
