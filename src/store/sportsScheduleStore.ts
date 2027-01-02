import { create } from "zustand";

export type RecordingScheduleStatus =
  | "scheduled"
  | "starting"
  | "recording"
  | "completed"
  | "missed"
  | "failed"
  | "cancelled";

/** One persisted scheduled sports recording mirrored from Rust. */
export interface RecordingSchedule {
  matchId: string;
  matchName: string;
  homeTeam?: string | undefined;
  awayTeam?: string | undefined;
  leagueName?: string | undefined;
  leagueKey?: string | undefined;
  kickoffUtc: string;
  kickoffEpoch: number;
  status: RecordingScheduleStatus;
  createdAtEpoch: number;
  updatedAtEpoch: number;
  recordingId?: string | undefined;
  startedAtEpoch?: number | undefined;
  finishedAtEpoch?: number | undefined;
  errorCode?: string | undefined;
  errorDetail?: string | undefined;
  note?: string | undefined;
}

interface SportsScheduleState {
  schedules: RecordingSchedule[];
  setSchedules: (schedules: RecordingSchedule[]) => void;
  upsertSchedule: (schedule: RecordingSchedule) => void;
  removeSchedule: (matchId: string) => void;
}

export const useSportsScheduleStore = create<SportsScheduleState>((set) => ({
  schedules: [],
  setSchedules: (schedules) => {
    set({ schedules });
  },
  upsertSchedule: (schedule) => {
    set((state) => {
      const index = state.schedules.findIndex(
        (item) => item.matchId === schedule.matchId,
      );
      if (index === -1) {
        return { schedules: [...state.schedules, schedule] };
      }
      const next = state.schedules.slice();
      next[index] = schedule;
      return { schedules: next };
    });
  },
  removeSchedule: (matchId) => {
    set((state) => ({
      schedules: state.schedules.filter((item) => item.matchId !== matchId),
    }));
  },
}));

export function scheduleForMatch(
  schedules: readonly RecordingSchedule[],
  matchId: string,
): RecordingSchedule | undefined {
  return schedules.find((item) => item.matchId === matchId);
}

export function isActiveSchedule(
  schedule: RecordingSchedule | undefined,
): schedule is RecordingSchedule {
  return (
    schedule !== undefined &&
    (schedule.status === "scheduled" ||
      schedule.status === "starting" ||
      schedule.status === "recording")
  );
}

export function __resetSportsScheduleStoreForTests(): void {
  useSportsScheduleStore.setState({ schedules: [] });
}
