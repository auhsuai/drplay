import { invoke } from "@tauri-apps/api/core";
import i18next from "i18next";
import {
  useSportsRecordingStore,
  type SportsRecordingInfo,
  type SportsRecordingLanguage,
  type SportsRecordingStatus,
} from "../store/sportsRecordingStore";
import { captureError } from "./errorLog";
import { formatBytes } from "./formatBytes";
import { formatTime } from "./formatTime";
import { showErrorToast, showInfoToast, showSuccessToast } from "./simpleToast";
import {
  buildRecordingStoppedActions,
  isSportsDiskStopReason,
} from "./sportsRecordingActions";

export const SPORTS_RECORDING_START_COMMAND = "sports_recording_start";
export const SPORTS_RECORDING_STOP_COMMAND = "sports_recording_stop";
export const SPORTS_RECORDING_UNDO_STOP_COMMAND = "sports_recording_undo_stop";
export const SPORTS_RECORDINGS_LIST_COMMAND = "sports_recordings_list";
export const SPORTS_RECORDING_EVENT = "sports-recording-event";
export const SPORTS_RECORDING_START_TIMEOUT_MS = 60_000;
export const SPORTS_RECORDING_STOP_TIMEOUT_MS = 5_000;
export const SPORTS_RECORDINGS_LIST_TIMEOUT_MS = 5_000;
export const SPORTS_RECORDING_STOP_UNDO_MS = 6_000;

const LOG_SOURCE = "sportsRecording";

export type SportsRecordingErrorKind =
  "timeout" | "command" | "parse" | "unknown";

export class SportsRecordingError extends Error {
  readonly kind: SportsRecordingErrorKind;
  readonly rustCode: string | undefined;

  constructor(
    kind: SportsRecordingErrorKind,
    message: string,
    rustCode?: string,
  ) {
    super(message);
    this.name = "SportsRecordingError";
    this.kind = kind;
    this.rustCode = rustCode;
  }
}

function parseRustCode(error: unknown): string | undefined {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  const match = /^([a-z][a-z0-9_]*)\s+\[/i.exec(message.trim());
  return match?.[1]?.toLowerCase();
}

export type SportsRecordingEvent =
  | { kind: "started"; recording: SportsRecordingInfo }
  | { kind: "progress"; recordings: SportsRecordingInfo[] }
  | {
      kind: "switched";
      recordingId: string;
      matchId: string;
      matchName: string;
      fromSourceName: string;
      toSourceName: string;
      sourceId: string;
      language: SportsRecordingLanguage;
      elapsedMs: number;
      size: number;
    }
  | {
      kind: "diskLow";
      recordingId: string;
      matchId: string;
      matchName: string;
      freeBytes: number;
      size: number;
      stopping: boolean;
    }
  | {
      kind: "stopped";
      recordingId: string;
      matchId: string;
      matchName: string;
      path: string;
      size: number;
      reason: string;
      elapsedMs: number;
    }
  | {
      kind: "failed";
      recordingId: string;
      matchId: string;
      matchName: string;
      code: string;
      detail: string;
      size: number;
      elapsedMs: number;
    };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== ""
    ? value.trim()
    : undefined;
}

function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

function normalizeLanguage(value: unknown): SportsRecordingLanguage {
  return value === "vi" || value === "en" ? value : null;
}

function normalizeStatus(value: unknown): SportsRecordingStatus | null {
  return value === "recording" || value === "stopping" ? value : null;
}

