// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./simpleToast", () => ({
  showInfoToast: vi.fn(),
}));
vi.mock("i18next", () => ({
  default: {
    t: (key: string, options?: Record<string, string>) =>
      options !== undefined ? `${key}:${Object.values(options).join("|")}` : key,
  },
}));

import { showInfoToast } from "./simpleToast";
import { setHhpandaGateEnabled } from "./hhpandaGate";
import {
  __resetSportsNotificationForTests,
  notifySportsHalftimeOnEnter,
  notifySportsHalftimeTransition,
  notifySportsHalftimeTransitions,
} from "./sportsNotification";

const mockedToast = vi.mocked(showInfoToast);

const MATCH = {
  id: "m1",
  kickoffUtc: "2027-01-15T12:00:00Z",
  homeTeam: "Home FC",
  awayTeam: "Away FC",
  status: "halftime",
};

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  __resetSportsNotificationForTests();
  setHhpandaGateEnabled(true);
});

afterEach(() => {
  localStorage.clear();
  __resetSportsNotificationForTests();
});

describe("sports halftime notifications", () => {
  it("shows a single transition toast per match/period and dedupes repeats", () => {
    expect(notifySportsHalftimeTransition(MATCH)).toBe(true);
    expect(mockedToast).toHaveBeenCalledTimes(1);
    expect(mockedToast).toHaveBeenCalledWith(
      "sports.halftime_transition:Home FC|Away FC",
    );

    expect(notifySportsHalftimeTransition(MATCH)).toBe(false);
    expect(mockedToast).toHaveBeenCalledTimes(1);
  });

  it("dedupes transitions in a batch and allows a new match", () => {
    const other = { ...MATCH, id: "m2" };
    expect(notifySportsHalftimeTransitions([MATCH, MATCH, other])).toBe(2);
    expect(mockedToast).toHaveBeenCalledTimes(2);
    expect(notifySportsHalftimeTransitions([MATCH, other])).toBe(0);
    expect(mockedToast).toHaveBeenCalledTimes(2);
  });

  it("does not toast anything while the shared gate is off", () => {
    setHhpandaGateEnabled(false);
    expect(notifySportsHalftimeTransition(MATCH)).toBe(false);
    expect(notifySportsHalftimeOnEnter([MATCH])).toBe(false);
    expect(mockedToast).not.toHaveBeenCalled();

    // Re-enabling the gate still allows the one-shot notice (not silently consumed).
    setHhpandaGateEnabled(true);
    expect(notifySportsHalftimeTransition(MATCH)).toBe(true);
    expect(mockedToast).toHaveBeenCalledTimes(1);
  });

  it("notifies once when the user enters during halftime", () => {
    const other = { ...MATCH, id: "m2" };
    expect(
      notifySportsHalftimeOnEnter([
        { ...MATCH, status: "upcoming" },
        MATCH,
        other,
      ]),
    ).toBe(true);
    expect(mockedToast).toHaveBeenCalledWith(
      "sports.halftime_enter:Home FC|Away FC",
    );
    expect(notifySportsHalftimeOnEnter([MATCH, other])).toBe(false);
    expect(notifySportsHalftimeOnEnter([])).toBe(false);
    expect(mockedToast).toHaveBeenCalledTimes(1);
  });

  it("ignores non-halftime matches on enter", () => {
    expect(
      notifySportsHalftimeOnEnter([
        { ...MATCH, status: "live" },
        { ...MATCH, id: "m2", status: "finished" },
      ]),
    ).toBe(false);
    expect(mockedToast).not.toHaveBeenCalled();
  });
});
