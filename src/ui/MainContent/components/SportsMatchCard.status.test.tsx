// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { SportsFixtureRow } from "../../../db/types";

const invokeMock = vi.hoisted(() => vi.fn());
vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("react-i18next", () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, string>) =>
      options !== undefined
        ? `${key}:${Object.values(options).join("|")}`
        : key,
  }),
}));
vi.mock("i18next", () => ({
  default: {
    t: (key: string, options?: Record<string, string>) =>
      options !== undefined
        ? `${key}:${Object.values(options).join("|")}`
        : key,
  },
}));
vi.mock("../../../utils/simpleToast", () => ({
  showInfoToast: vi.fn(),
  showErrorToast: vi.fn(),
  showSuccessToast: vi.fn(),
}));
vi.mock("../../../utils/errorLog", () => ({ captureError: vi.fn() }));
vi.mock("flag-icons/css/flag-icons.min.css", () => ({}));

import { setHhpandaGateEnabled } from "../../../utils/hhpandaGate";
import { __resetSportsNotificationForTests } from "../../../utils/sportsNotification";
import {
  __resetSportsRecordingStoreForTests,
  useSportsRecordingStore,
} from "../../../store/sportsRecordingStore";
import {
  __resetSportsScheduleStoreForTests,
  useSportsScheduleStore,
} from "../../../store/sportsScheduleStore";
import { SportsMatchCard } from "./SportsMatchCard";

function row(overrides: Partial<SportsFixtureRow> = {}): SportsFixtureRow {
  return {
    accountId: "me@example.com",
    id: "m1",
    kickoff: Date.now() - 30 * 60_000,
    leagueKey: "epl",
    leagueName: "Premier League",
    homeTeam: "Real Madrid",
    awayTeam: "Arsenal",
    title: "Real Madrid vs Arsenal",
    kickoffUtc: new Date(Date.now() - 30 * 60_000).toISOString(),
    status: "live",
    scoreHome: 2,
    scoreAway: 1,
    clock: "34'",
    sources: ["espn"],
    updatedAt: 1,
    ...overrides,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  localStorage.clear();
  setHhpandaGateEnabled(true);
  __resetSportsNotificationForTests();
  __resetSportsRecordingStoreForTests();
  __resetSportsScheduleStoreForTests();
});

afterEach(() => {
  cleanup();
  localStorage.clear();
  __resetSportsNotificationForTests();
});

describe("SportsMatchCard indicators and context menu", () => {
  it("shows a red recording indicator when the match is recording", () => {
    useSportsRecordingStore.setState({
      recordings: [
        {
          recordingId: "rec_1",
          matchId: "m1",
          matchName: "Real Madrid vs Arsenal",
          sourceId: "ss_a",
          sourceName: "VN-GaVang",
          language: "vi",
          elapsedMs: 1000,
          size: 2048,
          status: "recording",
          diskLow: false,
        },
      ],
    });
    render(<SportsMatchCard match={row()} />);
    const dot = screen.getByTestId("sports-card-recording");
    expect(dot.getAttribute("aria-label")).toBe("sports.card.recording");
  });

  it("shows a clock icon when the match has an active schedule", () => {
    useSportsScheduleStore.setState({
      schedules: [
        {
          matchId: "m1",
          matchName: "Real Madrid vs Arsenal",
          kickoffUtc: new Date(Date.now() + 3_600_000).toISOString(),
          kickoffEpoch: Math.floor(Date.now() / 1000) + 3600,
          status: "scheduled",
          createdAtEpoch: 1,
          updatedAtEpoch: 1,
        },
      ],
    });
    render(
      <SportsMatchCard
        match={row({
          status: "upcoming",
          kickoff: Date.now() + 3_600_000,
          scoreHome: undefined,
          scoreAway: undefined,
          clock: undefined,
        })}
      />,
    );
    expect(screen.getByTestId("sports-card-scheduled")).toBeInTheDocument();
  });

  it("offers watch + record for live matches via right click and starts recording on the best source", async () => {
    invokeMock.mockResolvedValueOnce({
      recordingId: "rec_1",
      matchId: "m1",
      matchName: "Real Madrid vs Arsenal",
      sourceId: "ss_a",
      sourceName: "VN-GaVang",
      language: "vi",
      elapsedMs: 0,
      size: 0,
      status: "recording",
      diskLow: false,
    });
    const onOpen = vi.fn();
    render(<SportsMatchCard match={row()} onOpen={onOpen} />);
    fireEvent.contextMenu(screen.getByTestId("sports-match-card"), {
      clientX: 20,
      clientY: 30,
    });
    expect(screen.getByTestId("sports-context-menu")).toBeInTheDocument();
    expect(screen.getByTestId("sports-context-item-watch")).toBeInTheDocument();
    expect(
      screen.getByTestId("sports-context-item-record"),
    ).toBeInTheDocument();
    expect(screen.queryByTestId("sports-context-item-schedule")).toBeNull();

    fireEvent.click(screen.getByTestId("sports-context-item-watch"));
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId("sports-context-menu")).toBeNull();

    fireEvent.contextMenu(screen.getByTestId("sports-match-card"), {
      clientX: 20,
      clientY: 30,
    });
    fireEvent.click(screen.getByTestId("sports-context-item-record"));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "sports_recording_start",
        expect.objectContaining({ matchId: "m1" }),
      );
    });
  });

  it("offers cancel schedule for an upcoming scheduled match", async () => {
    useSportsScheduleStore.setState({
      schedules: [
        {
          matchId: "m1",
          matchName: "Real Madrid vs Arsenal",
          kickoffUtc: new Date(Date.now() + 3_600_000).toISOString(),
          kickoffEpoch: Math.floor(Date.now() / 1000) + 3600,
          status: "scheduled",
          createdAtEpoch: 1,
          updatedAtEpoch: 1,
        },
      ],
    });
    invokeMock.mockResolvedValueOnce(null);
    render(
      <SportsMatchCard
        match={row({
          status: "upcoming",
          kickoff: Date.now() + 3_600_000,
          scoreHome: undefined,
          scoreAway: undefined,
          clock: undefined,
        })}
      />,
    );
    fireEvent.contextMenu(screen.getByTestId("sports-match-card"), {
      clientX: 20,
      clientY: 30,
    });
    expect(
      screen.getByTestId("sports-context-item-cancel_schedule"),
    ).toBeInTheDocument();
    fireEvent.click(screen.getByTestId("sports-context-item-cancel_schedule"));
    await waitFor(() => {
      expect(invokeMock).toHaveBeenCalledWith(
        "sports_recording_schedule_cancel",
        { matchId: "m1" },
      );
    });
  });
});
