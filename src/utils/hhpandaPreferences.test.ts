// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const captureErrorMock = vi.hoisted(() =>
  vi.fn<
    (input: {
      level?: string;
      source?: string;
      message?: string;
    }) => Promise<void>
  >(async () => {}),
);

vi.mock("./errorLog", () => ({ captureError: captureErrorMock }));

import {
  HHPANDA_MAX_PREFERENCES,
  HHPANDA_PREFERENCES_DOC_VERSION,
  applyHhpandaPreferencesValue,
  getHhpandaPreference,
  parseHhpandaPreferences,
  parseHhpandaPreferencesValue,
  readHhpandaPreferences,
  setHhpandaPreference,
} from "./hhpandaPreferences";
import { HHPANDA_PREFERENCES_KEY } from "./storageKeys";

const ISO = "2026-12-28T10:00:00.000Z";

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

describe("hhpandaPreferences — local store + validation", () => {
  it("defaults to an empty document and no preference for a show", () => {
    expect(readHhpandaPreferences()).toEqual({
      v: HHPANDA_PREFERENCES_DOC_VERSION,
      prefs: {},
    });
    expect(getHhpandaPreference("show-a")).toBeNull();
  });

  it("stores a preference per show slug with a timestamp and keeps other shows", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date(ISO));
    try {
      const saved = setHhpandaPreference("show-a", { sv: 2, quality: "1080" });
      setHhpandaPreference("show-b", { sv: 1, quality: "4k" });

      expect(saved).toEqual({ sv: 2, quality: "1080", updatedAt: ISO });
      expect(getHhpandaPreference("show-a")).toEqual({
        sv: 2,
        quality: "1080",
        updatedAt: ISO,
      });
      expect(getHhpandaPreference("show-b")).toEqual({
        sv: 1,
        quality: "4k",
        updatedAt: ISO,
      });
      const stored = JSON.parse(
        localStorage.getItem(HHPANDA_PREFERENCES_KEY) ?? "null",
      ) as unknown;
      expect(stored).toEqual({
        v: 1,
        prefs: {
          "show-a": { sv: 2, quality: "1080", updatedAt: ISO },
          "show-b": { sv: 1, quality: "4k", updatedAt: ISO },
        },
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects invalid slugs and invalid values without writing", () => {
    expect(
      setHhpandaPreference("bad slug", { sv: 1, quality: "4k" }),
    ).toBeNull();
    expect(setHhpandaPreference("", { sv: 1, quality: "4k" })).toBeNull();
    expect(
      setHhpandaPreference("a".repeat(201), { sv: 1, quality: "4k" }),
    ).toBeNull();
    expect(
      setHhpandaPreference("show-a", {
        sv: 3 as unknown as 1 | 2,
        quality: "4k",
      }),
    ).toBeNull();
    expect(
      setHhpandaPreference("show-a", {
        sv: 1,
        quality: "auto" as unknown as "4k",
      }),
    ).toBeNull();
    expect(localStorage.getItem(HHPANDA_PREFERENCES_KEY)).toBeNull();
  });

  it("drops invalid entries from a parsed document while keeping valid ones", () => {
    const doc = parseHhpandaPreferences({
      v: 1,
      prefs: {
        "show-a": { sv: 1, quality: "4k", updatedAt: ISO },
        "show-b": { sv: 2, quality: "1080" },
        "bad slug": { sv: 1, quality: "4k" },
        "show-c": { sv: 3, quality: "4k" },
        "show-d": { sv: 1, quality: "auto" },
        "show-e": "nope",
      },
    });

    expect(doc).toEqual({
      v: 1,
      prefs: {
        "show-a": { sv: 1, quality: "4k", updatedAt: ISO },
        "show-b": { sv: 2, quality: "1080" },
      },
    });
  });

  it("rejects malformed root shapes and unparsable payloads", () => {
    expect(parseHhpandaPreferences(null)).toBeNull();
    expect(parseHhpandaPreferences([])).toBeNull();
    expect(parseHhpandaPreferences({ v: 2, prefs: {} })).toBeNull();
    expect(parseHhpandaPreferences({ v: 1, prefs: [] })).toBeNull();
    expect(parseHhpandaPreferences({ v: 1 })).toBeNull();
    expect(parseHhpandaPreferencesValue("{not json")).toBeNull();
    expect(parseHhpandaPreferencesValue('{"v":1,"prefs":{}}')).toEqual({
      v: 1,
      prefs: {},
    });
  });

  it("reads corrupt stored JSON as empty and logs a warning without throwing", () => {
    localStorage.setItem(HHPANDA_PREFERENCES_KEY, "{corrupt");
    expect(readHhpandaPreferences()).toEqual({ v: 1, prefs: {} });
    expect(captureErrorMock).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "hhpandaPreferences",
      }),
    );
    const logged = JSON.stringify(captureErrorMock.mock.calls);
    expect(logged).not.toContain("corrupt");
  });

  it("applies a synced value through the same store, normalizing bad entries", () => {
    const ok = applyHhpandaPreferencesValue(
      JSON.stringify({
        v: 1,
        prefs: {
          "show-a": { sv: 2, quality: "1080", updatedAt: ISO },
          "show-b": { sv: 9, quality: "1080" },
        },
      }),
    );

    expect(ok).toBe(true);
    expect(getHhpandaPreference("show-a")).toEqual({
      sv: 2,
      quality: "1080",
      updatedAt: ISO,
    });
    expect(getHhpandaPreference("show-b")).toBeNull();
    expect(
      JSON.parse(localStorage.getItem(HHPANDA_PREFERENCES_KEY) ?? "null"),
    ).toEqual({
      v: 1,
      prefs: { "show-a": { sv: 2, quality: "1080", updatedAt: ISO } },
    });
    expect(
      captureErrorMock.mock.calls.some((call) =>
        (call[0].message ?? "").includes("hhpanda-prefs-entries-dropped"),
      ),
    ).toBe(true);
  });

  it("refuses an invalid synced value and leaves the stored preference untouched", () => {
    setHhpandaPreference("show-a", { sv: 1, quality: "4k" });
    const before = localStorage.getItem(HHPANDA_PREFERENCES_KEY);

    expect(applyHhpandaPreferencesValue("not json")).toBe(false);
    expect(applyHhpandaPreferencesValue('{"v":2,"prefs":{}}')).toBe(false);

    expect(localStorage.getItem(HHPANDA_PREFERENCES_KEY)).toBe(before);
    expect(getHhpandaPreference("show-a")).toMatchObject({
      sv: 1,
      quality: "4k",
    });
  });

  it("caps stored preferences, evicting the oldest by updatedAt", () => {
    const old = "2026-01-01T00:00:00.000Z";
    const prefs: Record<string, { sv: 1; quality: "4k"; updatedAt: string }> =
      {};
    for (let i = 0; i <= HHPANDA_MAX_PREFERENCES; i += 1) {
      prefs[`show-${String(i)}`] = {
        sv: 1,
        quality: "4k",
        updatedAt: i === 0 ? old : ISO,
      };
    }
    localStorage.setItem(
      HHPANDA_PREFERENCES_KEY,
      JSON.stringify({ v: 1, prefs }),
    );

    const saved = setHhpandaPreference("show-new", {
      sv: 2,
      quality: "1080",
    });

    expect(saved).not.toBeNull();
    const doc = readHhpandaPreferences();
    expect(Object.keys(doc.prefs)).toHaveLength(HHPANDA_MAX_PREFERENCES);
    expect(doc.prefs["show-0"]).toBeUndefined();
    expect(doc.prefs["show-new"]).toMatchObject({ sv: 2, quality: "1080" });
    expect(doc.prefs["show-1"]).toBeDefined();
  });
});
