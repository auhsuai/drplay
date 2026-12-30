// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./sportsApi", () => ({
  sportsListMatches: vi.fn(),
  sportsProbeHealth: vi.fn(),
}));
vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("./simpleToast", () => ({ showInfoToast: vi.fn() }));

import { db } from "../db/db";
import type { SportsFixtureRow } from "../db/types";
import { captureError } from "./errorLog";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  sportsListMatches,
  sportsProbeHealth,
  type SportsHealth,
  type SportsListResult,
  type SportsMatch,
} from "./sportsApi";
import {
  SPORTS_HEALTH_PROBE_CONCURRENCY,
  SPORTS_HEALTH_PROBE_INTERVAL_MS,
  __resetSportsRefreshForTests,
  ensureSportsFresh,
  isSportsCacheStale,
  probeSportsHealth,
  runSportsRefreshCycle,
  SPORTS_CACHE_TTL_MS,
} from "./sportsRefresh";
import { SPORTS_FIXTURES_SCOPE } from "./sportsIndex";
import { __resetSportsNotificationForTests } from "./sportsNotification";

const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "me@example.com";
const mockedList = vi.mocked(sportsListMatches);
const mockedProbe = vi.mocked(sportsProbeHealth);
const mockedCapture = vi.mocked(captureError);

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

function result(matches: SportsMatch[]): SportsListResult {
  return { matches, sourcesOk: ["espn"], sourcesFailed: [] };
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
    status: "live",
    sources: ["espn"],
    updatedAt: 1,
    ...overrides,
  };
}

const health = (state: SportsHealth["state"]): SportsHealth => ({
  state,
  reason: `${state}_reason`,
  checkedAt: "2027-01-15T12:30:00Z",
});

beforeEach(async () => {
  vi.clearAllMocks();
  await Dexie.delete(DB_NAME);
  localStorage.clear();
  __resetSportsRefreshForTests();
  __resetSportsNotificationForTests();
  setHhpandaGateEnabled(true);
});

afterEach(async () => {
  vi.useRealTimers();
  await Dexie.delete(DB_NAME);
  localStorage.clear();
  __resetSportsRefreshForTests();
  __resetSportsNotificationForTests();
});

