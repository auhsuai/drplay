/**
 * Local bookkeeping of the sync feature: stamps, snapshot, dirty flags, last
 * status and the ETag cache.
 *
 * Every key is hand-editable, so the tests care as much about GARBAGE in those
 * slots as about the happy path: a corrupt value must read as the default and
 * must never throw (this module runs on the boot path).
 */

// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../errorLog", () => ({ captureError: vi.fn() }));

import {
  EPOCH_ISO,
  SYNC_DIRTY_KEY,
  SYNC_ETAG_KEYS,
  SYNC_RESTORE_ANSWERED_KEY,
  SYNC_SETTINGS_META_KEY,
  SYNC_SETTINGS_SNAPSHOT_KEY,
  SYNC_STATE_KEYS,
  SYNC_STATUS_CHANGED_EVENT,
  SYNC_STATUS_KEY,
  clearDirty,
  markDirty,
  readDirtyFlags,
  readEtag,
  readRestoreAnswer,
  readSettingsMeta,
  readSettingsSnapshot,
  readSyncStatus,
  setSyncStatus,
  subscribeSyncStatus,
  writeEtag,
  writeRestoreAnswer,
  writeSettingsMeta,
  writeSettingsSnapshot,
} from "./syncState";
import { SYNCABLE_SETTING_KEYS } from "./syncSettings";
import { DEFAULT_USER_EMAIL } from "../storageKeys";

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

describe("EPOCH_ISO", () => {
  it("is the ISO epoch, i.e. older than any real stamp", () => {
    expect(EPOCH_ISO).toBe("1970-01-01T00:00:00.000Z");
    expect(Date.parse(EPOCH_ISO)).toBe(0);
  });
});

describe("key inventory", () => {
  it("lists every key this module owns, and only machine-only names", () => {
    expect(SYNC_STATE_KEYS).toHaveLength(8);
    for (const key of SYNC_STATE_KEYS) {
      expect(key.startsWith("drplay_sync_")).toBe(true);
    }
    expect(SYNC_STATE_KEYS).toContain(SYNC_SETTINGS_META_KEY);
    expect(SYNC_STATE_KEYS).toContain(SYNC_SETTINGS_SNAPSHOT_KEY);
    expect(SYNC_STATE_KEYS).toContain(SYNC_DIRTY_KEY);
    expect(SYNC_STATE_KEYS).toContain(SYNC_STATUS_KEY);
    expect(SYNC_STATE_KEYS).toContain(SYNC_RESTORE_ANSWERED_KEY);
    for (const key of Object.values(SYNC_ETAG_KEYS)) {
      expect(SYNC_STATE_KEYS).toContain(key);
    }
  });

  it("uses the documented key names for the three documents", () => {
    expect(SYNC_ETAG_KEYS).toEqual({
      settings: "drplay_sync_etag_settings",
      "history-watch": "drplay_sync_etag_history_watch",
      "history-collections": "drplay_sync_etag_history_collections",
    });
  });
});

describe("sync status", () => {
  it("reads as 'never ran' when the key is missing or garbage", () => {
    expect(readSyncStatus()).toEqual({ at: null, result: null });

    for (const garbage of [
      "not json",
      "null",
      "[]",
      "42",
      '{"at":"yesterday","result":"exploded"}',
      '"a string"',
    ]) {
      localStorage.setItem(SYNC_STATUS_KEY, garbage);
      expect(readSyncStatus()).toEqual({ at: null, result: null });
    }
  });

  it("round-trips a status and drops a partially-valid one field at a time", () => {
    setSyncStatus({ at: 1234, result: "offline" });
    expect(readSyncStatus()).toEqual({ at: 1234, result: "offline" });
    expect(
      JSON.parse(localStorage.getItem(SYNC_STATUS_KEY) ?? "") as unknown,
    ).toEqual({
      at: 1234,
      result: "offline",
    });

    localStorage.setItem(SYNC_STATUS_KEY, '{"at":123,"result":"exploded"}');
    expect(readSyncStatus()).toEqual({ at: 123, result: null });
  });

  it("announces a same-window status change", () => {
    const handler = vi.fn();
    window.addEventListener(SYNC_STATUS_CHANGED_EVENT, handler);

    setSyncStatus({ at: 1, result: "ok" });

    expect(handler).toHaveBeenCalledTimes(1);
    window.removeEventListener(SYNC_STATUS_CHANGED_EVENT, handler);
  });

  it("subscribes to the same-window event and to storage events of its own keys", () => {
    const listener = vi.fn();
    const unsubscribe = subscribeSyncStatus(listener);

    setSyncStatus({ at: 1, result: "ok" });
    expect(listener).toHaveBeenCalledTimes(1);

    // Another window wrote one of our keys.
    window.dispatchEvent(new StorageEvent("storage", { key: SYNC_STATUS_KEY }));
    expect(listener).toHaveBeenCalledTimes(2);

    // A `storage` event for a foreign key is not a sync-status change.
    window.dispatchEvent(new StorageEvent("storage", { key: "drplay_theme" }));
    // `localStorage.clear()` reports `key === null`: a reset, not a result.
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(listener).toHaveBeenCalledTimes(2);

    unsubscribe();
    setSyncStatus({ at: 2, result: "error" });
    window.dispatchEvent(new StorageEvent("storage", { key: SYNC_STATUS_KEY }));
    expect(listener).toHaveBeenCalledTimes(2);
  });
});

