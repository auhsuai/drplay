// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));

import {
  DEFAULT_MEDIA_DOWNLOAD_COOLDOWN_CONFIG,
  MEDIA_DOWNLOAD_COOLDOWN_CHANGED_EVENT,
  MEDIA_DOWNLOAD_COOLDOWN_MAX_SECS,
  MEDIA_DOWNLOAD_COOLDOWN_MIN_SECS,
  applyMediaDownloadCooldownValue,
  formatMediaDownloadCooldownInput,
  getMediaDownloadCooldownConfig,
  parseMediaDownloadCooldown,
  parseMediaDownloadCooldownInput,
  parseMediaDownloadCooldownValue,
  serializeMediaDownloadCooldown,
  setMediaDownloadCooldown,
  subscribeMediaDownloadCooldown,
  toMediaDownloadCooldownPayload,
  type MediaDownloadCooldownConfig,
} from "./mediaDownloadCooldown";
import { MEDIA_DOWNLOAD_COOLDOWN_KEY } from "./storageKeys";

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

describe("mediaDownloadCooldown — persisted config", () => {
  it("defaults to the random 20–40s mode when nothing is stored", () => {
    expect(getMediaDownloadCooldownConfig()).toEqual({ mode: "random" });
    expect(DEFAULT_MEDIA_DOWNLOAD_COOLDOWN_CONFIG).toEqual({ mode: "random" });
    expect(MEDIA_DOWNLOAD_COOLDOWN_MIN_SECS).toBe(20);
    expect(MEDIA_DOWNLOAD_COOLDOWN_MAX_SECS).toBe(40);
  });

  it("round-trips a fixed custom delay, a decimal range and off through storage", () => {
    const cases: MediaDownloadCooldownConfig[] = [
      { mode: "custom", minSecs: 25, maxSecs: 25 },
      { mode: "custom", minSecs: 12.5, maxSecs: 30.5 },
      { mode: "off" },
      { mode: "random" },
    ];
    for (const config of cases) {
      expect(setMediaDownloadCooldown(config)).toBe(true);
      expect(getMediaDownloadCooldownConfig()).toEqual(config);
      expect(
        parseMediaDownloadCooldownValue(serializeMediaDownloadCooldown(config)),
      ).toEqual(config);
    }
  });

  it.each([
    ["broken json", "{broken"],
    ["not an object", "42"],
    ["unknown mode", JSON.stringify({ mode: "sometimes" })],
    ["negative custom", JSON.stringify({ mode: "custom", minSecs: -1, maxSecs: 5 })],
    ["inverted custom", JSON.stringify({ mode: "custom", minSecs: 30, maxSecs: 10 })],
    ["too large custom", JSON.stringify({ mode: "custom", minSecs: 10, maxSecs: 3601 })],
    ["missing max", JSON.stringify({ mode: "custom", minSecs: 10 })],
    ["string numbers", JSON.stringify({ mode: "custom", minSecs: "10", maxSecs: "20" })],
  ])("falls back to random 20–40s for invalid stored data: %s", (_label, raw) => {
    localStorage.setItem(MEDIA_DOWNLOAD_COOLDOWN_KEY, raw);
    expect(getMediaDownloadCooldownConfig()).toEqual({ mode: "random" });
  });

  it("rejects an invalid config on write without touching the stored value", () => {
    setMediaDownloadCooldown({ mode: "custom", minSecs: 10, maxSecs: 20 });
    const before = localStorage.getItem(MEDIA_DOWNLOAD_COOLDOWN_KEY);

    expect(
      setMediaDownloadCooldown({ mode: "custom", minSecs: 30, maxSecs: 10 }),
    ).toBe(false);
    expect(
      setMediaDownloadCooldown({
        mode: "custom",
        minSecs: Number.NaN,
        maxSecs: 10,
      }),
    ).toBe(false);
    expect(localStorage.getItem(MEDIA_DOWNLOAD_COOLDOWN_KEY)).toBe(before);
    expect(getMediaDownloadCooldownConfig()).toEqual({
      mode: "custom",
      minSecs: 10,
      maxSecs: 20,
    });
  });

  it("applyMediaDownloadCooldownValue adopts valid cloud values and rejects invalid ones", () => {
    expect(
      applyMediaDownloadCooldownValue(
        JSON.stringify({ mode: "custom", minSecs: 12.5, maxSecs: 30.5 }),
      ),
    ).toBe(true);
    expect(getMediaDownloadCooldownConfig()).toEqual({
      mode: "custom",
      minSecs: 12.5,
      maxSecs: 30.5,
    });

    const before = localStorage.getItem(MEDIA_DOWNLOAD_COOLDOWN_KEY);
    expect(applyMediaDownloadCooldownValue("{broken")).toBe(false);
    expect(
      applyMediaDownloadCooldownValue(
        JSON.stringify({ mode: "custom", minSecs: 4000, maxSecs: 5000 }),
      ),
    ).toBe(false);
    expect(localStorage.getItem(MEDIA_DOWNLOAD_COOLDOWN_KEY)).toBe(before);
  });

  it("validates the pure parser for the documented bounds", () => {
    expect(parseMediaDownloadCooldown({ mode: "off" })).toEqual({ mode: "off" });
    expect(
      parseMediaDownloadCooldown({ mode: "custom", minSecs: 0, maxSecs: 0 }),
    ).toEqual({ mode: "custom", minSecs: 0, maxSecs: 0 });
    expect(
      parseMediaDownloadCooldown({ mode: "custom", minSecs: 0, maxSecs: 3600 }),
    ).toEqual({ mode: "custom", minSecs: 0, maxSecs: 3600 });
    expect(
      parseMediaDownloadCooldown({
        mode: "custom",
        minSecs: Number.POSITIVE_INFINITY,
        maxSecs: 10,
      }),
    ).toBeNull();
    expect(
      parseMediaDownloadCooldown({ mode: "random", extra: true }),
    ).toEqual({ mode: "random" });
  });
});

