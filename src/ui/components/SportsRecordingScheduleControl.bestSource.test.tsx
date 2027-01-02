// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import en from "../../locales/en/translation.json";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("../../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("../../utils/simpleToast", () => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => {
      let acc: unknown = en;
      for (const part of key.split(".")) {
        acc =
          typeof acc === "object" && acc !== null
            ? (acc as Record<string, unknown>)[part]
            : undefined;
      }
      let value = typeof acc === "string" ? acc : key;
      for (const [name, replacement] of Object.entries(options ?? {})) {
        value = value.split(`{{${name}}}`).join(String(replacement));
      }
      return value;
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

describe("SportsRecordingScheduleControl — best source confirmation", () => {
  it("shows the best source name + language + quality alongside the awake condition", () => {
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
    render(
      <SportsRecordingScheduleControl
        matchId="m1"
        matchName="Man Utd vs Arsenal"
        kickoffUtc={KICKOFF}
        bestSource={{ name: "Alpha", language: "vi", qualityHint: "HD" }}
        testId="sports-match-schedule"
      />,
    );
    const hint = screen.getByTestId("sports-schedule-hint");
    expect(hint.textContent).toContain("Alpha");
    expect(hint.textContent).toContain("VN");
    expect(hint.textContent).toContain("HD");
    expect(screen.getByTestId("sports-schedule-condition").textContent).toBe(
      en.sports.schedule.condition,
    );
    expect(
      screen.getByTestId("sports-schedule-countdown").textContent,
    ).toContain("01:30:00");
  });
});
