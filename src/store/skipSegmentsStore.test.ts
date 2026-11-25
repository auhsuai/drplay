// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  SKIP_CATEGORIES,
  SKIP_CATEGORY_ORDER,
} from "../utils/skipSegments/types";
import type { ActiveSkipSegment } from "../utils/skipSegments/types";
import {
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

  it("resetForTrack clears per-load state but keeps the user's preferences", () => {
    state().setResolved("track-1", [segment()]);
    state().markSkipped("seg-1");
    state().suppress("seg-2");
    state().setPrompt(segment({ id: "seg-3" }));
    state().setMode("manual");
    state().setCategoryEnabled("sponsor", false);

    state().resetForTrack("track-2");

    const next = state();
    expect(next.loadedTrackId).toBe("track-2");
    expect(next.segments).toEqual([]);
    expect(next.skippedIds).toEqual([]);
    expect(next.suppressedIds).toEqual([]);
    expect(next.activePrompt).toBeNull();
    // Preferences are global: a new track must not silently reset them.
    expect(next.mode).toBe("manual");
    expect(next.enabledCategories).not.toContain("sponsor");
  });

  it("clear() drops the segments and the load markers but keeps preferences", () => {
    state().setResolved("track-1", [segment()]);
    state().markSkipped("seg-1");
    state().setMode("manual");

    state().clear();

    expect(state().loadedTrackId).toBeNull();
    expect(state().segments).toEqual([]);
    expect(state().skippedIds).toEqual([]);
    expect(state().mode).toBe("manual");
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

describe("skipSegmentsStore — preferences", () => {
  it("defaults to auto mode with every category enabled", () => {
    expect(state().mode).toBe("auto");
    expect([...state().enabledCategories].sort()).toEqual(
      [...SKIP_CATEGORIES].sort(),
    );
  });

  it("setMode persists the choice under the global key", () => {
    state().setMode("manual");

    expect(state().mode).toBe("manual");
    expect(localStorage.getItem(SKIP_MODE_STORAGE_KEY)).toBe("manual");
  });

  it("setCategoryEnabled persists the whitelist in canonical order", () => {
    state().setCategoryEnabled("sponsor", false);

    expect(state().enabledCategories).not.toContain("sponsor");
    expect(localStorage.getItem(SKIP_CATEGORIES_STORAGE_KEY)).toBe(
      JSON.stringify(SKIP_CATEGORY_ORDER.filter((item) => item !== "sponsor")),
    );
  });

  it("hydratePreferences restores a stored mode and category list", () => {
    localStorage.setItem(SKIP_MODE_STORAGE_KEY, "manual");
    localStorage.setItem(
      SKIP_CATEGORIES_STORAGE_KEY,
      JSON.stringify(["intro", "outro"]),
    );

    state().hydratePreferences();

    expect(state().mode).toBe("manual");
    expect(state().enabledCategories).toEqual(["intro", "outro"]);
    expect(captureErrorMock).not.toHaveBeenCalled();
  });

  it("hydratePreferences keeps an explicitly empty category list", () => {
    localStorage.setItem(SKIP_CATEGORIES_STORAGE_KEY, "[]");

    state().hydratePreferences();

    // "The user switched everything off" is a real choice, not corruption: it
    // must be restored verbatim instead of silently re-enabling the feature.
    expect(state().enabledCategories).toEqual([]);
    expect(captureErrorMock).not.toHaveBeenCalled();
  });

  it("hydratePreferences reads storage only once", () => {
    localStorage.setItem(SKIP_MODE_STORAGE_KEY, "manual");
    state().hydratePreferences();

    localStorage.setItem(SKIP_MODE_STORAGE_KEY, "auto");
    state().hydratePreferences();

    expect(state().mode).toBe("manual");
  });

  it("hydratePreferences falls back to defaults on broken JSON (one warn)", () => {
    localStorage.setItem(SKIP_CATEGORIES_STORAGE_KEY, "{not json");

    state().hydratePreferences();

    expect(state().enabledCategories).toEqual([...SKIP_CATEGORY_ORDER]);
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
    expect(captureErrorMock.mock.calls[0]?.[0].message).toContain(
      "preferences-invalid",
    );
  });

  it("hydratePreferences falls back to defaults when the value has the wrong type", () => {
    localStorage.setItem(SKIP_MODE_STORAGE_KEY, "auto-ish");
    localStorage.setItem(
      SKIP_CATEGORIES_STORAGE_KEY,
      JSON.stringify({ intro: true }),
    );

    state().hydratePreferences();

    expect(state().mode).toBe("auto");
    expect(state().enabledCategories).toEqual([...SKIP_CATEGORY_ORDER]);
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
  });

  it("hydratePreferences drops unknown categories but keeps the known ones", () => {
    localStorage.setItem(
      SKIP_CATEGORIES_STORAGE_KEY,
      JSON.stringify(["intro", "not_a_category"]),
    );

    state().hydratePreferences();

    expect(state().enabledCategories).toEqual(["intro"]);
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
  });

  it("hydratePreferences falls back to all categories when nothing in the list is known", () => {
    localStorage.setItem(
      SKIP_CATEGORIES_STORAGE_KEY,
      JSON.stringify(["from_a_newer_build"]),
    );

    state().hydratePreferences();

    expect(state().enabledCategories).toEqual([...SKIP_CATEGORY_ORDER]);
    expect(captureErrorMock).toHaveBeenCalledTimes(1);
  });
});