describe("settings stamps and snapshot", () => {
  it("default to empty maps and drop non-string entries", () => {
    expect(readSettingsMeta()).toEqual({});
    expect(readSettingsSnapshot()).toEqual({});

    localStorage.setItem(
      SYNC_SETTINGS_META_KEY,
      '{"drplay_theme":"2026-01-01T00:00:00.000Z","broken":7,"nulled":null}',
    );
    expect(readSettingsMeta()).toEqual({
      drplay_theme: "2026-01-01T00:00:00.000Z",
    });

    localStorage.setItem(
      SYNC_SETTINGS_SNAPSHOT_KEY,
      '{"drplay_theme":"dark","broken":false}',
    );
    expect(readSettingsSnapshot()).toEqual({ drplay_theme: "dark" });
  });

  it("round-trips both maps", () => {
    writeSettingsMeta({ drplay_theme: "2026-12-13T00:00:00.000Z" });
    writeSettingsSnapshot({ drplay_theme: "dark" });

    expect(readSettingsMeta()).toEqual({
      drplay_theme: "2026-12-13T00:00:00.000Z",
    });
    expect(readSettingsSnapshot()).toEqual({ drplay_theme: "dark" });
    expect(
      JSON.parse(localStorage.getItem(SYNC_SETTINGS_META_KEY) ?? "") as unknown,
    ).toEqual({ drplay_theme: "2026-12-13T00:00:00.000Z" });
  });

  it("treats unparsable JSON as empty instead of throwing", () => {
    localStorage.setItem(SYNC_SETTINGS_META_KEY, "{truncated");
    localStorage.setItem(SYNC_SETTINGS_SNAPSHOT_KEY, "[1,2,3]");
    expect(readSettingsMeta()).toEqual({});
    expect(readSettingsSnapshot()).toEqual({});
  });
});

describe("dirty flags", () => {
  it("default to all-clean and only honour the literal true", () => {
    expect(readDirtyFlags()).toEqual({
      settings: false,
      history: false,
      collections: false,
    });

    localStorage.setItem(
      SYNC_DIRTY_KEY,
      '{"settings":true,"history":"yes","collections":1}',
    );
    expect(readDirtyFlags()).toEqual({
      settings: true,
      history: false,
      collections: false,
    });
  });

  it("marks one part without touching the others, and clears it again", () => {
    markDirty("history");
    expect(readDirtyFlags()).toEqual({
      settings: false,
      history: true,
      collections: false,
    });

    markDirty("settings");
    expect(readDirtyFlags()).toEqual({
      settings: true,
      history: true,
      collections: false,
    });

    clearDirty("history");
    expect(readDirtyFlags()).toEqual({
      settings: true,
      history: false,
      collections: false,
    });
    expect(
      JSON.parse(localStorage.getItem(SYNC_DIRTY_KEY) ?? "") as unknown,
    ).toEqual({
      settings: true,
      history: false,
      collections: false,
    });
  });

  it("is idempotent and survives a garbage slot", () => {
    markDirty("settings");
    const first = localStorage.getItem(SYNC_DIRTY_KEY);
    markDirty("settings");
    expect(localStorage.getItem(SYNC_DIRTY_KEY)).toBe(first);

    localStorage.setItem(SYNC_DIRTY_KEY, "nonsense");
    clearDirty("settings");
    // Clearing a part that is already clean writes nothing.
    expect(localStorage.getItem(SYNC_DIRTY_KEY)).toBe("nonsense");

    markDirty("collections");
    expect(readDirtyFlags().collections).toBe(true);
  });
});

