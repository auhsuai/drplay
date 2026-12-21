// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { SKIP_CATEGORY_ORDER } from "../utils/skipSegments/types";
import type { SkipAction } from "../utils/skipSegments/types";
import {
  SKIP_ACTIONS_STORAGE_KEY,
  SKIP_CATEGORIES_STORAGE_KEY,
  SKIP_MODE_STORAGE_KEY,
  __resetSkipSegmentsStoreForTest,
} from "./skipSegmentsStore";
import { shippedActions, state } from "./skipSegmentsStore.testUtils";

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