describe("ensureSportsFresh", () => {
  it("does nothing while the shared gate is off", async () => {
    setHhpandaGateEnabled(false);
    const res = await ensureSportsFresh(ACCOUNT, { force: true });
    expect(res).toMatchObject({ ok: true, fetched: false });
    expect(mockedList).not.toHaveBeenCalled();
  });

  it("fetches, merges into Dexie and records the sync timestamp", async () => {
    mockedList.mockResolvedValue(
      result([
        match({ id: "m1", status: "live", scoreHome: 1 }),
        match({
          id: "m2",
          status: "halftime",
          scoreHome: 0,
          kickoffUtc: "2027-01-15T11:00:00Z",
        }),
      ]),
    );
    const res = await ensureSportsFresh(ACCOUNT, {
      force: true,
      now: 10_000,
    });
    expect(res).toMatchObject({ ok: true, fetched: true });
    const rows = await db.sportsFixtures
      .where("accountId")
      .equals(ACCOUNT)
      .toArray();
    expect(rows.map((entry) => entry.id).sort()).toEqual(["m1", "m2"]);
    const sync = await db.sportsSync.get([ACCOUNT, SPORTS_FIXTURES_SCOPE]);
    expect(sync?.lastSyncedAt).toBe(10_000);
    expect(await db.sportsSync.count()).toBe(1);
  });

  it("uses the TTL unless forced and dedupes concurrent in-flight refreshes", async () => {
    let resolveList: ((value: SportsListResult) => void) | undefined;
    mockedList.mockImplementation(
      () =>
        new Promise<SportsListResult>((resolve) => {
          resolveList = resolve;
        }),
    );
    const first = ensureSportsFresh(ACCOUNT, { now: 1000 });
    const second = ensureSportsFresh(ACCOUNT, { now: 1000 });
    await vi.waitFor(() => {
      expect(mockedList).toHaveBeenCalledTimes(1);
    });
    resolveList?.(result([match()]));
    await Promise.all([first, second]);

    // Fresh cache: no second fetch before the TTL.
    mockedList.mockResolvedValue(result([match()]));
    const cached = await ensureSportsFresh(ACCOUNT, {
      now: 1000 + SPORTS_CACHE_TTL_MS,
    });
    expect(cached).toMatchObject({ ok: true, fetched: false });
    expect(mockedList).toHaveBeenCalledTimes(1);

    const stale = await ensureSportsFresh(ACCOUNT, {
      now: 1000 + SPORTS_CACHE_TTL_MS + 1,
    });
    expect(stale).toMatchObject({ ok: true, fetched: true });
    expect(mockedList).toHaveBeenCalledTimes(2);

    const forced = await ensureSportsFresh(ACCOUNT, { force: true, now: 2000 });
    expect(forced).toMatchObject({ ok: true, fetched: true });
    expect(mockedList).toHaveBeenCalledTimes(3);
  });

  it("isSportsCacheStale respects the TTL boundary", () => {
    expect(isSportsCacheStale(null, 1000)).toBe(true);
    expect(isSportsCacheStale({ lastSyncedAt: 1000 }, 1000)).toBe(false);
    expect(
      isSportsCacheStale({ lastSyncedAt: 1000 }, 1000 + SPORTS_CACHE_TTL_MS),
    ).toBe(false);
    expect(
      isSportsCacheStale(
        { lastSyncedAt: 1000 },
        1000 + SPORTS_CACHE_TTL_MS + 1,
      ),
    ).toBe(true);
  });

  it("keeps the cached rows and logs a classified warning when fetch fails", async () => {
    mockedList.mockResolvedValueOnce(result([match()]));
    await ensureSportsFresh(ACCOUNT, { force: true, now: 1000 });
    mockedList.mockRejectedValueOnce({ kind: "timeout" });
    const failed = await ensureSportsFresh(ACCOUNT, {
      force: true,
      now: 2000,
    });
    expect(failed).toMatchObject({ ok: false, fetched: false });
    expect(mockedCapture).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "sportsRefresh",
        message: "sports-refresh-failed: timeout",
      }),
    );
    expect(await db.sportsFixtures.count()).toBe(1);
  });

  it("discards a response that arrives after the gate was turned off", async () => {
    let resolveList: ((value: SportsListResult) => void) | undefined;
    mockedList.mockImplementation(
      () =>
        new Promise<SportsListResult>((resolve) => {
          resolveList = resolve;
        }),
    );
    const pending = ensureSportsFresh(ACCOUNT, { force: true, now: 1000 });
    await vi.waitFor(() => {
      expect(mockedList).toHaveBeenCalledTimes(1);
    });
    setHhpandaGateEnabled(false);
    resolveList?.(result([match()]));
    const res = await pending;
    expect(res).toMatchObject({ ok: true, fetched: false });
    expect(await db.sportsFixtures.count()).toBe(0);
  });

  it("bypasses a fresh TTL when cached upcoming rows are overdue (startup reopen)", async () => {
    const now = Date.parse("2026-12-30T03:51:00Z");
    const hullId = "b16dc9fb716c9643";
    const spursId = "98ade479f5df72b7";
    const evertonId = "706c056d38d1f9a5";
    await db.sportsFixtures.bulkPut([
      row({
        id: hullId,
        status: "upcoming",
        homeTeam: "Hull City",
        awayTeam: "Leeds United",
        title: "Hull City vs Leeds United",
        kickoffUtc: "2026-12-29T19:30:00Z",
        kickoff: Date.parse("2026-12-29T19:30:00Z"),
      }),
      row({
        id: spursId,
        status: "upcoming",
        homeTeam: "Tottenham Hotspur",
        awayTeam: "Brighton & Hove Albion",
        title: "Tottenham Hotspur vs Brighton & Hove Albion",
        kickoffUtc: "2026-12-29T19:30:00Z",
        kickoff: Date.parse("2026-12-29T19:30:00Z"),
      }),
      row({
        id: evertonId,
        status: "upcoming",
        homeTeam: "Everton",
        awayTeam: "Manchester City",
        title: "Everton vs Manchester City",
        kickoffUtc: "2026-12-29T20:15:00Z",
        kickoff: Date.parse("2026-12-29T20:15:00Z"),
      }),
    ]);
    // Fresh sync stamp: the 60s TTL alone would skip the first startup fetch.
    await db.sportsSync.put({
      accountId: ACCOUNT,
      scope: SPORTS_FIXTURES_SCOPE,
      lastSyncedAt: now - 5_000,
      cursor: null,
      updatedAt: now - 5_000,
    });
    mockedList.mockResolvedValue(
      result([
        match({
          id: hullId,
          status: "finished",
          homeTeam: "Hull City",
          awayTeam: "Leeds United",
          title: "Hull City vs Leeds United",
          kickoffUtc: "2026-12-29T19:30:00Z",
          scoreHome: 0,
          scoreAway: 5,
        }),
        match({
          id: spursId,
          status: "finished",
          homeTeam: "Tottenham Hotspur",
          awayTeam: "Brighton & Hove Albion",
          title: "Tottenham Hotspur vs Brighton & Hove Albion",
          kickoffUtc: "2026-12-29T19:30:00Z",
          scoreHome: 1,
          scoreAway: 1,
        }),
        match({
          id: evertonId,
          status: "finished",
          homeTeam: "Everton",
          awayTeam: "Manchester City",
          title: "Everton vs Manchester City",
          kickoffUtc: "2026-12-29T20:15:00Z",
          scoreHome: 0,
          scoreAway: 0,
        }),
      ]),
    );
    const res = await ensureSportsFresh(ACCOUNT, { now });
    expect(res).toMatchObject({ ok: true, fetched: true });
    expect(mockedList).toHaveBeenCalledTimes(1);
    const rows = await db.sportsFixtures
      .where("accountId")
      .equals(ACCOUNT)
      .toArray();
    expect(rows).toHaveLength(3);
    expect(rows.every((entry) => entry.status === "finished")).toBe(true);
    expect(rows.find((entry) => entry.id === hullId)).toMatchObject({
      scoreHome: 0,
      scoreAway: 5,
      finishedAt: now,
    });
    expect(rows.find((entry) => entry.id === spursId)).toMatchObject({
      scoreHome: 1,
      scoreAway: 1,
      finishedAt: now,
    });
    expect(rows.find((entry) => entry.id === evertonId)).toMatchObject({
      scoreHome: 0,
      scoreAway: 0,
      finishedAt: now,
    });
  });

  it("returns halftime transitions and notifies once", async () => {
    await db.sportsFixtures.put(row({ status: "live" }));
    mockedList.mockResolvedValue(
      result([match({ status: "halftime", scoreHome: 1 })]),
    );
    const res = await ensureSportsFresh(ACCOUNT, { force: true, now: 5000 });
    expect(res.halftimeTransitions.map((m) => m.id)).toEqual(["m1"]);

    // Next cycle still halftime: no new transition.
    mockedList.mockResolvedValue(result([match({ status: "halftime", scoreHome: 1 })]));
    const res2 = await ensureSportsFresh(ACCOUNT, { force: true, now: 6000 });
    expect(res2.halftimeTransitions).toEqual([]);
  });
});

