import { invoke } from "@tauri-apps/api/core";
import i18next from "i18next";
import {
  useSportsScheduleStore,
  type RecordingSchedule,
  type RecordingScheduleStatus,
} from "../store/sportsScheduleStore";
import { useSportsRecordingStore } from "../store/sportsRecordingStore";
import { captureError } from "./errorLog";
import { showErrorToast, showInfoToast, showSuccessToast } from "./simpleToast";
import { SportsRecordingError } from "./sportsRecording";
import {
  buildRecordingStoppedActions,
  isSportsDiskStopReason,
} from "./sportsRecordingActions";

export const SPORTS_RECORDING_SCHEDULE_ADD_COMMAND =
  "sports_recording_schedule_add";
export const SPORTS_RECORDING_SCHEDULE_CANCEL_COMMAND =
  "sports_recording_schedule_cancel";
export const SPORTS_RECORDING_SCHEDULES_LIST_COMMAND =
  "sports_recording_schedules_list";
export const SPORTS_RECORDING_SCHEDULE_EVENT =
  "sports-recording-schedule-event";
export const SPORTS_RECORDING_SCHEDULE_TIMEOUT_MS = 5_000;

const LOG_SOURCE = "sportsSchedule";
const SCHEDULE_STATUSES: readonly RecordingScheduleStatus[] = [
  "scheduled",
  "starting",
  "recording",
  "completed",
  "missed",
  "failed",
  "cancelled",
];

export type SportsScheduleEvent =
  | { kind: "started"; schedule: RecordingSchedule; recordingId: string }
  | {
      kind: "stopped";
      schedule: RecordingSchedule;
      path: string;
      size: number;
      reason: string;
    }
  | {
      kind: "failed";
      schedule: RecordingSchedule;
      code: string;
      detail: string;
    }
  | { kind: "skipped"; schedule: RecordingSchedule; reason: string }
  | { kind: "cancelled"; schedule: RecordingSchedule };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function optionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function requiredString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function optionalNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value)
    ? value
    : undefined;
}

function normalizeStatus(value: unknown): RecordingScheduleStatus | null {
  return typeof value === "string" &&
    (SCHEDULE_STATUSES as readonly string[]).includes(value)
    ? (value as RecordingScheduleStatus)
    : null;
}

export function normalizeRecordingSchedule(
  raw: unknown,
): RecordingSchedule | null {
  if (!isRecord(raw)) return null;
  const matchId = requiredString(raw.matchId);
  const matchName = requiredString(raw.matchName);
  const kickoffUtc = requiredString(raw.kickoffUtc);
  const kickoffEpoch = nonNegativeNumber(raw.kickoffEpoch);
  const status = normalizeStatus(raw.status);
  const createdAtEpoch = nonNegativeNumber(raw.createdAtEpoch);
  const updatedAtEpoch = nonNegativeNumber(raw.updatedAtEpoch);
  if (
    matchId === undefined ||
    matchName === undefined ||
    kickoffUtc === undefined ||
    kickoffEpoch === undefined ||
    status === null ||
    createdAtEpoch === undefined ||
    updatedAtEpoch === undefined
  ) {
    return null;
  }
  return {
    matchId,
    matchName,
    homeTeam: optionalString(raw.homeTeam),
    awayTeam: optionalString(raw.awayTeam),
    leagueName: optionalString(raw.leagueName),
    leagueKey: optionalString(raw.leagueKey),
    kickoffUtc,
    kickoffEpoch,
    status,
    createdAtEpoch,
    updatedAtEpoch,
    recordingId: optionalString(raw.recordingId),
    startedAtEpoch: optionalNumber(raw.startedAtEpoch),
    finishedAtEpoch: optionalNumber(raw.finishedAtEpoch),
    errorCode: optionalString(raw.errorCode),
    errorDetail: optionalString(raw.errorDetail),
    note: optionalString(raw.note),
  };
}

export function normalizeSportsScheduleEvent(
  raw: unknown,
): SportsScheduleEvent | null {
  if (!isRecord(raw)) return null;
  const schedule = normalizeRecordingSchedule(raw.schedule);
  if (schedule === null) return null;
  if (raw.kind === "started") {
    const recordingId = requiredString(raw.recordingId);
    return recordingId === undefined
      ? null
      : { kind: "started", schedule, recordingId };
  }
  if (raw.kind === "stopped") {
    const path = typeof raw.path === "string" ? raw.path : "";
    const size = nonNegativeNumber(raw.size);
    const reason = requiredString(raw.reason);
    if (size === undefined || reason === undefined) return null;
    return { kind: "stopped", schedule, path, size, reason };
  }
  if (raw.kind === "failed") {
    const code = requiredString(raw.code);
    const detail = typeof raw.detail === "string" ? raw.detail : "";
    if (code === undefined) return null;
    return { kind: "failed", schedule, code, detail };
  }
  if (raw.kind === "skipped") {
    const reason = requiredString(raw.reason);
    return reason === undefined ? null : { kind: "skipped", schedule, reason };
  }
  if (raw.kind === "cancelled") {
    return { kind: "cancelled", schedule };
  }
  return null;
}

function logWarn(message: string): void {
  void captureError({ level: "warn", source: LOG_SOURCE, message });
}

