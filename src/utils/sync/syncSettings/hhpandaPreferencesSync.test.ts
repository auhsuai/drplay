// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../errorLog", () => ({ captureError: vi.fn() }));

import { HHPANDA_PREFERENCES_KEY } from "../../storageKeys";
import {
  getHhpandaPreference,
  setHhpandaPreference,
} from "../../hhpandaPreferences";
import {
  SYNCABLE_SETTING_KEYS,
  applySyncedSettings,
  buildLocalSettingsDoc,
  classifySettingValue,
  collectSyncableSettings,
} from "./index";
import { emptySettingsDoc, mergeSettings, parseSettingsDoc } from "../syncDocs";

const NOW_ISO = "2026-12-28T10:00:00.000Z";
const OLD_ISO = "2026-12-01T00:00:00.000Z";

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

describe("HHPanda preferences in the settings sync document", () => {
  it("is part of the syncable allowlist and collected raw", () => {
    expect(SYNCABLE_SETTING_KEYS).toContain(HHPANDA_PREFERENCES_KEY);

    setHhpandaPreference("show-a", { sv: 2, quality: "1080" });

    expect(collectSyncableSettings()[HHPANDA_PREFERENCES_KEY]).toBe(
      localStorage.getItem(HHPANDA_PREFERENCES_KEY),
    );
  });

  it("classifies valid documents as live and malformed payloads as invalid", () => {
    const valid = JSON.stringify({
      v: 1,
      prefs: { "show-a": { sv: 1, quality: "4k" } },
    });
    expect(classifySettingValue(HHPANDA_PREFERENCES_KEY, valid)).toBe("live");
    expect(classifySettingValue(HHPANDA_PREFERENCES_KEY, "{not json")).toBe(
      "invalid",
    );
    expect(
      classifySettingValue(HHPANDA_PREFERENCES_KEY, '{"v":2,"prefs":{}}'),
    ).toBe("invalid");
    expect(classifySettingValue(HHPANDA_PREFERENCES_KEY, '{"v":1}')).toBe(
      "invalid",
    );
  });

  it("round-trips from local storage → settings doc → JSON → parse", () => {
    setHhpandaPreference("show-a", { sv: 2, quality: "1080" });

    const localDoc = buildLocalSettingsDoc(NOW_ISO);
    const entry = localDoc.settings[HHPANDA_PREFERENCES_KEY];
    expect(entry).toBeDefined();
    expect(typeof entry?.value).toBe("string");

    const remote = parseSettingsDoc(
      JSON.parse(JSON.stringify(localDoc)) as unknown,
    );
    expect(remote).not.toBeNull();
    const parsedValue = JSON.parse(
      String(remote?.settings[HHPANDA_PREFERENCES_KEY]?.value),
    ) as { v: number; prefs: Record<string, unknown> };
    expect(parsedValue.v).toBe(1);
    expect(parsedValue.prefs["show-a"]).toMatchObject({
      sv: 2,
      quality: "1080",
    });
  });

  it("keeps old documents without the field valid and applies a newer cloud preference", () => {
    const oldDoc = parseSettingsDoc({
      v: 1,
      updatedAt: OLD_ISO,
      settings: {
        drplay_theme: { value: "dark", updatedAt: OLD_ISO },
      },
    });
    expect(oldDoc).not.toBeNull();
    expect(oldDoc?.settings[HHPANDA_PREFERENCES_KEY]).toBeUndefined();

    // An old local doc without the key merges cleanly and adopts the cloud key.
    const remoteWithPrefs = parseSettingsDoc({
      v: 1,
      updatedAt: NOW_ISO,
      settings: {
        [HHPANDA_PREFERENCES_KEY]: {
          value: JSON.stringify({
            v: 1,
            prefs: {
              "show-a": { sv: 1, quality: "4k", updatedAt: NOW_ISO },
              "bad slug": { sv: 1, quality: "4k" },
            },
          }),
          updatedAt: NOW_ISO,
        },
      },
    });
    expect(remoteWithPrefs).not.toBeNull();
    const merged = mergeSettings(
      emptySettingsDoc(OLD_ISO),
      remoteWithPrefs,
      NOW_ISO,
    );
    expect(merged.keysToApplyLocally).toContain(HHPANDA_PREFERENCES_KEY);

    const rawValue = merged.doc.settings[HHPANDA_PREFERENCES_KEY]?.value;
    expect(typeof rawValue).toBe("string");
    const result = applySyncedSettings({
      [HHPANDA_PREFERENCES_KEY]: {
        value: typeof rawValue === "string" ? rawValue : "",
        updatedAt: NOW_ISO,
      },
    });

    expect(result.applied).toEqual([HHPANDA_PREFERENCES_KEY]);
    expect(result.deferred).toEqual([]);
    expect(getHhpandaPreference("show-a")).toEqual({
      sv: 1,
      quality: "4k",
      updatedAt: NOW_ISO,
    });
    expect(getHhpandaPreference("bad slug")).toBeNull();
  });

  it("respects the existing per-key LWW merge convention for the preference blob", () => {
    const makeDoc = (stamp: string, value: string) => ({
      v: 1 as const,
      updatedAt: stamp,
      settings: {
        [HHPANDA_PREFERENCES_KEY]: { value, updatedAt: stamp },
      },
    });
    const localValue = JSON.stringify({
      v: 1,
      prefs: { "show-a": { sv: 2, quality: "1080" } },
    });
    const remoteValue = JSON.stringify({
      v: 1,
      prefs: { "show-a": { sv: 1, quality: "4k" } },
    });

    const remoteNewer = mergeSettings(
      makeDoc(OLD_ISO, localValue),
      makeDoc(NOW_ISO, remoteValue),
      NOW_ISO,
    );
    expect(remoteNewer.doc.settings[HHPANDA_PREFERENCES_KEY]?.value).toBe(
      remoteValue,
    );
    expect(remoteNewer.keysToApplyLocally).toContain(HHPANDA_PREFERENCES_KEY);

    const localNewer = mergeSettings(
      makeDoc(NOW_ISO, localValue),
      makeDoc(OLD_ISO, remoteValue),
      NOW_ISO,
    );
    expect(localNewer.doc.settings[HHPANDA_PREFERENCES_KEY]?.value).toBe(
      localValue,
    );
    expect(localNewer.keysToApplyLocally).not.toContain(
      HHPANDA_PREFERENCES_KEY,
    );
  });

  it("drops an invalid synced payload without touching stored preferences", () => {
    setHhpandaPreference("show-a", { sv: 2, quality: "1080" });
    const before = localStorage.getItem(HHPANDA_PREFERENCES_KEY);

    const result = applySyncedSettings({
      [HHPANDA_PREFERENCES_KEY]: { value: "{broken" },
    });

    expect(result.applied).toEqual([]);
    expect(result.deferred).toEqual([]);
    expect(localStorage.getItem(HHPANDA_PREFERENCES_KEY)).toBe(before);
    expect(getHhpandaPreference("show-a")).toMatchObject({
      sv: 2,
      quality: "1080",
    });
  });
});