describe("probeSportsHealth", () => {
  it("only probes live/halftime rows and persists health", async () => {
    await db.sportsFixtures.bulkPut([
      row({ id: "live", status: "live" }),
      row({ id: "ht", status: "halftime" }),
      row({ id: "up", status: "upcoming" }),
      row({ id: "fin", status: "finished", finishedAt: 1 }),
    ]);
    mockedProbe.mockImplementation((id) =>
      Promise.resolve(health(id === "live" ? "green" : "orange")),
    );
    const rows = await db.sportsFixtures.where("accountId").equals(ACCOUNT).toArray();
    const res = await probeSportsHealth(ACCOUNT, rows, { now: 1000 });
    expect(res).toMatchObject({ ok: true, probed: 2 });
    expect(mockedProbe.mock.calls.map((call) => call[0]).sort()).toEqual([
      "ht",
      "live",
    ]);
    const live = await db.sportsFixtures.get([ACCOUNT, "live"]);
    expect(live).toMatchObject({
      health: "green",
      healthReason: "green_reason",
      healthCheckedAt: Date.parse("2027-01-15T12:30:00Z"),
      updatedAt: 1000,
    });
    const ht = await db.sportsFixtures.get([ACCOUNT, "ht"]);
    expect(ht?.health).toBe("orange");
    const upcoming = await db.sportsFixtures.get([ACCOUNT, "up"]);
    expect(upcoming?.health).toBeUndefined();
  });

  it("passes footybiteUrl through and throttles repeated probes", async () => {
    const live = row({
      id: "live",
      status: "live",
      footybiteUrl: "https://footybite.gd/a/b",
    });
    mockedProbe.mockResolvedValue(health("red"));
    await probeSportsHealth(ACCOUNT, [live], { now: 1000 });
    expect(mockedProbe).toHaveBeenCalledWith(
      "live",
      "https://footybite.gd/a/b",
    );
    await probeSportsHealth(ACCOUNT, [live], { now: 1000 + 1000 });
    expect(mockedProbe).toHaveBeenCalledTimes(1);
    await probeSportsHealth(ACCOUNT, [live], {
      now: 1000 + SPORTS_HEALTH_PROBE_INTERVAL_MS,
    });
    expect(mockedProbe).toHaveBeenCalledTimes(2);
    // force bypasses the throttle (manual refresh).
    await probeSportsHealth(ACCOUNT, [live], { now: 1500, force: true });
    expect(mockedProbe).toHaveBeenCalledTimes(3);
  });

  it("bounds concurrency and keeps going after an individual probe failure", async () => {
    const liveRows = Array.from({ length: 5 }, (_, index) =>
      row({ id: `live-${String(index)}`, status: "live" }),
    );
    await db.sportsFixtures.bulkPut(liveRows);
    let inFlight = 0;
    let peak = 0;
    mockedProbe.mockImplementation(async (id) => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
      if (id === "live-2") {
        throw Object.assign(new Error("probe failed"), { kind: "command" });
      }
      return health("green");
    });
    const res = await probeSportsHealth(ACCOUNT, liveRows, {
      now: 1000,
      force: true,
    });
    expect(peak).toBeLessThanOrEqual(SPORTS_HEALTH_PROBE_CONCURRENCY);
    expect(mockedProbe).toHaveBeenCalledTimes(5);
    expect(res.probed).toBe(4);
    expect(res.ok).toBe(false);
    expect(mockedCapture).toHaveBeenCalledWith(
      expect.objectContaining({
        level: "warn",
        source: "sportsRefresh",
        message: "sports-health-probe-failed: command",
      }),
    );
  });

  it("does nothing when the gate is off", async () => {
    setHhpandaGateEnabled(false);
    mockedProbe.mockResolvedValue(health("green"));
    const res = await probeSportsHealth(
      ACCOUNT,
      [row({ status: "live" })],
      { now: 1000, force: true },
    );
    expect(res).toMatchObject({ ok: true, probed: 0 });
    expect(mockedProbe).not.toHaveBeenCalled();
  });
});

