import { beforeEach, describe, expect, it } from "vitest";
import {
  __resetSportsRootTabForTests,
  getSportsRootTab,
  setSportsRootTab,
  subscribeSportsRootTab,
} from "./sportsRootTab";

beforeEach(() => {
  __resetSportsRootTabForTests();
});

describe("sportsRootTab", () => {
  it("defaults to matches and notifies subscribers on change", () => {
    expect(getSportsRootTab()).toBe("matches");
    let calls = 0;
    const unsubscribe = subscribeSportsRootTab(() => {
      calls += 1;
    });
    setSportsRootTab("recordings");
    expect(getSportsRootTab()).toBe("recordings");
    expect(calls).toBe(1);
    unsubscribe();
    setSportsRootTab("matches");
    expect(calls).toBe(1);
  });
});
