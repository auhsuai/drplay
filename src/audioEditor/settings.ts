import { safeLocalStorageGet, safeLocalStorageSet } from "../utils/storageKeys";

// Persistence follows DrPlay's device-local preference convention
// (localStorage + safe wrappers, like sidebarState/appUiState). Keys are
// prefixed drplay_ and intentionally not synced to Drive.

export const EDITOR_SETTINGS_KEY = "drplay_audio_editor_settings";
export const DASHBOARD_SETTINGS_KEY = "drplay_audio_editor_dashboard";

export interface EditorSettings {
  fitTrackHeight: boolean;
  rememberTrackHeight: boolean;
}

export const DEFAULT_EDITOR_SETTINGS: EditorSettings = {
  fitTrackHeight: false,
  rememberTrackHeight: true,
};

export type ExportFormat = "wav" | "flac" | "mp3" | "m4a";
export type MismatchHandling = "matchSource" | "matchDub" | "off";
export type ChannelMode = "mono" | "stereo" | "custom";
export type BitRateMode = "variable" | "constant" | "average";

export interface DashboardSettings {
  sourceFolderId: string;
  dubFolderId: string;
  exportFolderId: string;
  namePrefix: string;
  nameSuffix: string;
  fileExtension: string;
  /** Regex used to pull the episode number from a file name (first capture group). */
  episodePattern: string;
  format: ExportFormat;
  mismatchHandling: MismatchHandling;
  channels: ChannelMode;
  sampleRate: number;
  bitDepth: number;
  bitRateMode: BitRateMode;
  quality: number;
  levelDb: number;
}

export const DEFAULT_DASHBOARD_SETTINGS: DashboardSettings = {
  sourceFolderId: "",
  dubFolderId: "",
  exportFolderId: "",
  namePrefix: "",
  nameSuffix: "",
  fileExtension: "wav",
  episodePattern: "(\\d+)(?!.*\\d)",
  format: "wav",
  mismatchHandling: "off",
  channels: "stereo",
  sampleRate: 48000,
  bitDepth: 24,
  bitRateMode: "variable",
  quality: 2,
  levelDb: 0,
};

const FORMATS: readonly ExportFormat[] = ["wav", "flac", "mp3", "m4a"];
const MISMATCH_MODES: readonly MismatchHandling[] = [
  "matchSource",
  "matchDub",
  "off",
];
const CHANNEL_MODES: readonly ChannelMode[] = ["mono", "stereo", "custom"];
const BIT_RATE_MODES: readonly BitRateMode[] = [
  "variable",
  "constant",
  "average",
];
const SAMPLE_RATES = [
  8000, 11025, 16000, 22050, 32000, 44100, 48000, 88200, 96000, 192000,
];
const BIT_DEPTHS = [16, 24, 32];
const MAX_QUALITY = 10;
const MIN_LEVEL_DB = -60;
const MAX_LEVEL_DB = 12;

function parseJson(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed !== "object" ||
      parsed === null ||
      Array.isArray(parsed)
    ) {
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch {
    return null;
  }
}

function pickBool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function pickString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

function pickEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return typeof value === "string" &&
    (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

function pickNumber(
  value: unknown,
  fallback: number,
  isValid: (n: number) => boolean,
): number {
  return typeof value === "number" && Number.isFinite(value) && isValid(value)
    ? value
    : fallback;
}

export function loadEditorSettings(): EditorSettings {
  const raw = parseJson(
    safeLocalStorageGet(
      EDITOR_SETTINGS_KEY,
      "audio-editor-settings-read",
      "audioEditorSettings",
    ),
  );
  if (!raw) return { ...DEFAULT_EDITOR_SETTINGS };
  return {
    fitTrackHeight: pickBool(
      raw.fitTrackHeight,
      DEFAULT_EDITOR_SETTINGS.fitTrackHeight,
    ),
    rememberTrackHeight: pickBool(
      raw.rememberTrackHeight,
      DEFAULT_EDITOR_SETTINGS.rememberTrackHeight,
    ),
  };
}

export function saveEditorSettings(settings: EditorSettings): void {
  safeLocalStorageSet(
    EDITOR_SETTINGS_KEY,
    JSON.stringify(settings),
    "audio-editor-settings-write",
    "audioEditorSettings",
  );
}

export function loadDashboardSettings(): DashboardSettings {
  const raw = parseJson(
    safeLocalStorageGet(
      DASHBOARD_SETTINGS_KEY,
      "audio-editor-dashboard-read",
      "audioEditorSettings",
    ),
  );
  const d = DEFAULT_DASHBOARD_SETTINGS;
  if (!raw) return { ...d };
  return {
    sourceFolderId: pickString(raw.sourceFolderId, d.sourceFolderId),
    dubFolderId: pickString(raw.dubFolderId, d.dubFolderId),
    exportFolderId: pickString(raw.exportFolderId, d.exportFolderId),
    namePrefix: pickString(raw.namePrefix, d.namePrefix),
    nameSuffix: pickString(raw.nameSuffix, d.nameSuffix),
    fileExtension: pickString(raw.fileExtension, d.fileExtension),
    episodePattern: pickString(raw.episodePattern, d.episodePattern),
    format: pickEnum(raw.format, FORMATS, d.format),
    mismatchHandling: pickEnum(
      raw.mismatchHandling,
      MISMATCH_MODES,
      d.mismatchHandling,
    ),
    channels: pickEnum(raw.channels, CHANNEL_MODES, d.channels),
    sampleRate: pickNumber(raw.sampleRate, d.sampleRate, (n) =>
      SAMPLE_RATES.includes(n),
    ),
    bitDepth: pickNumber(raw.bitDepth, d.bitDepth, (n) =>
      BIT_DEPTHS.includes(n),
    ),
    bitRateMode: pickEnum(raw.bitRateMode, BIT_RATE_MODES, d.bitRateMode),
    quality: pickNumber(
      raw.quality,
      d.quality,
      (n) => Number.isInteger(n) && n >= 0 && n <= MAX_QUALITY,
    ),
    levelDb: pickNumber(
      raw.levelDb,
      d.levelDb,
      (n) => n >= MIN_LEVEL_DB && n <= MAX_LEVEL_DB,
    ),
  };
}

export function saveDashboardSettings(settings: DashboardSettings): void {
  safeLocalStorageSet(
    DASHBOARD_SETTINGS_KEY,
    JSON.stringify(settings),
    "audio-editor-dashboard-write",
    "audioEditorSettings",
  );
}

export function formatEpisodeFileName(
  settings: Pick<
    DashboardSettings,
    "namePrefix" | "nameSuffix" | "fileExtension"
  >,
  episode: number,
): string {
  const extension = settings.fileExtension.replace(/^\.+/, "");
  const base = `${settings.namePrefix}${String(episode)}${settings.nameSuffix}`;
  return extension ? `${base}.${extension}` : base;
}