describe("runSportsRefreshCycle", () => {
  it("forces a list refresh and probes throttled health for live rows", async () => {
    mockedList.mockResolvedValue(
      result([
        match({ id: "live", status: "live", kickoffUtc: "2027-01-15T12:00:00Z" }),
        match({ id: "up", status: "upcoming", kickoffUtc: "2027-01-16T12:00:00Z" }),
      ]),
    );
    mockedProbe.mockResolvedValue(health("green"));
    const res = await runSportsRefreshCycle(ACCOUNT, { now: 1000 });
    expect(res).toMatchObject({ ok: true, fetched: true });
    expect(mockedList).toHaveBeenCalledTimes(1);
    expect(mockedProbe).toHaveBeenCalledTimes(1);
    expect(mockedProbe).toHaveBeenCalledWith("live", undefined);
    const persisted = await db.sportsFixtures.get([ACCOUNT, "live"]);
    expect(persisted?.health).toBe("green");
  });

  it("skips everything while the gate is off", async () => {
    setHhpandaGateEnabled(false);
    const res = await runSportsRefreshCycle(ACCOUNT, { force: true });
    expect(res).toMatchObject({ ok: true, fetched: false });
    expect(mockedList).not.toHaveBeenCalled();
    expect(mockedProbe).not.toHaveBeenCalled();
  });

  it("reconciles overdue upcoming rows on the first cycle and stays stable across later cycles", async () => {
    const now = Date.parse("2026-12-30T03:51:00Z");
    const hullId = "b16dc9fb716c9643";
    const spursId = "98ade479f5df72b7";
    const evertonId = "706c056d38d1f9a5";
    const coventryId = "de56648ff37f9849";
    await db.sportsFixtures.bulkPut([
      row({
        id: hullId,
        status: "upcoming",
        kickoffUtc: "2026-12-29T19:30:00Z",
        kickoff: Date.parse("2026-12-29T19:30:00Z"),
      }),
      row({
        id: spursId,
        status: "upcoming",
        kickoffUtc: "2026-12-29T19:30:00Z",
        kickoff: Date.parse("2026-12-29T19:30:00Z"),
      }),
      row({
        id: evertonId,
        status: "upcoming",
        kickoffUtc: "2026-12-29T20:15:00Z",
        kickoff: Date.parse("2026-12-29T20:15:00Z"),
      }),
    ]);
    await db.sportsSync.put({
      accountId: ACCOUNT,
      scope: SPORTS_FIXTURES_SCOPE,
      lastSyncedAt: now - 5_000,
      cursor: null,
      updatedAt: now - 5_000,
    });
    const incoming = [
      match({
        id: hullId,
        status: "finished",
        kickoffUtc: "2026-12-29T19:30:00Z",
        scoreHome: 0,
        scoreAway: 5,
      }),
      match({
        id: spursId,
        status: "finished",
        kickoffUtc: "2026-12-29T19:30:00Z",
        scoreHome: 1,
        scoreAway: 1,
      }),
      match({
        id: evertonId,
        status: "finished",
        kickoffUtc: "2026-12-29T20:15:00Z",
        scoreHome: 0,
        scoreAway: 0,
      }),
      match({
        id: coventryId,
        status: "upcoming",
        homeTeam: "Coventry City",
        awayTeam: "Brentford",
        title: "Coventry City vs Brentford",
        kickoffUtc: "2026-12-30T19:30:00Z",
      }),
    ];
    mockedList.mockResolvedValue(result(incoming));

    const first = await runSportsRefreshCycle(ACCOUNT, { force: true, now });
    expect(first).toMatchObject({ ok: true, fetched: true });
    let rows = await db.sportsFixtures
      .where("accountId")
      .equals(ACCOUNT)
      .toArray();
    expect(rows).toHaveLength(4);
    expect(rows.filter((entry) => entry.status === "finished")).toHaveLength(3);
    expect(rows.find((entry) => entry.id === evertonId)).toMatchObject({
      scoreHome: 0,
      scoreAway: 0,
      finishedAt: now,
    });
    expect(rows.find((entry) => entry.id === coventryId)?.status).toBe("upcoming");

    // Next scheduler cycle (60s later): no duplicates, finishedAt preserved.
    const second = await runSportsRefreshCycle(ACCOUNT, {
      force: true,
      now: now + 60_000,
    });
    expect(second).toMatchObject({ ok: true, fetched: true });
    rows = await db.sportsFixtures
      .where("accountId")
      .equals(ACCOUNT)
      .toArray();
    expect(rows).toHaveLength(4);
    expect(rows.find((entry) => entry.id === hullId)?.finishedAt).toBe(now);
    expect(rows.filter((entry) => entry.status === "finished")).toHaveLength(3);

    // Past the 30-minute finished hide window the old results disappear rather
    // than reverting to a stuck "Waiting to start" row; Coventry stays upcoming.
    await runSportsRefreshCycle(ACCOUNT, {
      force: true,
      now: now + 31 * 60_000,
    });
    rows = await db.sportsFixtures
      .where("accountId")
      .equals(ACCOUNT)
      .toArray();
    expect(rows.map((entry) => entry.id)).toEqual([coventryId]);
    expect(rows[0]?.status).toBe("upcoming");
  });
});
