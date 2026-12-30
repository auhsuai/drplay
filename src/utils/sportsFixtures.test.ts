import { describe, expect, it } from "vitest";
import type { SportsFixtureRow } from "../db/types";
import type { SportsMatch } from "./sportsApi";
import {
  hasActiveSportsMatch,
  hasOverdueUpcomingSportsMatch,
  isSportsFinishedExpired,
  isSportsMatchActive,
  isSportsMatchVisible,
  isSportsUpcomingStale,
  mergeSportsFixtures,
  nextSportsRefreshDelayMs,
  SPORTS_ACTIVE_REFRESH_MS,
  SPORTS_ESTIMATED_FINISH_MS,
  SPORTS_FINISHED_HIDE_MS,
  SPORTS_IDLE_REFRESH_MS,
  SPORTS_STALE_UPCOMING_GRACE_MS,
  sportsRowFinishedAt,
  type SportsMergeResult,
} from "./sportsFixtures";

const ACCOUNT = "me@example.com";
const MIN = 60_000;
const HOUR = 3_600_000;

// Real stable ids produced by the Rust merge for the 2026-12-29 EPL fixtures
// (sha256 of `epl|kickoffUtc|normHome|normAway`, first 16 hex chars).
const SIM_NOW = Date.parse("2026-12-30T03:51:00Z");
const HULL_ID = "b16dc9fb716c9643";
const SPURS_ID = "98ade479f5df72b7";
const EVERTON_ID = "706c056d38d1f9a5";
const COVENTRY_ID = "de56648ff37f9849";
const HULL_KICKOFF = "2026-12-29T19:30:00Z";
const SPURS_KICKOFF = "2026-12-29T19:30:00Z";
const EVERTON_KICKOFF = "2026-12-29T20:15:00Z";
const COVENTRY_KICKOFF = "2026-12-30T19:30:00Z";

function realCachedUpcoming(overrides: Partial<SportsFixtureRow> = {}): SportsFixtureRow[] {
  return [
    row({
      id: HULL_ID,
      homeTeam: "Hull City",
      awayTeam: "Leeds United",
      title: "Hull City vs Leeds United",
      kickoffUtc: HULL_KICKOFF,
      kickoff: Date.parse(HULL_KICKOFF),
      ...overrides,
    }),
    row({
      id: SPURS_ID,
      homeTeam: "Tottenham Hotspur",
      awayTeam: "Brighton & Hove Albion",
      title: "Tottenham Hotspur vs Brighton & Hove Albion",
      kickoffUtc: SPURS_KICKOFF,
      kickoff: Date.parse(SPURS_KICKOFF),
      ...overrides,
    }),
    row({
      id: EVERTON_ID,
      homeTeam: "Everton",
      awayTeam: "Manchester City",
      title: "Everton vs Manchester City",
      kickoffUtc: EVERTON_KICKOFF,
      kickoff: Date.parse(EVERTON_KICKOFF),
      ...overrides,
    }),
  ];
}

function realIncoming(): SportsMatch[] {
  return [
    match({
      id: HULL_ID,
      homeTeam: "Hull City",
      awayTeam: "Leeds United",
      title: "Hull City vs Leeds United",
      kickoffUtc: HULL_KICKOFF,
      status: "finished",
      scoreHome: 0,
      scoreAway: 5,
      estimatedEndedAtUtc: "2026-12-29T21:35:00Z",
    }),
    match({
      id: SPURS_ID,
      homeTeam: "Tottenham Hotspur",
      awayTeam: "Brighton & Hove Albion",
      title: "Tottenham Hotspur vs Brighton & Hove Albion",
      kickoffUtc: SPURS_KICKOFF,
      status: "finished",
      scoreHome: 1,
      scoreAway: 1,
      estimatedEndedAtUtc: "2026-12-29T21:35:00Z",
    }),
    match({
      id: EVERTON_ID,
      homeTeam: "Everton",
      awayTeam: "Manchester City",
      title: "Everton vs Manchester City",
      kickoffUtc: EVERTON_KICKOFF,
      status: "finished",
      scoreHome: 0,
      scoreAway: 0,
      estimatedEndedAtUtc: "2026-12-29T22:20:00Z",
    }),
    match({
      id: COVENTRY_ID,
      homeTeam: "Coventry City",
      awayTeam: "Brentford",
      title: "Coventry City vs Brentford",
      kickoffUtc: COVENTRY_KICKOFF,
      status: "upcoming",
    }),
  ];
}

