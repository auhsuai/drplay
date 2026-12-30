// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SORT_COLLATOR } from "./naturalSortCollator";
import { SORT_OPTION_KEY } from "./storageKeys";
import {
  getSportsSort,
  setSportsSort,
  sortSportsFixtures,
  SPORTS_SORT_DEFAULT,
  SPORTS_SORT_KEY,
  subscribeSportsSort,
} from "./sportsSort";

interface Row {
  id: string;
  title: string;
  leagueName: string;
  kickoff: number;
}

const rows: Row[] = [
  { id: "c", title: "Chelsea vs Arsenal", leagueName: "Premier League", kickoff: 300 },
  { id: "a", title: "Bayern vs Dortmund", leagueName: "Bundesliga", kickoff: 200 },
  { id: "b", title: "Arsenal vs Chelsea", leagueName: "Premier League", kickoff: 100 },
  { id: "d", title: "Real vs Barca", leagueName: "La Liga", kickoff: 200 },
  { id: "e", title: "Alpha vs Beta", leagueName: "Bundesliga", kickoff: 300 },
];

const ids = (list: readonly Row[]): string[] => list.map((row) => row.id);

beforeEach(() => {
  localStorage.clear();
});

afterEach(() => {
  vi.restoreAllMocks();
  localStorage.clear();
});

describe("sports sort semantics", () => {
  it("defaults to time and sorts kickoff asc with league then title tie-breaks", () => {
    expect(SPORTS_SORT_DEFAULT).toBe("time");
    expect(ids(sortSportsFixtures(rows, "time", SORT_COLLATOR))).toEqual([
      "b", // kickoff 100
      "a", // kickoff 200: Bundesliga before La Liga
      "d",
      "e", // kickoff 300: Bundesliga (Alpha vs Beta) before Premier League
      "c",
    ]);
  });

  it("sorts by name A-Z with kickoff asc as tie-break", () => {
    expect(ids(sortSportsFixtures(rows, "name", SORT_COLLATOR))).toEqual([
      "e", // Alpha
      "b", // Arsenal vs Chelsea
      "a", // Bayern
      "c", // Chelsea
      "d", // Real
    ]);
    const tieOnName: Row[] = [
      { id: "late", title: "Same", leagueName: "B", kickoff: 500 },
      { id: "early", title: "Same", leagueName: "A", kickoff: 100 },
    ];
    expect(ids(sortSportsFixtures(tieOnName, "name", SORT_COLLATOR))).toEqual([
      "early",
      "late",
    ]);
  });

  it("sorts by league A-Z, kickoff asc inside a league, then title", () => {
    expect(ids(sortSportsFixtures(rows, "league", SORT_COLLATOR))).toEqual([
      "a", // Bundesliga kickoff 200
      "e", // Bundesliga kickoff 300
      "d", // La Liga
      "b", // Premier League kickoff 100
      "c", // Premier League kickoff 300
    ]);
    const tie: Row[] = [
      { id: "z", title: "Zeta", leagueName: "L", kickoff: 100 },
      { id: "y", title: "Alpha", leagueName: "L", kickoff: 100 },
    ];
    expect(ids(sortSportsFixtures(tie, "league", SORT_COLLATOR))).toEqual([
      "y",
      "z",
    ]);
  });

  it("does not mutate the input array", () => {
    const input = [...rows];
    const before = ids(input);
    sortSportsFixtures(input, "name", SORT_COLLATOR);
    expect(ids(input)).toEqual(before);
  });
});

describe("sports sort persistence", () => {
  it("defaults to time when storage is missing or corrupt", () => {
    expect(getSportsSort()).toBe("time");
    localStorage.setItem(SPORTS_SORT_KEY, "bogus");
    expect(getSportsSort()).toBe("time");
  });

  it("persists under its own key and notifies subscribers", () => {
    localStorage.setItem(SORT_OPTION_KEY, "modifiedTime desc");
    const listener = vi.fn();
    const unsubscribe = subscribeSportsSort(listener);
    setSportsSort("league");
    expect(getSportsSort()).toBe("league");
    expect(localStorage.getItem(SPORTS_SORT_KEY)).toBe("league");
    // Drive/Telegram sort key untouched.
    expect(localStorage.getItem(SORT_OPTION_KEY)).toBe("modifiedTime desc");
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    setSportsSort("name");
    expect(listener).toHaveBeenCalledTimes(1);
    expect(getSportsSort()).toBe("name");
    // Invalid writes are ignored.
    setSportsSort("bogus" as never);
    expect(getSportsSort()).toBe("name");
  });
});