describe("ETag cache", () => {
  it("is null when there is nothing cached", () => {
    expect(readEtag("settings")).toBeNull();
    expect(readEtag("history-watch")).toBeNull();
    expect(readEtag("history-collections")).toBeNull();
  });

  it("stores one value per document and forgets it on null", () => {
    writeEtag("settings", "e1");
    writeEtag("history-watch", "e2");

    expect(readEtag("settings")).toBe("e1");
    expect(readEtag("history-watch")).toBe("e2");
    expect(readEtag("history-collections")).toBeNull();
    expect(localStorage.getItem("drplay_sync_etag_settings")).toBe("e1");

    writeEtag("settings", null);
    expect(readEtag("settings")).toBeNull();
    expect(localStorage.getItem("drplay_sync_etag_settings")).toBeNull();
    // Forgetting one document never touches the other.
    expect(readEtag("history-watch")).toBe("e2");
  });

  it("treats an empty cached string as 'no etag'", () => {
    localStorage.setItem("drplay_sync_etag_history_watch", "");
    expect(readEtag("history-watch")).toBeNull();
    writeEtag("history-watch", "");
    expect(localStorage.getItem("drplay_sync_etag_history_watch")).toBeNull();
  });
});

// The restore prompt asks ONCE per install per account, so its memory has to be
// per-account and has to survive garbage: a corrupt slot must read as "never
// asked" (the prompt reappears) instead of throwing on the boot path.
describe("restore-prompt answers", () => {
  it("reads as unanswered until this install records an answer", () => {
    expect(readRestoreAnswer("owner@example.com")).toBeNull();

    writeRestoreAnswer("owner@example.com", "later");
    expect(readRestoreAnswer("owner@example.com")).toBe("later");

    writeRestoreAnswer("owner@example.com", "sync");
    expect(readRestoreAnswer("owner@example.com")).toBe("sync");
  });

  it("keeps one answer per account and never overwrites the other account", () => {
    writeRestoreAnswer("a@example.com", "sync");
    writeRestoreAnswer("b@example.com", "later");

    expect(readRestoreAnswer("a@example.com")).toBe("sync");
    expect(readRestoreAnswer("b@example.com")).toBe("later");

    // A second answer for one account must not drop the other account's slot.
    writeRestoreAnswer("a@example.com", "later");
    expect(readRestoreAnswer("a@example.com")).toBe("later");
    expect(readRestoreAnswer("b@example.com")).toBe("later");
    expect(readRestoreAnswer("c@example.com")).toBeNull();
  });

  it("rejects garbage, unknown literals and an empty account without throwing", () => {
    for (const garbage of [
      "not json",
      "null",
      "[]",
      "42",
      '{"owner@example.com":"maybe"}',
      '{"owner@example.com":1}',
      '{"owner@example.com":null}',
    ]) {
      localStorage.setItem(SYNC_RESTORE_ANSWERED_KEY, garbage);
      expect(readRestoreAnswer("owner@example.com")).toBeNull();
    }

    expect(readRestoreAnswer("")).toBeNull();
    localStorage.clear();
    writeRestoreAnswer("", "sync");
    expect(localStorage.getItem(SYNC_RESTORE_ANSWERED_KEY)).toBeNull();

    // "default" is the signed-out sentinel, not an account: the prompt never
    // runs for it, so writing there must leave no entry behind.
    writeRestoreAnswer(DEFAULT_USER_EMAIL, "sync");
    expect(localStorage.getItem(SYNC_RESTORE_ANSWERED_KEY)).toBeNull();
    expect(readRestoreAnswer(DEFAULT_USER_EMAIL)).toBeNull();
  });

  it("is machine-only: bookkeeping, never an allowlisted setting", () => {
    expect(SYNC_STATE_KEYS).toContain(SYNC_RESTORE_ANSWERED_KEY);
    expect(SYNCABLE_SETTING_KEYS).not.toContain(SYNC_RESTORE_ANSWERED_KEY);
  });
});
