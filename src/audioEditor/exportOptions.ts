import type { AudioFormatInfo, Edl } from "./edl";
import { buildEngineConfig, type EngineConfig } from "./project";
import {
  AAC_SAMPLE_RATES,
  FLAC_BIT_DEPTHS,
  FLAC_LEVELS,
  M4A_KBPS_MAX,
  M4A_KBPS_MIN,
  M4A_MONO_KBPS_MAX,
  MP3_BITRATES,
  MP3_SAMPLE_RATES,
  SAMPLE_RATES,
  WAV_BIT_DEPTHS,
  allowedChannelCounts,
  defaultChannelMatrix,
  normalizeDashboardSettings,
  sanitizeFileName,
  type BitRateMode,
  type ChannelMode,
  type DashboardSettings,
  type ExportFormat,
} from "./settings";

export { normalizeDashboardSettings, sanitizeFileName };

export const M4A_DEFAULT_KBPS = 256;

export const BIT_DEPTH_OPTIONS: Record<
  "wav" | "flac",
  { value: string; label: string }[]
> = {
  wav: WAV_BIT_DEPTHS.map((bits) => ({
    value: String(bits),
    label: bits === 32 ? "32-bit float" : `${String(bits)}-bit`,
  })),
  flac: FLAC_BIT_DEPTHS.map((bits) => ({
    value: String(bits),
    label: `${String(bits)}-bit`,
  })),
};

export const FLAC_LEVEL_OPTIONS = FLAC_LEVELS.map((level) => ({
  value: String(level),
  label: String(level),
}));

export const MP3_BIT_RATE_MODE_OPTIONS: {
  value: BitRateMode;
  label: string;
}[] = [
  { value: "preset", label: "Preset" },
  { value: "variable", label: "Variable" },
  { value: "average", label: "Average" },
  { value: "constant", label: "Constant" },
];

export const MP3_PRESET_OPTIONS = [
  { value: "0", label: "Excessive" },
  { value: "1", label: "Extreme" },
  { value: "2", label: "Standard" },
  { value: "3", label: "Medium" },
];

export const MP3_VBR_OPTIONS = Array.from({ length: 10 }, (_, quality) => ({
  value: String(quality),
  label: String(quality),
}));

export const MP3_BITRATE_OPTIONS = MP3_BITRATES.map((kbps) => ({
  value: String(kbps),
  label: `${String(kbps)} kbps`,
}));

export function mp3QualityOptions(
  mode: BitRateMode,
): { value: string; label: string }[] {
  if (mode === "preset") return MP3_PRESET_OPTIONS;
  if (mode === "variable") return MP3_VBR_OPTIONS;
  return MP3_BITRATE_OPTIONS;
}

export function sampleRateOptionsForFormat(format: ExportFormat): number[] {
  if (format === "mp3") return MP3_SAMPLE_RATES;
  if (format === "m4a") return AAC_SAMPLE_RATES;
  return SAMPLE_RATES;
}

function normalizeFormatName(raw: string): ExportFormat | null {
  const lower = raw.trim().toLowerCase();
  if (lower === "wav" || lower === "wave") return "wav";
  if (lower === "flac") return "flac";
  if (lower === "mp3") return "mp3";
  if (lower === "m4a" || lower === "mp4" || lower === "aac") return "m4a";
  return null;
}

export function maxBitrateForChannels(
  format: ExportFormat,
  channels: number,
): number {
  if (format === "m4a") {
    return channels === 1 ? M4A_MONO_KBPS_MAX : M4A_KBPS_MAX;
  }
  return 320;
}

export function minBitrateForFormat(format: ExportFormat): number {
  return format === "m4a" ? M4A_KBPS_MIN : 8;
}

/** Propose export audio options from the real dub file format. */
export function proposeDashboardSettingsFromFormat(
  settings: DashboardSettings,
  info: AudioFormatInfo,
): DashboardSettings {
  const format = normalizeFormatName(info.format) ?? settings.format;
  const proposal: Partial<DashboardSettings> = {
    format,
    fileExtension: format,
  };
  const channels = Math.max(
    1,
    Math.round(info.channels || settings.customChannelCount),
  );
  if (channels === 1) {
    proposal.channels = "mono";
  } else if (channels === 2) {
    proposal.channels = "stereo";
  } else {
    const allowed = allowedChannelCounts(format);
    const below = allowed.filter((count) => count <= channels);
    const count =
      below.length > 0 ? (below[below.length - 1] ?? 2) : (allowed[0] ?? 2);
    proposal.channels = "custom";
    proposal.customChannelCount = count;
    proposal.channelMatrix = defaultChannelMatrix(count);
  }
  if (
    Number.isInteger(info.sampleRate) &&
    info.sampleRate >= 8000 &&
    info.sampleRate <= 192000
  ) {
    proposal.sampleRate = info.sampleRate;
  }
  if (
    (format === "wav" || format === "flac") &&
    info.bitDepth !== null &&
    [16, 24, 32].includes(info.bitDepth)
  ) {
    proposal.bitDepth = info.bitDepth;
  }
  if (format === "m4a") {
    proposal.bitrateKbps = M4A_DEFAULT_KBPS;
  }
  return normalizeDashboardSettings({ ...settings, ...proposal });
}

export interface ExportRenderRequestOptions {
  format: ExportFormat;
  channels: ChannelMode;
  outputChannels: number;
  channelMatrix?: number[][];
  sampleRate: number;
  bitDepth: number;
  bitRateMode: BitRateMode;
  quality: number;
  bitrateKbps: number;
  flacLevel: number;
}

export interface ExportRenderRequest {
  config: EngineConfig;
  options: ExportRenderRequestOptions;
}

export function buildExportRenderRequest(
  edl: Edl,
  settingsInput: DashboardSettings,
): ExportRenderRequest {
  const settings = normalizeDashboardSettings(settingsInput);
  const outputChannels =
    settings.channels === "mono"
      ? 1
      : settings.channels === "stereo"
        ? 2
        : settings.customChannelCount;
  const options: ExportRenderRequestOptions = {
    format: settings.format,
    channels: settings.channels,
    outputChannels,
    ...(settings.channels === "custom"
      ? {
          channelMatrix: settings.channelMatrix.map((row) => [
            row[0] ?? 0,
            row[1] ?? 0,
          ]),
        }
      : {}),
    sampleRate: settings.sampleRate,
    bitDepth: settings.bitDepth,
    bitRateMode: settings.bitRateMode,
    quality: settings.quality,
    bitrateKbps: settings.bitrateKbps,
    flacLevel: settings.flacLevel,
  };
  const config = buildEngineConfig(edl);
  return {
    config: {
      ...config,
      // Export is sample-rate independent from monitoring volume; keep the
      // real EDL tracks/clips and let Rust bypass volume_db for export.
      tracks: config.tracks.map((track) => ({ ...track })),
      clips: config.clips.map((clip) => ({ ...clip })),
    },
    options,
  };
}
