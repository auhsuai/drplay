// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../errorLog", () => ({ captureError: vi.fn() }));

import { MEDIA_DOWNLOAD_COOLDOWN_KEY } from "../../storageKeys";
import {
  applyMediaDownloadCooldownValue,
  getMediaDownloadCooldownConfig,
  setMediaDownloadCooldown,
  subscribeMediaDownloadCooldown,
} from "../../mediaDownloadCooldown";
import {
  SYNCABLE_SETTING_KEYS,
  applySyncedSettings,
  buildLocalSettingsDoc,
  classifySettingValue,
  collectSyncableSettings,
} from "./index";
import { emptySettingsDoc, mergeSettings, parseSettingsDoc } from "../syncDocs";

const NOW_ISO = "2026-12-29T10:00:00.000Z";
const OLD_ISO = "2026-12-01T00:00:00.000Z";

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

describe("media download cooldown in the settings sync document", () => {
  it("is part of the syncable allowlist and collected raw", () => {
    expect(SYNCABLE_SETTING_KEYS).toContain(MEDIA_DOWNLOAD_COOLDOWN_KEY);

    setMediaDownloadCooldown({ mode: "custom", minSecs: 12.5, maxSecs: 30.5 });

    expect(collectSyncableSettings()[MEDIA_DOWNLOAD_COOLDOWN_KEY]).toBe(
      localStorage.getItem(MEDIA_DOWNLOAD_COOLDOWN_KEY),
    );
  });

  it("classifies valid documents as live and malformed payloads as invalid", () => {
    expect(
      classifySettingValue(
        MEDIA_DOWNLOAD_COOLDOWN_KEY,
        JSON.stringify({ mode: "random" }),
      ),
    ).toBe("live");
    expect(
      classifySettingValue(
        MEDIA_DOWNLOAD_COOLDOWN_KEY,
        JSON.stringify({ mode: "custom", minSecs: 12.5, maxSecs: 30.5 }),
      ),
    ).toBe("live");
    expect(
      classifySettingValue(
        MEDIA_DOWNLOAD_COOLDOWN_KEY,
        JSON.stringify({ mode: "off" }),
      ),
    ).toBe("live");
    expect(classifySettingValue(MEDIA_DOWNLOAD_COOLDOWN_KEY, "{not json")).toBe(
      "invalid",
    );
    expect(
      classifySettingValue(
        MEDIA_DOWNLOAD_COOLDOWN_KEY,
        JSON.stringify({ mode: "custom", minSecs: 30, maxSecs: 10 }),
      ),
    ).toBe("invalid");
    expect(
      classifySettingValue(
        MEDIA_DOWNLOAD_COOLDOWN_KEY,
        JSON.stringify({ mode: "custom", minSecs: -1, maxSecs: 10 }),
      ),
    ).toBe("invalid");
    expect(
      classifySettingValue(
        MEDIA_DOWNLOAD_COOLDOWN_KEY,
        JSON.stringify({ mode: "custom", minSecs: 10, maxSecs: 3601 }),
      ),
    ).toBe("invalid");
  });

  it("round-trips from local storage → settings doc → JSON → parse", () => {
    setMediaDownloadCooldown({ mode: "custom", minSecs: 12.5, maxSecs: 30.5 });

    const localDoc = buildLocalSettingsDoc(NOW_ISO);
    const entry = localDoc.settings[MEDIA_DOWNLOAD_COOLDOWN_KEY];
    expect(entry).toBeDefined();
    expect(typeof entry?.value).toBe("string");

    const remote = parseSettingsDoc(
      JSON.parse(JSON.stringify(localDoc)) as unknown,
    );
    expect(remote).not.toBeNull();
    const parsedValue = JSON.parse(
      String(remote?.settings[MEDIA_DOWNLOAD_COOLDOWN_KEY]?.value),
    ) as { mode: string; minSecs: number; maxSecs: number };
    expect(parsedValue).toEqual({
      mode: "custom",
      minSecs: 12.5,
      maxSecs: 30.5,
    });
  });

  it("keeps old documents without the field valid and applies a newer cloud value reactively", () => {
    const oldDoc = parseSettingsDoc({
      v: 1,
      updatedAt: OLD_ISO,
      settings: {
        drplay_theme: { value: "dark", updatedAt: OLD_ISO },
      },
    });
    expect(oldDoc).not.toBeNull();
    expect(oldDoc?.settings[MEDIA_DOWNLOAD_COOLDOWN_KEY]).toBeUndefined();

    const remoteWithCooldown = parseSettingsDoc({
      v: 1,
      updatedAt: NOW_ISO,
      settings: {
        [MEDIA_DOWNLOAD_COOLDOWN_KEY]: {
          value: JSON.stringify({ mode: "custom", minSecs: 10, maxSecs: 25 }),
          updatedAt: NOW_ISO,
        },
      },
    });
    expect(remoteWithCooldown).not.toBeNull();
    const merged = mergeSettings(
      emptySettingsDoc(OLD_ISO),
      remoteWithCooldown,
      NOW_ISO,
    );
    expect(merged.keysToApplyLocally).toContain(MEDIA_DOWNLOAD_COOLDOWN_KEY);

    const listener = vi.fn();
    const dispose = subscribeMediaDownloadCooldown(listener);
    const rawValue = merged.doc.settings[MEDIA_DOWNLOAD_COOLDOWN_KEY]?.value;
    expect(typeof rawValue).toBe("string");
    const result = applySyncedSettings({
      [MEDIA_DOWNLOAD_COOLDOWN_KEY]: {
        value: typeof rawValue === "string" ? rawValue : "",
        updatedAt: NOW_ISO,
      },
    });
    dispose();

    expect(result.applied).toEqual([MEDIA_DOWNLOAD_COOLDOWN_KEY]);
    expect(result.deferred).toEqual([]);
    expect(getMediaDownloadCooldownConfig()).toEqual({
      mode: "custom",
      minSecs: 10,
      maxSecs: 25,
    });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("drops an invalid synced payload without touching the stored setting", () => {
    setMediaDownloadCooldown({ mode: "custom", minSecs: 12.5, maxSecs: 30.5 });
    const before = localStorage.getItem(MEDIA_DOWNLOAD_COOLDOWN_KEY);

    const result = applySyncedSettings({
      [MEDIA_DOWNLOAD_COOLDOWN_KEY]: {
        value: JSON.stringify({ mode: "custom", minSecs: 50, maxSecs: 10 }),
      },
    });

    expect(result.applied).toEqual([]);
    expect(result.deferred).toEqual([]);
    expect(localStorage.getItem(MEDIA_DOWNLOAD_COOLDOWN_KEY)).toBe(before);
    expect(getMediaDownloadCooldownConfig()).toEqual({
      mode: "custom",
      minSecs: 12.5,
      maxSecs: 30.5,
    });
  });

  it("applies a valid cloud value through the shared writer and rejects a malformed one", () => {
    expect(
      applyMediaDownloadCooldownValue(
        JSON.stringify({ mode: "custom", minSecs: 10, maxSecs: 25 }),
      ),
    ).toBe(true);
    expect(getMediaDownloadCooldownConfig()).toEqual({
      mode: "custom",
      minSecs: 10,
      maxSecs: 25,
    });
    expect(applyMediaDownloadCooldownValue("not-json")).toBe(false);
  });
});
