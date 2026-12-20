import type { FolderFieldMeta } from "../folderInput";
import {
  AAC_SAMPLE_RATES,
  BIT_RATE_MODES,
  CHANNEL_MODES,
  DEFAULT_EDITOR_SETTINGS,
  DEFAULT_WORKSPACE_RETENTION_CUSTOM_SECONDS,
  FLAC_BIT_DEPTHS,
  FORMATS,
  M4A_KBPS_MAX,
  M4A_KBPS_MIN,
  M4A_MONO_KBPS_MAX,
  MAX_BITRATE_KBPS,
  MAX_CUSTOM_CHANNELS,
  MAX_FLAC_LEVEL,
  MAX_QUALITY,
  MAX_WORKSPACE_RETENTION_CUSTOM_SECONDS,
  MIN_BITRATE_KBPS,
  MIN_WORKSPACE_RETENTION_CUSTOM_SECONDS,
  MISMATCH_MODES,
  MP3_SAMPLE_RATES,
  WAV_BIT_DEPTHS,
  WORKSPACE_RETENTION_MODES,
  type DashboardSettings,
  type EditorSettings,
  type ExportFormat,
  type WorkspaceRetentionMode,
} from "./types";

const WORKSPACE_RETENTION_PRESET_SECONDS: Record<
  Exclude<WorkspaceRetentionMode, "never" | "custom">,
  number
> = {
  "5m": 300,
  "10m": 600,
  "30m": 1800,
  "1h": 3600,
  "2h": 7200,
};

export function clampWorkspaceRetentionCustomSeconds(value: number): number {
  if (!Number.isFinite(value)) {
    return DEFAULT_WORKSPACE_RETENTION_CUSTOM_SECONDS;
  }
  const minutes = Math.min(
    MAX_WORKSPACE_RETENTION_CUSTOM_SECONDS / 60,
    Math.max(
      MIN_WORKSPACE_RETENTION_CUSTOM_SECONDS / 60,
      Math.round(value / 60),
    ),
  );
  return minutes * 60;
}

export function customRetentionFromHoursMinutes(
  hours: number,
  minutes: number,
): number {
  const safeHours = Number.isFinite(hours)
    ? Math.min(24, Math.max(0, Math.floor(hours)))
    : 0;
  const safeMinutes = Number.isFinite(minutes)
    ? Math.min(59, Math.max(0, Math.floor(minutes)))
    : 0;
  return clampWorkspaceRetentionCustomSeconds(
    (safeHours * 60 + safeMinutes) * 60,
  );
}

export function splitRetentionHoursMinutes(seconds: number): {
  hours: number;
  minutes: number;
} {
  const totalMinutes = Math.round(
    clampWorkspaceRetentionCustomSeconds(seconds) / 60,
  );
  return {
    hours: Math.floor(totalMinutes / 60),
    minutes: totalMinutes % 60,
  };
}

export function resolveWorkspaceRetentionSeconds(
  settings: Pick<
    EditorSettings,
    "workspaceRetention" | "workspaceRetentionCustomSeconds"
  >,
): number | null {
  switch (settings.workspaceRetention) {
    case "never":
      return null;
    case "5m":
    case "10m":
    case "30m":
    case "1h":
    case "2h":
      return WORKSPACE_RETENTION_PRESET_SECONDS[settings.workspaceRetention];
    case "custom":
      return clampWorkspaceRetentionCustomSeconds(
        settings.workspaceRetentionCustomSeconds,
      );
    default:
      return 300;
  }
}

export function defaultChannelMatrix(channels: number): number[][] {
  const count = Math.max(
    1,
    Math.min(MAX_CUSTOM_CHANNELS, Math.round(channels)),
  );
  if (count === 1) return [[0.5, 0.5]];
  return Array.from({ length: count }, (_, index) => {
    if (index === 0) return [1, 0];
    if (index === 1) return [0, 1];
    return [0, 0];
  });
}

export function allowedChannelCounts(format: ExportFormat): number[] {
  if (format === "mp3") return [1, 2];
  if (format === "m4a") return [1, 2, 3, 4, 5, 6, 8];
  return [1, 2, 3, 4, 5, 6, 7, 8];
}

export function parseJson(raw: string | null): Record<string, unknown> | null {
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

export function pickFolderMeta(value: unknown): FolderFieldMeta | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  if (record.kind !== "path" && record.kind !== "id") return null;
  if (typeof record.raw !== "string") return null;
  if (!Array.isArray(record.path) || record.path.length === 0) return null;
  const names: string[] = [];
  for (const name of record.path) {
    if (typeof name !== "string") return null;
    names.push(name);
  }
  return {
    kind: record.kind,
    raw: record.raw,
    path: names,
  };
}

