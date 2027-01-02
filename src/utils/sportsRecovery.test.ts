// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { SportsStreamSource } from "./sportsSources";
import {
  __resetSportsRecoveryForTests,
  canAutoSwitchSportsSource,
  getSportsTriedSourceNames,
  hasReResolvedSportsSource,
  markSportsSourceReResolved,
  markSportsSourceTried,
  notifySportsManualSwitch,
  pickNextGreenSportsSource,
  recordSportsAutoSwitch,
  resetSportsRecoveryState,
  SPORTS_AUTO_SWITCH_MAX,
  SPORTS_AUTO_SWITCH_WINDOW_MS,
  SPORTS_BUFFER_STALL_MS,
  SPORTS_MANUAL_SWITCH_EVENT,
  SPORTS_RECOVERY_BACKOFF_BASE_MS,
  SPORTS_RECOVERY_BACKOFF_MAX_MS,
  SPORTS_SEGMENT_FAILURE_THRESHOLD,
  SPORTS_SEGMENT_HEALTH_POLL_MS,
  SPORTS_TIME_STALL_MS,
  sportsRecoveryBackoffMs,
} from "./sportsRecovery";

function source(
  id: string,
  name: string,
  health: SportsStreamSource["health"],
): SportsStreamSource {
  return { id, name, provider: "footybite", health };
}

beforeEach(() => {
  __resetSportsRecoveryForTests();
});

describe("sports recovery thresholds and bounds", () => {
  it("names concrete thresholds for all three death signals", () => {
    expect(SPORTS_BUFFER_STALL_MS).toBe(8_000);
    expect(SPORTS_TIME_STALL_MS).toBe(10_000);
    expect(SPORTS_SEGMENT_FAILURE_THRESHOLD).toBe(3);
    expect(SPORTS_SEGMENT_HEALTH_POLL_MS).toBe(2_000);
  });

  it("caps exponential backoff at a named ceiling", () => {
    expect(sportsRecoveryBackoffMs(0)).toBe(SPORTS_RECOVERY_BACKOFF_BASE_MS);
    expect(sportsRecoveryBackoffMs(1)).toBe(2_000);
    expect(sportsRecoveryBackoffMs(2)).toBe(4_000);
    expect(sportsRecoveryBackoffMs(3)).toBe(SPORTS_RECOVERY_BACKOFF_MAX_MS);
    expect(sportsRecoveryBackoffMs(99)).toBe(SPORTS_RECOVERY_BACKOFF_MAX_MS);
    expect(sportsRecoveryBackoffMs(-1)).toBe(SPORTS_RECOVERY_BACKOFF_BASE_MS);
  });

  it("allows at most 3 automatic switches in a 5 minute window", () => {
    const t0 = 1_000_000;
    expect(SPORTS_AUTO_SWITCH_MAX).toBe(3);
    expect(SPORTS_AUTO_SWITCH_WINDOW_MS).toBe(300_000);
    expect(canAutoSwitchSportsSource("m1", t0)).toBe(true);
    recordSportsAutoSwitch("m1", t0);
    recordSportsAutoSwitch("m1", t0 + 10_000);
    recordSportsAutoSwitch("m1", t0 + 20_000);
    expect(canAutoSwitchSportsSource("m1", t0 + 30_000)).toBe(false);
    // Another match keeps its own budget.
    expect(canAutoSwitchSportsSource("m2", t0 + 30_000)).toBe(true);
    // First timestamp expires after 5 minutes.
    expect(
      canAutoSwitchSportsSource("m1", t0 + SPORTS_AUTO_SWITCH_WINDOW_MS),
    ).toBe(true);
    resetSportsRecoveryState("m1");
    expect(canAutoSwitchSportsSource("m1", t0 + 30_000)).toBe(true);
  });

  it("tracks per-source re-resolve/tried state and resets on manual switch", () => {
    markSportsSourceReResolved("m1", "ss_alpha");
    markSportsSourceTried("m1", "Beta");
    expect(hasReResolvedSportsSource("m1", "ss_alpha")).toBe(true);
    expect(hasReResolvedSportsSource("m1", "ss_beta")).toBe(false);
    expect(getSportsTriedSourceNames("m1").has("beta")).toBe(true);
    resetSportsRecoveryState("m1");
    expect(hasReResolvedSportsSource("m1", "ss_alpha")).toBe(false);
    expect(getSportsTriedSourceNames("m1").size).toBe(0);
  });

  it("dispatches the manual switch event with the match id", () => {
    const listener = vi.fn();
    window.addEventListener(SPORTS_MANUAL_SWITCH_EVENT, listener);
    try {
      notifySportsManualSwitch("m1");
    } finally {
      window.removeEventListener(SPORTS_MANUAL_SWITCH_EVENT, listener);
    }
    expect(listener).toHaveBeenCalledTimes(1);
    const event = listener.mock.calls[0]?.[0] as CustomEvent<{
      matchId: string | null;
    }>;
    expect(event.detail).toEqual({ matchId: "m1" });
  });
});

describe("pickNextGreenSportsSource", () => {
  it("picks the next green source, skipping current, tried and non-green sources", () => {
    const sources = [
      source("o1", "Orange", "orange"),
      source("g2", "Gamma", "green"),
      source("g1", "Alpha", "green"),
      source("g3", "Beta", "green"),
      source("r1", "Red", "red"),
      source("u1", "Unknown", null),
    ];

    expect(
      pickNextGreenSportsSource(
        sources,
        { id: "g1", name: "Alpha" },
        getSportsTriedSourceNames("m1"),
      )?.name,
    ).toBe("Beta");

    const tried = new Set(["beta"]);
    expect(
      pickNextGreenSportsSource(sources, { id: "g1", name: "Alpha" }, tried)
        ?.name,
    ).toBe("Gamma");

    expect(
      pickNextGreenSportsSource(
        sources,
        { id: "g1", name: "Alpha" },
        new Set(["beta", "gamma"]),
      ),
    ).toBeNull();
  });

  it("prefers a green source with the same language when auto-switching", () => {
    const viSource = (id: string, name: string): SportsStreamSource => ({
      ...source(id, name, "green"),
      language: "vi",
    });
    const enSource = (id: string, name: string): SportsStreamSource => ({
      ...source(id, name, "green"),
      language: "en",
    });
    const sources = [
      enSource("en1", "Alpha"),
      viSource("vi1", "Zulu"),
      viSource("vi2", "Beta"),
    ];
    expect(
      pickNextGreenSportsSource(
        sources,
        { id: "cur", name: "Current", language: "vi" },
        new Set(),
      )?.id,
    ).toBe("vi2");
    expect(
      pickNextGreenSportsSource(
        sources,
        { id: "cur", name: "Current", language: "en" },
        new Set(),
      )?.id,
    ).toBe("en1");
    expect(
      pickNextGreenSportsSource(
        [enSource("en1", "Alpha")],
        { id: "cur", name: "Current", language: "vi" },
        new Set(),
      )?.id,
    ).toBe("en1");
  });

  it("excludes the current source by name even when opaque ids refreshed", () => {
    const sources = [
      source("new-opaque-beta", "Beta", "green"),
      source("new-opaque-alpha", "Alpha", "green"),
    ];
    expect(
      pickNextGreenSportsSource(
        sources,
        { id: "old-opaque-alpha", name: "Alpha" },
        new Set(),
      )?.name,
    ).toBe("Beta");
  });
});
