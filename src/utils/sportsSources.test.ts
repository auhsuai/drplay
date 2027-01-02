import { describe, expect, it } from "vitest";
import {
  isSportsSourcesFetchable,
  resolveSportsSourceLed,
  sortSportsSources,
  SPORTS_MATCH_SOURCES_REFRESH_MS,
  type SportsStreamSource,
} from "./sportsSources";

function source(
  id: string,
  name: string,
  health: SportsStreamSource["health"],
  overrides: Partial<SportsStreamSource> = {},
): SportsStreamSource {
  return {
    id,
    name,
    provider: "footybite",
    health,
    ...overrides,
  };
}

describe("sports source sorting", () => {
  it("sorts green -> orange -> red -> unknown, then name A->Z case-insensitive, then id", () => {
    const input = [
      source("u1", "Unknown", null),
      source("r2", "red B", "red"),
      source("r1", "Red A", "red"),
      source("o1", "orange", "orange"),
      source("g3", "beta", "green"),
      source("g2", "Alpha", "green"),
      source("g1", "alpha", "green"),
      source("g4", "Same", "green"),
      source("g5", "Same", "green"),
    ];
    const sorted = sortSportsSources(input);
    expect(sorted.map((item) => item.id)).toEqual([
      "g2",
      "g1",
      "g3",
      "g4",
      "g5",
      "o1",
      "r1",
      "r2",
      "u1",
    ]);
    // Never mutates the input array (FE defensive sort over Rust output).
    expect(input.map((item) => item.id)).toEqual([
      "u1",
      "r2",
      "r1",
      "o1",
      "g3",
      "g2",
      "g1",
      "g4",
      "g5",
    ]);
  });

  it("sorts Vietnamese green before other green, then orange, red, unknown", () => {
    const sorted = sortSportsSources([
      source("u", "A-unknown", null, { language: "vi" }),
      source("r", "A-red", "red", { language: "vi" }),
      source("o", "A-orange", "orange", { language: "vi" }),
      source("en", "Alpha", "green", { language: "en" }),
      source("vi", "Zulu", "green", { language: "vi" }),
      source("none", "Beta", "green", { language: null }),
    ]);
    expect(sorted.map((item) => item.id)).toEqual([
      "vi",
      "en",
      "none",
      "o",
      "r",
      "u",
    ]);
    expect(sorted[0]?.language).toBe("vi");
  });

  it("treats unknown health strings as the last rank and as red LED", () => {
    const sorted = sortSportsSources([
      source("a", "A", "purple" as unknown as SportsStreamSource["health"]),
      source("b", "B", "red"),
    ]);
    expect(sorted.map((item) => item.id)).toEqual(["b", "a"]);
    expect(resolveSportsSourceLed("green")).toBe("green");
    expect(resolveSportsSourceLed("orange")).toBe("orange");
    expect(resolveSportsSourceLed("red")).toBe("red");
    expect(resolveSportsSourceLed(null)).toBe("red");
    expect(resolveSportsSourceLed(undefined)).toBe("red");
    expect(
      resolveSportsSourceLed(
        "purple" as unknown as SportsStreamSource["health"],
      ),
    ).toBe("red");
  });
});

describe("sports source fetch eligibility", () => {
  const NOW = 1_800_000_000_000;
  const MIN = 60_000;

  it("fetches for live/halftime and upcoming inside the 60m pre-live window only", () => {
    expect(
      isSportsSourcesFetchable({ status: "live", kickoff: NOW }, NOW),
    ).toBe(true);
    expect(
      isSportsSourcesFetchable({ status: "halftime", kickoff: NOW }, NOW),
    ).toBe(true);
    expect(
      isSportsSourcesFetchable(
        { status: "upcoming", kickoff: NOW + 60 * MIN },
        NOW,
      ),
    ).toBe(true);
    expect(
      isSportsSourcesFetchable(
        { status: "upcoming", kickoff: NOW + 60 * MIN + 1 },
        NOW,
      ),
    ).toBe(false);
    expect(
      isSportsSourcesFetchable(
        { status: "upcoming", kickoff: NOW + 24 * 60 * MIN },
        NOW,
      ),
    ).toBe(false);
    expect(
      isSportsSourcesFetchable(
        { status: "finished", kickoff: NOW - 120 * MIN },
        NOW,
      ),
    ).toBe(false);
  });

  it("exposes a 60s refresh interval constant", () => {
    expect(SPORTS_MATCH_SOURCES_REFRESH_MS).toBe(60_000);
  });
});