function match(overrides: Partial<SportsMatch> = {}): SportsMatch {
  return {
    id: "m1",
    leagueKey: "epl",
    leagueName: "Premier League",
    countryCode: "gb-eng",
    competitionType: "league",
    homeTeam: "Home FC",
    awayTeam: "Away FC",
    title: "Home FC vs Away FC",
    kickoffUtc: "2027-01-15T12:00:00Z",
    status: "upcoming",
    sources: ["espn"],
    ...overrides,
  };
}

function row(overrides: Partial<SportsFixtureRow> = {}): SportsFixtureRow {
  return {
    accountId: ACCOUNT,
    id: "m1",
    kickoff: Date.parse("2027-01-15T12:00:00Z"),
    leagueKey: "epl",
    leagueName: "Premier League",
    homeTeam: "Home FC",
    awayTeam: "Away FC",
    title: "Home FC vs Away FC",
    kickoffUtc: "2027-01-15T12:00:00Z",
    status: "upcoming",
    sources: ["espn"],
    updatedAt: 100,
    ...overrides,
  };
}

function merge(
  existing: SportsFixtureRow[],
  incoming: SportsMatch[],
  now: number,
): SportsMergeResult {
  return mergeSportsFixtures(ACCOUNT, existing, incoming, now);
}

describe("sports fixtures merge", () => {
  it("fills team identity fields into an old cached row without losing state or duplicating", () => {
    const finishedAt = Date.parse("2026-12-30T21:30:00Z");
    const oldCache = row({
      id: COVENTRY_ID,
      homeTeam: "Coventry City",
      awayTeam: "Brentford",
      title: "Coventry City vs Brentford",
      kickoffUtc: COVENTRY_KICKOFF,
      kickoff: Date.parse(COVENTRY_KICKOFF),
      status: "finished",
      scoreHome: 2,
      scoreAway: 1,
      finishedAt,
      estimatedEndedAtUtc: "2026-12-30T21:35:00Z",
      health: "green",
      healthCheckedAt: 999,
      updatedAt: 100,
    });
    expect(oldCache.homeTeamLogo).toBeUndefined();
    const incoming = match({
      id: COVENTRY_ID,
      homeTeam: "Coventry City",
      awayTeam: "Brentford",
      title: "Coventry City vs Brentford",
      kickoffUtc: COVENTRY_KICKOFF,
      status: "finished",
      scoreHome: 2,
      scoreAway: 1,
      estimatedEndedAtUtc: "2026-12-30T21:35:00Z",
      homeTeamId: "388",
      homeTeamAbbr: "COV",
      homeTeamLogo: "https://a.espncdn.com/i/teamlogos/soccer/500/388.png",
      homeTeamKind: "club",
      awayTeamId: "337",
      awayTeamAbbr: "BRE",
      awayTeamLogo: "https://a.espncdn.com/i/teamlogos/soccer/500/337.png",
      awayTeamKind: "club",
    });
    const now = Date.parse("2026-12-30T21:40:00Z");
    const first = merge([oldCache], [incoming], now);
    expect(first.rows).toHaveLength(1);
    expect(first.deleteKeys).toEqual([]);
    expect(first.rows[0]).toMatchObject({
      id: COVENTRY_ID,
      status: "finished",
      scoreHome: 2,
      scoreAway: 1,
      finishedAt,
      estimatedEndedAtUtc: "2026-12-30T21:35:00Z",
      homeTeamId: "388",
      homeTeamAbbr: "COV",
      homeTeamLogo: "https://a.espncdn.com/i/teamlogos/soccer/500/388.png",
      homeTeamKind: "club",
      awayTeamId: "337",
      awayTeamAbbr: "BRE",
      awayTeamLogo: "https://a.espncdn.com/i/teamlogos/soccer/500/337.png",
      awayTeamKind: "club",
      health: "green",
      healthCheckedAt: 999,
      updatedAt: now,
    });
    // A later refresh that keeps the same data is idempotent and keeps finishedAt.
    const again = merge(first.rows, [incoming], now + 60_000);
    expect(again.rows).toHaveLength(1);
    expect(again.rows[0]?.finishedAt).toBe(finishedAt);
    expect(again.rows[0]?.homeTeamLogo).toBe(
      "https://a.espncdn.com/i/teamlogos/soccer/500/388.png",
    );
    // A refresh from a provider without team identity keeps the cached logos.
    const sparse = merge(
      again.rows,
      [
        match({
          id: COVENTRY_ID,
          homeTeam: "Coventry City",
          awayTeam: "Brentford",
          title: "Coventry City vs Brentford",
          kickoffUtc: COVENTRY_KICKOFF,
          status: "finished",
          scoreHome: 2,
          scoreAway: 1,
          estimatedEndedAtUtc: "2026-12-30T21:35:00Z",
        }),
      ],
      now + 120_000,
    );
    expect(sparse.rows).toHaveLength(1);
    expect(sparse.rows[0]?.homeTeamLogo).toBe(
      "https://a.espncdn.com/i/teamlogos/soccer/500/388.png",
    );
    expect(sparse.rows[0]?.awayTeamKind).toBe("club");
    // Finished hide policy is unchanged: still visible then hidden 30m later.
    const finishedRow = again.rows[0];
    expect(finishedRow).toBeDefined();
    if (finishedRow !== undefined) {
      expect(
        isSportsFinishedExpired(
          finishedRow,
          finishedAt + SPORTS_FINISHED_HIDE_MS - 1,
        ),
      ).toBe(false);
      expect(
        isSportsFinishedExpired(
          finishedRow,
          finishedAt + SPORTS_FINISHED_HIDE_MS,
        ),
      ).toBe(true);
    }
  });

  it("merges incoming metadata and preserves health fields across refreshes", () => {
    const existing = row({
      status: "live",
      clock: "10'",
      scoreHome: 0,
      scoreAway: 0,
      health: "green",
      healthReason: "ok",
      healthCheckedAt: 111,
    });
    const incoming = match({
      status: "live",
      clock: "34'",
      scoreHome: 1,
      scoreAway: 0,
      headline: "Late drama at the ground",
    });
    const result = merge([existing], [incoming], 5000);
    expect(result.deleteKeys).toEqual([]);
    expect(result.halftimeTransitions).toEqual([]);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]).toMatchObject({
      id: "m1",
      status: "live",
      clock: "34'",
      scoreHome: 1,
      scoreAway: 0,
      health: "green",
      healthReason: "ok",
      healthCheckedAt: 111,
      headline: "Late drama at the ground",
      updatedAt: 5000,
    });
    expect(result.rows[0]?.finishedAt).toBeUndefined();
  });

  it("records finishedAt=now on the live/halftime -> finished transition", () => {
    const live = row({ status: "live" });
    const finished = match({
      status: "finished",
      scoreHome: 2,
      scoreAway: 1,
      estimatedEndedAtUtc: "2027-01-15T14:05:00Z",
    });
    const result = merge([live], [finished], 9999);
    expect(result.rows[0]?.finishedAt).toBe(9999);
    expect(result.rows[0]?.status).toBe("finished");

    const halftime = row({ status: "halftime", id: "m2" });
    const finished2 = match({
      id: "m2",
      status: "finished",
      estimatedEndedAtUtc: "2027-01-15T14:05:00Z",
    });
    const result2 = merge([halftime], [finished2], 7777);
    expect(result2.rows[0]?.finishedAt).toBe(7777);
  });

  it("keeps an existing finishedAt when the match stays finished", () => {
    const existing = row({ status: "finished", finishedAt: 1000 });
    const incoming = match({
      status: "finished",
      estimatedEndedAtUtc: "2027-01-15T14:05:00Z",
    });
    const result = merge([existing], [incoming], 1000 + 10 * MIN);
    expect(result.rows[0]?.finishedAt).toBe(1000);
  });

  it("falls back to estimatedEndedAtUtc, then kickoff+125m, for first-seen finished", () => {
    const now = Date.parse("2027-01-15T14:10:00Z");
    const estimated = Date.parse("2027-01-15T13:55:00Z");
    const first = merge(
      [],
      [
        match({
          status: "finished",
          estimatedEndedAtUtc: "2027-01-15T13:55:00Z",
        }),
      ],
      now,
    );
    expect(first.rows[0]?.finishedAt).toBe(estimated);

    const kickoff = Date.parse("2027-01-15T12:00:00Z");
    const second = merge([], [match({ status: "finished" })], now);
    expect(second.rows[0]?.finishedAt).toBe(
      kickoff + SPORTS_ESTIMATED_FINISH_MS,
    );
  });

  it("hides finished matches after 30 minutes and exposes the fallback estimate", () => {
    const finishedRow = row({
      status: "finished",
      kickoff: Date.parse("2027-01-15T12:00:00Z"),
    });
    const est = Date.parse("2027-01-15T12:00:00Z") + SPORTS_ESTIMATED_FINISH_MS;
    expect(sportsRowFinishedAt(finishedRow)).toBe(est);
    expect(isSportsFinishedExpired(finishedRow, est + 29 * MIN)).toBe(false);
    expect(isSportsMatchVisible(finishedRow, est + 29 * MIN)).toBe(true);
    expect(isSportsFinishedExpired(finishedRow, est + 30 * MIN)).toBe(true);
    expect(isSportsMatchVisible(finishedRow, est + 30 * MIN)).toBe(false);
    expect(isSportsFinishedExpired(finishedRow, est + 2 * HOUR)).toBe(true);
  });

  it("keeps live/halftime/upcoming rows visible regardless of kickoff age", () => {
    const now = Date.parse("2027-01-15T20:00:00Z");
    expect(isSportsMatchVisible(row({ status: "upcoming" }), now)).toBe(true);
    expect(isSportsMatchVisible(row({ status: "live" }), now)).toBe(true);
    expect(isSportsMatchVisible(row({ status: "halftime" }), now)).toBe(true);
  });

  it("drops expired finished incoming rows and deletes expired cached rows", () => {
    const now = Date.parse("2027-01-15T20:00:00Z");
    const expiredExisting = row({
      id: "old",
      status: "finished",
      finishedAt: now - SPORTS_FINISHED_HIDE_MS - 1,
    });
    const recentExisting = row({
      id: "recent",
      status: "finished",
      finishedAt: now - 10 * MIN,
    });
    const missingUpcoming = row({
      id: "still-cached",
      status: "upcoming",
      kickoff: now + 2 * HOUR,
    });
    const incomingExpired = match({
      id: "new-old",
      status: "finished",
      kickoffUtc: "2027-01-15T10:00:00Z",
      estimatedEndedAtUtc: "2027-01-15T12:05:00Z",
    });
    const result = merge(
      [expiredExisting, recentExisting, missingUpcoming],
      [incomingExpired],
      now,
    );
    expect(result.deleteKeys).toEqual([[ACCOUNT, "old"]]);
    expect(result.rows.map((entry) => entry.id).sort()).toEqual([
      "recent",
      "still-cached",
    ]);
    expect(result.rows.some((entry) => entry.id === "new-old")).toBe(false);
  });

  it("reports halftime transitions only when the cached status was not halftime", () => {
    const halftime = match({ status: "halftime", scoreHome: 1, scoreAway: 0 });
    const fromLive = merge([row({ status: "live" })], [halftime], 5000);
    expect(fromLive.halftimeTransitions.map((m) => m.id)).toEqual(["m1"]);
    const fromUpcoming = merge([row({ status: "upcoming" })], [halftime], 5000);
    expect(fromUpcoming.halftimeTransitions.map((m) => m.id)).toEqual(["m1"]);
    const alreadyHalftime = merge([row({ status: "halftime" })], [halftime], 5000);
    expect(alreadyHalftime.halftimeTransitions).toEqual([]);
    const firstSeen = merge([], [halftime], 5000);
    expect(firstSeen.halftimeTransitions).toEqual([]);
  });

  it("dedupes duplicate incoming ids (last one wins)", () => {
    const first = match({ status: "upcoming", title: "Old" });
    const second = match({ status: "live", title: "New", scoreHome: 1 });
    const result = merge([], [first, second], 5000);
    expect(result.rows).toHaveLength(1);
    expect(result.rows[0]?.title).toBe("New");
    expect(result.rows[0]?.status).toBe("live");
  });

  it("reconciles stale cached upcoming EPL rows to finished with real scores and is idempotent", () => {
    const first = merge(realCachedUpcoming(), realIncoming(), SIM_NOW);
    expect(first.deleteKeys).toEqual([]);
    const byId = new Map(first.rows.map((entry) => [entry.id, entry]));
    expect(first.rows).toHaveLength(4);
    expect(byId.get(HULL_ID)).toMatchObject({
      status: "finished",
      scoreHome: 0,
      scoreAway: 5,
      finishedAt: SIM_NOW,
      updatedAt: SIM_NOW,
    });
    expect(byId.get(SPURS_ID)).toMatchObject({
      status: "finished",
      scoreHome: 1,
      scoreAway: 1,
      finishedAt: SIM_NOW,
    });
    expect(byId.get(EVERTON_ID)).toMatchObject({
      status: "finished",
      scoreHome: 0,
      scoreAway: 0,
      finishedAt: SIM_NOW,
    });
    for (const id of [HULL_ID, SPURS_ID, EVERTON_ID]) {
      const entry = byId.get(id);
      if (entry === undefined) throw new Error(`missing merged row ${id}`);
      expect(entry.status).toBe("finished");
      expect(isSportsMatchVisible(entry, SIM_NOW)).toBe(true);
    }
    const coventry = byId.get(COVENTRY_ID);
    expect(coventry).toMatchObject({ status: "upcoming" });
    expect(coventry?.scoreHome).toBeUndefined();
    expect(coventry?.finishedAt).toBeUndefined();

    // Repeated refresh cycles: no duplicates, finishedAt preserved, no revert.
    const second = merge(first.rows, realIncoming(), SIM_NOW + 60_000);
    expect(second.deleteKeys).toEqual([]);
    expect(second.rows).toHaveLength(4);
    const byId2 = new Map(second.rows.map((entry) => [entry.id, entry]));
    for (const id of [HULL_ID, SPURS_ID, EVERTON_ID]) {
      expect(byId2.get(id)).toMatchObject({
        status: "finished",
        finishedAt: SIM_NOW,
      });
    }
    expect(byId2.get(COVENTRY_ID)?.status).toBe("upcoming");
  });

  it("keeps live cached rows live and never synthesizes them as finished", () => {
    const liveExisting = row({
      id: "live-1",
      status: "live",
      kickoff: Date.parse("2027-01-15T12:00:00Z"),
      scoreHome: 1,
      scoreAway: 0,
    });
    const liveIncoming = match({
      id: "live-1",
      status: "live",
      scoreHome: 1,
      scoreAway: 0,
      clock: "55'",
    });
    const updated = merge([liveExisting], [liveIncoming], SIM_NOW);
    expect(updated.rows).toHaveLength(1);
    expect(updated.rows[0]).toMatchObject({
      status: "live",
      scoreHome: 1,
      scoreAway: 0,
      clock: "55'",
    });
    expect(updated.rows[0]?.finishedAt).toBeUndefined();

    // Absent from incoming: live rows stay live (no status synthesis).
    const absent = merge([liveExisting], [], SIM_NOW + 48 * HOUR);
    expect(absent.deleteKeys).toEqual([]);
    expect(absent.rows[0]?.status).toBe("live");
    expect(absent.rows[0]?.finishedAt).toBeUndefined();
  });

  it("deletes cached upcoming rows absent from incoming past the stale grace without marking finished", () => {
    const now = SIM_NOW;
    const staleOld = row({
      id: "stale-old",
      status: "upcoming",
      kickoff: now - SPORTS_STALE_UPCOMING_GRACE_MS - 1,
    });
    const boundary = row({
      id: "stale-boundary",
      status: "upcoming",
      kickoff: now - SPORTS_STALE_UPCOMING_GRACE_MS,
    });
    const recent = row({
      id: "recent-upcoming",
      status: "upcoming",
      kickoff: now - HOUR,
    });
    const postponedOld = row({
      id: "postponed-old",
      status: "upcoming",
      kickoff: now - SPORTS_STALE_UPCOMING_GRACE_MS - 2 * HOUR,
    });
    const postponedRecent = row({
      id: "postponed-recent",
      status: "upcoming",
      kickoff: now - 2 * HOUR,
    });
    const result = merge(
      [staleOld, boundary, recent, postponedOld, postponedRecent],
      [],
      now,
    );
    expect(result.deleteKeys).toEqual([
      [ACCOUNT, "stale-old"],
      [ACCOUNT, "postponed-old"],
    ]);
    expect(result.rows.map((entry) => entry.id).sort()).toEqual([
      "postponed-recent",
      "recent-upcoming",
      "stale-boundary",
    ]);
    for (const entry of result.rows) {
      expect(entry.status).toBe("upcoming");
      expect(entry.finishedAt).toBeUndefined();
    }
  });

  it("flags cached overdue upcoming rows for reconcile and stale-grace cleanup", () => {
    const now = SIM_NOW;
    expect(isSportsUpcomingStale(row({ status: "upcoming", kickoff: now - 25 * HOUR }), now)).toBe(true);
    expect(isSportsUpcomingStale(row({ status: "upcoming", kickoff: now - 2 * HOUR }), now)).toBe(false);
    expect(isSportsUpcomingStale(row({ status: "finished", kickoff: now - 25 * HOUR }), now)).toBe(false);

    expect(
      hasOverdueUpcomingSportsMatch(
        [row({ status: "upcoming", kickoff: now - 8 * HOUR })],
        now,
      ),
    ).toBe(true);
    expect(
      hasOverdueUpcomingSportsMatch(
        [row({ status: "upcoming", kickoff: now - 150 * MIN })],
        now,
      ),
    ).toBe(false);
    expect(
      hasOverdueUpcomingSportsMatch(
        [row({ status: "upcoming", kickoff: now + HOUR })],
        now,
      ),
    ).toBe(false);
    expect(
      hasOverdueUpcomingSportsMatch(
        [row({ status: "live", kickoff: now - 8 * HOUR })],
        now,
      ),
    ).toBe(false);
  });
});