export function normalizeSportsRecordingInfo(
  raw: unknown,
): SportsRecordingInfo | null {
  if (!isRecord(raw)) return null;
  const recordingId = nonEmptyString(raw.recordingId);
  const matchId = nonEmptyString(raw.matchId);
  const matchName = nonEmptyString(raw.matchName);
  const sourceId = nonEmptyString(raw.sourceId);
  const sourceName = nonEmptyString(raw.sourceName);
  const elapsedMs = nonNegativeNumber(raw.elapsedMs);
  const size = nonNegativeNumber(raw.size);
  const status = normalizeStatus(raw.status);
  if (
    recordingId === undefined ||
    matchId === undefined ||
    matchName === undefined ||
    sourceId === undefined ||
    sourceName === undefined ||
    elapsedMs === undefined ||
    size === undefined ||
    status === null
  ) {
    return null;
  }
  return {
    recordingId,
    matchId,
    matchName,
    sourceId,
    sourceName,
    language: normalizeLanguage(raw.language),
    elapsedMs,
    size,
    status,
    diskLow: raw.diskLow === true,
  };
}

export function normalizeSportsRecordingEvent(
  raw: unknown,
): SportsRecordingEvent | null {
  if (!isRecord(raw)) return null;
  const kind = raw.kind;
  if (kind === "started") {
    const recording = normalizeSportsRecordingInfo(raw.recording);
    return recording === null ? null : { kind: "started", recording };
  }
  if (kind === "progress") {
    if (!Array.isArray(raw.recordings)) return null;
    const recordings: SportsRecordingInfo[] = [];
    for (const entry of raw.recordings) {
      const normalized = normalizeSportsRecordingInfo(entry);
      if (normalized !== null) recordings.push(normalized);
    }
    return { kind: "progress", recordings };
  }
  const recordingId = nonEmptyString(raw.recordingId);
  const matchId = nonEmptyString(raw.matchId);
  const matchName = nonEmptyString(raw.matchName);
  if (
    recordingId === undefined ||
    matchId === undefined ||
    matchName === undefined
  ) {
    return null;
  }
  if (kind === "switched") {
    const fromSourceName = nonEmptyString(raw.fromSourceName);
    const toSourceName = nonEmptyString(raw.toSourceName);
    const sourceId = nonEmptyString(raw.sourceId);
    const elapsedMs = nonNegativeNumber(raw.elapsedMs);
    const size = nonNegativeNumber(raw.size);
    if (
      fromSourceName === undefined ||
      toSourceName === undefined ||
      sourceId === undefined ||
      elapsedMs === undefined ||
      size === undefined
    ) {
      return null;
    }
    return {
      kind: "switched",
      recordingId,
      matchId,
      matchName,
      fromSourceName,
      toSourceName,
      sourceId,
      language: normalizeLanguage(raw.language),
      elapsedMs,
      size,
    };
  }
  if (kind === "diskLow") {
    const freeBytes = nonNegativeNumber(raw.freeBytes);
    const size = nonNegativeNumber(raw.size);
    if (freeBytes === undefined || size === undefined) return null;
    return {
      kind: "diskLow",
      recordingId,
      matchId,
      matchName,
      freeBytes,
      size,
      stopping: raw.stopping === true,
    };
  }
  if (kind === "stopped") {
    const path = nonEmptyString(raw.path) ?? "";
    const size = nonNegativeNumber(raw.size);
    const reason = nonEmptyString(raw.reason);
    const elapsedMs = nonNegativeNumber(raw.elapsedMs);
    if (size === undefined || reason === undefined || elapsedMs === undefined) {
      return null;
    }
    return {
      kind: "stopped",
      recordingId,
      matchId,
      matchName,
      path,
      size,
      reason,
      elapsedMs,
    };
  }
  if (kind === "failed") {
    const code = nonEmptyString(raw.code);
    const detail = typeof raw.detail === "string" ? raw.detail : "";
    const size = nonNegativeNumber(raw.size);
    const elapsedMs = nonNegativeNumber(raw.elapsedMs);
    if (code === undefined || size === undefined || elapsedMs === undefined) {
      return null;
    }
    return {
      kind: "failed",
      recordingId,
      matchId,
      matchName,
      code,
      detail,
      size,
      elapsedMs,
    };
  }
  return null;
}

