import { describe, expect, it } from "vitest";
import {
  competitionIconKey,
  formatSportsCountdown,
  getSportsScoreDisplay,
  getSportsStatusLabelKey,
  getSportsTimeDisplay,
  resolveSportsLed,
  SPORTS_COUNTDOWN_LONG_MS,
  SPORTS_PRELIVE_WINDOW_MS,
} from "./sportsFormat";

const SEC = 1000;
const MIN = 60 * SEC;
const HOUR = 60 * MIN;

describe("sports countdown/time display", () => {
  const kickoff = new Date(2027, 0, 2, 3, 0, 0).getTime();

  it("shows full local date/time when kickoff is more than 12h away", () => {
    const display = getSportsTimeDisplay(
      { status: "upcoming", kickoff },
      kickoff - SPORTS_COUNTDOWN_LONG_MS - 1000,
    );
    expect(display).toEqual({
      kind: "date",
      text: "02/01/2027 · 03:00",
      soon: false,
    });
  });

  it("shows HH:MM:SS countdown within 12h and switches to brand soon under 60m", () => {
    const fiveHours = getSportsTimeDisplay(
      { status: "upcoming", kickoff },
      kickoff - (5 * HOUR + 23 * MIN + 41 * SEC),
    );
    expect(fiveHours).toEqual({
      kind: "countdown",
      text: "05:23:41",
      soon: false,
      remainingMs: 5 * HOUR + 23 * MIN + 41 * SEC,
    });

    const exact12h = getSportsTimeDisplay(
      { status: "upcoming", kickoff },
      kickoff - 12 * HOUR,
    );
    expect(exact12h.kind).toBe("countdown");
    expect(exact12h.text).toBe("12:00:00");

    const soon = getSportsTimeDisplay(
      { status: "upcoming", kickoff },
      kickoff - 30 * MIN,
    );
    expect(soon.kind).toBe("countdown");
    expect(soon.text).toBe("00:30:00");
    expect(soon.soon).toBe(true);

    const notSoon = getSportsTimeDisplay(
      { status: "upcoming", kickoff },
      kickoff - 61 * MIN,
    );
    expect(notSoon.soon).toBe(false);
  });

  it("never shows negative countdown: at/after kickoff it is waiting", () => {
    const atKickoff = getSportsTimeDisplay(
      { status: "upcoming", kickoff },
      kickoff,
    );
    expect(atKickoff.kind).toBe("waiting");
    expect(atKickoff.text).toBe("");
    expect(atKickoff.soon).toBe(true);

    const after = getSportsTimeDisplay(
      { status: "upcoming", kickoff },
      kickoff + 10 * MIN,
    );
    expect(after.kind).toBe("waiting");
    expect(formatSportsCountdown(-5000)).toBe("00:00:00");
  });

  it("shows kickoff local HH:mm for live/halftime and FT for finished matches", () => {
    for (const status of ["live", "halftime"]) {
      expect(getSportsTimeDisplay({ status, kickoff }, kickoff + 5 * MIN)).toEqual(
        { kind: "kickoff", text: "03:00", soon: false },
      );
    }
    expect(
      getSportsTimeDisplay({ status: "finished", kickoff }, kickoff + 5 * MIN),
    ).toEqual({ kind: "finished", text: "FT", soon: false });
  });
});

describe("sports score display", () => {
  it("never shows 0-0 for upcoming matches", () => {
    expect(
      getSportsScoreDisplay({
        status: "upcoming",
        scoreHome: undefined,
        scoreAway: undefined,
      }),
    ).toEqual({ hasScore: false, home: "", away: "", stageLabel: null, clock: null });
    expect(
      getSportsScoreDisplay({
        status: "upcoming",
        scoreHome: 0,
        scoreAway: 0,
      }).hasScore,
    ).toBe(false);
  });

  it("shows live score + clock", () => {
    expect(
      getSportsScoreDisplay({
        status: "live",
        scoreHome: 2,
        scoreAway: 1,
        clock: "67'",
      }),
    ).toEqual({
      hasScore: true,
      home: "2",
      away: "1",
      stageLabel: null,
      clock: "67'",
    });
  });

  it("shows HT for halftime and FT for finished", () => {
    expect(
      getSportsScoreDisplay({ status: "halftime", scoreHome: 1, scoreAway: 0 }),
    ).toMatchObject({ hasScore: true, home: "1", away: "0", stageLabel: "HT" });
    expect(
      getSportsScoreDisplay({ status: "finished", scoreHome: 3, scoreAway: 2 }),
    ).toMatchObject({ hasScore: true, home: "3", away: "2", stageLabel: "FT" });
    expect(
      getSportsScoreDisplay({ status: "finished", scoreHome: 0, scoreAway: 0 }),
    ).toMatchObject({ hasScore: true, home: "0", away: "0", stageLabel: "FT" });
  });

  it("places penalty tallies in parentheses right after the main score", () => {
    const display = getSportsScoreDisplay({
      status: "live",
      phase: "penalties",
      scoreHome: 1,
      scoreAway: 1,
      penaltyHome: 5,
      penaltyAway: 4,
      clock: null,
    });
    expect(display).toEqual({
      hasScore: true,
      home: "1(5)",
      away: "1(4)",
      stageLabel: null,
      clock: null,
    });
  });

  it("ignores extra-time/aggregate/leg fields (no unapproved display format)", () => {
    const display = getSportsScoreDisplay({
      status: "live",
      phase: "extra_time",
      scoreHome: 1,
      scoreAway: 1,
      aggregateHome: 3,
      aggregateAway: 2,
      legLabel: "2nd Leg",
    });
    expect(display).toEqual({
      hasScore: true,
      home: "1",
      away: "1",
      stageLabel: null,
      clock: null,
    });
    expect(JSON.stringify(display)).not.toContain("3");
    expect(JSON.stringify(display)).not.toContain("Leg");
  });

  it("hides the score entirely when live values are missing", () => {
    expect(
      getSportsScoreDisplay({ status: "live", scoreHome: undefined, scoreAway: 1 }),
    ).toEqual({ hasScore: false, home: "", away: "", stageLabel: null, clock: null });
  });
});