export function pickString(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

export function pickEnum<T extends string>(
  value: unknown,
  allowed: readonly T[],
  fallback: T,
): T {
  return typeof value === "string" &&
    (allowed as readonly string[]).includes(value)
    ? (value as T)
    : fallback;
}

export function pickNumber(
  value: unknown,
  fallback: number,
  isValid: (n: number) => boolean,
): number {
  return typeof value === "number" && Number.isFinite(value) && isValid(value)
    ? value
    : fallback;
}

function isFiniteMatrix(value: unknown): value is number[][] {
  return (
    Array.isArray(value) &&
    value.length >= 1 &&
    value.length <= MAX_CUSTOM_CHANNELS &&
    value.every(
      (row) =>
        Array.isArray(row) &&
        row.length === 2 &&
        row.every((cell) => typeof cell === "number" && Number.isFinite(cell)),
    )
  );
}

export function pickMatrix(value: unknown, fallback: number[][]): number[][] {
  return isFiniteMatrix(value)
    ? value.map((row) => row.slice())
    : fallback.map((row) => row.slice());
}

function pickClosest(allowed: readonly number[], value: number): number {
  let best = allowed[0] ?? value;
  let bestDistance = Math.abs(best - value);
  for (const candidate of allowed) {
    const distance = Math.abs(candidate - value);
    if (distance < bestDistance) {
      best = candidate;
      bestDistance = distance;
    }
  }
  return best;
}

function pickAllowedChannelCount(
  format: ExportFormat,
  requested: number,
): number {
  const allowed = allowedChannelCounts(format);
  if (allowed.includes(requested)) return requested;
  const below = allowed.filter((count) => count <= requested);
  if (below.length > 0) return below[below.length - 1] ?? allowed[0] ?? 1;
  return allowed[0] ?? 1;
}

function fitMatrix(matrix: number[][], count: number): number[][] {
  const defaults = defaultChannelMatrix(count);
  return Array.from({ length: count }, (_, index) => {
    const row = matrix[index] ?? defaults[index] ?? [0, 0];
    return [row[0] ?? 0, row[1] ?? 0];
  });
}

export function normalizeDashboardSettings(
  settings: DashboardSettings,
): DashboardSettings {
  const format = pickEnum(settings.format, FORMATS, "wav");
  const bitRateMode = pickEnum(settings.bitRateMode, BIT_RATE_MODES, "preset");
  const channels = pickEnum(settings.channels, CHANNEL_MODES, "stereo");
  const rawCount = pickNumber(
    settings.customChannelCount,
    2,
    (n) => Number.isInteger(n) && n >= 1 && n <= MAX_CUSTOM_CHANNELS,
  );
  const customChannelCount = pickAllowedChannelCount(format, rawCount);
  const matrixInput = isFiniteMatrix(settings.channelMatrix)
    ? settings.channelMatrix
    : defaultChannelMatrix(customChannelCount);
  const channelMatrix = fitMatrix(matrixInput, customChannelCount);

  let sampleRate = pickNumber(
    settings.sampleRate,
    48000,
    (n) => Number.isInteger(n) && n >= 8000 && n <= 192000,
  );
  if (format === "mp3" && !MP3_SAMPLE_RATES.includes(sampleRate)) {
    sampleRate = pickClosest(MP3_SAMPLE_RATES, sampleRate);
  } else if (format === "m4a" && !AAC_SAMPLE_RATES.includes(sampleRate)) {
    sampleRate = pickClosest(AAC_SAMPLE_RATES, sampleRate);
  }

  const allowedDepths =
    format === "flac"
      ? FLAC_BIT_DEPTHS
      : format === "wav"
        ? WAV_BIT_DEPTHS
        : WAV_BIT_DEPTHS;
  const depthInput = pickNumber(
    settings.bitDepth,
    24,
    (n) => n === 16 || n === 24 || n === 32,
  );
  const bitDepth = allowedDepths.includes(depthInput)
    ? depthInput
    : pickClosest(allowedDepths, depthInput);

  let quality = Math.round(
    pickNumber(settings.quality, 2, (n) => n >= 0 && n <= MAX_QUALITY),
  );
  if (bitRateMode === "preset") quality = Math.min(3, quality);
  else if (bitRateMode === "variable") quality = Math.min(9, quality);

  let bitrateKbps =
    typeof settings.bitrateKbps === "number" &&
    Number.isFinite(settings.bitrateKbps)
      ? Math.round(settings.bitrateKbps)
      : 192;
  bitrateKbps = Math.min(
    MAX_BITRATE_KBPS,
    Math.max(MIN_BITRATE_KBPS, bitrateKbps),
  );
  if (format === "mp3") {
    bitrateKbps = Math.min(
      MAX_BITRATE_KBPS,
      Math.max(MIN_BITRATE_KBPS, bitrateKbps),
    );
  } else if (format === "m4a") {
    const outputChannels =
      channels === "mono" ? 1 : channels === "stereo" ? 2 : customChannelCount;
    const maxKbps = outputChannels === 1 ? M4A_MONO_KBPS_MAX : M4A_KBPS_MAX;
    bitrateKbps = Math.min(maxKbps, Math.max(M4A_KBPS_MIN, bitrateKbps));
  }

  const flacLevel = Math.round(
    pickNumber(settings.flacLevel, 5, (n) => n >= 0 && n <= MAX_FLAC_LEVEL),
  );
  const mismatchHandling = pickEnum(
    settings.mismatchHandling,
    MISMATCH_MODES,
    "off",
  );

  return {
    ...settings,
    format,
    mismatchHandling,
    channels,
    customChannelCount,
    channelMatrix,
    sampleRate,
    bitDepth,
    bitRateMode,
    quality,
    bitrateKbps,
    flacLevel,
  };
}

export function normalizeEditorSettings(
  settings: Partial<EditorSettings>,
): EditorSettings {
  const d = DEFAULT_EDITOR_SETTINGS;
  const rawCustom = settings.workspaceRetentionCustomSeconds;
  const customSeconds =
    typeof rawCustom === "number" && Number.isFinite(rawCustom)
      ? clampWorkspaceRetentionCustomSeconds(rawCustom)
      : d.workspaceRetentionCustomSeconds;
  return {
    fitTrackHeight: pickBool(settings.fitTrackHeight, d.fitTrackHeight),
    rememberTrackHeight: pickBool(
      settings.rememberTrackHeight,
      d.rememberTrackHeight,
    ),
    workspaceRetention: pickEnum(
      settings.workspaceRetention,
      WORKSPACE_RETENTION_MODES,
      d.workspaceRetention,
    ),
    workspaceRetentionCustomSeconds: customSeconds,
    workspaceRetentionTouched: pickBool(
      settings.workspaceRetentionTouched,
      d.workspaceRetentionTouched,
    ),
    workspaceRetentionNoticeDismissed: pickBool(
      settings.workspaceRetentionNoticeDismissed,
      d.workspaceRetentionNoticeDismissed,
    ),
  };
}

const RESERVED_WINDOWS_NAMES = new Set([
  "CON",
  "PRN",
  "AUX",
  "NUL",
  ...Array.from({ length: 9 }, (_, index) => `COM${String(index + 1)}`),
  ...Array.from({ length: 9 }, (_, index) => `LPT${String(index + 1)}`),
]);

const FORBIDDEN_FILE_CHARS = '<>:"/\\|?*';

function sanitizeForbiddenChars(value: string): string {
  let out = "";
  for (const ch of value) {
    const code = ch.charCodeAt(0);
    out += code < 0x20 || FORBIDDEN_FILE_CHARS.includes(ch) ? "_" : ch;
  }
  return out;
}

/** Drive and Windows forbid <>:"/\|?* and control characters. */
export function sanitizeFileName(name: string): string {
  const replaced = sanitizeForbiddenChars(name).replace(/[. ]+$/g, "");
  if (!replaced) return "export";
  const dot = replaced.lastIndexOf(".");
  const stem = dot > 0 ? replaced.slice(0, dot) : replaced;
  const extension = dot > 0 ? replaced.slice(dot) : "";
  const safeStem = RESERVED_WINDOWS_NAMES.has(stem.toUpperCase())
    ? `_${stem}`
    : stem;
  return `${safeStem}${extension}`;
}

export function formatEpisodeFileName(
  settings: Pick<
    DashboardSettings,
    "namePrefix" | "nameSuffix" | "fileExtension"
  >,
  episode: number,
): string {
  const extension = sanitizeForbiddenChars(
    settings.fileExtension.replace(/^\.+/, ""),
  );
  const base = `${settings.namePrefix}${String(episode)}${settings.nameSuffix}`;
  return sanitizeFileName(extension ? `${base}.${extension}` : base);
}
