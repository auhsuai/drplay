// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

// The sync settings module must never write the error log to IndexedDB in a
// test, and the skip/key-filter paths are asserted through this spy.
vi.mock("../../errorLog", () => ({ captureError: vi.fn() }));

import {
  SYNCABLE_SETTING_KEYS,
  MACHINE_KEYS,
  SKIP_KEYS,
  SYNC_ENABLED_KEY,
  SYNC_ENABLED_CHANGED_EVENT,
  SYNC_MODE_KEY,
  SYNC_MODE_CHANGED_EVENT,
  SYNC_CATEGORY_KEYS,
  TOKEN_KEYS,
  applySyncedSettings,
  buildSettingsDoc,
  collectSyncableSettings,
  getSyncMode,
  isSyncCategoryEnabled,
  isSyncEnabled,
  setSyncCategoryEnabled,
  setSyncEnabled,
  setSyncMode,
  subscribeSyncEnabled,
  subscribeSyncMode,
} from "./index";
import { captureError } from "../../errorLog";
import i18n from "../../../i18n";
import { isMetadataFetchEnabled } from "../../metadata/settings";
import { SYNC_STATE_KEYS } from "../syncState";
import {
  isResumePlaybackEnabled,
  isWatchBarLocationVisible,
  isWatchBarMediaVisible,
} from "../../displaySettings";
import {
  ROOT_FOLDERS_KEY,
  UPLOAD_CONFLICT_MODE_KEY,
  accountRootFolderKey,
  accountRootFoldersKey,
  accountRootFoldersUpdatedKey,
} from "../../storageKeys";
import {
  DEFAULT_LIST_COLUMNS_CONFIG,
  LIST_COLUMNS_CONFIG_KEY,
  assignOptionalColumn,
} from "../../listColumnsConfig";

const NOW_ISO = "2026-12-13T00:00:00.000Z";

function marker(prefix: string, key: string): string {
  return `${prefix}:${key}`;
}

function seedAll(keys: readonly string[], prefix: string): void {
  for (const key of keys) localStorage.setItem(key, marker(prefix, key));
}

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  // The real i18n instance is a process-wide singleton; reset it so one test's
  // language cannot leak into the next assertion.
  void i18n.changeLanguage("en");
});

