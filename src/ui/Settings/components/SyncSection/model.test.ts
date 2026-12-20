import type { TFunction } from "i18next";
import { describe, expect, it } from "vitest";
import { STATUS_TEXT_KEYS } from "./constants";
import { countPins, errorKind, syncStatusText } from "./model";

const t = ((key: string) => key) as unknown as TFunction;

describe("SyncSection model", () => {
  it("returns an Error's name and unknown for other values", () => {
    expect(errorKind(new TypeError("bad"))).toBe("TypeError");
    expect(errorKind("boom")).toBe("unknown");
    expect(errorKind(null)).toBe("unknown");
  });

  it.each([
    [{ pins: [1, 2] }, 2],
    [{ pins: [] }, 0],
    [{}, 0],
    [{ pins: "not-an-array" }, 0],
  ])("counts pins defensively for %o", (collections, expected) => {
    expect(countPins(collections)).toBe(expected);
  });

  it.each([
    [
      { isSyncing: true, isConfigured: true, result: "ok" as const },
      "settings.sync_status_running",
    ],
    [
      { isSyncing: false, isConfigured: false, result: "ok" as const },
      "settings.sync_status_not_configured",
    ],
    [
      { isSyncing: false, isConfigured: true, result: null },
      "settings.sync_status_never",
    ],
    [
      { isSyncing: false, isConfigured: true, result: "offline" as const },
      STATUS_TEXT_KEYS.offline,
    ],
    [
      { isSyncing: false, isConfigured: true, result: "conflict" as const },
      STATUS_TEXT_KEYS.conflict,
    ],
  ])("resolves status text for %o", (state, expected) => {
    expect(
      syncStatusText(t, {
        isSyncing: state.isSyncing,
        isConfigured: state.isConfigured,
        status: { at: null, result: state.result },
      }),
    ).toBe(expected);
  });
});
