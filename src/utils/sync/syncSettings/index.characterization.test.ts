// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../errorLog", () => ({ captureError: vi.fn() }));

import {
  SYNC_ENABLED_KEY,
  SYNC_MODE_KEY,
  SYNCABLE_SETTING_KEYS,
  applySyncedSettings,
  buildLocalSettingsDoc,
  classifySettingValue,
  deriveSettingStamps,
  setSyncEnabled,
  setSyncMode,
  subscribeSyncEnabled,
  subscribeSyncMode,
} from "./index";
import { captureError } from "../../errorLog";

const NOW_ISO = "2026-12-13T00:00:00.000Z";
const OLD_ISO = "2026-01-01T00:00:00.000Z";
const EPOCH_ISO = "1970-01-01T00:00:00.000Z";

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("deriveSettingStamps", () => {
  it("stamps changed keys with now, keeps meta stamps, and falls back to EPOCH", () => {
    expect(
      deriveSettingStamps(
        { changed: "new", unchanged: "same", brandNew: "value" },
        { changed: "old", unchanged: "same" },
        { unchanged: OLD_ISO, brandNew: OLD_ISO },
        NOW_ISO,
      ),
    ).toEqual({
      changed: NOW_ISO,
      unchanged: OLD_ISO,
      brandNew: OLD_ISO,
    });
    expect(deriveSettingStamps({ fresh: "v" }, {}, {}, NOW_ISO)).toEqual({
      fresh: EPOCH_ISO,
    });
  });
});

describe("buildLocalSettingsDoc", () => {
  it("collects, stamps, and allowlist-filters the local document", () => {
    localStorage.setItem("drplay_theme", "dark");
    localStorage.setItem("drplay_language", "vi");
    localStorage.setItem("drplay_access_token", "secret");
    localStorage.setItem("drplay_last_session", "machine");

    const doc = buildLocalSettingsDoc(NOW_ISO);

    expect(doc.v).toBe(1);
    expect(doc.updatedAt).toBe(NOW_ISO);
    expect(doc.settings.drplay_theme).toEqual({
      value: "dark",
      updatedAt: EPOCH_ISO,
    });
    expect(doc.settings.drplay_language).toEqual({
      value: "vi",
      updatedAt: EPOCH_ISO,
    });
    expect(Object.keys(doc.settings).sort()).toEqual(
      ["drplay_language", "drplay_theme"].sort(),
    );
  });
});

describe("classifySettingValue", () => {
  it.each([
    ["drplay_theme", "dark", "live"],
    ["drplay_theme", "blue", "invalid"],
    ["drplay_language", "vi", "live"],
    ["drplay_language", "fr", "invalid"],
    ["drplay_metadata_fetch_enabled", "true", "live"],
    ["drplay_metadata_fetch_enabled", "maybe", "invalid"],
    ["drplay_resume_from_last_position", "false", "live"],
    ["drplay_resume_from_last_position", "1", "invalid"],
    ["drplay_keyboard_card_navigation", "false", "live"],
    ["drplay_keyboard_card_navigation", "maybe", "invalid"],
    ["drplay_watch_bar_audio", "true", "live"],
    ["drplay_watch_bar_audio", "yes", "invalid"],
    ["drplay_watch_bar_liked", "false", "live"],
    ["drplay_watch_bar_liked", "", "invalid"],
    [
      "drplay_root_folders",
      JSON.stringify([{ id: "root-a", name: "Root A" }]),
      "live",
    ],
    ["drplay_root_folders", "[]", "invalid"],
    ["drplay_root_folders", "{not json", "invalid"],
    [
      "drplay_list_columns_config",
      JSON.stringify({
        version: 1,
        optionalColumns: [
          { field: null, visible: false },
          { field: null, visible: false },
        ],
        modifiedVisible: true,
        sizeVisible: true,
        metadataFields: [],
      }),
      "live",
    ],
    ["drplay_list_columns_config", "{}", "invalid"],
    ["drplay_minimize_to_tray", "anything", "deferred"],
    ["drplay_sort_option", "{}", "deferred"],
    ["drplay_not_allowlisted", "x", "invalid"],
  ])("classifies %s=%s as %s", (key, value, expected) => {
    expect(classifySettingValue(key, value)).toBe(expected);
  });

  it("covers every syncable key with a classification", () => {
    for (const key of SYNCABLE_SETTING_KEYS) {
      expect(["live", "deferred", "invalid"]).toContain(
        classifySettingValue(key, "anything"),
      );
    }
  });
});

describe("applySyncedSettings invalid values", () => {
  it("drops invalid theme/watch-bar values and null entries, counting them", () => {
    const result = applySyncedSettings({
      drplay_theme: { value: "blue" },
      drplay_watch_bar_liked: { value: "maybe" },
      drplay_watch_bar_video: { value: "1" },
      drplay_resume_from_last_position: { value: "yes" },
      drplay_language: null,
    });

    expect(result).toEqual({ applied: [], deferred: [] });
    expect(localStorage.getItem("drplay_theme")).toBeNull();
    expect(localStorage.getItem("drplay_language")).toBeNull();
    const summary = vi
      .mocked(captureError)
      .mock.calls.find((call) =>
        call[0].message.includes("apply-skipped-invalid-value"),
      );
    expect(summary?.[0].message).toContain("count=5");
  });
});

describe("window-less runtime guards", () => {
  it("writes switches and returns no-op subscriptions when window is absent", () => {
    vi.stubGlobal("window", undefined);

    expect(() => {
      setSyncEnabled(true);
    }).not.toThrow();
    expect(() => {
      setSyncMode("manual");
    }).not.toThrow();
    expect(localStorage.getItem(SYNC_ENABLED_KEY)).toBe("true");
    expect(localStorage.getItem(SYNC_MODE_KEY)).toBe("manual");

    const disposeEnabled = subscribeSyncEnabled(vi.fn());
    const disposeMode = subscribeSyncMode(vi.fn());
    expect(() => {
      disposeEnabled();
    }).not.toThrow();
    expect(() => {
      disposeMode();
    }).not.toThrow();
  });
});
