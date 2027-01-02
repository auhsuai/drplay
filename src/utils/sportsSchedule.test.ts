import { beforeEach, describe, expect, it, vi } from "vitest";

const invokeMock = vi.hoisted(() => vi.fn());
const toastMocks = vi.hoisted(() => ({
  showErrorToast: vi.fn(),
  showInfoToast: vi.fn(),
  showSuccessToast:
    vi.fn<(message: string, options?: { actions?: unknown[] }) => void>(),
}));

vi.mock("@tauri-apps/api/core", () => ({ invoke: invokeMock }));
vi.mock("./errorLog", () => ({ captureError: vi.fn() }));
vi.mock("./simpleToast", () => toastMocks);
vi.mock("i18next", () => ({
  default: {
    t: (key: string, options?: Record<string, unknown>) =>
      options === undefined ? key : `${key}:${JSON.stringify(options)}`,
  },
}));

import {
  __resetSportsScheduleStoreForTests,
  useSportsScheduleStore,
} from "../store/sportsScheduleStore";
import { useSportsRecordingStore } from "../store/sportsRecordingStore";
import {
  addSportsRecordingSchedule,
  cancelSportsRecordingSchedule,
  handleSportsScheduleEvent,
  listSportsRecordingSchedules,
  normalizeRecordingSchedule,
  normalizeSportsScheduleEvent,
  SPORTS_RECORDING_SCHEDULE_ADD_COMMAND,
  SPORTS_RECORDING_SCHEDULE_CANCEL_COMMAND,
  SPORTS_RECORDING_SCHEDULES_LIST_COMMAND,
} from "./sportsSchedule";

function rawSchedule(overrides: Record<string, unknown> = {}) {
  return {
    matchId: "m1",
    matchName: "Man Utd vs Arsenal",
    homeTeam: "Man Utd",
    awayTeam: "Arsenal",
    leagueName: "Premier League",
    leagueKey: "epl",
    kickoffUtc: "2027-01-02T19:30:00Z",
    kickoffEpoch: 1_799_000_000,
    status: "scheduled",
    createdAtEpoch: 1_798_000_000,
    updatedAtEpoch: 1_798_000_000,
    ...overrides,
  };
}

function scheduleFixture(overrides: Record<string, unknown> = {}) {
  const value = normalizeRecordingSchedule(rawSchedule(overrides));
  if (value === null) throw new Error("invalid schedule fixture");
  return value;
}

beforeEach(() => {
  vi.clearAllMocks();
  __resetSportsScheduleStoreForTests();
});

describe("sportsSchedule normalization", () => {
  it("normalizes a Rust schedule payload and rejects malformed ones", () => {
    expect(normalizeRecordingSchedule(rawSchedule())).toEqual({
      matchId: "m1",
      matchName: "Man Utd vs Arsenal",
      homeTeam: "Man Utd",
      awayTeam: "Arsenal",
      leagueName: "Premier League",
      leagueKey: "epl",
      kickoffUtc: "2027-01-02T19:30:00Z",
      kickoffEpoch: 1_799_000_000,
      status: "scheduled",
      createdAtEpoch: 1_798_000_000,
      updatedAtEpoch: 1_798_000_000,
      recordingId: undefined,
      startedAtEpoch: undefined,
      finishedAtEpoch: undefined,
      errorCode: undefined,
      errorDetail: undefined,
      note: undefined,
    });
    expect(
      normalizeRecordingSchedule(
        rawSchedule({
          homeTeam: null,
          leagueKey: null,
          rejection: "x",
          status: "recording",
          recordingId: "rec_1",
          startedAtEpoch: 1_799_000_100,
        }),
      ),
    ).toMatchObject({
      homeTeam: undefined,
      leagueKey: undefined,
      status: "recording",
      recordingId: "rec_1",
      startedAtEpoch: 1_799_000_100,
    });
    expect(normalizeRecordingSchedule(rawSchedule({ matchId: "" }))).toBeNull();
    expect(
      normalizeRecordingSchedule(rawSchedule({ status: "bogus" })),
    ).toBeNull();
    expect(
      normalizeRecordingSchedule(rawSchedule({ kickoffEpoch: -1 })),
    ).toBeNull();
    expect(normalizeRecordingSchedule("nope")).toBeNull();
  });

  it("normalizes every schedule event kind", () => {
    expect(
      normalizeSportsScheduleEvent({
        kind: "started",
        schedule: rawSchedule({ status: "recording", recordingId: "rec_1" }),
        recordingId: "rec_1",
      }),
    ).toMatchObject({ kind: "started", recordingId: "rec_1" });
    expect(
      normalizeSportsScheduleEvent({
        kind: "stopped",
        schedule: rawSchedule({ status: "completed" }),
        path: "C:/recordings/m.ts",
        size: 2048,
        reason: "matchFinished",
      }),
    ).toMatchObject({ kind: "stopped", reason: "matchFinished" });
    expect(
      normalizeSportsScheduleEvent({
        kind: "failed",
        schedule: rawSchedule({ status: "missed" }),
        code: "no_source",
        detail: "none",
      }),
    ).toMatchObject({ kind: "failed", code: "no_source" });
    expect(
      normalizeSportsScheduleEvent({
        kind: "skipped",
        schedule: rawSchedule({ status: "completed" }),
        reason: "alreadyRecording",
      }),
    ).toMatchObject({ kind: "skipped", reason: "alreadyRecording" });
    expect(
      normalizeSportsScheduleEvent({
        kind: "cancelled",
        schedule: rawSchedule({ status: "cancelled" }),
      }),
    ).toMatchObject({ kind: "cancelled" });
    expect(
      normalizeSportsScheduleEvent({
        kind: "started",
        schedule: rawSchedule(),
      }),
    ).toBeNull();
    expect(normalizeSportsScheduleEvent({ kind: "unknown" })).toBeNull();
  });
});