describe("mediaDownloadCooldown — input parsing/validation", () => {
  it.each([
    ["25", 25, 25],
    ["20.5", 20.5, 20.5],
    ["12.5-30.5", 12.5, 30.5],
    ["10-25", 10, 25],
    [" 12.5 - 30.5 ", 12.5, 30.5],
    ["0", 0, 0],
    ["3600", 3600, 3600],
    ["0-3600", 0, 3600],
  ])("parses a valid custom value %j", (raw, minSecs, maxSecs) => {
    expect(parseMediaDownloadCooldownInput(raw)).toEqual({
      mode: "custom",
      minSecs,
      maxSecs,
    });
  });

  it.each([
    "",
    "   ",
    "-5",
    "12.5-",
    "-10-20",
    "30-10",
    "3601",
    "0-4000",
    "abc",
    "1e3",
    "12.5.5",
    "10-20-30",
    "10 - -20",
    "+5",
    "NaN",
    "Infinity",
    "10,5",
  ])("rejects invalid input %j", (raw) => {
    expect(parseMediaDownloadCooldownInput(raw)).toBeNull();
  });

  it("formats custom values back into the input syntax", () => {
    expect(
      formatMediaDownloadCooldownInput({ mode: "custom", minSecs: 25, maxSecs: 25 }),
    ).toBe("25");
    expect(
      formatMediaDownloadCooldownInput({
        mode: "custom",
        minSecs: 12.5,
        maxSecs: 30.5,
      }),
    ).toBe("12.5-30.5");
    expect(formatMediaDownloadCooldownInput({ mode: "random" })).toBe("");
    expect(formatMediaDownloadCooldownInput({ mode: "off" })).toBe("");
  });
});

describe("mediaDownloadCooldown — subscriptions", () => {
  it("notifies same-window subscribers on every valid write and stops after unsubscribe", () => {
    const listener = vi.fn();
    const dispose = subscribeMediaDownloadCooldown(listener);

    setMediaDownloadCooldown({ mode: "off" });
    expect(listener).toHaveBeenCalledTimes(1);
    // Rejected writes must not announce a change.
    setMediaDownloadCooldown({ mode: "custom", minSecs: 9, maxSecs: 1 });
    expect(listener).toHaveBeenCalledTimes(1);

    dispose();
    setMediaDownloadCooldown({ mode: "random" });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("forwards only storage events for its own key plus a full clear", () => {
    const listener = vi.fn();
    const dispose = subscribeMediaDownloadCooldown(listener);

    window.dispatchEvent(new StorageEvent("storage", { key: "some_other_key" }));
    expect(listener).not.toHaveBeenCalled();
    window.dispatchEvent(
      new StorageEvent("storage", { key: MEDIA_DOWNLOAD_COOLDOWN_KEY }),
    );
    expect(listener).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(listener).toHaveBeenCalledTimes(2);
    dispose();
  });

  it("uses a stable in-window announcement name", () => {
    expect(MEDIA_DOWNLOAD_COOLDOWN_CHANGED_EVENT).toBe(
      "drplay-media-download-cooldown-changed",
    );
  });
});

describe("mediaDownloadCooldown — Rust payload", () => {
  it("maps each mode to the explicit min/max seconds the command expects", () => {
    expect(toMediaDownloadCooldownPayload({ mode: "random" })).toEqual({
      minSecs: 20,
      maxSecs: 40,
    });
    expect(
      toMediaDownloadCooldownPayload({
        mode: "custom",
        minSecs: 12.5,
        maxSecs: 30.5,
      }),
    ).toEqual({ minSecs: 12.5, maxSecs: 30.5 });
    expect(toMediaDownloadCooldownPayload({ mode: "off" })).toEqual({
      minSecs: 0,
      maxSecs: 0,
    });
  });
});
