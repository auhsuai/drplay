import { invoke } from "@tauri-apps/api/core";
import type { Track } from "../types";
import { useSportsRecordingStore } from "../store/sportsRecordingStore";
import { captureError } from "./errorLog";

export const SPORTS_RECORDINGS_SAVED_LIST_COMMAND =
  "sports_recordings_saved_list";
export const SPORTS_RECORDINGS_SAVED_DELETE_COMMAND =
  "sports_recordings_saved_delete";
export const SPORTS_RECORDINGS_GET_SETTINGS_COMMAND =
  "sports_recordings_get_settings";
export const SPORTS_RECORDINGS_SET_DIRECTORY_COMMAND =
  "sports_recordings_set_directory";
export const SPORTS_RECORDINGS_OPEN_FOLDER_COMMAND =
  "sports_recordings_open_folder";
export const SPORTS_RECORDINGS_SAVED_LIST_TIMEOUT_MS = 10_000;
export const SPORTS_RECORDINGS_COMMAND_TIMEOUT_MS = 10_000;

const LOG_SOURCE = "sportsRecordings";

export type SportsRecordingsErrorKind =
  "timeout" | "command" | "parse" | "unknown";

export class SportsRecordingsError extends Error {
  readonly kind: SportsRecordingsErrorKind;

  constructor(kind: SportsRecordingsErrorKind, message: string) {
    super(message);
    this.name = "SportsRecordingsError";
    this.kind = kind;
  }
}

export type SportsSavedRecordingLanguage = "vi" | "en" | null;

export interface SportsSavedRecording {
  path: string;
  fileName: string;
  displayName: string;
  matchName: string;
  homeTeam: string | null;
  awayTeam: string | null;
  leagueName: string | null;
  scoreHome: number | null;
  scoreAway: number | null;
  sourceName: string | null;
  language: SportsSavedRecordingLanguage;
  date: string | null;
  year: number | null;
  durationMs: number;
  sizeBytes: number;
  incomplete: boolean;
}

export interface SportsSavedRecordingsList {
  recordings: SportsSavedRecording[];
  totalSizeBytes: number;
  directory: string;
  freeBytes: number | null;
}

export interface SportsRecordingSettings {
  recordingsDir: string;
  freeBytes: number | null;
}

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

function optionalText(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed === "" ? null : trimmed;
}

function optionalScore(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === "number" && Number.isInteger(value) && value >= 0
    ? value
    : undefined;
}

function optionalYear(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === "number" && Number.isInteger(value)
    ? value
    : undefined;
}

function optionalFreeBytes(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  return nonNegativeNumber(value);
}

export function normalizeSavedRecording(
  raw: unknown,
): SportsSavedRecording | null {
  if (!isRecord(raw)) return null;
  const path = nonEmptyString(raw.path);
  const fileName = nonEmptyString(raw.fileName);
  const displayName = nonEmptyString(raw.displayName);
  const matchName = nonEmptyString(raw.matchName);
  const homeTeam = optionalText(raw.homeTeam);
  const awayTeam = optionalText(raw.awayTeam);
  const leagueName = optionalText(raw.leagueName);
  const scoreHome = optionalScore(raw.scoreHome);
  const scoreAway = optionalScore(raw.scoreAway);
  const sourceName = optionalText(raw.sourceName);
  const date = optionalText(raw.date);
  const year = optionalYear(raw.year);
  const durationMs = nonNegativeNumber(raw.durationMs);
  const sizeBytes = nonNegativeNumber(raw.sizeBytes);
  const incomplete = raw.incomplete;
  if (
    path === undefined ||
    fileName === undefined ||
    displayName === undefined ||
    matchName === undefined ||
    homeTeam === undefined ||
    awayTeam === undefined ||
    leagueName === undefined ||
    scoreHome === undefined ||
    scoreAway === undefined ||
    sourceName === undefined ||
    date === undefined ||
    year === undefined ||
    durationMs === undefined ||
    sizeBytes === undefined ||
    typeof incomplete !== "boolean"
  ) {
    return null;
  }
  const rawLanguage = raw.language;
  let language: SportsSavedRecordingLanguage;
  if (rawLanguage === null || rawLanguage === undefined) {
    language = null;
  } else if (rawLanguage === "vi" || rawLanguage === "en") {
    language = rawLanguage;
  } else {
    return null;
  }
  return {
    path,
    fileName,
    displayName,
    matchName,
    homeTeam,
    awayTeam,
    leagueName,
    scoreHome,
    scoreAway,
    sourceName,
    language,
    date,
    year,
    durationMs,
    sizeBytes,
    incomplete,
  };
}

