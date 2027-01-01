// @vitest-environment jsdom
import "fake-indexeddb/auto";
import Dexie from "dexie";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { db } from "../db/db";
import { useAuthStore } from "../store/authStore";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import { SPORTS_ROOT_ID } from "../utils/sportsRoot";
import { __resetSportsRefreshForTests } from "../utils/sportsRefresh";
import { __resetSportsNotificationForTests } from "../utils/sportsNotification";
import { useSportsListingRefresh } from "./useSportsListingRefresh";

vi.mock("@tauri-apps/api/core", () => ({ invoke: vi.fn() }));
vi.mock("../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("../utils/simpleToast", () => ({ showInfoToast: vi.fn() }));

const mockedInvoke = vi.mocked(invoke);
const DB_NAME = "DrPlayDriveDB";
const ACCOUNT = "me@example.com";

const RAW_MATCH = {
  id: "abc123",
  leagueKey: "epl",
  leagueName: "Premier League",
  countryCode: "gb-eng",
  competitionType: "league",
  homeTeam: "Home",
  awayTeam: "Away",
  title: "Home vs Away",
  kickoffUtc: "2027-01-15T12:00:00Z",
  status: "upcoming",
  sources: ["espn"],
};

beforeEach(async () => {
  vi.clearAllMocks();
  localStorage.clear();
  await Dexie.delete(DB_NAME);
  __resetSportsRefreshForTests();
  __resetSportsNotificationForTests();
  act(() => {
    useAuthStore.setState({ activeAccountId: ACCOUNT });
  });
});

afterEach(async () => {
  await Dexie.delete(DB_NAME);
  localStorage.clear();
  __resetSportsRefreshForTests();
  __resetSportsNotificationForTests();
  act(() => {
    useAuthStore.setState({ activeAccountId: null });
  });
});

describe("useSportsListingRefresh", () => {
  it("does nothing while the gate is off or outside the sports root", () => {
    const off = renderHook(() => useSportsListingRefresh(SPORTS_ROOT_ID));
    expect(off.result.current.active).toBe(false);
    off.unmount();

    setHhpandaGateEnabled(true);
    const elsewhere = renderHook(() => useSportsListingRefresh("root-A"));
    expect(elsewhere.result.current.active).toBe(false);
    elsewhere.unmount();
    expect(mockedInvoke).not.toHaveBeenCalled();
  });

  it("never enters loading when reopening with a fresh cache", async () => {
    setHhpandaGateEnabled(true);
    const now = Date.now();
    await db.sportsSync.put({
      accountId: ACCOUNT,
      scope: "fixtures",
      lastSyncedAt: now,
      cursor: null,
      updatedAt: now,
    });
    let sawLoading = false;
    const view = renderHook(() => {
      const current = useSportsListingRefresh(SPORTS_ROOT_ID);
      if (current.loading) sawLoading = true;
      return current;
    });
    expect(view.result.current.active).toBe(true);
    expect(view.result.current.loading).toBe(false);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(sawLoading).toBe(false);
    expect(view.result.current.loading).toBe(false);
    expect(view.result.current.error).toBe(false);
    expect(mockedInvoke).not.toHaveBeenCalled();
    view.unmount();
  });

  it("fetches once, writes the cache, then honors the TTL", async () => {
    setHhpandaGateEnabled(true);
    mockedInvoke.mockResolvedValue({
      matches: [RAW_MATCH],
      sourcesOk: ["espn"],
      sourcesFailed: [],
    });
    const view = renderHook(() => useSportsListingRefresh(SPORTS_ROOT_ID));
    expect(view.result.current.active).toBe(true);
    await waitFor(() => {
      expect(mockedInvoke).toHaveBeenCalledTimes(1);
    });
    await waitFor(async () => {
      expect(await db.sportsFixtures.count()).toBe(1);
    });
    expect(view.result.current.loading).toBe(false);
    expect(mockedInvoke).toHaveBeenCalledWith("sports_list_matches", {});
    expect(view.result.current.error).toBe(false);
    view.unmount();

    const reopened = renderHook(() => useSportsListingRefresh(SPORTS_ROOT_ID));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(reopened.result.current.loading).toBe(false);
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    reopened.unmount();
  });

  it("reconciles overdue cached upcoming rows on mount despite a fresh sync stamp", async () => {
    setHhpandaGateEnabled(true);
    const now = Date.now();
    const overdueKickoff = now - 8 * 3_600_000;
    await db.sportsFixtures.put({
      accountId: ACCOUNT,
      id: "overdue",
      kickoff: overdueKickoff,
      leagueKey: "epl",
      leagueName: "Premier League",
      homeTeam: "Hull City",
      awayTeam: "Leeds United",
      title: "Hull City vs Leeds United",
      kickoffUtc: new Date(overdueKickoff).toISOString(),
      status: "upcoming",
      sources: ["espn"],
      updatedAt: 1,
    });
    await db.sportsSync.put({
      accountId: ACCOUNT,
      scope: "fixtures",
      lastSyncedAt: now - 1_000,
      cursor: null,
      updatedAt: now - 1_000,
    });
    mockedInvoke.mockResolvedValue({
      matches: [
        {
          ...RAW_MATCH,
          id: "overdue",
          homeTeam: "Hull City",
          awayTeam: "Leeds United",
          title: "Hull City vs Leeds United",
          kickoffUtc: new Date(overdueKickoff).toISOString(),
          status: "finished",
          scoreHome: 0,
          scoreAway: 5,
        },
      ],
      sourcesOk: ["espn"],
      sourcesFailed: [],
    });
    const view = renderHook(() => useSportsListingRefresh(SPORTS_ROOT_ID));
    await waitFor(async () => {
      const row = await db.sportsFixtures.get([ACCOUNT, "overdue"]);
      expect(row).toMatchObject({ status: "finished" });
    });
    expect(view.result.current.loading).toBe(false);
    expect(mockedInvoke).toHaveBeenCalledTimes(1);
    const updated = await db.sportsFixtures.get([ACCOUNT, "overdue"]);
    expect(updated).toMatchObject({
      status: "finished",
      scoreHome: 0,
      scoreAway: 5,
    });
    view.unmount();
  });

  it("shows an error, keeps cached rows, and retry/manual refresh bypass TTL", async () => {
    setHhpandaGateEnabled(true);
    await db.sportsFixtures.put({
      accountId: ACCOUNT,
      id: "kept",
      kickoff: Date.parse("2027-01-15T12:00:00Z"),
      leagueKey: "epl",
      leagueName: "Premier League",
      homeTeam: "Home",
      awayTeam: "Away",
      title: "Home vs Away",
      kickoffUtc: "2027-01-15T12:00:00Z",
      status: "upcoming",
      sources: ["espn"],
      updatedAt: 1,
    });
    await db.sportsSync.put({
      accountId: ACCOUNT,
      scope: "fixtures",
      lastSyncedAt: 1,
      cursor: null,
      updatedAt: 1,
    });
    mockedInvoke.mockRejectedValueOnce("sports_list_matches failed");
    const view = renderHook(() => useSportsListingRefresh(SPORTS_ROOT_ID));
    await waitFor(() => {
      expect(view.result.current.error).toBe(true);
    });
    expect(view.result.current.loading).toBe(false);
    expect(await db.sportsFixtures.count()).toBe(1);

    mockedInvoke.mockResolvedValueOnce({
      matches: [RAW_MATCH],
      sourcesOk: ["espn"],
      sourcesFailed: [],
    });
    act(() => {
      view.result.current.retry();
    });
    await waitFor(() => {
      expect(view.result.current.error).toBe(false);
      expect(view.result.current.loading).toBe(false);
    });
    expect(mockedInvoke).toHaveBeenCalledTimes(2);
    expect(await db.sportsFixtures.count()).toBe(2);

    mockedInvoke.mockResolvedValueOnce({
      matches: [{ ...RAW_MATCH, status: "live", scoreHome: 1, scoreAway: 0 }],
      sourcesOk: ["espn"],
      sourcesFailed: [],
    });
    act(() => {
      view.result.current.refreshNow();
    });
    expect(view.result.current.refreshing).toBe(true);
    await waitFor(() => {
      expect(view.result.current.refreshing).toBe(false);
    });
    const live = await db.sportsFixtures.get([ACCOUNT, "abc123"]);
    expect(live?.status).toBe("live");
    view.unmount();
  });
});