export function formatRecordingElapsed(elapsedMs: number): string {
  return formatTime(Math.floor(Math.max(0, elapsedMs) / 1000));
}

export function formatRecordingSize(size: number): string {
  return formatBytes(size);
}

export function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

function logWarn(message: string): void {
  void captureError({ level: "warn", source: LOG_SOURCE, message });
}

function classifyError(error: unknown): SportsRecordingErrorKind {
  if (error instanceof SportsRecordingError) return error.kind;
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  if (typeof error === "string" || error instanceof Error) return "command";
  return "unknown";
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

async function runCommand<T>(
  label: "start" | "stop" | "undo-stop" | "list",
  command: string,
  args: Record<string, unknown>,
  timeoutMs: number,
  normalize: (raw: unknown) => T | null,
): Promise<T> {
  try {
    const raw = await invokeWithTimeout<unknown>(command, args, timeoutMs);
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
    logWarn(`sports-recording-${label}-failed:${kind}`);
    if (error instanceof SportsRecordingError && error.kind === kind)
      throw error;
    throw new SportsRecordingError(
      kind,
      `${command} failed (${kind})`,
      parseRustCode(error),
    );
  }
}

export async function startSportsRecording(input: {
  matchId: string;
  sourceId?: string | undefined;
  matchName?: string | undefined;
  homeTeam?: string | undefined;
  awayTeam?: string | undefined;
  leagueName?: string | undefined;
  kickoffUtc?: string | undefined;
  scoreHome?: number | undefined;
  scoreAway?: number | undefined;
}): Promise<SportsRecordingInfo> {
  const matchId = input.matchId.trim();
  if (matchId === "") {
    throw new SportsRecordingError(
      "parse",
      "sports_recording_start requires matchId",
    );
  }
  const args: Record<string, unknown> = { matchId };
  const sourceId = input.sourceId?.trim() ?? "";
  if (sourceId !== "") args.sourceId = sourceId;
  const matchName = input.matchName?.trim() ?? "";
  if (matchName !== "") args.matchName = matchName;
  const homeTeam = input.homeTeam?.trim() ?? "";
  if (homeTeam !== "") args.homeTeam = homeTeam;
  const awayTeam = input.awayTeam?.trim() ?? "";
  if (awayTeam !== "") args.awayTeam = awayTeam;
  const leagueName = input.leagueName?.trim() ?? "";
  if (leagueName !== "") args.leagueName = leagueName;
  const kickoffUtc = input.kickoffUtc?.trim() ?? "";
  if (kickoffUtc !== "") args.kickoffUtc = kickoffUtc;
  if (input.scoreHome !== undefined) args.scoreHome = input.scoreHome;
  if (input.scoreAway !== undefined) args.scoreAway = input.scoreAway;
  const info = await runCommand(
    "start",
    SPORTS_RECORDING_START_COMMAND,
    args,
    SPORTS_RECORDING_START_TIMEOUT_MS,
    normalizeSportsRecordingInfo,
  );
  useSportsRecordingStore.getState().upsertRecording(info);
  return info;
}

export async function stopSportsRecording(recordingId: string): Promise<void> {
  const trimmed = recordingId.trim();
  if (trimmed === "") {
    throw new SportsRecordingError(
      "parse",
      "sports_recording_stop requires recordingId",
    );
  }
  await runCommand(
    "stop",
    SPORTS_RECORDING_STOP_COMMAND,
    { recordingId: trimmed },
    SPORTS_RECORDING_STOP_TIMEOUT_MS,
    (raw) => (raw === undefined || raw === null ? true : null),
  );
  useSportsRecordingStore.getState().updateRecording(trimmed, {
    status: "stopping",
  });
}

export async function undoSportsRecordingStop(
  recordingId: string,
): Promise<void> {
  const trimmed = recordingId.trim();
  if (trimmed === "") {
    throw new SportsRecordingError(
      "parse",
      "sports_recording_undo_stop requires recordingId",
    );
  }
  await runCommand(
    "undo-stop",
    SPORTS_RECORDING_UNDO_STOP_COMMAND,
    { recordingId: trimmed },
    SPORTS_RECORDING_STOP_TIMEOUT_MS,
    (raw) => (raw === undefined || raw === null ? true : null),
  );
  useSportsRecordingStore.getState().updateRecording(trimmed, {
    status: "recording",
  });
}

export async function stopSportsRecordingWithFeedback(
  recordingId: string,
): Promise<boolean> {
  const current = useSportsRecordingStore
    .getState()
    .recordings.find((item) => item.recordingId === recordingId);
  try {
    await stopSportsRecording(recordingId);
    showInfoToast(
      i18next.t("sports.recording.stop_undo", {
        name: current?.matchName ?? "",
      }),
      {
        duration: SPORTS_RECORDING_STOP_UNDO_MS,
        actions: [
          {
            label: i18next.t("sports.recording.undo"),
            onClick: () => {
              void undoSportsRecordingStop(recordingId).catch(
                (error: unknown) => {
                  logWarn(
                    `sports-recording-undo-failed:${classifyError(error)}`,
                  );
                  showErrorToast(i18next.t("sports.recording.undo_failed"));
                },
              );
            },
          },
        ],
      },
    );
    return true;
  } catch (error: unknown) {
    logWarn(`sports-recording-stop-with-feedback:${classifyError(error)}`);
    showErrorToast(i18next.t("sports.recording.stop_failed"));
    return false;
  }
}

export async function listSportsRecordings(): Promise<SportsRecordingInfo[]> {
  const list = await runCommand(
    "list",
    SPORTS_RECORDINGS_LIST_COMMAND,
    {},
    SPORTS_RECORDINGS_LIST_TIMEOUT_MS,
    (raw) => {
      if (!Array.isArray(raw)) return null;
      const normalized: SportsRecordingInfo[] = [];
      for (const entry of raw) {
        const item = normalizeSportsRecordingInfo(entry);
        if (item !== null) normalized.push(item);
      }
      return normalized;
    },
  );
  useSportsRecordingStore.getState().setRecordings(list);
  return list;
}

export function handleSportsRecordingEvent(event: SportsRecordingEvent): void {
  const store = useSportsRecordingStore.getState();
  switch (event.kind) {
    case "started":
      store.upsertRecording(event.recording);
      return;
    case "progress":
      store.setRecordings(event.recordings);
      return;
    case "switched":
      store.updateRecording(event.recordingId, {
        sourceId: event.sourceId,
        sourceName: event.toSourceName,
        language: event.language,
        elapsedMs: event.elapsedMs,
        size: event.size,
      });
      showInfoToast(
        i18next.t("sports.recording.switched", {
          from: event.fromSourceName,
          to: event.toSourceName,
        }),
      );
      return;
    case "diskLow":
      store.updateRecording(event.recordingId, { diskLow: true });
      if (event.stopping) {
        showErrorToast(i18next.t("sports.recording.disk_stopping"));
      } else {
        showInfoToast(
          i18next.t("sports.recording.disk_low", {
            free: formatBytes(event.freeBytes),
          }),
        );
      }
      return;
    case "stopped": {
      store.removeRecording(event.recordingId);
      store.bumpSavedRevision();
      const actions = buildRecordingStoppedActions(event.path);
      if (isSportsDiskStopReason(event.reason)) {
        showErrorToast(
          i18next.t("sports.recording.disk_full_stopped", {
            name: event.matchName,
          }),
          { actions },
        );
      } else {
        showSuccessToast(
          i18next.t("sports.recording.stopped", { name: event.matchName }),
          { actions },
        );
      }
      return;
    }
    case "failed":
      store.removeRecording(event.recordingId);
      store.bumpSavedRevision();
      showErrorToast(
        i18next.t("sports.recording.failed", { name: event.matchName }),
      );
      return;
  }
}
