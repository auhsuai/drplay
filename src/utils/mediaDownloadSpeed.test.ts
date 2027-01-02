// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./errorLog", () => ({ captureError: vi.fn() }));

import {
  DEFAULT_MEDIA_DOWNLOAD_SPEED,
  MEDIA_DOWNLOAD_SPEED_CHANGED_EVENT,
  MEDIA_DOWNLOAD_SPEEDS,
  applyMediaDownloadSpeedValue,
  getMediaDownloadSpeed,
  parseMediaDownloadSpeed,
  parseMediaDownloadSpeedValue,
  serializeMediaDownloadSpeed,
  setMediaDownloadSpeed,
  subscribeMediaDownloadSpeed,
  type MediaDownloadSpeed,
} from "./mediaDownloadSpeed";
import { MEDIA_DOWNLOAD_SPEED_KEY } from "./storageKeys";

const LEGACY_COOLDOWN_KEY = "drplay_media_download_cooldown_v1";

beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
});

describe("mediaDownloadSpeed — persisted config", () => {
  it("defaults to medium when nothing is stored", () => {
    expect(DEFAULT_MEDIA_DOWNLOAD_SPEED).toBe("medium");
    expect(MEDIA_DOWNLOAD_SPEEDS).toEqual(["slow", "medium", "fast"]);
    expect(getMediaDownloadSpeed()).toBe("medium");
  });

  it("round-trips slow, medium and fast through storage", () => {
    const cases: MediaDownloadSpeed[] = ["slow", "medium", "fast"];
    for (const speed of cases) {
      expect(setMediaDownloadSpeed(speed)).toBe(true);
      expect(getMediaDownloadSpeed()).toBe(speed);
      expect(
        parseMediaDownloadSpeedValue(serializeMediaDownloadSpeed(speed)),
      ).toBe(speed);
      expect(
        JSON.parse(localStorage.getItem(MEDIA_DOWNLOAD_SPEED_KEY) ?? "null"),
      ).toEqual({ speed });
    }
  });

  it.each([
    ["broken json", "{broken"],
    ["not an object", "42"],
    ["unknown speed", JSON.stringify({ speed: "turbo" })],
    ["missing speed", JSON.stringify({})],
    [
      "old cooldown custom shape",
      JSON.stringify({ mode: "custom", minSecs: 10, maxSecs: 20 }),
    ],
    ["old cooldown random shape", JSON.stringify({ mode: "random" })],
    ["old cooldown off shape", JSON.stringify({ mode: "off" })],
  ])(
    "falls back to medium for invalid or legacy stored data: %s",
    (_label, raw) => {
      localStorage.setItem(MEDIA_DOWNLOAD_SPEED_KEY, raw);
      expect(getMediaDownloadSpeed()).toBe("medium");
    },
  );

  it("ignores the legacy cooldown storage key and still defaults to medium", () => {
    localStorage.setItem(
      LEGACY_COOLDOWN_KEY,
      JSON.stringify({ mode: "custom", minSecs: 0, maxSecs: 0 }),
    );
    expect(getMediaDownloadSpeed()).toBe("medium");
  });

  it("rejects an invalid value on write without touching storage", () => {
    setMediaDownloadSpeed("slow");
    const before = localStorage.getItem(MEDIA_DOWNLOAD_SPEED_KEY);

    expect(
      setMediaDownloadSpeed("turbo" as unknown as MediaDownloadSpeed),
    ).toBe(false);
    expect(localStorage.getItem(MEDIA_DOWNLOAD_SPEED_KEY)).toBe(before);
    expect(getMediaDownloadSpeed()).toBe("slow");
  });

  it("validates the pure parser", () => {
    expect(parseMediaDownloadSpeed({ speed: "slow" })).toBe("slow");
    expect(parseMediaDownloadSpeed({ speed: "medium" })).toBe("medium");
    expect(parseMediaDownloadSpeed({ speed: "fast" })).toBe("fast");
    expect(parseMediaDownloadSpeed({ speed: "FAST" })).toBeNull();
    expect(parseMediaDownloadSpeed({ mode: "random" })).toBeNull();
    expect(parseMediaDownloadSpeed(null)).toBeNull();
  });
});

describe("mediaDownloadSpeed — cloud sync apply", () => {
  it("adopts valid cloud values and rejects invalid ones", () => {
    expect(
      applyMediaDownloadSpeedValue(JSON.stringify({ speed: "fast" })),
    ).toBe(true);
    expect(getMediaDownloadSpeed()).toBe("fast");

    const before = localStorage.getItem(MEDIA_DOWNLOAD_SPEED_KEY);
    expect(applyMediaDownloadSpeedValue("{broken")).toBe(false);
    expect(
      applyMediaDownloadSpeedValue(
        JSON.stringify({ mode: "custom", minSecs: 0, maxSecs: 0 }),
      ),
    ).toBe(false);
    expect(localStorage.getItem(MEDIA_DOWNLOAD_SPEED_KEY)).toBe(before);
  });
});

describe("mediaDownloadSpeed — subscriptions", () => {
  it("notifies same-window subscribers on every valid write and stops after unsubscribe", () => {
    const listener = vi.fn();
    const dispose = subscribeMediaDownloadSpeed(listener);

    setMediaDownloadSpeed("slow");
    expect(listener).toHaveBeenCalledTimes(1);
    setMediaDownloadSpeed("turbo" as unknown as MediaDownloadSpeed);
    expect(listener).toHaveBeenCalledTimes(1);

    dispose();
    setMediaDownloadSpeed("fast");
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it("forwards only storage events for its own key plus a full clear", () => {
    const listener = vi.fn();
    const dispose = subscribeMediaDownloadSpeed(listener);

    window.dispatchEvent(
      new StorageEvent("storage", { key: "some_other_key" }),
    );
    expect(listener).not.toHaveBeenCalled();
    window.dispatchEvent(
      new StorageEvent("storage", { key: MEDIA_DOWNLOAD_SPEED_KEY }),
    );
    expect(listener).toHaveBeenCalledTimes(1);
    window.dispatchEvent(new StorageEvent("storage", { key: null }));
    expect(listener).toHaveBeenCalledTimes(2);
    dispose();
  });

  it("uses a stable in-window announcement name", () => {
    expect(MEDIA_DOWNLOAD_SPEED_CHANGED_EVENT).toBe(
      "drplay-media-download-speed-changed",
    );
  });
});
