// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../errorLog", () => ({ captureError: vi.fn() }));

import { MEDIA_DOWNLOAD_SPEED_KEY } from "../../storageKeys";
import {
  applyMediaDownloadSpeedValue,
  getMediaDownloadSpeed,
  setMediaDownloadSpeed,
  subscribeMediaDownloadSpeed,
} from "../../mediaDownloadSpeed";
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
const LEGACY_COOLDOWN_KEY = "drplay_media_download_cooldown_v1";

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

describe("media download speed in the settings sync document", () => {
  it("is part of the syncable allowlist and collected raw", () => {
    expect(SYNCABLE_SETTING_KEYS).toContain(MEDIA_DOWNLOAD_SPEED_KEY);
    expect(SYNCABLE_SETTING_KEYS).not.toContain(LEGACY_COOLDOWN_KEY);

    setMediaDownloadSpeed("slow");

    expect(collectSyncableSettings()[MEDIA_DOWNLOAD_SPEED_KEY]).toBe(
      localStorage.getItem(MEDIA_DOWNLOAD_SPEED_KEY),
    );
  });

  it("classifies valid documents as live and malformed/legacy payloads as invalid", () => {
    for (const speed of ["slow", "medium", "fast"]) {
      expect(
        classifySettingValue(
          MEDIA_DOWNLOAD_SPEED_KEY,
          JSON.stringify({ speed }),
        ),
      ).toBe("live");
    }
    expect(classifySettingValue(MEDIA_DOWNLOAD_SPEED_KEY, "{not json")).toBe(
      "invalid",
    );
    expect(
      classifySettingValue(
        MEDIA_DOWNLOAD_SPEED_KEY,
        JSON.stringify({ mode: "custom", minSecs: 10, maxSecs: 20 }),
      ),
    ).toBe("invalid");
  });

  it("round-trips from local storage → settings doc → JSON → parse", () => {
    setMediaDownloadSpeed("fast");

    const localDoc = buildLocalSettingsDoc(NOW_ISO);
    const entry = localDoc.settings[MEDIA_DOWNLOAD_SPEED_KEY];
    expect(entry).toBeDefined();
    expect(typeof entry?.value).toBe("string");

    const remote = parseSettingsDoc(
      JSON.parse(JSON.stringify(localDoc)) as unknown,
    );
    expect(remote).not.toBeNull();
    const parsedValue = JSON.parse(
      String(remote?.settings[MEDIA_DOWNLOAD_SPEED_KEY]?.value),
    ) as { speed: string };
    expect(parsedValue).toEqual({ speed: "fast" });
  });

  it("keeps old documents without the field valid and applies a newer cloud value reactively", () => {
    const oldDoc = parseSettingsDoc({
      v: 1,
      updatedAt: OLD_ISO,
      settings: {
        drplay_theme: { value: "dark", updatedAt: OLD_ISO },
        [LEGACY_COOLDOWN_KEY]: {
          value: JSON.stringify({ mode: "off" }),
          updatedAt: OLD_ISO,
        },
      },
    });
    expect(oldDoc).not.toBeNull();
    expect(oldDoc?.settings[MEDIA_DOWNLOAD_SPEED_KEY]).toBeUndefined();

    const remoteWithSpeed = parseSettingsDoc({
      v: 1,
      updatedAt: NOW_ISO,
      settings: {
        [MEDIA_DOWNLOAD_SPEED_KEY]: {
          value: JSON.stringify({ speed: "slow" }),
          updatedAt: NOW_ISO,
        },
        [LEGACY_COOLDOWN_KEY]: {
          value: JSON.stringify({ mode: "off" }),
          updatedAt: NOW_ISO,
        },
      },
    });
    expect(remoteWithSpeed).not.toBeNull();
    const merged = mergeSettings(
      emptySettingsDoc(OLD_ISO),
      remoteWithSpeed,
      NOW_ISO,
    );
    expect(merged.keysToApplyLocally).toContain(MEDIA_DOWNLOAD_SPEED_KEY);

    const listener = vi.fn();
    const dispose = subscribeMediaDownloadSpeed(listener);
    const rawValue = merged.doc.settings[MEDIA_DOWNLOAD_SPEED_KEY]?.value;
    expect(typeof rawValue).toBe("string");
    const result = applySyncedSettings({
      [MEDIA_DOWNLOAD_SPEED_KEY]: {
        value: typeof rawValue === "string" ? rawValue : "",
        updatedAt: NOW_ISO,
      },
      [LEGACY_COOLDOWN_KEY]: {
        value: JSON.stringify({ mode: "off" }),
        updatedAt: NOW_ISO,
      },
    });
    dispose();

    expect(result.applied).toEqual([MEDIA_DOWNLOAD_SPEED_KEY]);
    expect(result.deferred).toEqual([]);
    expect(getMediaDownloadSpeed()).toBe("slow");
    expect(localStorage.getItem(LEGACY_COOLDOWN_KEY)).toBeNull();
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("drops an invalid synced payload without touching the stored setting", () => {
    setMediaDownloadSpeed("slow");
    const before = localStorage.getItem(MEDIA_DOWNLOAD_SPEED_KEY);

    const result = applySyncedSettings({
      [MEDIA_DOWNLOAD_SPEED_KEY]: {
        value: JSON.stringify({ speed: "turbo" }),
      },
    });

    expect(result.applied).toEqual([]);
    expect(result.deferred).toEqual([]);
    expect(localStorage.getItem(MEDIA_DOWNLOAD_SPEED_KEY)).toBe(before);
    expect(getMediaDownloadSpeed()).toBe("slow");
  });

  it("applies a valid cloud value through the shared writer and rejects a malformed one", () => {
    expect(
      applyMediaDownloadSpeedValue(JSON.stringify({ speed: "medium" })),
    ).toBe(true);
    expect(getMediaDownloadSpeed()).toBe("medium");
    expect(applyMediaDownloadSpeedValue("not-json")).toBe(false);
  });
});
