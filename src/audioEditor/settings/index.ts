import { getActiveAccountId } from "../../utils/activeAccount";
import {
  readScopedValue,
  writeScopedValue,
} from "../../utils/accountScopedStorage";
import {
  DEFAULT_USER_EMAIL,
  safeLocalStorageGet,
  safeLocalStorageSet,
} from "../../utils/storageKeys";
import {
  BIT_RATE_MODES,
  CHANNEL_MODES,
  DEFAULT_DASHBOARD_SETTINGS,
  DEFAULT_EDITOR_SETTINGS,
  DASHBOARD_SETTINGS_KEY,
  EDITOR_SETTINGS_KEY,
  FORMATS,
  MAX_CUSTOM_CHANNELS,
  MAX_FLAC_LEVEL,
  MAX_QUALITY,
  MAX_BITRATE_KBPS,
  MIN_BITRATE_KBPS,
  MISMATCH_MODES,
  WAV_BIT_DEPTHS,
  type DashboardSettings,
  type EditorSettings,
} from "./types";
import {
  defaultChannelMatrix,
  normalizeDashboardSettings,
  normalizeEditorSettings,
  pickEnum,
  pickFolderMeta,
  pickMatrix,
  pickNumber,
  pickString,
  parseJson,
} from "./normalize";

export {
  AAC_SAMPLE_RATES,
  DASHBOARD_SETTINGS_KEY,
  DEFAULT_DASHBOARD_SETTINGS,
  DEFAULT_EDITOR_SETTINGS,
  DEFAULT_WORKSPACE_RETENTION_CUSTOM_SECONDS,
  DEFAULT_WORKSPACE_RETENTION_MODE,
  EDITOR_SETTINGS_KEY,
  FLAC_BIT_DEPTHS,
  FLAC_LEVELS,
  M4A_KBPS_MAX,
  M4A_KBPS_MIN,
  M4A_MONO_KBPS_MAX,
  MAX_CUSTOM_CHANNELS,
  MAX_WORKSPACE_RETENTION_CUSTOM_SECONDS,
  MIN_WORKSPACE_RETENTION_CUSTOM_SECONDS,
  MP3_BITRATES,
  MP3_SAMPLE_RATES,
  SAMPLE_RATES,
  WAV_BIT_DEPTHS,
  WORKSPACE_RETENTION_MODES,
} from "./types";
export type {
  BitRateMode,
  ChannelMode,
  DashboardSettings,
  EditorSettings,
  ExportFormat,
  MismatchHandling,
  WorkspaceRetentionMode,
} from "./types";
export {
  allowedChannelCounts,
  clampWorkspaceRetentionCustomSeconds,
  customRetentionFromHoursMinutes,
  defaultChannelMatrix,
  formatEpisodeFileName,
  normalizeDashboardSettings,
  normalizeEditorSettings,
  resolveWorkspaceRetentionSeconds,
  sanitizeFileName,
  splitRetentionHoursMinutes,
} from "./normalize";

export function loadEditorSettings(): EditorSettings {
  const raw = parseJson(
    safeLocalStorageGet(
      EDITOR_SETTINGS_KEY,
      "audio-editor-settings-read",
      "audioEditorSettings",
    ),
  );
  if (!raw) return { ...DEFAULT_EDITOR_SETTINGS };
  return normalizeEditorSettings(raw);
}

export function saveEditorSettings(settings: EditorSettings): void {
  safeLocalStorageSet(
    EDITOR_SETTINGS_KEY,
    JSON.stringify(normalizeEditorSettings(settings)),
    "audio-editor-settings-write",
    "audioEditorSettings",
  );
}

export function audioEditorWorkspaceId(base: string): string {
  const accountId = getActiveAccountId();
  if (accountId === DEFAULT_USER_EMAIL) return base;
  const safe = accountId.replace(/[^a-zA-Z0-9._-]/g, "_");
  return `${safe}-${base}`;
}

export function loadDashboardSettings(): DashboardSettings {
  const raw = parseJson(
    readScopedValue(
      DASHBOARD_SETTINGS_KEY,
      getActiveAccountId(),
      "audio-editor-dashboard-read",
      "audioEditorSettings",
    ),
  );
  const d = DEFAULT_DASHBOARD_SETTINGS;
  if (!raw) {
    return normalizeDashboardSettings({
      ...d,
      channelMatrix: d.channelMatrix.map((row) => row.slice()),
    });
  }
  const loaded: DashboardSettings = {
    sourceFolderId: pickString(raw.sourceFolderId, d.sourceFolderId),
    dubFolderId: pickString(raw.dubFolderId, d.dubFolderId),
    exportFolderId: pickString(raw.exportFolderId, d.exportFolderId),
    sourceFolderMeta: pickFolderMeta(raw.sourceFolderMeta),
    dubFolderMeta: pickFolderMeta(raw.dubFolderMeta),
    exportFolderMeta: pickFolderMeta(raw.exportFolderMeta),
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
    customChannelCount: pickNumber(
      raw.customChannelCount,
      d.customChannelCount,
      (n) => Number.isInteger(n) && n >= 1 && n <= MAX_CUSTOM_CHANNELS,
    ),
    channelMatrix: pickMatrix(raw.channelMatrix, defaultChannelMatrix(2)),
    sampleRate: pickNumber(
      raw.sampleRate,
      d.sampleRate,
      (n) => Number.isInteger(n) && n >= 8000 && n <= 192000,
    ),
    bitDepth: pickNumber(raw.bitDepth, d.bitDepth, (n) =>
      WAV_BIT_DEPTHS.includes(n),
    ),
    bitRateMode: pickEnum(raw.bitRateMode, BIT_RATE_MODES, d.bitRateMode),
    quality: pickNumber(
      raw.quality,
      d.quality,
      (n) => Number.isInteger(n) && n >= 0 && n <= MAX_QUALITY,
    ),
    bitrateKbps: pickNumber(
      raw.bitrateKbps,
      d.bitrateKbps,
      (n) =>
        Number.isInteger(n) && n >= MIN_BITRATE_KBPS && n <= MAX_BITRATE_KBPS,
    ),
    flacLevel: pickNumber(
      raw.flacLevel,
      d.flacLevel,
      (n) => Number.isInteger(n) && n >= 0 && n <= MAX_FLAC_LEVEL,
    ),
  };
  return normalizeDashboardSettings(loaded);
}

export function saveDashboardSettings(settings: DashboardSettings): void {
  writeScopedValue(
    DASHBOARD_SETTINGS_KEY,
    JSON.stringify(settings),
    getActiveAccountId(),
    "audio-editor-dashboard-write",
    "audioEditorSettings",
  );
}