function normalizeSavedList(raw: unknown): SportsSavedRecordingsList | null {
  if (!isRecord(raw)) return null;
  if (!Array.isArray(raw.recordings)) return null;
  const recordings: SportsSavedRecording[] = [];
  for (const entry of raw.recordings) {
    const normalized = normalizeSavedRecording(entry);
    if (normalized !== null) recordings.push(normalized);
  }
  const totalSizeBytes = nonNegativeNumber(raw.totalSizeBytes);
  const directory = nonEmptyString(raw.directory);
  const freeBytes = optionalFreeBytes(raw.freeBytes);
  if (
    totalSizeBytes === undefined ||
    directory === undefined ||
    freeBytes === undefined
  ) {
    return null;
  }
  return { recordings, totalSizeBytes, directory, freeBytes };
}

function normalizeSettings(raw: unknown): SportsRecordingSettings | null {
  if (!isRecord(raw)) return null;
  const recordingsDir = nonEmptyString(raw.recordingsDir);
  const freeBytes = optionalFreeBytes(raw.freeBytes);
  if (recordingsDir === undefined || freeBytes === undefined) return null;
  return { recordingsDir, freeBytes };
}

function classifyError(error: unknown): SportsRecordingsErrorKind {
  if (error instanceof Error && error.name === "TimeoutError") return "timeout";
  if (typeof error === "string" || error instanceof Error) return "command";
  return "unknown";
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

async function runCommand<T>(
  label: string,
  command: string,
  args: Record<string, unknown>,
  normalize: (raw: unknown) => T | null,
): Promise<T> {
  try {
    const raw = await invokeWithTimeout<unknown>(
      command,
      args,
      SPORTS_RECORDINGS_COMMAND_TIMEOUT_MS,
    );
    const value = normalize(raw);
    if (value === null) {
      throw new SportsRecordingsError(
        "parse",
        `${command} returned malformed data`,
      );
    }
    return value;
  } catch (error: unknown) {
    if (error instanceof SportsRecordingsError && error.kind === "parse") {
      logWarn(`sports-recordings-${label}-failed:parse`);
      throw error;
    }
    const kind = classifyError(error);
    logWarn(`sports-recordings-${label}-failed:${kind}`);
    throw new SportsRecordingsError(kind, `${command} failed (${kind})`);
  }
}

export async function listSavedSportsRecordings(): Promise<SportsSavedRecordingsList> {
  return runCommand(
    "saved-list",
    SPORTS_RECORDINGS_SAVED_LIST_COMMAND,
    {},
    normalizeSavedList,
  );
}

export async function deleteSavedSportsRecording(path: string): Promise<void> {
  const trimmed = path.trim();
  if (trimmed === "") {
    throw new SportsRecordingsError(
      "parse",
      "sports_recordings_saved_delete requires path",
    );
  }
  await runCommand(
    "saved-delete",
    SPORTS_RECORDINGS_SAVED_DELETE_COMMAND,
    { path: trimmed },
    (raw) => (raw === undefined || raw === null ? true : null),
  );
  useSportsRecordingStore.getState().bumpSavedRevision();
}

export async function getSportsRecordingSettings(): Promise<SportsRecordingSettings> {
  return runCommand(
    "get-settings",
    SPORTS_RECORDINGS_GET_SETTINGS_COMMAND,
    {},
    normalizeSettings,
  );
}

export async function setSportsRecordingsDirectory(
  directory: string,
): Promise<SportsRecordingSettings> {
  const trimmed = directory.trim();
  if (trimmed === "") {
    throw new SportsRecordingsError(
      "parse",
      "sports_recordings_set_directory requires directory",
    );
  }
  const settings = await runCommand(
    "set-directory",
    SPORTS_RECORDINGS_SET_DIRECTORY_COMMAND,
    { directory: trimmed },
    normalizeSettings,
  );
  useSportsRecordingStore.getState().bumpSavedRevision();
  return settings;
}

export async function openSportsRecordingsFolder(): Promise<void> {
  await runCommand(
    "open-folder",
    SPORTS_RECORDINGS_OPEN_FOLDER_COMMAND,
    {},
    (raw) => (raw === undefined || raw === null ? true : null),
  );
}

export function isSportsRecordingTrack(
  track: { sportsRecording?: unknown } | null | undefined,
): boolean {
  return track?.sportsRecording !== undefined && track.sportsRecording !== null;
}

/**
 * Builds a normal local VOD Track for a saved recording. It deliberately has
 * no live `sports` marker so the player/UI keeps seek and records Recent like
 * any other local video file.
 */
export function buildRecordingTrack(recording: SportsSavedRecording): Track {
  const originalName = recording.fileName.endsWith(".part")
    ? recording.fileName.slice(0, -".part".length)
    : recording.fileName;
  const artistParts = [recording.leagueName, recording.sourceName].filter(
    (part): part is string => part !== null && part.trim() !== "",
  );
  return {
    id: `sports-recording:${recording.path}`,
    title: recording.matchName || recording.displayName,
    artist: artistParts.join(" · "),
    streamUrl: recording.path,
    originalName,
    size: recording.sizeBytes,
    sportsRecording: {
      path: recording.path,
      displayName: recording.displayName,
      matchName: recording.matchName,
      sourceName: recording.sourceName ?? "",
      incomplete: recording.incomplete,
    },
  };
}