describe("sync enabled / mode / category switches", () => {
  it("defaults to disabled and only accepts the literal 'true'", () => {
    expect(isSyncEnabled()).toBe(false);
    localStorage.setItem(SYNC_ENABLED_KEY, "false");
    expect(isSyncEnabled()).toBe(false);
    localStorage.setItem(SYNC_ENABLED_KEY, "yes");
    expect(isSyncEnabled()).toBe(false);
    localStorage.setItem(SYNC_ENABLED_KEY, "1");
    expect(isSyncEnabled()).toBe(false);
    localStorage.setItem(SYNC_ENABLED_KEY, "true");
    expect(isSyncEnabled()).toBe(true);
  });

  it("round-trips the enabled flag", () => {
    setSyncEnabled(true);
    expect(localStorage.getItem(SYNC_ENABLED_KEY)).toBe("true");
    expect(isSyncEnabled()).toBe(true);
    setSyncEnabled(false);
    expect(isSyncEnabled()).toBe(false);
  });

  it("announces every master-switch write in THIS window", () => {
    // The running session reads the switch once per schedule; a DOM `storage`
    // event never fires for a same-window write, so the setter has to say it.
    const listener = vi.fn();
    window.addEventListener(SYNC_ENABLED_CHANGED_EVENT, listener);

    setSyncEnabled(true);
    setSyncEnabled(false);

    window.removeEventListener(SYNC_ENABLED_CHANGED_EVENT, listener);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("keeps the announcement name stable (it is a cross-module contract)", () => {
    expect(SYNC_ENABLED_CHANGED_EVENT).toBe("drplay-sync-enabled-changed");
  });

  it("notifies subscribers from this window, another window, and a full clear", () => {
    const listener = vi.fn();
    const dispose = subscribeSyncEnabled(listener);

    // 1) This window: the setter's own announcement.
    setSyncEnabled(true);
    expect(listener).toHaveBeenCalledTimes(1);

    // 2) Another window: the DOM `storage` event for OUR key only.
    window.dispatchEvent(
      new StorageEvent("storage", { key: SYNC_MODE_KEY, newValue: "manual" }),
    );
    expect(listener).toHaveBeenCalledTimes(1);
    window.dispatchEvent(
      new StorageEvent("storage", { key: SYNC_ENABLED_KEY, newValue: "false" }),
    );
    expect(listener).toHaveBeenCalledTimes(2);

    // 3) `localStorage.clear()` (logout/reset) reports key === null: the switch
    //    is gone, so the listener must re-read instead of keeping `true`.
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(listener).toHaveBeenCalledTimes(3);

    // The disposer really unbinds both channels (effect cleanup contract).
    dispose();
    setSyncEnabled(false);
    window.dispatchEvent(
      new StorageEvent("storage", { key: SYNC_ENABLED_KEY }),
    );
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("defaults the mode to auto and rejects garbage", () => {
    expect(getSyncMode()).toBe("auto");
    localStorage.setItem(SYNC_MODE_KEY, "sometimes");
    expect(getSyncMode()).toBe("auto");
    setSyncMode("manual");
    expect(localStorage.getItem(SYNC_MODE_KEY)).toBe("manual");
    expect(getSyncMode()).toBe("manual");
    setSyncMode("auto");
    expect(getSyncMode()).toBe("auto");
  });

  it("announces every mode write in THIS window, after the value is stored", () => {
    // The running schedule is keyed on the mode it read last: without this
    // announcement "manual" would keep the poll and history listeners alive until
    // the next launch. A DOM `storage` event never fires for a local write.
    const seen: (string | null)[] = [];
    const listener = vi.fn(() => {
      seen.push(localStorage.getItem(SYNC_MODE_KEY));
    });
    window.addEventListener(SYNC_MODE_CHANGED_EVENT, listener);

    setSyncMode("manual");
    setSyncMode("auto");

    window.removeEventListener(SYNC_MODE_CHANGED_EVENT, listener);
    expect(listener).toHaveBeenCalledTimes(2);
    // A listener re-reads through `getSyncMode()`, so it must never observe the
    // old value.
    expect(seen).toEqual(["manual", "auto"]);
  });

  it("keeps the mode announcement name stable (it is a cross-module contract)", () => {
    expect(SYNC_MODE_CHANGED_EVENT).toBe("drplay-sync-mode-changed");
  });

  it("notifies mode subscribers from this window, another window, and a full clear", () => {
    const listener = vi.fn();
    const dispose = subscribeSyncMode(listener);

    // 1) This window: the setter's own announcement.
    setSyncMode("manual");
    expect(listener).toHaveBeenCalledTimes(1);

    // 2) Another window: the DOM `storage` event for OUR key only (a master
    //    switch write is not a mode change).
    window.dispatchEvent(
      new StorageEvent("storage", { key: SYNC_ENABLED_KEY, newValue: "true" }),
    );
    expect(listener).toHaveBeenCalledTimes(1);
    window.dispatchEvent(
      new StorageEvent("storage", { key: SYNC_MODE_KEY, newValue: "auto" }),
    );
    expect(listener).toHaveBeenCalledTimes(2);

    // 3) `localStorage.clear()` (logout/reset) reports key === null: the mode is
    //    gone, so the listener must re-read instead of keeping "manual".
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(listener).toHaveBeenCalledTimes(3);

    // The disposer really unbinds both channels (effect cleanup contract).
    dispose();
    setSyncMode("manual");
    window.dispatchEvent(new StorageEvent("storage", { key: SYNC_MODE_KEY }));
    expect(listener).toHaveBeenCalledTimes(3);
  });

  it("defaults every category to enabled and round-trips each one", () => {
    for (const key of Object.values(SYNC_CATEGORY_KEYS)) {
      expect(localStorage.getItem(key)).toBeNull();
    }
    expect(isSyncCategoryEnabled("settings")).toBe(true);
    expect(isSyncCategoryEnabled("history")).toBe(true);
    expect(isSyncCategoryEnabled("collections")).toBe(true);

    for (const category of ["settings", "history", "collections"] as const) {
      setSyncCategoryEnabled(category, false);
      expect(localStorage.getItem(SYNC_CATEGORY_KEYS[category])).toBe("false");
      expect(isSyncCategoryEnabled(category)).toBe(false);
      setSyncCategoryEnabled(category, true);
      expect(isSyncCategoryEnabled(category)).toBe(true);
    }
  });

  it("keeps the sync configuration keys MACHINE-ONLY, never syncable", () => {
    const configKeys = [
      SYNC_ENABLED_KEY,
      SYNC_MODE_KEY,
      ...Object.values(SYNC_CATEGORY_KEYS),
    ];
    // 23 measured §4.2 keys (root_folders moved to SYNCABLE) + the upload
    // conflict preference + this feature's 5 configuration keys + its 7
    // bookkeeping keys (`./syncState`).
    expect(MACHINE_KEYS).toHaveLength(
      24 + configKeys.length + SYNC_STATE_KEYS.length,
    );
    for (const key of SYNC_STATE_KEYS) {
      // A cloud copy of this device's snapshot/dirty flags would let the other
      // device's bookkeeping silently replace this one's.
      expect(SYNCABLE_SETTING_KEYS).not.toContain(key);
      expect(MACHINE_KEYS).toContain(key);
    }
    for (const key of configKeys) {
      // Syncing this machine's sync configuration to another machine would make
      // the two devices fight over one switch.
      expect(SYNCABLE_SETTING_KEYS).not.toContain(key);
      expect(MACHINE_KEYS).toContain(key);
    }
  });

  it("keeps the upload conflict preference machine-only, never syncable", () => {
    expect(UPLOAD_CONFLICT_MODE_KEY).toBe("drplay_upload_conflict_mode");
    expect(SYNCABLE_SETTING_KEYS).not.toContain(UPLOAD_CONFLICT_MODE_KEY);
    expect(MACHINE_KEYS).toContain(UPLOAD_CONFLICT_MODE_KEY);
  });
});

describe("collectSyncableSettings (allowlist enforcement)", () => {
  it("returns exactly the 19 syncable keys and nothing from the excluded groups", () => {
    expect(SYNCABLE_SETTING_KEYS).toHaveLength(19);
    expect(SYNCABLE_SETTING_KEYS).toContain("drplay_keyboard_card_navigation");
    expect(SYNCABLE_SETTING_KEYS).toContain(ROOT_FOLDERS_KEY);
    expect(SYNCABLE_SETTING_KEYS).toContain(LIST_COLUMNS_CONFIG_KEY);
    seedAll(SYNCABLE_SETTING_KEYS, "syncable");
    seedAll(TOKEN_KEYS, "token");
    seedAll(MACHINE_KEYS, "machine");
    seedAll(SKIP_KEYS, "skip");

    const collected = collectSyncableSettings();

    expect(Object.keys(collected).sort()).toEqual(
      [...SYNCABLE_SETTING_KEYS].sort(),
    );
    expect(Object.keys(collected)).toHaveLength(19);
    for (const key of [...TOKEN_KEYS, ...MACHINE_KEYS, ...SKIP_KEYS]) {
      expect(collected).not.toHaveProperty(key);
    }

    const serialized = JSON.stringify(collected);
    expect(serialized).not.toContain("token:");
    expect(serialized).not.toContain("machine:");
    expect(serialized).not.toContain("skip:");
  });

  it("keeps the raw stored string (no parsing) and skips missing keys", () => {
    const first = SYNCABLE_SETTING_KEYS[0] ?? "";
    const second = SYNCABLE_SETTING_KEYS[1] ?? "";
    localStorage.setItem(first, '{"a": 1}');
    localStorage.setItem(second, "true");

    const collected = collectSyncableSettings();

    expect(Object.keys(collected)).toHaveLength(2);
    expect(collected[first]).toBe('{"a": 1}');
    expect(collected[second]).toBe("true");
  });

  it("reads the account-scoped root-folders key when it exists", () => {
    localStorage.setItem("drplay_current_user_email", "a@example.com");
    const roots = JSON.stringify([
      { id: "root-a", name: "Root A" },
      { id: "root-b", name: "Root B", source: "telegram", telegramPeerId: "1" },
    ]);
    localStorage.setItem(accountRootFoldersKey("a@example.com"), roots);

    const collected = collectSyncableSettings();

    expect(collected[ROOT_FOLDERS_KEY]).toBe(roots);
  });

  it("reads the account-scoped shortcut-overrides key when it exists", () => {
    localStorage.setItem("drplay_current_user_email", "a@example.com");
    localStorage.setItem(
      "drplay_shortcut_overrides_v1::a@example.com",
      '{"v":1,"overrides":{}}',
    );

    const collected = collectSyncableSettings();

    // The shortcut module writes `<base>::<email>` once signed in (see
    // player/commands/shortcuts/storage.ts), so the base key alone would never
    // carry the real preference. The document still uses the BASE key name.
    expect(collected["drplay_shortcut_overrides_v1"]).toBe(
      '{"v":1,"overrides":{}}',
    );
  });
});

describe("buildSettingsDoc (no secret can reach the document)", () => {
  it.each(TOKEN_KEYS)("never emits the token/credential key %s", (key) => {
    const doc = buildSettingsDoc(
      { [key]: marker("token", key) },
      { [key]: NOW_ISO },
      NOW_ISO,
    );
    expect(JSON.stringify(doc)).not.toContain(marker("token", key));
    expect(doc.settings).not.toHaveProperty(key);
  });

  it.each(MACHINE_KEYS)("never emits the machine-only key %s", (key) => {
    const doc = buildSettingsDoc(
      { [key]: marker("machine", key) },
      { [key]: NOW_ISO },
      NOW_ISO,
    );
    expect(JSON.stringify(doc)).not.toContain(marker("machine", key));
    expect(doc.settings).not.toHaveProperty(key);
  });

  it.each(SKIP_KEYS)("never emits the legacy/dead key %s", (key) => {
    const doc = buildSettingsDoc(
      { [key]: marker("skip", key) },
      { [key]: NOW_ISO },
      NOW_ISO,
    );
    expect(JSON.stringify(doc)).not.toContain(marker("skip", key));
    expect(doc.settings).not.toHaveProperty(key);
  });

  it("stamps every allowlisted entry and falls back to nowIso", () => {
    const key = "drplay_theme";
    const older = "2026-01-01T00:00:00.000Z";
    const doc = buildSettingsDoc({ [key]: "dark" }, { [key]: older }, NOW_ISO);
    expect(doc.v).toBe(1);
    expect(doc.updatedAt).toBe(NOW_ISO);
    expect(doc.settings[key]).toEqual({ value: "dark", updatedAt: older });

    const noStamp = buildSettingsDoc({ [key]: "light" }, {}, NOW_ISO);
    expect(noStamp.settings[key]?.updatedAt).toBe(NOW_ISO);
  });
});

describe("applySyncedSettings (live vs deferred)", () => {
  it("applies the metadata-fetch toggle through its setter", () => {
    expect(isMetadataFetchEnabled()).toBe(true);

    const result = applySyncedSettings({
      drplay_metadata_fetch_enabled: { value: "false" },
    });

    expect(result.applied).toEqual(["drplay_metadata_fetch_enabled"]);
    expect(result.deferred).toEqual([]);
    expect(isMetadataFetchEnabled()).toBe(false);
    expect(localStorage.getItem("drplay_metadata_fetch_enabled")).toBe("false");
  });

  it("applies the six watch-bar switches plus the resume switch", () => {
    const result = applySyncedSettings({
      drplay_watch_bar_audio: { value: "false" },
      drplay_watch_bar_video: { value: "false" },
      drplay_watch_bar_recent_files: { value: "false" },
      drplay_watch_bar_recently_added: { value: "false" },
      drplay_watch_bar_my_drive: { value: "false" },
      drplay_watch_bar_liked: { value: "false" },
      drplay_resume_from_last_position: { value: "false" },
    });

    expect(result.applied).toHaveLength(7);
    expect(result.deferred).toEqual([]);
    expect(isWatchBarMediaVisible("audio")).toBe(false);
    expect(isWatchBarLocationVisible("liked")).toBe(false);
    expect(isResumePlaybackEnabled()).toBe(false);
  });

  it("applies the keyboard card navigation switch through its setter", () => {
    localStorage.setItem("drplay_keyboard_card_navigation", "true");
    const result = applySyncedSettings({
      drplay_keyboard_card_navigation: { value: "false" },
    });

    expect(result.applied).toEqual(["drplay_keyboard_card_navigation"]);
    expect(result.deferred).toEqual([]);
    expect(localStorage.getItem("drplay_keyboard_card_navigation")).toBe(
      "false",
    );
  });

  it("writes the theme and announces it with drplay-theme-changed", () => {
    const handler = vi.fn();
    window.addEventListener("drplay-theme-changed", handler);

    const result = applySyncedSettings({ drplay_theme: { value: "dark" } });

    expect(result.applied).toEqual(["drplay_theme"]);
    expect(localStorage.getItem("drplay_theme")).toBe("dark");
    expect(handler).toHaveBeenCalledTimes(1);
    window.removeEventListener("drplay-theme-changed", handler);
  });

  it("switches the UI language for a supported value only", async () => {
    const result = applySyncedSettings({ drplay_language: { value: "vi" } });

    expect(result.applied).toEqual(["drplay_language"]);
    expect(localStorage.getItem("drplay_language")).toBe("vi");
    // i18next applies language switches through a promise; await the transition.
    await vi.waitFor(() => {
      expect(i18n.language).toBe("vi");
    });
  });

  it("drops an unsupported language value without writing storage", async () => {
    await i18n.changeLanguage("en");

    const result = applySyncedSettings({ drplay_language: { value: "xx" } });

    expect(result.applied).toEqual([]);
    expect(localStorage.getItem("drplay_language")).toBeNull();
    expect(i18n.language).toBe("en");
  });

  it.each([
    "drplay_minimize_to_tray",
    "drplay_sort_option",
    "drplay_shortcut_overrides_v1",
    "drplay_skip_actions_v1",
  ])("defers %s to the next launch (storage write only)", (key) => {
    const result = applySyncedSettings({ [key]: { value: "synced-value" } });

    expect(result.applied).toEqual([]);
    expect(result.deferred).toEqual([key]);
    expect(localStorage.getItem(key)).toBe("synced-value");
  });

  it("writes the deferred account-scoped shortcut key under the real account", () => {
    localStorage.setItem("drplay_current_user_email", "a@example.com");

    const result = applySyncedSettings({
      drplay_shortcut_overrides_v1: { value: '{"v":1,"overrides":{}}' },
    });

    expect(result.deferred).toEqual(["drplay_shortcut_overrides_v1"]);
    expect(
      localStorage.getItem("drplay_shortcut_overrides_v1::a@example.com"),
    ).toBe('{"v":1,"overrides":{}}');
  });

  it("writes and collects the deferred sort option under the active account's scoped key", () => {
    localStorage.setItem("drplay_current_user_email", "a@example.com");

    const result = applySyncedSettings({
      drplay_sort_option: { value: "name" },
    });

    expect(result.deferred).toEqual(["drplay_sort_option"]);
    expect(localStorage.getItem("drplay_sort_option::a@example.com")).toBe(
      "name",
    );
    expect(collectSyncableSettings().drplay_sort_option).toBe("name");
  });

  it("drops non-string values, counting them, and never throws", () => {
    const result = applySyncedSettings({
      drplay_theme: { value: 42 },
      drplay_metadata_fetch_enabled: { value: null },
      drplay_minimize_to_tray: { value: true },
    });

    expect(result.applied).toEqual([]);
    expect(result.deferred).toEqual([]);
    expect(localStorage.getItem("drplay_theme")).toBeNull();
    expect(localStorage.getItem("drplay_minimize_to_tray")).toBeNull();

    const summary = vi
      .mocked(captureError)
      .mock.calls.find((call) =>
        call[0].message.includes("apply-skipped-invalid-value"),
      );
    expect(summary).toBeDefined();
    expect(summary?.[0].message).toContain("count=3");
  });

  it("drops an unknown key, logs its name, and writes nothing", () => {
    const result = applySyncedSettings({
      drplay_not_a_real_setting: { value: "boom" },
    });

    expect(result.applied).toEqual([]);
    expect(result.deferred).toEqual([]);
    expect(localStorage.getItem("drplay_not_a_real_setting")).toBeNull();

    // The key NAME is an app constant, not user data, so naming it is allowed.
    const first = vi.mocked(captureError).mock.calls[0];
    if (first === undefined) throw new Error("expected a captureError call");
    expect(first[0].message).toContain("apply-skipped-unknown-key");
    expect(first[0].message).toContain("drplay_not_a_real_setting");
    expect(first[0].level).toBe("warn");
    expect(first[0].source).toBe("sync/settings");
  });

  it("applies root folders to the account-scoped keys and announces the restore", () => {
    localStorage.setItem("drplay_current_user_email", "a@example.com");
    const roots = JSON.stringify([
      { id: "root-a", name: "Root A" },
      { id: "root-b", name: "Root B" },
    ]);
    const stamp = "2026-12-13T00:00:00.000Z";
    const handler = vi.fn();
    window.addEventListener("drplay-root-folders-synced", handler);

    const result = applySyncedSettings({
      [ROOT_FOLDERS_KEY]: { value: roots, updatedAt: stamp },
    });

    window.removeEventListener("drplay-root-folders-synced", handler);
    expect(result.applied).toEqual([ROOT_FOLDERS_KEY]);
    expect(result.deferred).toEqual([]);
    expect(localStorage.getItem(accountRootFoldersKey("a@example.com"))).toBe(
      roots,
    );
    expect(localStorage.getItem(accountRootFolderKey("a@example.com"))).toBe(
      "root-a",
    );
    expect(
      localStorage.getItem(accountRootFoldersUpdatedKey("a@example.com")),
    ).toBe(String(Date.parse(stamp)));
    expect(localStorage.getItem(ROOT_FOLDERS_KEY)).toBeNull();
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("drops invalid root folders and list-columns payloads without writing", () => {
    localStorage.setItem("drplay_current_user_email", "a@example.com");
    const handler = vi.fn();
    window.addEventListener("drplay-root-folders-synced", handler);

    const invalidRoots = applySyncedSettings({
      [ROOT_FOLDERS_KEY]: { value: "{not json" },
      [LIST_COLUMNS_CONFIG_KEY]: { value: '{"version":2}' },
    });

    window.removeEventListener("drplay-root-folders-synced", handler);
    expect(invalidRoots).toEqual({ applied: [], deferred: [] });
    expect(
      localStorage.getItem(accountRootFoldersKey("a@example.com")),
    ).toBeNull();
    expect(localStorage.getItem(LIST_COLUMNS_CONFIG_KEY)).toBeNull();
    expect(handler).not.toHaveBeenCalled();
  });

  it("applies list columns config and announces it", () => {
    const next = assignOptionalColumn(DEFAULT_LIST_COLUMNS_CONFIG, 0, "artist");
    const handler = vi.fn();
    window.addEventListener("list-columns-config-changed", handler);

    const result = applySyncedSettings({
      [LIST_COLUMNS_CONFIG_KEY]: { value: JSON.stringify(next) },
    });

    window.removeEventListener("list-columns-config-changed", handler);
    expect(result.applied).toEqual([LIST_COLUMNS_CONFIG_KEY]);
    expect(
      JSON.parse(localStorage.getItem(LIST_COLUMNS_CONFIG_KEY) ?? ""),
    ).toEqual(next);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it("rejects an invalid boolean payload for a toggle", () => {
    const result = applySyncedSettings({
      drplay_metadata_fetch_enabled: { value: "maybe" },
    });

    expect(result.applied).toEqual([]);
    expect(localStorage.getItem("drplay_metadata_fetch_enabled")).toBeNull();
  });
});

describe("token / machine keys can never be applied or collected", () => {
  it.each([...TOKEN_KEYS, ...MACHINE_KEYS])("never syncs %s", (key) => {
    localStorage.setItem(key, marker("excluded", key));

    const collected = collectSyncableSettings();
    expect(collected).not.toHaveProperty(key);

    const applied = applySyncedSettings({ [key]: { value: "hijack" } });
    expect(applied.applied).toEqual([]);
    expect(applied.deferred).toEqual([]);
    // The seeded value is untouched: nothing wrote through this key.
    expect(localStorage.getItem(key)).toBe(marker("excluded", key));
  });
});