describe("sports active window + scheduler delay", () => {
  const now = Date.parse("2027-01-15T12:00:00Z");

  it("treats live/halftime and kickoff within [-60m, +150m] as active", () => {
    expect(
      isSportsMatchActive(row({ status: "live", kickoff: now - 5 * HOUR }), now),
    ).toBe(true);
    expect(isSportsMatchActive(row({ status: "halftime", kickoff: now }), now)).toBe(
      true,
    );
    expect(
      isSportsMatchActive(row({ status: "upcoming", kickoff: now + 60 * MIN }), now),
    ).toBe(true);
    expect(
      isSportsMatchActive(row({ status: "upcoming", kickoff: now + 61 * MIN }), now),
    ).toBe(false);
    expect(
      isSportsMatchActive(row({ status: "upcoming", kickoff: now - 150 * MIN }), now),
    ).toBe(true);
    expect(
      isSportsMatchActive(row({ status: "finished", kickoff: now - 151 * MIN }), now),
    ).toBe(false);
  });

  it("picks 60s while active and 10 minutes while idle", () => {
    expect(
      hasActiveSportsMatch(
        [row({ status: "live", kickoff: now - 30 * MIN })],
        now,
      ),
    ).toBe(true);
    expect(nextSportsRefreshDelayMs([], now)).toBe(SPORTS_IDLE_REFRESH_MS);
    expect(
      nextSportsRefreshDelayMs(
        [row({ status: "live", kickoff: now - 30 * MIN })],
        now,
      ),
    ).toBe(SPORTS_ACTIVE_REFRESH_MS);
    // Idle but a cached match enters the T-60m window in 3 minutes: wake then.
    expect(
      nextSportsRefreshDelayMs(
        [row({ status: "upcoming", kickoff: now + 63 * MIN })],
        now,
      ),
    ).toBe(3 * MIN);
    // Far-away match: stay on the idle cadence.
    expect(
      nextSportsRefreshDelayMs(
        [row({ status: "upcoming", kickoff: now + 24 * HOUR })],
        now,
      ),
    ).toBe(SPORTS_IDLE_REFRESH_MS);
  });

  it("keeps 60s cadence for a cached upcoming row overdue past kickoff", () => {
    expect(
      nextSportsRefreshDelayMs(
        [row({ status: "upcoming", kickoff: now - 8 * HOUR })],
        now,
      ),
    ).toBe(SPORTS_ACTIVE_REFRESH_MS);
  });
});