describe("sportsSchedule commands and store", () => {
  it("adds, updates, lists and cancels schedules through Tauri commands", async () => {
    invokeMock.mockResolvedValueOnce(rawSchedule());
    const added = await addSportsRecordingSchedule({
      matchId: "m1",
      matchName: "Man Utd vs Arsenal",
      kickoffUtc: "2027-01-02T19:30:00Z",
      homeTeam: "Man Utd",
      awayTeam: "Arsenal",
      leagueName: "Premier League",
      leagueKey: "epl",
    });
    expect(invokeMock).toHaveBeenCalledWith(
      SPORTS_RECORDING_SCHEDULE_ADD_COMMAND,
      {
        matchId: "m1",
        matchName: "Man Utd vs Arsenal",
        kickoffUtc: "2027-01-02T19:30:00Z",
        homeTeam: "Man Utd",
        awayTeam: "Arsenal",
        leagueName: "Premier League",
        leagueKey: "epl",
      },
    );
    expect(added.matchId).toBe("m1");
    expect(useSportsScheduleStore.getState().schedules).toHaveLength(1);

    // Idempotent upsert by match id.
    invokeMock.mockResolvedValueOnce(rawSchedule({ matchName: "Updated" }));
    await addSportsRecordingSchedule({
      matchId: "m1",
      matchName: "Updated",
      kickoffUtc: "2027-01-02T19:30:00Z",
    });
    expect(useSportsScheduleStore.getState().schedules).toHaveLength(1);
    expect(useSportsScheduleStore.getState().schedules[0]?.matchName).toBe(
      "Updated",
    );

    invokeMock.mockResolvedValueOnce([
      rawSchedule(),
      rawSchedule({ matchId: "m2", matchName: "Other" }),
      { broken: true },
    ]);
    const list = await listSportsRecordingSchedules();
    expect(invokeMock).toHaveBeenCalledWith(
      SPORTS_RECORDING_SCHEDULES_LIST_COMMAND,
      {},
    );
    expect(list).toHaveLength(2);
    expect(useSportsScheduleStore.getState().schedules).toHaveLength(2);

    invokeMock.mockResolvedValueOnce(null);
    await cancelSportsRecordingSchedule("m1");
    expect(invokeMock).toHaveBeenCalledWith(
      SPORTS_RECORDING_SCHEDULE_CANCEL_COMMAND,
      { matchId: "m1" },
    );
    expect(
      useSportsScheduleStore.getState().schedules.map((item) => item.matchId),
    ).toEqual(["m2"]);
  });

  it("reports command errors clearly without mutating the store", async () => {
    invokeMock.mockRejectedValueOnce(new Error("boom"));
    await expect(
      addSportsRecordingSchedule({
        matchId: "m1",
        matchName: "Man Utd vs Arsenal",
        kickoffUtc: "2027-01-02T19:30:00Z",
      }),
    ).rejects.toMatchObject({ kind: "command" });
    expect(useSportsScheduleStore.getState().schedules).toEqual([]);
  });
});

describe("sportsSchedule events", () => {
  it("shows toasts and updates stores for started/stopped/failed/skipped/cancelled", () => {
    const savedBefore = useSportsRecordingStore.getState().savedRevision;
    handleSportsScheduleEvent({
      kind: "started",
      schedule: scheduleFixture({ status: "recording", recordingId: "rec_1" }),
      recordingId: "rec_1",
    });
    expect(useSportsScheduleStore.getState().schedules[0]?.status).toBe(
      "recording",
    );
    expect(toastMocks.showInfoToast).toHaveBeenCalledWith(
      expect.stringContaining("sports.schedule.started"),
    );

    handleSportsScheduleEvent({
      kind: "stopped",
      schedule: scheduleFixture({ status: "completed" }),
      path: "C:/recordings/m.ts",
      size: 100,
      reason: "matchFinished",
    });
    expect(useSportsRecordingStore.getState().savedRevision).toBe(
      savedBefore + 1,
    );
    const stoppedCall = toastMocks.showSuccessToast.mock.calls[0];
    expect(stoppedCall?.[0]).toContain("sports.schedule.stopped");
    expect(stoppedCall?.[1]?.actions?.length).toBeGreaterThan(0);

    handleSportsScheduleEvent({
      kind: "failed",
      schedule: scheduleFixture({ matchId: "m2", status: "missed" }),
      code: "no_source",
      detail: "none",
    });
    expect(toastMocks.showInfoToast).toHaveBeenCalledWith(
      expect.stringContaining("sports.schedule.missed"),
    );

    handleSportsScheduleEvent({
      kind: "failed",
      schedule: scheduleFixture({ matchId: "m3", status: "failed" }),
      code: "network",
      detail: "x",
    });
    expect(toastMocks.showErrorToast).toHaveBeenCalledWith(
      expect.stringContaining("sports.schedule.failed"),
    );

    handleSportsScheduleEvent({
      kind: "skipped",
      schedule: scheduleFixture({ matchId: "m4", status: "completed" }),
      reason: "alreadyRecording",
    });
    expect(toastMocks.showInfoToast).toHaveBeenCalledWith(
      expect.stringContaining("sports.schedule.skipped"),
    );

    handleSportsScheduleEvent({
      kind: "cancelled",
      schedule: scheduleFixture({ matchId: "m3", status: "cancelled" }),
    });
    expect(
      useSportsScheduleStore
        .getState()
        .schedules.some((item) => item.matchId === "m3"),
    ).toBe(false);
  });
});
