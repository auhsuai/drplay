import type { FolderFieldMeta } from "../folderInput";

// Persistence follows DrPlay's device-local preference convention
// (localStorage + safe wrappers, like sidebarState/appUiState). Keys are
// prefixed drplay_ and intentionally not synced to Drive.

export const EDITOR_SETTINGS_KEY = "drplay_audio_editor_settings";
export const DASHBOARD_SETTINGS_KEY = "drplay_audio_editor_dashboard";

export type WorkspaceRetentionMode =
  "never" | "5m" | "10m" | "30m" | "1h" | "2h" | "custom";

export const WORKSPACE_RETENTION_MODES: readonly WorkspaceRetentionMode[] = [
  "never",
  "5m",
  "10m",
  "30m",
  "1h",
  "2h",
  "custom",
];
export const DEFAULT_WORKSPACE_RETENTION_MODE: WorkspaceRetentionMode = "5m";
export const DEFAULT_WORKSPACE_RETENTION_CUSTOM_SECONDS = 300;
export const MIN_WORKSPACE_RETENTION_CUSTOM_SECONDS = 60;
export const MAX_WORKSPACE_RETENTION_CUSTOM_SECONDS = 24 * 60 * 60;

export interface EditorSettings {
  fitTrackHeight: boolean;
  rememberTrackHeight: boolean;
  workspaceRetention: WorkspaceRetentionMode;
  /** Custom retention duration; edited via hh:mm inputs, min 00:01, max 24:00. */
  workspaceRetentionCustomSeconds: number;
  /** True once the user actually changed workspace retention (for 05c import). */
  workspaceRetentionTouched: boolean;
  /** True once the user ticked "Don't show again" on the cleanup notice. */
  workspaceRetentionNoticeDismissed: boolean;
}

export const DEFAULT_EDITOR_SETTINGS: EditorSettings = {
  fitTrackHeight: false,
  rememberTrackHeight: true,
  workspaceRetention: DEFAULT_WORKSPACE_RETENTION_MODE,
  workspaceRetentionCustomSeconds: DEFAULT_WORKSPACE_RETENTION_CUSTOM_SECONDS,
  workspaceRetentionTouched: false,
  workspaceRetentionNoticeDismissed: false,
};

export type ExportFormat = "wav" | "flac" | "mp3" | "m4a";
export type MismatchHandling = "matchSource" | "matchDub" | "off";
export type ChannelMode = "mono" | "stereo" | "custom";
export type BitRateMode = "preset" | "variable" | "average" | "constant";

export interface DashboardSettings {
  sourceFolderId: string;
  dubFolderId: string;
  exportFolderId: string;
  sourceFolderMeta: FolderFieldMeta | null;
  dubFolderMeta: FolderFieldMeta | null;
  exportFolderMeta: FolderFieldMeta | null;
  namePrefix: string;
  nameSuffix: string;
  fileExtension: string;
  /** Regex used to pull the episode number from a file name (first capture group). */
  episodePattern: string;
  format: ExportFormat;
  mismatchHandling: MismatchHandling;
  channels: ChannelMode;
  /** Destination channel count for custom mapping (1..8 depending on format). */
  customChannelCount: number;
  /** Custom mapping matrix: [destination channel][left, right] gains. */
  channelMatrix: number[][];
  sampleRate: number;
  bitDepth: number;
  bitRateMode: BitRateMode;
  /** MP3: preset index (0..3) or VBR quality (0..9). */
  quality: number;
  /** MP3 average/constant and M4A AAC quality in kbps. */
  bitrateKbps: number;
  /** FLAC lossless compression level (0..8). */
  flacLevel: number;
}

export const SAMPLE_RATES = [
  8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 64000, 88200,
  96000, 176400, 192000,
];
export const MP3_SAMPLE_RATES = [32000, 44100, 48000];
export const AAC_SAMPLE_RATES = [
  8000, 11025, 12000, 16000, 22050, 24000, 32000, 44100, 48000, 64000, 88200,
  96000,
];
export const WAV_BIT_DEPTHS = [16, 24, 32];
export const FLAC_BIT_DEPTHS = [16, 24];
export const MP3_BITRATES = [
  8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320,
];
export const FLAC_LEVELS = [0, 1, 2, 3, 4, 5, 6, 7, 8];
export const M4A_KBPS_MIN = 98;
export const M4A_KBPS_MAX = 320;
export const M4A_MONO_KBPS_MAX = 160;
export const MAX_CUSTOM_CHANNELS = 8;

export const DEFAULT_DASHBOARD_SETTINGS: DashboardSettings = {
  sourceFolderId: "",
  dubFolderId: "",
  exportFolderId: "",
  sourceFolderMeta: null,
  dubFolderMeta: null,
  exportFolderMeta: null,
  namePrefix: "",
  nameSuffix: "",
  fileExtension: "wav",
  episodePattern: "(\\d+)(?!.*\\d)",
  format: "wav",
  mismatchHandling: "off",
  channels: "stereo",
  customChannelCount: 2,
  channelMatrix: [
    [1, 0],
    [0, 1],
  ],
  sampleRate: 48000,
  bitDepth: 24,
  bitRateMode: "preset",
  quality: 2,
  bitrateKbps: 192,
  flacLevel: 5,
};

export const FORMATS: readonly ExportFormat[] = ["wav", "flac", "mp3", "m4a"];
export const MISMATCH_MODES: readonly MismatchHandling[] = [
  "matchSource",
  "matchDub",
  "off",
];
export const CHANNEL_MODES: readonly ChannelMode[] = [
  "mono",
  "stereo",
  "custom",
];
export const BIT_RATE_MODES: readonly BitRateMode[] = [
  "preset",
  "variable",
  "average",
  "constant",
];
export const MAX_QUALITY = 10;
export const MIN_BITRATE_KBPS = 8;
export const MAX_BITRATE_KBPS = 320;
export const MAX_FLAC_LEVEL = 8;
