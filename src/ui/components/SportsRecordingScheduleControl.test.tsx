// @vitest-environment jsdom
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../locales/en/translation.json";

const invokeMock = vi.hoisted(() => vi.fn());
const toastMocks = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("../../utils/simpleToast", () => toastMocks);
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>): string => {
      let acc: unknown = en;
      for (const part of key.split(".")) {
        acc =
          typeof acc === "object" && acc !== null
            ? (acc as Record<string, unknown>)[part]
            : undefined;
      }
      if (typeof acc !== "string") return key;
      if (options === undefined) return acc;
      return acc.replace(/\{\{(\w+)\}\}/g, (_match, name: string) => {
        const value = options[name];
        return typeof value === "string" ? value : "";
      });
    },
  }),
}));

import {
  __resetSportsScheduleStoreForTests,
  useSportsScheduleStore,
} from "../../store/sportsScheduleStore";
import { SportsRecordingScheduleControl } from "./SportsRecordingScheduleControl";

const KICKOFF = "2027-01-02T19:30:00Z";
const KICKOFF_MS = Date.parse(KICKOFF);
const NOW_MS = KICKOFF_MS - 90 * 60_000;

function rawSchedule(overrides: Record<string, unknown> = {}) {
  return {
    matchId: "m1",
    matchName: "Man Utd vs Arsenal",
    homeTeam: "Man Utd",
    awayTeam: "Arsenal",
    leagueName: "Premier League",
    leagueKey: "epl",
    kickoffUtc: KICKOFF,
    kickoffEpoch: Math.floor(KICKOFF_MS / 1000),
    status: "scheduled",
    createdAtEpoch: 1,
    updatedAtEpoch: 1,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW_MS);
  __resetSportsScheduleStoreForTests();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe("SportsRecordingScheduleControl", () => {
  const props = {
    matchId: "m1",
    matchName: "Man Utd vs Arsenal",
    kickoffUtc: KICKOFF,
    homeTeam: "Man Utd",
    awayTeam: "Arsenal",
    leagueName: "Premier League",
    leagueKey: "epl",
    testId: "sports-match-schedule",
  };

  it("schedules a match and shows countdown, source hint and awake condition", async () => {
    invokeMock.mockResolvedValueOnce(rawSchedule());
    render(<SportsRecordingScheduleControl {...props} />);
    const button = screen.getByTestId("sports-match-schedule");
    expect(button.getAttribute("data-scheduled")).toBe("false");
    expect(button.getAttribute("aria-label")).toBe(en.sports.schedule.add);
    expect(screen.queryByTestId("sports-schedule-info")).toBeNull();

    fireEvent.click(button);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith("sports_recording_schedule_add", {
        matchId: "m1",
        matchName: "Man Utd vs Arsenal",
        kickoffUtc: KICKOFF,
        homeTeam: "Man Utd",
        awayTeam: "Arsenal",
        leagueName: "Premier League",
        leagueKey: "epl",
      });
    });
    await waitFor(() => {
      expect(
        screen
          .getByTestId("sports-match-schedule")
          .getAttribute("data-scheduled"),
      ).toBe("true");
    });
    expect(
      screen.getByTestId("sports-match-schedule").getAttribute("aria-label"),
    ).toBe(en.sports.schedule.cancel);
    expect(screen.getByTestId("sports-schedule-countdown").textContent).toBe(
      "Starts in 01:30:00",
    );
    expect(screen.getByTestId("sports-schedule-hint").textContent).toBe(
      en.sports.schedule.source_hint,
    );
    expect(screen.getByTestId("sports-schedule-condition").textContent).toBe(
      en.sports.schedule.condition,
    );
  });

  it("hydrated schedule shows recording status and cancels on click", async () => {
    useSportsScheduleStore.setState({
      schedules: [
        {
          matchId: "m1",
          matchName: "Man Utd vs Arsenal",
          kickoffUtc: KICKOFF,
          kickoffEpoch: Math.floor(KICKOFF_MS / 1000),
          status: "scheduled",
          createdAtEpoch: 1,
          updatedAtEpoch: 1,
        },
      ],
    });
    invokeMock.mockResolvedValueOnce(null);
    render(<SportsRecordingScheduleControl {...props} />);
    const button = screen.getByTestId("sports-match-schedule");
    expect(button.getAttribute("data-scheduled")).toBe("true");
    fireEvent.click(button);
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "sports_recording_schedule_cancel",
        { matchId: "m1" },
      );
    });
    await waitFor(() => {
      expect(useSportsScheduleStore.getState().schedules).toEqual([]);
    });
    expect(
      screen
        .getByTestId("sports-match-schedule")
        .getAttribute("data-scheduled"),
    ).toBe("false");
  });

  it("shows the scheduled-recording status without a countdown once recording starts", () => {
    useSportsScheduleStore.setState({
      schedules: [
        {
          matchId: "m1",
          matchName: "Man Utd vs Arsenal",
          kickoffUtc: KICKOFF,
          kickoffEpoch: Math.floor(KICKOFF_MS / 1000),
          status: "recording",
          recordingId: "rec_1",
          createdAtEpoch: 1,
          updatedAtEpoch: 1,
        },
      ],
    });
    render(<SportsRecordingScheduleControl {...props} />);
    expect(screen.getByTestId("sports-schedule-countdown").textContent).toBe(
      en.sports.schedule.recording,
    );
  });

  it("hides when the match can no longer be scheduled and has no active schedule", () => {
    render(<SportsRecordingScheduleControl {...props} canSchedule={false} />);
    expect(screen.queryByTestId("sports-match-schedule")).toBeNull();
  });

  it("shows an error toast when adding fails", async () => {
    invokeMock.mockRejectedValueOnce(new Error("boom"));
    render(<SportsRecordingScheduleControl {...props} />);
    fireEvent.click(screen.getByTestId("sports-match-schedule"));
    await waitFor(() => {
      expect(toastMocks.showErrorToast).toHaveBeenCalledWith(
        en.sports.schedule.add_failed,
      );
    });
    expect(
      screen
        .getByTestId("sports-match-schedule")
        .getAttribute("data-scheduled"),
    ).toBe("false");
  });
});
