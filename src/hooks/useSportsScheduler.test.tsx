// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import { useAuthStore } from "../store/authStore";
import { setHhpandaGateEnabled } from "../utils/hhpandaGate";
import {
  SPORTS_ACTIVE_REFRESH_MS,
  SPORTS_IDLE_REFRESH_MS,
} from "../utils/sportsFixtures";

vi.mock("../utils/sportsRefresh", () => ({
  runSportsRefreshCycle: vi.fn(),
}));
vi.mock("../utils/sportsIndex", () => ({
  listSportsFixtures: vi.fn(),
}));

import { runSportsRefreshCycle } from "../utils/sportsRefresh";
import { listSportsFixtures } from "../utils/sportsIndex";
import {
  SPORTS_SCHEDULER_INITIAL_DELAY_MS,
  useSportsScheduler,
} from "./useSportsScheduler";

const mockedRun = vi.mocked(runSportsRefreshCycle);
const mockedList = vi.mocked(listSportsFixtures);
const ACCOUNT = "me@example.com";
const NOW = new Date("2027-01-15T12:00:00Z");

function fixtureRow(id: string, status: string, kickoff: number) {
  return {
    accountId: ACCOUNT,
    id,
    kickoff,
    leagueKey: "epl",
    leagueName: "Premier League",
    homeTeam: "Home",
    awayTeam: "Away",
    title: "Home vs Away",
    kickoffUtc: new Date(kickoff).toISOString(),
    status,
    sources: ["espn"],
    updatedAt: 1,
  };
}

async function advance(ms: number): Promise<void> {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

let unmountHook: (() => void) | undefined;

beforeEach(() => {
  vi.useFakeTimers({
    toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"],
  });
  vi.setSystemTime(NOW);
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(false);
  useAuthStore.setState({ activeAccountId: ACCOUNT });
  mockedRun.mockResolvedValue({ ok: true, fetched: true, halftimeTransitions: [] });
  mockedList.mockResolvedValue([]);
});

afterEach(() => {
  unmountHook?.();
  unmountHook = undefined;
  vi.useRealTimers();
  localStorage.clear();
  useAuthStore.setState({ activeAccountId: null });
});

function mount(): void {
  const view = renderHook(() => {
    useSportsScheduler();
  });
  unmountHook = view.unmount;
}

describe("useSportsScheduler", () => {
  it("does nothing while the gate is off (no command, no timers)", async () => {
    mount();
    await advance(SPORTS_IDLE_REFRESH_MS * 3);
    expect(mockedRun).not.toHaveBeenCalled();
    expect(mockedList).not.toHaveBeenCalled();
  });

  it("skips the sentinel default account", async () => {
    setHhpandaGateEnabled(true);
    useAuthStore.setState({ activeAccountId: "default" });
    mount();
    await advance(SPORTS_IDLE_REFRESH_MS);
    expect(mockedRun).not.toHaveBeenCalled();
  });

  it("runs after the initial delay and then every 60s while a match is active", async () => {
    setHhpandaGateEnabled(true);
    const kickoff = NOW.getTime() - 30 * 60_000;
    mockedList.mockResolvedValue([
      fixtureRow("live", "live", kickoff),
    ]);
    mount();
    await advance(SPORTS_SCHEDULER_INITIAL_DELAY_MS - 1);
    expect(mockedRun).not.toHaveBeenCalled();

    await advance(1);
    expect(mockedRun).toHaveBeenCalledTimes(1);
    expect(mockedRun).toHaveBeenCalledWith(ACCOUNT, {
      force: true,
      forceProbe: false,
      now: NOW.getTime() + SPORTS_SCHEDULER_INITIAL_DELAY_MS,
    });

    await advance(SPORTS_ACTIVE_REFRESH_MS - 1);
    expect(mockedRun).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mockedRun).toHaveBeenCalledTimes(2);
  });

  it("uses the 10 minute cadence when no match is active", async () => {
    setHhpandaGateEnabled(true);
    mockedList.mockResolvedValue([
      fixtureRow("far", "upcoming", NOW.getTime() + 24 * 3_600_000),
    ]);
    mount();
    await advance(SPORTS_SCHEDULER_INITIAL_DELAY_MS);
    expect(mockedRun).toHaveBeenCalledTimes(1);

    await advance(SPORTS_IDLE_REFRESH_MS - 1);
    expect(mockedRun).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mockedRun).toHaveBeenCalledTimes(2);
  });

  it("keeps the 60s cadence while a cached upcoming row is overdue", async () => {
    setHhpandaGateEnabled(true);
    mockedList.mockResolvedValue([
      fixtureRow("overdue", "upcoming", NOW.getTime() - 8 * 3_600_000),
    ]);
    mount();
    await advance(SPORTS_SCHEDULER_INITIAL_DELAY_MS);
    expect(mockedRun).toHaveBeenCalledTimes(1);
    await advance(SPORTS_ACTIVE_REFRESH_MS - 1);
    expect(mockedRun).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(mockedRun).toHaveBeenCalledTimes(2);
  });

  it("stops all timers when the gate turns off and restarts when it turns on", async () => {
    setHhpandaGateEnabled(true);
    mount();
    await advance(SPORTS_SCHEDULER_INITIAL_DELAY_MS);
    expect(mockedRun).toHaveBeenCalledTimes(1);

    act(() => {
      setHhpandaGateEnabled(false);
    });
    await advance(SPORTS_IDLE_REFRESH_MS * 2);
    expect(mockedRun).toHaveBeenCalledTimes(1);

    act(() => {
      setHhpandaGateEnabled(true);
    });
    await advance(SPORTS_SCHEDULER_INITIAL_DELAY_MS);
    expect(mockedRun).toHaveBeenCalledTimes(2);
  });

  it("stops after unmount", async () => {
    setHhpandaGateEnabled(true);
    mount();
    await advance(SPORTS_SCHEDULER_INITIAL_DELAY_MS);
    expect(mockedRun).toHaveBeenCalledTimes(1);
    act(() => {
      unmountHook?.();
    });
    unmountHook = undefined;
    await advance(SPORTS_IDLE_REFRESH_MS * 2);
    expect(mockedRun).toHaveBeenCalledTimes(1);
  });

  it("keeps scheduling after a failed cycle and logs nothing extra from the hook", async () => {
    setHhpandaGateEnabled(true);
    mockedRun.mockResolvedValueOnce({ ok: false, fetched: false, halftimeTransitions: [] });
    mount();
    await advance(SPORTS_SCHEDULER_INITIAL_DELAY_MS);
    expect(mockedRun).toHaveBeenCalledTimes(1);
    await advance(SPORTS_IDLE_REFRESH_MS);
    expect(mockedRun).toHaveBeenCalledTimes(2);
  });
});