async function invokeWithTimeout<T>(
  command: string,
  args: Record<string, unknown>,
  timeoutMs: number,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        const timeoutError = new Error(`${command} timed out`);
        timeoutError.name = "TimeoutError";
        reject(timeoutError);
      }, timeoutMs);
    });
    return await Promise.race([invoke<T>(command, args), timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function classifyError(
  error: unknown,
): "timeout" | "command" | "parse" | "unknown" {
  if (error instanceof SportsRecordingError) return error.kind;
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  if (typeof error === "string" || error instanceof Error) return "command";
  return "unknown";
}

async function runScheduleCommand<T>(
  label: "add" | "cancel" | "list",
  command: string,
  args: Record<string, unknown>,
  normalize: (raw: unknown) => T | null,
): Promise<T> {
  try {
    const raw = await invokeWithTimeout<unknown>(
      command,
      args,
      SPORTS_RECORDING_SCHEDULE_TIMEOUT_MS,
    );
    const value = normalize(raw);
    if (value === null) {
      throw new SportsRecordingError(
        "parse",
        `${command} returned malformed data`,
      );
    }
    return value;
  } catch (error: unknown) {
    const kind = classifyError(error);
    logWarn(`sports-schedule-${label}-failed:${kind}`);
    if (error instanceof SportsRecordingError && error.kind === kind) {
      throw error;
    }
    throw new SportsRecordingError(kind, `${command} failed (${kind})`);
  }
}

export interface AddSportsRecordingScheduleInput {
  matchId: string;
  matchName: string;
  kickoffUtc: string;
  homeTeam?: string | undefined;
  awayTeam?: string | undefined;
  leagueName?: string | undefined;
  leagueKey?: string | undefined;
}

export async function addSportsRecordingSchedule(
  input: AddSportsRecordingScheduleInput,
): Promise<RecordingSchedule> {
  const matchId = input.matchId.trim();
  const kickoffUtc = input.kickoffUtc.trim();
  if (matchId === "" || kickoffUtc === "") {
    throw new SportsRecordingError(
      "parse",
      "sports_recording_schedule_add requires matchId and kickoffUtc",
    );
  }
  const args: Record<string, unknown> = {
    matchId,
    matchName: input.matchName.trim(),
    kickoffUtc,
  };
  const homeTeam = input.homeTeam?.trim() ?? "";
  if (homeTeam !== "") args.homeTeam = homeTeam;
  const awayTeam = input.awayTeam?.trim() ?? "";
  if (awayTeam !== "") args.awayTeam = awayTeam;
  const leagueName = input.leagueName?.trim() ?? "";
  if (leagueName !== "") args.leagueName = leagueName;
  const leagueKey = input.leagueKey?.trim() ?? "";
  if (leagueKey !== "") args.leagueKey = leagueKey;
  const schedule = await runScheduleCommand(
    "add",
    SPORTS_RECORDING_SCHEDULE_ADD_COMMAND,
    args,
    normalizeRecordingSchedule,
  );
  useSportsScheduleStore.getState().upsertSchedule(schedule);
  return schedule;
}

export async function cancelSportsRecordingSchedule(
  matchId: string,
): Promise<void> {
  const trimmed = matchId.trim();
  if (trimmed === "") {
    throw new SportsRecordingError(
      "parse",
      "sports_recording_schedule_cancel requires matchId",
    );
  }
  await runScheduleCommand(
    "cancel",
    SPORTS_RECORDING_SCHEDULE_CANCEL_COMMAND,
    { matchId: trimmed },
    (raw) => (raw === undefined || raw === null ? true : null),
  );
  useSportsScheduleStore.getState().removeSchedule(trimmed);
}

export async function listSportsRecordingSchedules(): Promise<
  RecordingSchedule[]
> {
  const schedules = await runScheduleCommand(
    "list",
    SPORTS_RECORDING_SCHEDULES_LIST_COMMAND,
    {},
    (raw) => {
      if (!Array.isArray(raw)) return null;
      const normalized: RecordingSchedule[] = [];
      for (const entry of raw) {
        const schedule = normalizeRecordingSchedule(entry);
        if (schedule !== null) normalized.push(schedule);
      }
      return normalized;
    },
  );
  useSportsScheduleStore.getState().setSchedules(schedules);
  return schedules;
}

export function handleSportsScheduleEvent(event: SportsScheduleEvent): void {
  const scheduleStore = useSportsScheduleStore.getState();
  const name = event.schedule.matchName;
  switch (event.kind) {
    case "started":
      scheduleStore.upsertSchedule(event.schedule);
      showInfoToast(i18next.t("sports.schedule.started", { name }));
      return;
    case "stopped": {
      scheduleStore.upsertSchedule(event.schedule);
      useSportsRecordingStore.getState().bumpSavedRevision();
      const actions = buildRecordingStoppedActions(event.path);
      if (isSportsDiskStopReason(event.reason)) {
        showErrorToast(
          i18next.t("sports.recording.disk_full_stopped", { name }),
          { actions },
        );
      } else {
        showSuccessToast(i18next.t("sports.schedule.stopped", { name }), {
          actions,
        });
      }
      return;
    }
    case "failed":
      scheduleStore.upsertSchedule(event.schedule);
      if (event.schedule.status === "missed") {
        showInfoToast(i18next.t("sports.schedule.missed", { name }));
      } else {
        showErrorToast(i18next.t("sports.schedule.failed", { name }));
      }
      return;
    case "skipped":
      scheduleStore.upsertSchedule(event.schedule);
      showInfoToast(i18next.t("sports.schedule.skipped", { name }));
      return;
    case "cancelled":
      scheduleStore.removeSchedule(event.schedule.matchId);
      return;
  }
}
