// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SKIP_CATEGORY_ORDER } from "../utils/skipSegments/types";
import type {
  ActiveSkipSegment,
  SkipAction,
} from "../utils/skipSegments/types";
import {
  SKIP_ACTIONS_STORAGE_KEY,
  SKIP_CATEGORIES_STORAGE_KEY,
  SKIP_MODE_STORAGE_KEY,
  __resetSkipSegmentsStoreForTest,
  useSkipSegmentsStore,
} from "./skipSegmentsStore";

// captureError writes to IndexedDB, which this environment has no database for,
// and the payload (one warn per hydration) is part of the read contract.
const { captureErrorMock } = vi.hoisted(() => ({
  captureErrorMock: vi.fn<(input: { message: string }) => Promise<void>>(
    async () => {},
  ),
}));

vi.mock("../utils/errorLog", () => ({ captureError: captureErrorMock }));

/** Every category on `auto`, the shipped default. */
function shippedActions(): Record<string, SkipAction> {
  const actions: Record<string, SkipAction> = {};
  for (const category of SKIP_CATEGORY_ORDER) actions[category] = "auto";
  return actions;
}

function segment(
  overrides: Partial<ActiveSkipSegment> = {},
): ActiveSkipSegment {
  return {
    id: "seg-1",
    scope: { kind: "file", trackId: "track-1" },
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

function state() {
  return useSkipSegmentsStore.getState();
}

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

describe("skipSegmentsStore — per-category actions", () => {
  it("defaults every category to auto", () => {
    expect(state().categoryActions).toEqual(shippedActions());
  });

  it("setCategoryAction persists the whole map under the new key", () => {
    state().setCategoryAction("sponsor", "ask");

    expect(state().categoryActions.sponsor).toBe("ask");
    expect(localStorage.getItem(SKIP_ACTIONS_STORAGE_KEY)).toBe(
      JSON.stringify({ ...shippedActions(), sponsor: "ask" }),
    );
  });

  it("each of the three values round-trips through storage", () => {
    for (const action of ["off", "ask", "auto"] as const) {
      localStorage.clear();
      __resetSkipSegmentsStoreForTest();

      state().setCategoryAction("recap", action);
      // A reload: the store starts from shipped defaults and reads storage once.
      __resetSkipSegmentsStoreForTest();
      state().hydratePreferences();

      expect(state().categoryActions.recap).toBe(action);
    }
  });

  it("keeps the other categories untouched when one changes", () => {
    state().setCategoryAction("intro", "off");

    const next = state().categoryActions;
    expect(next.intro).toBe("off");
    for (const category of SKIP_CATEGORY_ORDER) {
      if (category === "intro") continue;
      expect(next[category]).toBe("auto");
    }
  });

  it("reads storage only once", () => {
    state().setCategoryAction("intro", "ask");
    state().hydratePreferences();

    // A write AFTER hydration is not observed by a second hydrate call: the
    // read is armed once per session, same contract as the old preferences.
    localStorage.setItem(
      SKIP_ACTIONS_STORAGE_KEY,
      JSON.stringify({ ...shippedActions(), intro: "off" }),
    );
    state().hydratePreferences();

    expect(state().categoryActions.intro).toBe("ask");
  });

  it("drops an unknown member but keeps the known ones (never trust storage)", () => {
    localStorage.setItem(
      SKIP_ACTIONS_STORAGE_KEY,
      JSON.stringify({ ...shippedActions(), from_a_newer_build: "auto" }),
    );

    state().hydratePreferences();

    expect(state().categoryActions).toEqual(shippedActions());
    expect(
      Object.prototype.hasOwnProperty.call(
        state().categoryActions,
        "from_a_newer_build",
      ),
    ).toBe(false);
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
  });

  it("drops an unknown VALUE and keeps that category's default", () => {
    localStorage.setItem(
      SKIP_ACTIONS_STORAGE_KEY,
      JSON.stringify({ ...shippedActions(), intro: "sometimes" }),
    );

    state().hydratePreferences();

    expect(state().categoryActions.intro).toBe("auto");
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to defaults on broken JSON (one warn)", () => {
    localStorage.setItem(SKIP_ACTIONS_STORAGE_KEY, "{not json");

    state().hydratePreferences();

    expect(state().categoryActions).toEqual(shippedActions());
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
    expect(captureErrorMock.mock.calls[0]?.[0].message).toContain(
      "preferences-invalid",
    );
  });

  it("falls back to defaults when the stored value has the wrong shape", () => {
    localStorage.setItem(
      SKIP_ACTIONS_STORAGE_KEY,
      JSON.stringify(["intro", "outro"]),
    );

    state().hydratePreferences();

    expect(state().categoryActions).toEqual(shippedActions());
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
  });

  it("falls back to defaults when nothing in the object is known", () => {
    localStorage.setItem(
      SKIP_ACTIONS_STORAGE_KEY,
      JSON.stringify({ from_a_newer_build: "auto" }),
    );

    state().hydratePreferences();

    expect(state().categoryActions).toEqual(shippedActions());
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
  });
});

describe("skipSegmentsStore — migration from mode + enabledCategories", () => {
  /**
   * The legacy pair could only express four of the six real combinations, and
   * the migration must reproduce those four EXACTLY: losing a user's choice while
   * changing the control that holds it is the one thing a migration may not do.
   */

  it("auto + every category enabled → every category auto", () => {
    localStorage.setItem(SKIP_MODE_STORAGE_KEY, "auto");
    localStorage.setItem(
      SKIP_CATEGORIES_STORAGE_KEY,
      JSON.stringify([...SKIP_CATEGORY_ORDER]),
    );

    state().hydratePreferences();

    expect(state().categoryActions).toEqual(shippedActions());
    expect(captureErrorMock).not.toHaveBeenCalled();
  });

  it("manual + every category enabled → every category ask", () => {
    localStorage.setItem(SKIP_MODE_STORAGE_KEY, "manual");
    localStorage.setItem(
      SKIP_CATEGORIES_STORAGE_KEY,
      JSON.stringify([...SKIP_CATEGORY_ORDER]),
    );

    state().hydratePreferences();

    const expected: Record<string, SkipAction> = {};
    for (const category of SKIP_CATEGORY_ORDER) expected[category] = "ask";
    expect(state().categoryActions).toEqual(expected);
  });

  it("auto + a category switched off → that category off, the rest auto", () => {
    localStorage.setItem(SKIP_MODE_STORAGE_KEY, "auto");
    localStorage.setItem(
      SKIP_CATEGORIES_STORAGE_KEY,
      JSON.stringify(
        SKIP_CATEGORY_ORDER.filter((category) => category !== "sponsor"),
      ),
    );

    state().hydratePreferences();

    expect(state().categoryActions.sponsor).toBe("off");
    expect(state().categoryActions.intro).toBe("auto");
  });

  it("manual + a category switched off → that category off, the rest ask", () => {
    localStorage.setItem(SKIP_MODE_STORAGE_KEY, "manual");
    localStorage.setItem(
      SKIP_CATEGORIES_STORAGE_KEY,
      JSON.stringify(["intro", "outro"]),
    );

    state().hydratePreferences();

    expect(state().categoryActions.intro).toBe("ask");
    expect(state().categoryActions.outro).toBe("ask");
    expect(state().categoryActions.sponsor).toBe("off");
    expect(state().categoryActions.preview).toBe("off");
    expect(state().categoryActions.recap).toBe("off");
    expect(state().categoryActions.other).toBe("off");
  });

  it("round-trips a manual + empty category list as all off", () => {
    localStorage.setItem(SKIP_MODE_STORAGE_KEY, "manual");
    localStorage.setItem(SKIP_CATEGORIES_STORAGE_KEY, "[]");

    state().hydratePreferences();

    for (const category of SKIP_CATEGORY_ORDER) {
      expect(state().categoryActions[category]).toBe("off");
    }
    expect(captureErrorMock).not.toHaveBeenCalled();
  });

  it("a mode-only store (no category key) migrates the mode and keeps all on", () => {
    localStorage.setItem(SKIP_MODE_STORAGE_KEY, "manual");

    state().hydratePreferences();

    for (const category of SKIP_CATEGORY_ORDER) {
      expect(state().categoryActions[category]).toBe("ask");
    }
  });

  it("a categories-only store (no mode key) assumes the shipped auto mode", () => {
    localStorage.setItem(SKIP_CATEGORIES_STORAGE_KEY, '["intro"]');

    state().hydratePreferences();

    expect(state().categoryActions.intro).toBe("auto");
    expect(state().categoryActions.outro).toBe("off");
  });

  it("drops an unknown legacy category, like the old reader did", () => {
    localStorage.setItem(SKIP_MODE_STORAGE_KEY, "auto");
    localStorage.setItem(
      SKIP_CATEGORIES_STORAGE_KEY,
      JSON.stringify(["intro", "not_a_category"]),
    );

    state().hydratePreferences();

    expect(state().categoryActions.intro).toBe("auto");
    expect(state().categoryActions.outro).toBe("off");
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
  });

  it("an empty store keeps the shipped default and does NOT warn", () => {
    state().hydratePreferences();

    // A fresh install is not a corrupt one: warning here would fire on every
    // first launch.
    expect(state().categoryActions).toEqual(shippedActions());
    expect(captureErrorMock).not.toHaveBeenCalled();
  });

  it("PERSISTS the migrated map, so the conversion happens once", () => {
    localStorage.setItem(SKIP_MODE_STORAGE_KEY, "manual");
    localStorage.setItem(SKIP_CATEGORIES_STORAGE_KEY, '["intro"]');

    state().hydratePreferences();

    const written = localStorage.getItem(SKIP_ACTIONS_STORAGE_KEY);
    expect(written).not.toBeNull();
    expect(JSON.parse(written ?? "{}")).toEqual({
      ...shippedActions(),
      intro: "ask",
      outro: "off",
      recap: "off",
      sponsor: "off",
      preview: "off",
      other: "off",
    });
  });

  it("prefers the new key over the legacy pair when both exist", () => {
    localStorage.setItem(
      SKIP_ACTIONS_STORAGE_KEY,
      JSON.stringify({ ...shippedActions(), intro: "off" }),
    );
    // A stale legacy pair that must NOT win: the new key is the user's latest
    // choice, and re-reading the old one would undo a change made after the
    // upgrade.
    localStorage.setItem(SKIP_MODE_STORAGE_KEY, "manual");
    localStorage.setItem(SKIP_CATEGORIES_STORAGE_KEY, "[]");

    state().hydratePreferences();

    expect(state().categoryActions.intro).toBe("off");
    expect(state().categoryActions.outro).toBe("auto");
  });

  it("does not delete the legacy keys (a downgrade still finds them)", () => {
    localStorage.setItem(SKIP_MODE_STORAGE_KEY, "manual");

    state().hydratePreferences();

    expect(localStorage.getItem(SKIP_MODE_STORAGE_KEY)).toBe("manual");
  });
});

describe("skipSegmentsStore — chapters and suppression", () => {
  it("setChapters publishes the list for the loaded track", () => {
    state().resetForTrack("track-1");

    state().setChapters("track-1", [
      {
        title: "Parte A",
        start: 0,
        end: 10,
        duration: 100,
        kind: null,
        score: 0,
        reason: "",
      },
    ]);

    expect(state().chapters.map((chapter) => chapter.title)).toEqual([
      "Parte A",
    ]);
  });

  it("setChapters DROPS an answer for a track that is no longer loaded", () => {
    state().resetForTrack("track-1");
    state().resetForTrack("track-2");

    state().setChapters("track-1", [
      {
        title: "Stale",
        start: 0,
        end: 10,
        duration: 100,
        kind: "intro",
        score: 8,
        reason: "",
      },
    ]);

    // The previous episode's bands must never paint on the new one.
    expect(state().chapters).toEqual([]);
  });

  it("resetForTrack clears the chapters and the suppressed list", () => {
    state().resetForTrack("track-1");
    state().setChapters("track-1", [
      {
        title: "OP",
        start: 0,
        end: 10,
        duration: 100,
        kind: "intro",
        score: 8,
        reason: "",
      },
    ]);
    state().setResolved("track-1", [], [segment({ id: "suppressed" })]);

    state().resetForTrack("track-2");

    expect(state().chapters).toEqual([]);
    expect(state().chapterSuppressedSegments).toEqual([]);
  });

  it("setResolved publishes the chapter-suppressed segments for the load", () => {
    state().resetForTrack("track-1");

    state().setResolved("track-1", [], [segment({ id: "suppressed" })]);

    expect(state().chapterSuppressedSegments.map((item) => item.id)).toEqual([
      "suppressed",
    ]);
  });

  it("setResolved defaults the suppressed list to empty", () => {
    state().resetForTrack("track-1");
    state().setResolved("track-1", [], [segment({ id: "suppressed" })]);

    state().setResolved("track-1", [segment()]);

    expect(state().chapterSuppressedSegments).toEqual([]);
  });
});