describe("sports status metadata labels", () => {
  const kickoff = Date.parse("2027-01-15T12:00:00Z");

  it("maps halftime, live penalties and waiting-to-start", () => {
    expect(
      getSportsStatusLabelKey({ status: "halftime", kickoff }, kickoff + HOUR),
    ).toBe("sports.status.halftime");
    expect(
      getSportsStatusLabelKey(
        { status: "live", phase: "penalties", kickoff },
        kickoff + 2 * HOUR,
      ),
    ).toBe("sports.status.penalties");
    expect(
      getSportsStatusLabelKey({ status: "upcoming", kickoff }, kickoff),
    ).toBe("sports.status.waiting");
    expect(
      getSportsStatusLabelKey({ status: "upcoming", kickoff }, kickoff - MIN),
    ).toBeNull();
    expect(
      getSportsStatusLabelKey({ status: "live", kickoff }, kickoff + 20 * MIN),
    ).toBeNull();
    expect(
      getSportsStatusLabelKey(
        { status: "live", phase: "extra_time", kickoff },
        kickoff + 2 * HOUR,
      ),
    ).toBeNull();
    expect(
      getSportsStatusLabelKey({ status: "finished", kickoff }, kickoff + 3 * HOUR),
    ).toBeNull();
  });
});

describe("sports LED resolution", () => {
  const kickoff = Date.parse("2027-01-15T12:00:00Z");

  it("uses probed health for live/halftime and defaults to red", () => {
    for (const state of ["green", "orange", "red"] as const) {
      expect(
        resolveSportsLed(
          { status: "live", kickoff, health: state },
          kickoff + 30 * MIN,
        ),
      ).toBe(state);
      expect(
        resolveSportsLed(
          { status: "halftime", kickoff, health: state },
          kickoff + 50 * MIN,
        ),
      ).toBe(state);
    }
    expect(
      resolveSportsLed({ status: "live", kickoff }, kickoff + 30 * MIN),
    ).toBe("red");
    expect(
      resolveSportsLed(
        { status: "live", kickoff, health: "purple" },
        kickoff + 30 * MIN,
      ),
    ).toBe("red");
  });

  it("shows red for upcoming matches inside the pre-live window only", () => {
    expect(
      resolveSportsLed(
        { status: "upcoming", kickoff },
        kickoff - SPORTS_PRELIVE_WINDOW_MS,
      ),
    ).toBe("red");
    expect(
      resolveSportsLed(
        { status: "upcoming", kickoff },
        kickoff - SPORTS_PRELIVE_WINDOW_MS - 1000,
      ),
    ).toBeNull();
    expect(
      resolveSportsLed({ status: "upcoming", kickoff }, kickoff - 24 * HOUR),
    ).toBeNull();
    // Past kickoff but provider still says upcoming -> pre-live, red.
    expect(
      resolveSportsLed({ status: "upcoming", kickoff }, kickoff + 5 * MIN),
    ).toBe("red");
  });

  it("shows no LED for finished matches", () => {
    expect(
      resolveSportsLed(
        { status: "finished", kickoff, health: "green" },
        kickoff + 3 * HOUR,
      ),
    ).toBeNull();
  });
});

describe("sports competition icon keys", () => {
  it("uses flags for domestic competitions (no competition icon)", () => {
    expect(competitionIconKey({ countryCode: "gb-eng" })).toBeNull();
    expect(competitionIconKey({ countryCode: "es", competitionType: "league" })).toBeNull();
  });

  it("maps international competition types/keys", () => {
    expect(competitionIconKey({ competitionKey: "ucl", competitionType: "ucl" })).toBe(
      "ucl",
    );
    expect(competitionIconKey({ competitionKey: "uel", competitionType: "uel" })).toBe(
      "uel",
    );
    expect(
      competitionIconKey({ competitionKey: "uecl", competitionType: "uecl" }),
    ).toBe("uecl");
    expect(
      competitionIconKey({
        competitionKey: "fifa_cwc",
        competitionType: "club_world_cup",
      }),
    ).toBe("club_world_cup");
    expect(
      competitionIconKey({
        competitionKey: "fifa_intercontinental",
        competitionType: "intercontinental_cup",
      }),
    ).toBe("intercontinental_cup");
    expect(
      competitionIconKey({
        competitionKey: "uefa_super_cup",
        competitionType: "super_cup",
      }),
    ).toBe("super_cup");
    expect(
      competitionIconKey({ competitionKey: "world_cup", competitionType: "national_team" }),
    ).toBe("national_team");
    expect(
      competitionIconKey({
        competitionKey: "world_cup_qualifiers",
        competitionType: "qualifier",
      }),
    ).toBe("qualifier");
    expect(
      competitionIconKey({
        competitionKey: "international_friendlies",
        competitionType: "friendly",
      }),
    ).toBe("friendly");
    expect(competitionIconKey({ competitionType: "cup" })).toBe("cup");
    expect(competitionIconKey({ competitionKey: "ucl" })).toBe("ucl");
    expect(competitionIconKey({})).toBe("cup");
  });
});
